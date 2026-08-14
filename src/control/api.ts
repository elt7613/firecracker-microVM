import { Router, HttpError } from "../shared/http.js";
import { newMigrationId } from "../shared/ids.js";
import { SandboxRegistry, IdempotencyStore } from "./registry.js";
import { MigrationRunner } from "./migration.js";
import type { TcpProxy } from "./proxy.js";
import type { WorkerClient } from "./workerClient.js";
import type { MigrationId, MigrationProgress, SandboxSpec, WorkerId } from "../shared/types.js";

export interface ApiDeps {
  registry: SandboxRegistry;
  workers: Map<WorkerId, WorkerClient>;
  proxy: TcpProxy;
  proxyPort: number;
}

type Listener = (p: MigrationProgress) => void;

export function buildApi(deps: ApiDeps): Router {
  const router = new Router();
  const idempotency = new IdempotencyStore();
  const migrations = new Map<MigrationId, MigrationProgress>();
  const listeners = new Map<MigrationId, Set<Listener>>();

  const publish = (p: MigrationProgress): void => {
    migrations.set(p.id, p);
    listeners.get(p.id)?.forEach((fn) => fn(p));
  };

  const runner = new MigrationRunner({
    registry: deps.registry, workers: deps.workers, proxy: deps.proxy, onProgress: publish,
  });

  const worker = (id: WorkerId): WorkerClient => {
    const w = deps.workers.get(id);
    if (!w) throw new HttpError(400, "unknown_worker", `no worker ${id}`);
    return w;
  };

  router.post("/v1/sandboxes", async (ctx) => {
    const body = await ctx.body<{ region?: WorkerId; cpu?: number; memoryMb?: number }>();
    const key = ctx.req.headers["idempotency-key"] as string | undefined;
    return idempotency.remember(key, async () => {
      const region = body.region ?? "worker-a";
      const spec: SandboxSpec = { vcpu: body.cpu ?? 2, memoryMb: body.memoryMb ?? 512 };
      const record = deps.registry.create(region, spec);
      await worker(region).boot(record.id, spec);
      return record;
    });
  });

  router.get("/v1/sandboxes/:id", async (ctx) => deps.registry.get(ctx.params.id));

  router.put("/v1/sandboxes/:id/files", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { path, content, mode } = await ctx.body<{ path: string; content: string; mode?: string }>();
    return worker(sb.worker).writeFile(path, content, mode);
  });

  router.post("/v1/sandboxes/:id/commands", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { command, background } = await ctx.body<{ command: string; background?: boolean }>();
    return worker(sb.worker).runCommand(command, background ?? false);
  });

  // Only the very first exposure across all sandboxes takes the configured
  // PROXY_PORT (the demo's well-known client-facing port); every later first
  // exposure - a second sandbox, a third, etc. - must NOT also try to bind
  // that same fixed port, or it fails with EADDRINUSE.
  let fixedPortClaimed = false;

  router.post("/v1/sandboxes/:id/ports", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { guestPort } = await ctx.body<{ guestPort: number }>();
    const endpoint = await worker(sb.worker).guestEndpoint();
    const existing = sb.ports.find((p) => p.guestPort === guestPort);
    const requestedHostPort = existing
      ? existing.hostPort
      : fixedPortClaimed ? 0 : deps.proxyPort;
    const hostPort = await deps.proxy.expose(
      sb.id, guestPort, endpoint.host, endpoint.port, requestedHostPort,
    );
    if (!existing) {
      deps.registry.addPort(sb.id, { guestPort, hostPort });
      fixedPortClaimed = true;
    }
    return { guestPort, hostPort, url: `tcp://127.0.0.1:${hostPort}` };
  });

  router.post("/v1/sandboxes/:id/migrations", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { destination } = await ctx.body<{ destination: WorkerId }>();
    const key = ctx.req.headers["idempotency-key"] as string | undefined;

    return idempotency.remember(key, async () => {
      const id = newMigrationId();
      const initial: MigrationProgress = {
        id, sandboxId: sb.id, source: sb.worker, destination, phase: "preparing",
        bytesTransferred: 0, bytesTotal: 0,
        startedAt: new Date().toISOString(), elapsedMs: 0,
      };
      // Reserve the lock synchronously (and keep holding it) so a concurrent
      // POST gets a 409 rather than racing into a second migration.
      // MigrationRunner.run() does not acquire this lock itself - it only
      // releases it in its `finally`, precisely because this handler owns
      // the acquire.
      deps.registry.acquireMigrationLock(sb.id, id);
      publish(initial);

      const TERMINAL_PHASES = new Set(["completed", "failed", "rolled_back"]);
      void runner.run(sb.id, destination, id).catch((err) => {
        const current = migrations.get(id) ?? initial;
        // MigrationRunner already publishes its own terminal frame (including
        // `rolled_back`) before it rethrows. Only publish a second `failed`
        // frame here if that didn't happen - otherwise this clobbers a correct
        // `rolled_back` with a misleading `failed`, and worse, may write to an
        // SSE response that the first terminal frame already ended.
        if (TERMINAL_PHASES.has(current.phase)) return;
        publish({ ...current, phase: "failed", error: String(err?.message ?? err) });
      });
      return initial;
    });
  });

  router.get("/v1/sandboxes/:id/migrations/:move", async (ctx) => {
    const found = migrations.get(ctx.params.move);
    if (!found) throw new HttpError(404, "migration_not_found", `no migration ${ctx.params.move}`);
    return found;
  });

  router.get("/v1/sandboxes/:id/migrations/:move/events", async (ctx) => {
    const id = ctx.params.move;
    const { res } = ctx;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const set = listeners.get(id) ?? new Set<Listener>();
    listeners.set(id, set);

    const send = (p: MigrationProgress): void => {
      // Belt-and-braces: once ended, this listener must never write again -
      // primarily guaranteed by removing it from `set` below, but a second
      // line of defence in case it is ever invoked out of band.
      if (res.writableEnded) { set.delete(send); return; }
      res.write(`data: ${JSON.stringify(p)}\n\n`);
      if (["completed", "failed", "rolled_back"].includes(p.phase)) {
        res.end();
        // Remove immediately - do not wait for the request's `close` event,
        // which can fire late (or not before the next publish), leaving this
        // listener callable against an already-ended response.
        set.delete(send);
      }
    };

    set.add(send);

    const current = migrations.get(id);
    if (current) send(current);

    ctx.req.on("close", () => { set.delete(send); });
    return undefined; // handler owns the response
  });

  return router;
}
