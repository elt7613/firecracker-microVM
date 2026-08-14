import { HttpError } from "../shared/http.js";
import { newSandboxId } from "../shared/ids.js";
import type { MigrationId, PortMapping, SandboxId, SandboxRecord, SandboxSpec, WorkerId } from "../shared/types.js";

export class SandboxRegistry {
  private sandboxes = new Map<SandboxId, SandboxRecord>();
  private locks = new Map<SandboxId, MigrationId>();

  create(worker: WorkerId, spec: SandboxSpec): SandboxRecord {
    const record: SandboxRecord = {
      id: newSandboxId(), worker, spec,
      state: "running", ports: [], createdAt: new Date().toISOString(),
    };
    this.sandboxes.set(record.id, record);
    return record;
  }

  get(id: SandboxId): SandboxRecord {
    const found = this.sandboxes.get(id);
    if (!found) throw new HttpError(404, "sandbox_not_found", `no sandbox ${id}`);
    return found;
  }

  list(): SandboxRecord[] { return [...this.sandboxes.values()]; }

  setWorker(id: SandboxId, worker: WorkerId): void { this.get(id).worker = worker; }
  setState(id: SandboxId, state: SandboxRecord["state"]): void { this.get(id).state = state; }
  addPort(id: SandboxId, mapping: PortMapping): void { this.get(id).ports.push(mapping); }

  /** Single-flight: a second concurrent migration is a 409 naming the holder. */
  acquireMigrationLock(id: SandboxId, migrationId: MigrationId): void {
    this.get(id);
    const held = this.locks.get(id);
    if (held) {
      throw new HttpError(409, "migration_in_progress", `sandbox ${id} already migrating as ${held}`);
    }
    this.locks.set(id, migrationId);
  }

  releaseMigrationLock(id: SandboxId): void { this.locks.delete(id); }
  heldMigration(id: SandboxId): MigrationId | undefined { return this.locks.get(id); }
}

export class IdempotencyStore {
  private results = new Map<string, Promise<unknown>>();

  async remember<T>(key: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    const existing = this.results.get(key);
    if (existing) return existing as Promise<T>;
    const promise = fn();
    this.results.set(key, promise);
    // A failure must not be cached - the caller should be able to retry.
    promise.catch(() => this.results.delete(key));
    return promise;
  }
}
