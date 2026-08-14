import { describe, it, expect, beforeEach } from "vitest";
import { SandboxRegistry, IdempotencyStore } from "../../src/control/registry.js";
import { HttpError } from "../../src/shared/http.js";

describe("SandboxRegistry", () => {
  let reg: SandboxRegistry;
  beforeEach(() => { reg = new SandboxRegistry(); });

  it("creates a sandbox on the requested worker", () => {
    const sb = reg.create("worker-a", { vcpu: 2, memoryMb: 512 });
    expect(sb.id).toMatch(/^sb_/);
    expect(sb.worker).toBe("worker-a");
    expect(sb.state).toBe("running");
  });

  it("throws 404 for an unknown sandbox", () => {
    expect(() => reg.get("sb_missing")).toThrow(HttpError);
    try { reg.get("sb_missing"); } catch (e) { expect((e as HttpError).status).toBe(404); }
  });

  it("allows only one in-flight migration and reports the holder", () => {
    const sb = reg.create("worker-a", { vcpu: 2, memoryMb: 512 });
    reg.acquireMigrationLock(sb.id, "mig_one");
    try {
      reg.acquireMigrationLock(sb.id, "mig_two");
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as HttpError).status).toBe(409);
      expect((e as HttpError).message).toContain("mig_one");
    }
    expect(reg.heldMigration(sb.id)).toBe("mig_one");
  });

  it("allows a new migration after release", () => {
    const sb = reg.create("worker-a", { vcpu: 2, memoryMb: 512 });
    reg.acquireMigrationLock(sb.id, "mig_one");
    reg.releaseMigrationLock(sb.id);
    expect(() => reg.acquireMigrationLock(sb.id, "mig_two")).not.toThrow();
  });

  it("moves a sandbox between workers", () => {
    const sb = reg.create("worker-a", { vcpu: 2, memoryMb: 512 });
    reg.setWorker(sb.id, "worker-b");
    expect(reg.get(sb.id).worker).toBe("worker-b");
  });
});

describe("IdempotencyStore", () => {
  it("runs once and replays the first result for the same key", async () => {
    const store = new IdempotencyStore();
    let calls = 0;
    const fn = async () => { calls++; return { n: calls }; };
    expect(await store.remember("k", fn)).toEqual({ n: 1 });
    expect(await store.remember("k", fn)).toEqual({ n: 1 });
    expect(calls).toBe(1);
  });

  it("treats different keys independently", async () => {
    const store = new IdempotencyStore();
    expect(await store.remember("a", async () => 1)).toBe(1);
    expect(await store.remember("b", async () => 2)).toBe(2);
  });

  it("runs the function every time when no key is given", async () => {
    const store = new IdempotencyStore();
    let calls = 0;
    await store.remember(undefined, async () => ++calls);
    await store.remember(undefined, async () => ++calls);
    expect(calls).toBe(2);
  });
});
