import { describe, it, expect } from "vitest";
import { MigrationRunner } from "../../src/control/migration.js";
import { SandboxRegistry } from "../../src/control/registry.js";
import type { WorkerClient } from "../../src/control/workerClient.js";
import type { Phase } from "../../src/shared/types.js";

function mockWorker(
  id: string,
  overrides: Partial<WorkerClient> = {},
  sharedLog?: string[],
): WorkerClient & { calls: string[] } {
  const calls: string[] = [];
  const record = (name: string) => {
    calls.push(name);
    sharedLog?.push(`${id}:${name}`);
  };
  const base = {
    id, url: `http://mock/${id}`, calls,
    health: async () => { record("health"); return { ok: true, workerId: id, busy: false }; },
    guestEndpoint: async () => ({ host: `10.0.9.2`, port: 8080 }),
    boot: async () => { record("boot"); },
    pause: async () => { record("pause"); },
    resume: async () => { record("resume"); },
    snapshot: async () => { record("snapshot"); return { vmstate: 25_000, mem: 536_870_912, rootfs: 1_073_741_824, total: 1_610_636_824 }; },
    sendState: async () => { record("sendState"); return { bytesSent: 1_610_636_824 }; },
    commitState: async () => { record("commitState"); },
    discardState: async () => { record("discardState"); },
    restore: async () => { record("restore"); },
    wipe: async () => { record("wipe"); },
    writeFile: async () => ({ bytes: 0 }),
    runCommand: async () => ({ ok: true }),
    guestPing: async () => { record("guestPing"); return true; },
  } as WorkerClient & { calls: string[] };
  return Object.assign(base, overrides);
}

function setup(a: WorkerClient, b: WorkerClient) {
  const registry = new SandboxRegistry();
  const sb = registry.create("worker-a", { vcpu: 2, memoryMb: 512 });
  const phases: Phase[] = [];
  const retargets: Array<{ host: string; port: number }> = [];
  const runner = new MigrationRunner({
    registry,
    workers: new Map([["worker-a", a], ["worker-b", b]]),
    proxy: { retarget: async (_id, host, port) => { retargets.push({ host, port }); } },
    // Some phases (snapshotting, transferring) now emit twice - once before
    // the work starts, once after with byte counts attached - so this only
    // records phase *transitions*, which is what "runs every phase in order"
    // means to assert.
    onProgress: (p) => { if (phases.at(-1) !== p.phase) phases.push(p.phase); },
  });
  // Mirrors the API handler (Task 12): the caller acquires the migration lock
  // synchronously, then kicks off the run. The runner itself only releases it.
  const migrate = (destination: string, migrationId: string) => {
    registry.acquireMigrationLock(sb.id, migrationId);
    return runner.run(sb.id, destination, migrationId);
  };
  return { registry, sb, runner, phases, retargets, migrate };
}

