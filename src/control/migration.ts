import { HttpError } from "../shared/http.js";
import type { SandboxRegistry } from "./registry.js";
import type { WorkerClient } from "./workerClient.js";
import type { MigrationId, MigrationProgress, Phase, SandboxId, SnapshotSizes, WorkerId } from "../shared/types.js";

export interface ProxyRetargeter {
  retarget(sandboxId: SandboxId, host: string, port: number): Promise<void>;
}

export interface MigrationRunnerDeps {
  registry: SandboxRegistry;
  workers: Map<WorkerId, WorkerClient>;
  proxy: ProxyRetargeter;
  onProgress: (progress: MigrationProgress) => void;
}

const HEALTH_ATTEMPTS = 30;
const HEALTH_INTERVAL_MS = 500;
const TRANSFER_ATTEMPTS = 2;

export class MigrationRunner {
  constructor(private readonly deps: MigrationRunnerDeps) {}

  private worker(id: WorkerId): WorkerClient {
    const w = this.deps.workers.get(id);
    if (!w) throw new HttpError(400, "unknown_worker", `no worker ${id}`);
    return w;
  }

  /**
   * Runs one migration to completion, rolling back on any pre-cutover failure.
   *
   * Contract: the caller must already hold the migration lock for `sandboxId`
   * (acquired synchronously, e.g. by the API handler, before this fire-and-forget
   * run is kicked off) — `run` does not acquire it. `run` DOES release it, in a
   * `finally` that covers the whole method, no matter how or where it fails.
   */
  async run(sandboxId: SandboxId, destination: WorkerId, migrationId: MigrationId): Promise<MigrationProgress> {
    const { registry, proxy, onProgress } = this.deps;

    // Tracks how far we got, so rollback knows what to undo.
    let paused = false;
    // Set as soon as pause() is attempted (before it settles), not only once
    // it resolves: if the request reaches Firecracker but the response is
    // lost, `paused` never becomes true even though the source really is
    // paused. Rollback must still try to resume in that case.
    let pauseAttempted = false;
    let destStarted = false;
    let cutover = false;
    let pauseStart = 0;
    let sizes: SnapshotSizes | undefined;
    let progress: MigrationProgress | undefined;

    try {
      const sandbox = registry.get(sandboxId);

      if (sandbox.worker === destination) {
        throw new HttpError(400, "same_worker", `sandbox ${sandboxId} is already on ${destination}`);
      }

      const source = this.worker(sandbox.worker);
      const dest = this.worker(destination);
      const startedAt = new Date().toISOString();
      const t0 = Date.now();

      progress = {
        id: migrationId, sandboxId, source: source.id, destination,
        phase: "preparing", bytesTransferred: 0, bytesTotal: 0,
        startedAt, elapsedMs: 0,
      };
      const p = progress;

      const emit = (phase: Phase, patch: Partial<MigrationProgress> = {}): void => {
        p.phase = phase;
        p.elapsedMs = Date.now() - t0;
        Object.assign(p, patch);
        onProgress({ ...p });
      };

      try {
        // --- preparing: verify the destination BEFORE touching the source ---
        emit("preparing");
        const health = await dest.health();
        if (!health.ok) throw new HttpError(503, "destination_unhealthy", `${destination} is not healthy`);
        if (health.busy) throw new HttpError(409, "destination_busy", `${destination} already runs a VM`);
        registry.setState(sandboxId, "migrating");

        // --- pausing ---
        emit("pausing");
        pauseStart = Date.now();
        pauseAttempted = true;
        await source.pause();
        paused = true;

        // --- snapshotting ---
        emit("snapshotting");
        sizes = await source.snapshot();
        emit("snapshotting", { bytesTotal: sizes.total });

        // --- transferring (the only step we retry) ---
        emit("transferring");
        let sent = 0;
        for (let attempt = 1; ; attempt++) {
          try {
            sent = (await source.sendState(sandboxId, dest.url)).bytesSent;
            break;
          } catch (err) {
            await dest.discardState().catch(() => undefined);
            if (attempt >= TRANSFER_ATTEMPTS) throw err;
          }
        }
        await dest.commitState({ vmstate: sizes.vmstate, mem: sizes.mem, "rootfs.ext4": sizes.rootfs });
        emit("transferring", { bytesTransferred: sent });

        // --- restoring ---
        emit("restoring");
        destStarted = true;
        await dest.restore(sandboxId);

        // --- resuming ---
        emit("resuming");
        await dest.resume();
        p.pauseMs = Date.now() - pauseStart;

        // --- verifying: the destination must answer before we fence anything ---
        emit("verifying");
        let healthy = false;
        for (let i = 0; i < HEALTH_ATTEMPTS && !healthy; i++) {
          healthy = await dest.guestPing().catch(() => false);
          if (!healthy) await new Promise((r) => setTimeout(r, HEALTH_INTERVAL_MS));
        }
        if (!healthy) {
          throw new HttpError(500, "destination_health_failed", `${destination} failed health check: guest never answered`);
        }

        // --- cutover: point of no return ---
        emit("cutover");
        const endpoint = await dest.guestEndpoint();
        await proxy.retarget(sandboxId, endpoint.host, endpoint.port);
        cutover = true;
        registry.setWorker(sandboxId, destination);
        registry.setState(sandboxId, "running");

        // --- fencing: failure here is a cleanup problem, never a rollback ---
        emit("fencing");
        try {
          await source.wipe();
        } catch (err) {
          console.error(`[migration ${migrationId}] fencing failed, source is paused and serving nothing:`, err);
        }

        emit("completed");
        return { ...p };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        if (cutover) {
          // Should be unreachable: everything after cutover is caught locally.
          emit("failed", { error: message });
          throw err;
        }

        // Unwind in reverse order of what we actually did.
        if (destStarted) await dest.wipe().catch(() => undefined);
        await dest.discardState().catch(() => undefined);
        if (paused || pauseAttempted) {
          // Harmless on a VM that never actually paused (or isn't running
          // yet) - Firecracker's /vm Resumed patch on a running VM is a
          // no-op. Attempting it unconditionally here is what makes the
          // "pause() request lost its response" case recoverable instead of
          // leaving the source paused forever.
          await source.resume().catch((e) => console.error(`[migration ${migrationId}] ROLLBACK FAILED:`, e));
          emit("rolled_back", { error: message });
        } else {
          emit("failed", { error: message });
        }
        registry.setState(sandboxId, "running");
        throw err;
      }
    } finally {
      registry.releaseMigrationLock(sandboxId);
    }
  }
}
