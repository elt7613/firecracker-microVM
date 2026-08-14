import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createClient } from "../../src/sdk/index.js";
import { openStream, analyse } from "../../src/demo/metrics.js";
import { jsonRequest, HttpError } from "../../src/shared/http.js";

const exec = promisify(execFile);
const CONTROL = "http://127.0.0.1:8080";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// DEVIATION FROM THE BRIEF: the brief's version builds `d()` from a `stackUp`
// flag that is only assigned inside `beforeAll`. `d()` runs at module-load
// time, before `beforeAll` has ever executed, so it always reads `stackUp`
// as its initial `false` and always picks `describe.skip` - these tests
// would silently never run, the worst possible outcome for a suite whose
// entire point is proving failure recovery. Instead we probe for the stack
// with a top-level `await` (this project is ESM - "type": "module" in
// package.json - so top-level await is allowed) and resolve `stackUp`
// before `describe`/`describe.skip` is chosen.
const stackUp = await (async () => {
  try {
    await jsonRequest(`${CONTROL}/v1/sandboxes/probe`);
    return true; // unexpected 200 still means the control plane answered
  } catch (e) {
    // A 404 means the control plane is up and correctly reports an unknown
    // sandbox. Anything else (connection refused, timeout, ...) means the
    // stack is down.
    return (e as HttpError).status === 404;
  }
})();
const d = stackUp ? describe : describe.skip;

async function liveSandbox() {
  const client = createClient(CONTROL);
  const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });
  const src = await readFile("guest/server.py", "utf8");
  await sandbox.files.write("/opt/demo/server.py", src, "0755");
  await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
  const port = await sandbox.ports.expose({ guestPort: 8080 });
  await wait(2000);
  return { sandbox, stream: openStream(port.hostPort) };
}

d("failure scenarios", () => {
  it("A -> B -> A keeps the workload continuous", async () => {
    const { sandbox, stream } = await liveSandbox();
    await wait(3000);
    const before = stream.snapshot();

    for await (const p of (await sandbox.migrate({ destination: "worker-b" })).watch()) {
      if (p.phase === "failed") throw new Error(p.error);
    }
    await wait(3000);
    for await (const p of (await sandbox.migrate({ destination: "worker-a" })).watch()) {
      if (p.phase === "failed") throw new Error(p.error);
    }
    await wait(3000);

    const after = stream.snapshot().slice(before.length);
    const report = analyse(before, after);
    expect(report.bootIdContinuous).toBe(true);
    expect(report.pidContinuous).toBe(true);
    expect(report.counterContinuous).toBe(true);
    expect(stream.connectionClosed).toBe(false);
    expect((await sandbox.inspect()).worker).toBe("worker-a");
    stream.close();
  }, 180_000);

  it("rejects a migration to a worker that already holds a VM", async () => {
    const { sandbox, stream } = await liveSandbox();
    const other = await createClient(CONTROL).sandboxes.create({ region: "worker-b" });
    await expect(sandbox.migrate({ destination: "worker-b" }).then(async (m) => {
      for await (const p of m.watch()) if (p.phase === "failed") throw new Error(p.error ?? "failed");
    })).rejects.toThrow();
    expect((await sandbox.inspect()).worker).toBe("worker-a");
    stream.close();
  }, 120_000);

  it("resumes the source when the destination agent is unavailable", async () => {
    const { sandbox, stream } = await liveSandbox();
    await wait(2000);
    const before = stream.snapshot();

    await exec("bash", ["-c", "kill $(cat run/worker-b.pid)"]);
    await wait(1000);

    let failed = false;
    try {
      for await (const p of (await sandbox.migrate({ destination: "worker-b" })).watch()) {
        if (p.phase === "failed" || p.phase === "rolled_back") failed = true;
      }
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);

    await wait(3000);
    const after = stream.snapshot().slice(before.length);
    expect(after.length).toBeGreaterThan(0); // still streaming
    expect(analyse(before, after).counterContinuous).toBe(true);
    expect((await sandbox.inspect()).worker).toBe("worker-a");
    stream.close();
  }, 120_000);
});
