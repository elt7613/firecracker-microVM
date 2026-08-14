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

function fakeWorker(id: string, guestPort: number, overrides: Partial<WorkerClient> = {}): WorkerClient {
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
    restore: async () => undefined, wipe: async () => undefined,
    writeFile: async (_p, c) => ({ bytes: Buffer.byteLength(c) }),
    runCommand: async () => ({ ok: true, pid: 417 }),
    guestPing: async () => true,
    ...overrides,
  };
}

/** Binds an ephemeral port, releases it immediately, and returns the number -
 *  used to get a real, fixed-looking PROXY_PORT for tests that need to
 *  reproduce "every sandbox's first exposure fights over the same port". */
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createTcp();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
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

  // Regression test for C3: every sandbox's *first* port exposure used to be
  // forced onto the same fixed PROXY_PORT, so a second sandbox exposing a
  // port crashed the process with an uncaught EADDRINUSE and hung the
  // request (the listen() promise never settled either way).
  it("lets two different sandboxes each expose a port without EADDRINUSE", async () => {
    const fixedPort = await freePort();
    const twoProxy = new TcpProxy();
    const twoRouter = buildApi({
      registry: new SandboxRegistry(),
      workers: new Map([
        ["worker-a", fakeWorker("worker-a", 0)],
        ["worker-b", fakeWorker("worker-b", 0)],
      ]),
      proxy: twoProxy, proxyPort: fixedPort,
    });
    const twoApi = createServer((req, res) => twoRouter.handle(req, res));
    await new Promise<void>((r) => twoApi.listen(0, "127.0.0.1", r));
    const twoBase = `http://127.0.0.1:${(twoApi.address() as { port: number }).port}`;

    try {
      const client = createClient(twoBase);
      const sandboxOne = await client.sandboxes.create({ region: "worker-a" });
      const sandboxTwo = await client.sandboxes.create({ region: "worker-a" });

      const exposedOne = await sandboxOne.ports.expose({ guestPort: 8080 });
      const exposedTwo = await sandboxTwo.ports.expose({ guestPort: 8080 });

      // Both calls must resolve (neither hangs, neither throws EADDRINUSE).
      expect(exposedOne.hostPort).toBeGreaterThan(0);
      expect(exposedTwo.hostPort).toBeGreaterThan(0);
      // They cannot both be bound to the same port.
      expect(exposedOne.hostPort).not.toBe(exposedTwo.hostPort);
    } finally {
      await twoProxy.closeAll();
      twoApi.close();
    }
  });

  // Regression test for C4: a sandbox that never exposed a port must still be
  // able to migrate - retarget is a cutover no-op when there is no exposure,
  // not a thrown "no exposure for <id>" that unwinds a completed transfer.
  it("migrates a sandbox that never exposed a port", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a" });

    const migration = await sandbox.migrate({ destination: "worker-b" });
    const phases: string[] = [];
    for await (const p of migration.watch()) phases.push(p.phase);

    expect(phases.at(-1)).toBe("completed");
    expect((await sandbox.inspect()).worker).toBe("worker-b");
  });

  // Regression test for C1/C2: a migration that fails mid-flight, with a live
  // SSE subscriber attached, must not raise an unhandled rejection/exception
  // (which previously killed the whole process, taking the shared TCP proxy
  // down with it), must terminate the SSE stream exactly once, and both the
  // stream and the status endpoint must agree the terminal phase is
  // `rolled_back` - never `failed`, which is unreachable once a real
  // rollback happened.
  it("a mid-migration failure with a live SSE subscriber rolls back cleanly, without crashing the process", async () => {
    // Swap worker-b's `restore` for a failing one, so the migration gets far
    // enough to actually pause the source (real state changed) and then
    // blows up - the exact shape that must roll back, not just fail outright.
    const failProxy = new TcpProxy();
    const failRouter = buildApi({
      registry: new SandboxRegistry(),
      workers: new Map([
        ["worker-a", fakeWorker("worker-a", 0)],
        ["worker-b", fakeWorker("worker-b", 0, {
          restore: async () => { throw new Error("simulated restore failure"); },
        })],
      ]),
      proxy: failProxy, proxyPort: 0,
    });
    const failApi = createServer((req, res) => failRouter.handle(req, res));
    await new Promise<void>((r) => failApi.listen(0, "127.0.0.1", r));
    const failBase = `http://127.0.0.1:${(failApi.address() as { port: number }).port}`;

    const rejections: unknown[] = [];
    const exceptions: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    const onException = (err: unknown) => exceptions.push(err);
    process.on("unhandledRejection", onRejection);
    process.on("uncaughtException", onException);

    try {
      const client = createClient(failBase);
      const sandbox = await client.sandboxes.create({ region: "worker-a" });

      const migration = await sandbox.migrate({ destination: "worker-b" });
      const phases: string[] = [];
      for await (const p of migration.watch()) phases.push(p.phase);

      // The stream must terminate exactly once, on the correct terminal phase.
      const terminal = phases.filter((p) => ["completed", "failed", "rolled_back"].includes(p));
      expect(terminal).toEqual(["rolled_back"]);
      expect(phases.at(-1)).toBe("rolled_back");

      // The status endpoint must agree - not `failed`, which the buggy
      // .catch() in the migrations POST handler used to clobber this with.
      const status = await migration.status();
      expect(status.phase).toBe("rolled_back");

      // Give any lingering microtask a chance to surface before asserting.
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(rejections).toEqual([]);
      expect(exceptions).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onRejection);
      process.removeListener("uncaughtException", onException);
      await failProxy.closeAll();
      failApi.close();
    }
  });
});