describe("MigrationRunner", () => {
  it("runs every phase in order and reports bytes moved", async () => {
    const a = mockWorker("worker-a"), b = mockWorker("worker-b");
    const s = setup(a, b);

    const result = await s.migrate("worker-b", "mig_1");

    expect(s.phases).toEqual([
      "preparing", "pausing", "snapshotting", "transferring",
      "restoring", "resuming", "verifying", "cutover", "fencing", "completed",
    ]);
    expect(result.bytesTransferred).toBe(1_610_636_824);
    expect(s.registry.get(s.sb.id).worker).toBe("worker-b");
    expect(result.pauseMs).toBeGreaterThanOrEqual(0);
  });

  it("fences the source only after the destination is verified", async () => {
    const log: string[] = [];
    const a = mockWorker("worker-a", {}, log), b = mockWorker("worker-b", {}, log);
    const s = setup(a, b);

    await s.migrate("worker-b", "mig_1");

    expect(log).toContain("worker-b:guestPing");
    expect(log).toContain("worker-a:wipe");
    expect(log.indexOf("worker-b:guestPing")).toBeLessThan(log.indexOf("worker-a:wipe"));
  });

  it("never pauses the source when the destination is unavailable", async () => {
    const a = mockWorker("worker-a");
    const b = mockWorker("worker-b", { health: async () => { throw new Error("ECONNREFUSED"); } });
    const s = setup(a, b);

    await expect(s.migrate("worker-b", "mig_1")).rejects.toThrow(/ECONNREFUSED/);
    expect(a.calls).not.toContain("pause");
    expect(s.registry.get(s.sb.id).worker).toBe("worker-a");
  });

  it("still attempts resume when pause() itself fails (e.g. a lost response)", async () => {
    // pause() throwing does not prove firecracker never actually paused - the
    // request can land and the response get lost. Rollback must attempt
    // resume() regardless, or the source is left paused forever.
    const a = mockWorker("worker-a", { pause: async () => { throw new Error("timeout"); } });
    const b = mockWorker("worker-b");
    const s = setup(a, b);

    await expect(s.migrate("worker-b", "mig_1")).rejects.toThrow(/timeout/);
    expect(a.calls).toContain("resume");
    expect(s.phases).toContain("rolled_back");
    expect(s.registry.get(s.sb.id).worker).toBe("worker-a");
  });

  it("resumes the source when the transfer is interrupted", async () => {
    const a = mockWorker("worker-a", { sendState: async () => { throw new Error("stream reset"); } });
    const b = mockWorker("worker-b");
    const s = setup(a, b);

    await expect(s.migrate("worker-b", "mig_1")).rejects.toThrow(/stream reset/);
    expect(a.calls).toContain("resume");
    expect(b.calls).toContain("discardState");
    expect(s.phases).toContain("rolled_back");
    expect(s.registry.get(s.sb.id).worker).toBe("worker-a");
  });

  it("resumes the source and tears down the destination when restore fails", async () => {
    const a = mockWorker("worker-a");
    const b = mockWorker("worker-b", { restore: async () => { throw new Error("bad snapshot"); } });
    const s = setup(a, b);

    await expect(s.migrate("worker-b", "mig_1")).rejects.toThrow(/bad snapshot/);
    expect(a.calls).toContain("resume");
    expect(b.calls).toContain("wipe");
    expect(s.registry.get(s.sb.id).worker).toBe("worker-a");
  });

  it("rolls back when the destination never becomes healthy", async () => {
    const a = mockWorker("worker-a");
    const b = mockWorker("worker-b", { guestPing: async () => false });
    const s = setup(a, b);

    await expect(s.migrate("worker-b", "mig_1")).rejects.toThrow(/health/i);
    expect(a.calls).toContain("resume");
    expect(s.retargets).toHaveLength(0);
    expect(s.registry.get(s.sb.id).worker).toBe("worker-a");
  });

  it("does NOT roll back when fencing fails - the destination is already live", async () => {
    // Fencing calls wipe() (not kill()) so the fenced worker is left empty and
    // clean, ready to serve as a destination for a future A<-B migration.
    const a = mockWorker("worker-a", { wipe: async () => { throw new Error("wipe failed"); } });
    const b = mockWorker("worker-b");
    const s = setup(a, b);

    const result = await s.migrate("worker-b", "mig_1");
    expect(result.phase).toBe("completed");
    expect(s.registry.get(s.sb.id).worker).toBe("worker-b");
    expect(a.calls).not.toContain("resume");
  });

  it("releases the migration lock on both success and failure", async () => {
    const a1 = mockWorker("worker-a"), b1 = mockWorker("worker-b");
    const s1 = setup(a1, b1);
    await s1.migrate("worker-b", "mig_1");
    expect(s1.registry.heldMigration(s1.sb.id)).toBeUndefined();

    const a2 = mockWorker("worker-a", { snapshot: async () => { throw new Error("disk full"); } });
    const s2 = setup(a2, mockWorker("worker-b"));
    await expect(s2.migrate("worker-b", "mig_2")).rejects.toThrow();
    expect(s2.registry.heldMigration(s2.sb.id)).toBeUndefined();
  });

  it("rejects migrating to the worker it already lives on", async () => {
    const s = setup(mockWorker("worker-a"), mockWorker("worker-b"));
    await expect(s.migrate("worker-a", "mig_1")).rejects.toThrow(/already on/);
  });
});
