import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, Server } from "node:http";
import { createServer as createTcp, Server as TcpServer } from "node:net";
import { buildApi } from "../../src/control/api.js";
import { SandboxRegistry } from "../../src/control/registry.js";
import { TcpProxy } from "../../src/control/proxy.js";
import { createClient } from "../../src/sdk/index.js";
import { HttpError } from "../../src/shared/http.js";
import type { WorkerClient } from "../../src/control/workerClient.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeWorker(id: string, guestPort: number): WorkerClient {
  return {
    id, url: `http://mock/${id}`,
    // A small artificial delay keeps the migration lock held for long enough
    // that a concurrent second POST can provably observe it still held,
    // instead of racing a near-instantaneous mock migration to completion.
    health: async () => { await delay(50); return { ok: true, workerId: id, busy: false }; },
    guestEndpoint: async () => ({ host: "127.0.0.1", port: guestPort }),
    boot: async () => undefined, pause: async () => undefined, resume: async () => undefined,
    snapshot: async () => ({ vmstate: 100, mem: 200, rootfs: 300, total: 600 }),
    sendState: async () => ({ bytesSent: 600 }),
    commitState: async () => undefined, discardState: async () => undefined,
    restore: async () => undefined, kill: async () => undefined, wipe: async () => undefined,
    writeFile: async (_p, c) => ({ bytes: Buffer.byteLength(c) }),
    runCommand: async () => ({ ok: true, pid: 417 }),
    guestPing: async () => true,
  };
}

let api: Server; let guestA: TcpServer; let guestB: TcpServer; let base: string;
const proxy = new TcpProxy();

beforeAll(async () => {
  const mk = (label: string) => new Promise<TcpServer>((r) => {
    const s = createTcp((sock) => { const t = setInterval(() => sock.write(`${label}\n`), 100); sock.on("close", () => clearInterval(t)); });
    s.listen(0, "127.0.0.1", () => r(s));
  });
  guestA = await mk("A"); guestB = await mk("B");
  const pa = (guestA.address() as { port: number }).port;
  const pb = (guestB.address() as { port: number }).port;

  const router = buildApi({
    registry: new SandboxRegistry(),
    workers: new Map([["worker-a", fakeWorker("worker-a", pa)], ["worker-b", fakeWorker("worker-b", pb)]]),
    proxy, proxyPort: 0,
  });
  api = createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

afterAll(async () => { await proxy.closeAll(); api.close(); guestA.close(); guestB.close(); });

describe("control api + sdk", () => {
  it("creates, writes, runs, exposes and migrates through the SDK", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });
    expect(sandbox.id).toMatch(/^sb_/);

    await sandbox.files.write("/opt/demo/server.py", "print('hi')");
    const cmd = await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
    expect(cmd.pid).toBe(417);

    const port = await sandbox.ports.expose({ guestPort: 8080 });
    expect(port.hostPort).toBeGreaterThan(0);

    // Calling expose a second time for the same sandbox must return the same
    // stable host port - it is the demo's client-facing address.
    const portAgain = await sandbox.ports.expose({ guestPort: 8080 });
    expect(portAgain.hostPort).toBe(port.hostPort);

    const migration = await sandbox.migrate({ destination: "worker-b" });
    const phases: string[] = [];
    for await (const p of migration.watch()) phases.push(p.phase);

    expect(phases.at(-1)).toBe("completed");
    expect(phases).toContain("cutover");
    expect((await sandbox.inspect()).worker).toBe("worker-b");
  });

  it("returns 409 for a second concurrent migration", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a" });
    await sandbox.ports.expose({ guestPort: 8080 });

    const [first, second] = await Promise.allSettled([
      sandbox.migrate({ destination: "worker-b" }),
      sandbox.migrate({ destination: "worker-b" }),
    ]);

    const outcomes = [first, second].map((r) => r.status);
    expect(outcomes.filter((s) => s === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((s) => s === "rejected")).toHaveLength(1);

    const rejected = first.status === "rejected" ? first : (second as PromiseRejectedResult);
    expect(rejected.reason).toBeInstanceOf(HttpError);
    expect((rejected.reason as HttpError).status).toBe(409);
  });

  it("replays the same migration for a repeated idempotency key", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a" });
    await sandbox.ports.expose({ guestPort: 8080 });
    const a = await sandbox.migrate({ destination: "worker-b", idempotencyKey: "same-key" });
    const b = await sandbox.migrate({ destination: "worker-b", idempotencyKey: "same-key" });
    expect(a.id).toBe(b.id);
  });
});
