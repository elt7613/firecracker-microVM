import { describe, it, expect } from "vitest";
import { analyse, type TimedEvent } from "../../src/demo/metrics.js";

const ev = (counter: number, at: number, boot = "b1", pid = 1): TimedEvent =>
  ({ receivedAt: at, event: { boot_id: boot, pid, counter, time: "t" } });

describe("analyse", () => {
  it("reports continuity when boot_id, pid and counter carry across", () => {
    const r = analyse([ev(1, 0), ev(2, 1000)], [ev(2, 3000), ev(3, 4000)]);
    expect(r.bootIdContinuous).toBe(true);
    expect(r.pidContinuous).toBe(true);
    expect(r.counterContinuous).toBe(true);
    expect(r.passed).toBe(true);
  });

  it("flags a reboot", () => {
    const r = analyse([ev(5, 0, "b1", 10)], [ev(0, 3000, "b2", 20)]);
    expect(r.bootIdContinuous).toBe(false);
    expect(r.pidContinuous).toBe(false);
    expect(r.counterContinuous).toBe(false);
    expect(r.passed).toBe(false);
  });

  it("flags a counter reset even when the VM did not reboot", () => {
    const r = analyse([ev(40, 0)], [ev(0, 3000)]);
    expect(r.bootIdContinuous).toBe(true);
    expect(r.counterContinuous).toBe(false);
    expect(r.passed).toBe(false);
  });

  it("computes the longest gap across the migration boundary", () => {
    const r = analyse([ev(1, 0), ev(2, 1000)], [ev(3, 4200), ev(4, 5200)]);
    expect(r.longestGapMs).toBe(3200);
  });
});
