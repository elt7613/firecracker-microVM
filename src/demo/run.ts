import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createClient } from "../sdk/index.js";
import { openStream, analyse } from "./metrics.js";
import type { MigrationProgress } from "../shared/types.js";

const CONTROL = process.env.CONTROL_URL ?? "http://127.0.0.1:8080";
const SOURCE = process.env.SOURCE_WORKER ?? "worker-a";
const DEST = process.env.DEST_WORKER ?? "worker-b";
const COLLECT_MS = Number(process.env.COLLECT_MS ?? 5000);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const client = createClient(CONTROL);
  const serverSource = await readFile(resolve("guest/server.py"), "utf8");

  console.log(`\n=== 1. create sandbox on ${SOURCE} ===`);
  const sandbox = await client.sandboxes.create({ region: SOURCE, cpu: 2, memoryMb: 512 });
  console.log(`  ${sandbox.id}`);

  console.log("=== 2. write and start the counter server ===");
  await sandbox.files.write("/opt/demo/server.py", serverSource, "0755");
  const started = await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
  console.log(`  guest pid ${started.pid}`);

  console.log("=== 3. expose the port and open ONE connection ===");
  const port = await sandbox.ports.expose({ guestPort: 8080 });
  console.log(`  ${port.url}`);
  await wait(1500);
  const stream = openStream(port.hostPort);

  console.log(`=== 4. collecting events for ${COLLECT_MS}ms ===`);
  await wait(COLLECT_MS);
  const before = stream.snapshot();
  console.log(`  ${before.length} events, counter at ${before.at(-1)?.event.counter}`);

  console.log(`=== 5. migrate ${SOURCE} -> ${DEST} ===`);
  const migration = await sandbox.migrate({ destination: DEST });
  let final: MigrationProgress | undefined;
  for await (const p of migration.watch()) {
    console.log(`  ${p.phase.padEnd(14)} ${p.bytesTransferred ? `${(p.bytesTransferred / 1048576).toFixed(1)} MiB` : ""}`);
    final = p;
  }
  if (!final || final.phase !== "completed") throw new Error(`migration ended in ${final?.phase}: ${final?.error}`);

  console.log(`=== 6. collecting events for ${COLLECT_MS}ms ===`);
  const afterStart = before.length;
  await wait(COLLECT_MS);
  const all = stream.snapshot();
  const after = all.slice(afterStart);

  const report = analyse(before, after);
  const inspected = await sandbox.inspect();

  console.log("\n=== 7. report ===");
  console.log(`  total migration time   ${final.elapsedMs} ms`);
  console.log(`  VM pause time          ${final.pauseMs} ms`);
  console.log(`  longest event gap      ${report.longestGapMs} ms`);
  console.log(`  bytes moved            ${final.bytesTransferred} (${(final.bytesTransferred / 1048576).toFixed(1)} MiB)`);
  console.log(`  events before / after  ${report.eventsBefore} / ${report.eventsAfter}`);
  console.log(`  client reconnected     ${stream.connectionClosed ? "YES (INVALID)" : "no"}`);
  console.log(`  sandbox now on         ${inspected.worker}`);
  console.log(`  boot_id continuous     ${report.bootIdContinuous}`);
  console.log(`  pid continuous         ${report.pidContinuous}`);
  console.log(`  counter continuous     ${report.counterContinuous}`);

  // All three continuity checks pass trivially if no migration happened at
  // all - PASS must also confirm the sandbox actually moved to DEST.
  const migrated = inspected.worker === DEST;
  const ok = report.passed && !stream.connectionClosed && migrated;
  console.log(`\n  RESULT: ${ok ? "PASS - the VM migrated" : "FAIL"}\n`);

  stream.close();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
