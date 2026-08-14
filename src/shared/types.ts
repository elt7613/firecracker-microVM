export type WorkerId = string;
export type SandboxId = string;
export type MigrationId = string;

export const PHASES = [
  "preparing", "pausing", "snapshotting", "transferring",
  "restoring", "resuming", "verifying", "cutover", "fencing",
  "completed", "failed", "rolled_back",
] as const;

export type Phase = (typeof PHASES)[number];

export interface SandboxSpec {
  vcpu: number;
  memoryMb: number;
}

export interface PortMapping {
  guestPort: number;
  hostPort: number;
}

export interface SandboxRecord {
  id: SandboxId;
  worker: WorkerId;
  spec: SandboxSpec;
  state: "running" | "paused" | "migrating" | "stopped";
  ports: PortMapping[];
  createdAt: string;
}

export interface MigrationProgress {
  id: MigrationId;
  sandboxId: SandboxId;
  source: WorkerId;
  destination: WorkerId;
  phase: Phase;
  bytesTransferred: number;
  bytesTotal: number;
  startedAt: string;
  elapsedMs: number;
  pauseMs?: number;
  error?: string;
}

export interface WorkerInfo {
  id: WorkerId;
  url: string;
}

export interface GuestEndpoint {
  host: string;
  port: number;
}

export interface SnapshotSizes {
  vmstate: number;
  mem: number;
  rootfs: number;
  total: number;
}
