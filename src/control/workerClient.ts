import { jsonRequest } from "../shared/http.js";
import type { GuestEndpoint, SandboxSpec, SnapshotSizes, WorkerId } from "../shared/types.js";

export interface GuestExecResult {
  ok: boolean; pid?: number; exit_code?: number; stdout?: string; stderr?: string;
}

export interface WorkerClient {
  readonly id: WorkerId;
  readonly url: string;
  health(): Promise<{ ok: boolean; workerId: string; busy: boolean }>;
  guestEndpoint(): Promise<GuestEndpoint>;
  boot(sandboxId: string, spec: SandboxSpec): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  snapshot(): Promise<SnapshotSizes>;
  sendState(sandboxId: string, destUrl: string): Promise<{ bytesSent: number }>;
  commitState(expected: Record<string, number>): Promise<void>;
  discardState(): Promise<void>;
  restore(sandboxId: string): Promise<void>;
  kill(): Promise<void>;
  wipe(): Promise<void>;
  writeFile(path: string, content: string, mode?: string): Promise<{ bytes: number }>;
  runCommand(command: string, background: boolean): Promise<GuestExecResult>;
  guestPing(): Promise<boolean>;
}

export class HttpWorkerClient implements WorkerClient {
  constructor(readonly id: WorkerId, readonly url: string) {}

  private post<T>(path: string, body?: unknown): Promise<T> {
    return jsonRequest<T>(`${this.url}${path}`, { method: "POST", body: body ?? {} });
  }

  health() { return jsonRequest<{ ok: boolean; workerId: string; busy: boolean }>(`${this.url}/health`); }
  guestEndpoint() { return jsonRequest<GuestEndpoint>(`${this.url}/guest-endpoint`); }

  async boot(sandboxId: string, spec: SandboxSpec) { await this.post("/boot", { sandboxId, spec }); }
  async pause() { await this.post("/pause"); }
  async resume() { await this.post("/resume"); }
  snapshot() { return this.post<SnapshotSizes>("/snapshot"); }
  sendState(sandboxId: string, destUrl: string) { return this.post<{ bytesSent: number }>("/send-state", { sandboxId, destUrl }); }
  async commitState(expected: Record<string, number>) { await this.post("/commit-state", { expected }); }
  async discardState() { await this.post("/discard-state"); }
  async restore(sandboxId: string) { await this.post("/restore", { sandboxId }); }
  async kill() { await this.post("/kill"); }
  async wipe() { await this.post("/wipe"); }
  writeFile(path: string, content: string, mode?: string) { return this.post<{ bytes: number }>("/guest/files", { path, content, mode }); }
  runCommand(command: string, background: boolean) { return this.post<GuestExecResult>("/guest/commands", { command, background }); }
  async guestPing() { return (await jsonRequest<{ ok: boolean }>(`${this.url}/guest/ping`)).ok; }
}
