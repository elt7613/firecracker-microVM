import { jsonRequest } from "../shared/http.js";
import type { MigrationProgress, SandboxRecord, WorkerId } from "../shared/types.js";

export interface CreateOptions { region?: WorkerId; cpu?: number; memoryMb?: number; }
export interface ExposeResult { guestPort: number; hostPort: number; url: string; }

export class Migration {
  constructor(
    private readonly baseUrl: string,
    private readonly sandboxId: string,
    readonly id: string,
  ) {}

  status(): Promise<MigrationProgress> {
    return jsonRequest(`${this.baseUrl}/v1/sandboxes/${this.sandboxId}/migrations/${this.id}`);
  }

  /** Server-sent events, consumed with plain fetch. Ends on a terminal phase. */
  async *watch(): AsyncGenerator<MigrationProgress> {
    const res = await fetch(`${this.baseUrl}/v1/sandboxes/${this.sandboxId}/migrations/${this.id}/events`);
    if (!res.body) throw new Error("no event stream");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split("\n\n");
      buf = frames.pop() ?? "";
      for (const frame of frames) {
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const progress = JSON.parse(line.slice(6)) as MigrationProgress;
        yield progress;
        if (["completed", "failed", "rolled_back"].includes(progress.phase)) return;
      }
    }
  }
}

export class Sandbox {
  constructor(private readonly baseUrl: string, readonly record: SandboxRecord) {}

  get id(): string { return this.record.id; }

  readonly files = {
    write: (path: string, content: string, mode?: string) =>
      jsonRequest<{ bytes: number }>(`${this.baseUrl}/v1/sandboxes/${this.id}/files`, {
        method: "PUT", body: { path, content, mode },
      }),
  };

  readonly commands = {
    run: (opts: { command: string; background?: boolean }) =>
      jsonRequest<{ ok: boolean; pid?: number; stdout?: string }>(
        `${this.baseUrl}/v1/sandboxes/${this.id}/commands`, { method: "POST", body: opts },
      ),
  };

  readonly ports = {
    expose: (opts: { guestPort: number }) =>
      jsonRequest<ExposeResult>(`${this.baseUrl}/v1/sandboxes/${this.id}/ports`, {
        method: "POST", body: opts,
      }),
  };

  inspect(): Promise<SandboxRecord> {
    return jsonRequest(`${this.baseUrl}/v1/sandboxes/${this.id}`);
  }

  async migrate(opts: { destination: WorkerId; idempotencyKey?: string }): Promise<Migration> {
    const progress = await jsonRequest<MigrationProgress>(
      `${this.baseUrl}/v1/sandboxes/${this.id}/migrations`,
      {
        method: "POST",
        body: { destination: opts.destination },
        headers: opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {},
      },
    );
    return new Migration(this.baseUrl, this.id, progress.id);
  }
}

export function createClient(baseUrl: string) {
  return {
    sandboxes: {
      async create(opts: CreateOptions = {}): Promise<Sandbox> {
        const record = await jsonRequest<SandboxRecord>(`${baseUrl}/v1/sandboxes`, {
          method: "POST", body: opts,
        });
        return new Sandbox(baseUrl, record);
      },
      async get(id: string): Promise<Sandbox> {
        const record = await jsonRequest<SandboxRecord>(`${baseUrl}/v1/sandboxes/${id}`);
        return new Sandbox(baseUrl, record);
      },
    },
  };
}
