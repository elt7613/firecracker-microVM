import { describe, it, expect } from "vitest";
import { newSandboxId, newMigrationId } from "../../src/shared/ids.js";

describe("ids", () => {
  it("prefixes sandbox ids with sb_", () => {
    expect(newSandboxId()).toMatch(/^sb_[0-9a-z]{12}$/);
  });

  it("prefixes migration ids with mig_", () => {
    expect(newMigrationId()).toMatch(/^mig_[0-9a-z]{12}$/);
  });

  it("does not repeat", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newSandboxId()));
    expect(ids.size).toBe(500);
  });
});
