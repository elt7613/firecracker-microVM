import { randomBytes } from "node:crypto";

function token(): string {
  return randomBytes(8).toString("hex").slice(0, 12);
}

export function newSandboxId(): string {
  return `sb_${token()}`;
}

export function newMigrationId(): string {
  return `mig_${token()}`;
}
