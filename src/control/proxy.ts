import { createServer, connect, Server, Socket } from "node:net";
import type { SandboxId } from "../shared/types.js";

interface Session {
  client: Socket;
  inner?: Socket;
  /** Client -> guest bytes buffered while there is no inner connection. */
  pending: Buffer[];
}

interface Exposure {
  server: Server;
  hostPort: number;
  target: { host: string; port: number };
  sessions: Set<Session>;
}

const MAX_PENDING_BYTES = 1 << 20;

export class TcpProxy {
  private exposures = new Map<SandboxId, Exposure>();

  hostPortFor(sandboxId: SandboxId): number | undefined {
    return this.exposures.get(sandboxId)?.hostPort;
  }

  async expose(sandboxId: SandboxId, _guestPort: number, host: string, port: number, hostPort = 0): Promise<number> {
    const existing = this.exposures.get(sandboxId);
    if (existing) { await this.retarget(sandboxId, host, port); return existing.hostPort; }

    const exposure: Exposure = {
      server: undefined as unknown as Server,
      hostPort: 0,
      target: { host, port },
      sessions: new Set(),
    };

    const server = createServer((client) => {
      const session: Session = { client, pending: [] };
      exposure.sessions.add(session);

      client.on("data", (chunk: Buffer) => {
        if (session.inner && !session.inner.destroyed) session.inner.write(chunk);
        else {
          const size = session.pending.reduce((n, b) => n + b.length, 0);
          if (size + chunk.length <= MAX_PENDING_BYTES) session.pending.push(chunk);
        }
      });
      client.on("close", () => { session.inner?.destroy(); exposure.sessions.delete(session); });
      client.on("error", () => { session.inner?.destroy(); });

      this.dial(exposure, session);
    });

    exposure.server = server;
    let settled = false;
    // Without this, an EADDRINUSE (or any other bind failure) is an unhandled
    // 'error' event on the Server - Node kills the process, and since the
    // listen() promise never settles either way, the request hangs forever
    // first. After a successful bind, keep logging rather than crashing.
    server.on("error", (err) => {
      if (!settled) return; // handled by the listen() rejection below
      console.error(`[proxy] server error for sandbox ${sandboxId}:`, err);
    });
    await new Promise<void>((resolve, reject) => {
      const onListenError = (err: Error): void => { settled = true; reject(err); };
      server.once("error", onListenError);
      server.listen(hostPort, "127.0.0.1", () => {
        settled = true;
        server.removeListener("error", onListenError);
        resolve();
      });
    });
    exposure.hostPort = (server.address() as { port: number }).port;
    this.exposures.set(sandboxId, exposure);
    return exposure.hostPort;
  }

  /** Opens a fresh inner connection. The guest keeps no usable connection across
   *  a restore, so a new one is always correct. */
  private dial(exposure: Exposure, session: Session): void {
    if (session.client.destroyed) return;
    const inner = connect(exposure.target.port, exposure.target.host);
    session.inner = inner;

    inner.on("connect", () => {
      for (const chunk of session.pending.splice(0)) inner.write(chunk);
    });
    inner.on("data", (chunk: Buffer) => {
      if (!session.client.destroyed) session.client.write(chunk);
    });
    // Never propagate an inner failure to the client - the whole point of this
    // proxy is that the client's outer socket outlives the VM's location. An
    // error here (e.g. the old backend is gone after a restore) must NOT close
    // or error the outer socket; a reconnecting client would invalidate the
    // live-migration demo. Do not "fix" this into a rethrow/close.
    inner.on("error", () => undefined);
    inner.on("close", () => { if (session.inner === inner) session.inner = undefined; });
  }

  hasExposure(sandboxId: SandboxId): boolean {
    return this.exposures.has(sandboxId);
  }

  /**
   * A sandbox nobody is connected to needs no cutover - retargeting is a
   * no-op (not an error) when there is no exposure for it, so a migration
   * for a sandbox that never exposed a port doesn't fail at the last step.
   */
  async retarget(sandboxId: SandboxId, host: string, port: number): Promise<void> {
    const exposure = this.exposures.get(sandboxId);
    if (!exposure) return;
    exposure.target = { host, port };
    for (const session of exposure.sessions) {
      session.inner?.destroy();
      session.inner = undefined;
      this.dial(exposure, session);
    }
  }

  async close(sandboxId: SandboxId): Promise<void> {
    const exposure = this.exposures.get(sandboxId);
    if (!exposure) return;
    for (const s of exposure.sessions) { s.inner?.destroy(); s.client.destroy(); }
    await new Promise<void>((r) => exposure.server.close(() => r()));
    this.exposures.delete(sandboxId);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.exposures.keys()].map((id) => this.close(id)));
  }
}
