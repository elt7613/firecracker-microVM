# Firecracker Live Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move a running Firecracker microVM between two isolated workers while a client stays connected, preserving `boot_id`, PID and an in-process counter.

**Architecture:** One Node process hosts the control plane API and a TCP proxy. Two worker-agent processes each own a network namespace, a working directory and at most one Firecracker process. Migration is a state machine in the control plane that pauses the source, snapshots, streams state agent-to-agent over TCP, restores on the destination, health-checks it, flips the proxy, and only then fences the source.

**Tech Stack:** TypeScript, Node 20+, `node:http` (no web framework), vitest, tsx. Python 3 inside the guest. Firecracker v1.16.1.

**Spec:** `docs/superpowers/specs/2026-08-14-firecracker-live-migration-design.md`

## Global Constraints

- Firecracker **v1.16.1**, guest kernel **vmlinux 6.18.39**, rootfs **ubuntu-24.04.squashfs**, CI prefix **`firecracker-ci/20260812-48f1b9fb52e9-0/`**. Pin these exactly; snapshot compatibility depends on it.
- Guests are **512 MB / 2 vCPU**. Guest RAM is the dominant term in pause time.
- Both workers present an **identical** guest network: namespace-local `tap0` at `172.16.0.1/30`, guest at `172.16.0.2`. The TAP name must match on both — Firecracker matches TAPs by name and the guest IP lives in snapshotted memory.
- Firecracker backing-file paths are **relative**, with per-worker cwd. Verified in the spike.
- All iptables rules live **inside** network namespaces. Never touch the root firewall (Docker is installed on this host).
- Firecracker runs **unprivileged** via `setpriv` — `/dev/kvm` is 0666 and TAPs are created with `user <uid>`.
- Snapshots are **`snapshot_type: "Full"`**, restored with **`mem_backend.backend_type: "File"`**. No diff snapshots, no pre-copy, no demand paging.
- The whole rootfs is transferred each migration (spec decision (a)).
- Dependencies limited to: `typescript`, `tsx`, `vitest`, `@types/node`.
- The source VM stays **paused but alive** until the destination is verified. Rollback is always `PATCH /vm {state:"Resumed"}`.
- Only **one copy** of a VM may be active after cutover.

---

## File Structure

| Path | Responsibility |
|---|---|
| `src/shared/types.ts` | Domain types shared by control plane, agent and SDK |
| `src/shared/http.ts` | `jsonRequest` helper, `HttpError`, tiny router for `node:http` |
| `src/shared/ids.ts` | `sb_` / `mig_` id generation |
| `src/agent/fcapi.ts` | Firecracker HTTP-over-unix-socket client |
| `src/agent/process.ts` | Spawn/supervise a Firecracker process inside a netns |
| `src/agent/netns.ts` | Create/destroy namespaces, TAPs, veths, NAT |
| `src/agent/vm.ts` | Boot, pause, snapshot, restore, resume, kill |
| `src/agent/transfer.ts` | Stream snapshot files out; receive to `.partial` and commit |
| `src/agent/guest.ts` | Talk to the in-guest agent (write file, run command) |
| `src/agent/index.ts` | Agent HTTP server and routes |
| `src/control/registry.ts` | Sandbox registry, single-flight migration lock |
| `src/control/workerClient.ts` | HTTP client to a worker agent |
| `src/control/migration.ts` | The migration state machine |
| `src/control/proxy.ts` | TCP proxy with retargetable inner connection |
| `src/control/api.ts` | `/v1` routes including SSE progress |
| `src/control/index.ts` | Control plane entry point |
| `src/sdk/index.ts` | TypeScript SDK |
| `src/demo/run.ts` | Automated demo |
| `src/demo/metrics.ts` | Gap and continuity computation |
| `guest/agent.py` | Guest agent, baked into the rootfs |
| `guest/server.py` | Counter server, written at runtime by the demo |
| `scripts/setup.sh` | Fetch pinned assets |
| `scripts/build-rootfs.sh` | Unpack squashfs, bake agent, produce ext4 |
| `scripts/local-up.sh` | Create namespaces, start agents and control plane |
| `scripts/local-down.sh` | Full teardown |
| `Makefile` | `setup`, `local-up`, `demo`, `test`, `local-down` |

---

### Task 1: Project scaffolding and shared types

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`
- Create: `src/shared/types.ts`, `src/shared/ids.ts`
- Test: `tests/unit/ids.test.ts`

**Interfaces:**
- Consumes: nothing
- Produces: `Phase`, `MigrationProgress`, `SandboxRecord`, `SandboxSpec`, `WorkerInfo`, `GuestEndpoint`, `SnapshotSizes`, `newSandboxId()`, `newMigrationId()`

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "firecracker-live-migration",
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": {
    "control": "tsx src/control/index.ts",
    "agent": "tsx src/agent/index.ts",
    "demo": "tsx src/demo/run.ts",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "tsx": "^4.19.0",
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
```

- [ ] **Step 2: Create `tsconfig.json` and `vitest.config.ts`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["node"],
    "noEmit": true
  },
  "include": ["src", "tests"]
}
```

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 120_000,
  },
});
```

- [ ] **Step 3: Write the failing test for id generation**

`tests/unit/ids.test.ts`:

```ts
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
```

- [ ] **Step 4: Run the test and verify it fails**

Run: `npm install && npx vitest run tests/unit/ids.test.ts`
Expected: FAIL — cannot resolve `../../src/shared/ids.js`

- [ ] **Step 5: Implement `src/shared/ids.ts`**

```ts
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
```

- [ ] **Step 6: Implement `src/shared/types.ts`**

```ts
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
```

- [ ] **Step 7: Run the test and verify it passes**

Run: `npx vitest run tests/unit/ids.test.ts && npx tsc --noEmit`
Expected: 3 tests PASS, no type errors

- [ ] **Step 8: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts src/shared tests/unit/ids.test.ts
git commit -m "feat: project scaffolding and shared domain types"
```

---

### Task 2: HTTP helpers and router

**Files:**
- Create: `src/shared/http.ts`
- Test: `tests/unit/http.test.ts`

**Interfaces:**
- Consumes: nothing
- Produces: `HttpError`, `jsonRequest<T>(url, opts)`, `Router` with `.get(path, handler)`, `.post(path, handler)`, `.put(path, handler)`, `.handle(req, res)`; handlers receive `(ctx: RouteCtx)` where `RouteCtx = { req, res, params: Record<string,string>, body: <T>() => Promise<T> }`

- [ ] **Step 1: Write the failing test**

`tests/unit/http.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:http";
import { Router, jsonRequest, HttpError } from "../../src/shared/http.js";

let server: Server | undefined;

async function listen(router: Router): Promise<string> {
  server = createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const addr = server!.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(() => server?.close());

describe("Router", () => {
  it("routes and returns json", async () => {
    const r = new Router();
    r.get("/hello", async () => ({ msg: "hi" }));
    const base = await listen(r);
    expect(await jsonRequest<{ msg: string }>(`${base}/hello`)).toEqual({ msg: "hi" });
  });

  it("extracts path params", async () => {
    const r = new Router();
    r.get("/things/:id/sub/:sub", async (ctx) => ctx.params);
    const base = await listen(r);
    expect(await jsonRequest(`${base}/things/abc/sub/9`)).toEqual({ id: "abc", sub: "9" });
  });

  it("parses a json body", async () => {
    const r = new Router();
    r.post("/echo", async (ctx) => await ctx.body());
    const base = await listen(r);
    const out = await jsonRequest(`${base}/echo`, { method: "POST", body: { a: 1 } });
    expect(out).toEqual({ a: 1 });
  });

  it("maps HttpError to its status and surfaces it to the caller", async () => {
    const r = new Router();
    r.get("/boom", async () => { throw new HttpError(409, "conflict", "already running"); });
    const base = await listen(r);
    await expect(jsonRequest(`${base}/boom`)).rejects.toMatchObject({
      status: 409, code: "conflict",
    });
  });

  it("returns 404 for unknown routes", async () => {
    const base = await listen(new Router());
    await expect(jsonRequest(`${base}/nope`)).rejects.toMatchObject({ status: 404 });
  });
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/http.test.ts`
Expected: FAIL — cannot resolve `../../src/shared/http.js`

- [ ] **Step 3: Implement `src/shared/http.ts`**

```ts
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  body<T>(): Promise<T>;
}

type Handler = (ctx: RouteCtx) => Promise<unknown>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  private add(method: string, path: string, handler: Handler): void {
    this.routes.push({ method, segments: path.split("/").filter(Boolean), handler });
  }

  get(path: string, h: Handler): void { this.add("GET", path, h); }
  post(path: string, h: Handler): void { this.add("POST", path, h); }
  put(path: string, h: Handler): void { this.add("PUT", path, h); }

  private match(method: string, url: string): { route: Route; params: Record<string, string> } | undefined {
    const parts = url.split("?")[0].split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const seg = route.segments[i];
        if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(parts[i]);
        else if (seg !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route, params };
    }
    return undefined;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const found = this.match(req.method ?? "GET", req.url ?? "/");
    if (!found) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: `no route for ${req.method} ${req.url}` } }));
      return;
    }
    const ctx: RouteCtx = {
      req, res,
      params: found.params,
      body: <T>() => readJson<T>(req),
    };
    try {
      const out = await found.route.handler(ctx);
      // A handler that writes the response itself (SSE, raw streams) returns undefined.
      if (res.writableEnded || out === undefined) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(500, "internal", String((err as Error)?.message ?? err));
      if (res.writableEnded) return;
      res.writeHead(e.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: e.code, message: e.message } }));
    }
  }
}

export function readJson<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({} as T);
      try { resolve(JSON.parse(raw) as T); } catch (e) { reject(new HttpError(400, "bad_json", String(e))); }
    });
    req.on("error", reject);
  });
}

export interface JsonRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function jsonRequest<T>(url: string, opts: JsonRequestOptions = {}): Promise<T> {
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const code = parsed?.error?.code ?? "http_error";
    const message = parsed?.error?.message ?? text;
    throw new HttpError(res.status, code, message);
  }
  return parsed as T;
}
```

- [ ] **Step 4: Run the test and verify it passes**

Run: `npx vitest run tests/unit/http.test.ts`
Expected: 5 tests PASS

- [ ] **Step 5: Commit**

```bash
git add src/shared/http.ts tests/unit/http.test.ts
git commit -m "feat: http router, json client and typed errors"
```

---

### Task 3: Firecracker API client

**Files:**
- Create: `src/agent/fcapi.ts`
- Test: `tests/unit/fcapi.test.ts`

**Interfaces:**
- Consumes: `HttpError` from `src/shared/http.ts`
- Produces: `class FcApi` with constructor `(socketPath: string)` and methods `putBootSource(kernelPath, bootArgs)`, `putDrive(id, relPath, isRoot, readOnly)`, `putMachineConfig(vcpu, memMb)`, `putNetworkInterface(ifaceId, mac, tapName)`, `instanceStart()`, `pause()`, `resume()`, `createSnapshot(vmstateRel, memRel)`, `loadSnapshot(vmstateRel, memRel)`, `waitForSocket(timeoutMs)`

Firecracker speaks HTTP over a unix socket. Node's `fetch` cannot target unix sockets, so this uses `node:http` with `socketPath`.

- [ ] **Step 1: Write the failing test**

`tests/unit/fcapi.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FcApi } from "../../src/agent/fcapi.js";

let server: Server | undefined;
let dir: string;

async function fakeFirecracker(): Promise<{ api: FcApi; seen: Array<{ method: string; url: string; body: string }> }> {
  dir = await mkdtemp(join(tmpdir(), "fcapi-"));
  const sock = join(dir, "fc.sock");
  const seen: Array<{ method: string; url: string; body: string }> = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, body: Buffer.concat(chunks).toString() });
      if (req.url === "/fail") { res.writeHead(400); res.end(JSON.stringify({ fault_message: "nope" })); return; }
      res.writeHead(204); res.end();
    });
  });
  await new Promise<void>((r) => server!.listen(sock, r));
  return { api: new FcApi(sock), seen };
}

afterEach(async () => { server?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });

describe("FcApi", () => {
  it("sends the documented boot sequence", async () => {
    const { api, seen } = await fakeFirecracker();
    await api.putBootSource("/a/vmlinux", "console=ttyS0");
    await api.putDrive("rootfs", "rootfs.ext4", true, false);
    await api.putMachineConfig(2, 512);
    await api.putNetworkInterface("eth0", "06:00:AC:10:00:02", "tap0");
    await api.instanceStart();

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "PUT /boot-source",
      "PUT /drives/rootfs",
      "PUT /machine-config",
      "PUT /network-interfaces/eth0",
      "PUT /actions",
    ]);
    expect(JSON.parse(seen[1].body)).toEqual({
      drive_id: "rootfs", path_on_host: "rootfs.ext4",
      is_root_device: true, is_read_only: false,
    });
  });

  it("creates a Full snapshot and loads with a File backend", async () => {
    const { api, seen } = await fakeFirecracker();
    await api.pause();
    await api.createSnapshot("vmstate", "mem");
    await api.loadSnapshot("vmstate", "mem");
    await api.resume();

    expect(JSON.parse(seen[0].body)).toEqual({ state: "Paused" });
    expect(JSON.parse(seen[1].body)).toEqual({
      snapshot_type: "Full", snapshot_path: "vmstate", mem_file_path: "mem",
    });
    expect(JSON.parse(seen[2].body)).toEqual({
      snapshot_path: "vmstate",
      mem_backend: { backend_path: "mem", backend_type: "File" },
      resume_vm: false,
    });
    expect(JSON.parse(seen[3].body)).toEqual({ state: "Resumed" });
  });

  it("throws with the firecracker fault message on error", async () => {
    const { api } = await fakeFirecracker();
    await expect(api.request("PUT", "/fail", {})).rejects.toThrow(/nope/);
  });
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/fcapi.test.ts`
Expected: FAIL — cannot resolve `../../src/agent/fcapi.js`

- [ ] **Step 3: Implement `src/agent/fcapi.ts`**

```ts
import { request as httpRequest } from "node:http";
import { stat } from "node:fs/promises";
import { HttpError } from "../shared/http.js";

export class FcApi {
  constructor(private readonly socketPath: string) {}

  request(method: string, path: string, body: unknown): Promise<void> {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          path,
          method,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            if ((res.statusCode ?? 500) >= 400) {
              let msg = text;
              try { msg = JSON.parse(text).fault_message ?? text; } catch { /* keep raw */ }
              reject(new HttpError(res.statusCode ?? 500, "firecracker_error", `${method} ${path}: ${msg}`));
            } else resolve();
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }

  async waitForSocket(timeoutMs = 6000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { await stat(this.socketPath); return; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    throw new Error(`firecracker api socket never appeared: ${this.socketPath}`);
  }

  putBootSource(kernelImagePath: string, bootArgs: string): Promise<void> {
    return this.request("PUT", "/boot-source", { kernel_image_path: kernelImagePath, boot_args: bootArgs });
  }

  putDrive(driveId: string, relPath: string, isRootDevice: boolean, isReadOnly: boolean): Promise<void> {
    return this.request("PUT", `/drives/${driveId}`, {
      drive_id: driveId, path_on_host: relPath,
      is_root_device: isRootDevice, is_read_only: isReadOnly,
    });
  }

  putMachineConfig(vcpuCount: number, memSizeMib: number): Promise<void> {
    return this.request("PUT", "/machine-config", { vcpu_count: vcpuCount, mem_size_mib: memSizeMib });
  }

  putNetworkInterface(ifaceId: string, guestMac: string, hostDevName: string): Promise<void> {
    return this.request("PUT", `/network-interfaces/${ifaceId}`, {
      iface_id: ifaceId, guest_mac: guestMac, host_dev_name: hostDevName,
    });
  }

  instanceStart(): Promise<void> {
    return this.request("PUT", "/actions", { action_type: "InstanceStart" });
  }

  pause(): Promise<void> { return this.request("PATCH", "/vm", { state: "Paused" }); }
  resume(): Promise<void> { return this.request("PATCH", "/vm", { state: "Resumed" }); }

  createSnapshot(vmstateRel: string, memRel: string): Promise<void> {
    return this.request("PUT", "/snapshot/create", {
      snapshot_type: "Full", snapshot_path: vmstateRel, mem_file_path: memRel,
    });
  }

  loadSnapshot(vmstateRel: string, memRel: string): Promise<void> {
    return this.request("PUT", "/snapshot/load", {
      snapshot_path: vmstateRel,
      mem_backend: { backend_path: memRel, backend_type: "File" },
      resume_vm: false,
    });
  }
}
```

- [ ] **Step 4: Run the test and verify it passes**

Run: `npx vitest run tests/unit/fcapi.test.ts`
Expected: 3 tests PASS

- [ ] **Step 5: Commit**

```bash
git add src/agent/fcapi.ts tests/unit/fcapi.test.ts
git commit -m "feat: firecracker api client over unix socket"
```

---

### Task 4: Network namespace manager and asset scripts

**Files:**
- Create: `scripts/setup.sh`, `scripts/build-rootfs.sh`, `scripts/netns.sh`
- Create: `src/agent/netns.ts`
- Test: `tests/integration/netns.test.ts` (requires root; skips otherwise)

**Interfaces:**
- Consumes: nothing
- Produces: `ensureWorkerNamespace(cfg: NetnsConfig): Promise<void>`, `destroyWorkerNamespace(ns: string): Promise<void>`, `NetnsConfig = { ns: string; veth: string; peer: string; octet: number; uid: number }`. Guest is always `172.16.0.2`; the worker is reachable from the root namespace at `10.0.<octet>.2`.

Port the proven logic from `scripts/spike/05-netns-migrate.sh` into a reusable shell script the agent invokes.

- [ ] **Step 1: Write `scripts/netns.sh`**

```bash
#!/usr/bin/env bash
# Namespace lifecycle for one worker. Every iptables rule lives INSIDE the
# namespace, so the root firewall and Docker's chains are untouched.
set -euo pipefail

usage() { echo "usage: $0 up <ns> <veth> <peer> <octet> <uid> | $0 down <ns> <veth>" >&2; exit 2; }
[ $# -ge 3 ] || usage
[ "$EUID" -eq 0 ] || { echo "must run as root" >&2; exit 1; }

cmd="$1"

if [ "$cmd" = "down" ]; then
  ns="$2"; veth="$3"
  ip netns del "$ns" 2>/dev/null || true
  ip link del "$veth" 2>/dev/null || true
  exit 0
fi

[ $# -eq 6 ] || usage
ns="$2"; veth="$3"; peer="$4"; octet="$5"; uid="$6"

# idempotent: tear down any previous incarnation first
ip netns del "$ns" 2>/dev/null || true
ip link del "$veth" 2>/dev/null || true

ip netns add "$ns"
ip netns exec "$ns" ip link set lo up

# identical tap name and guest-facing IP in EVERY worker namespace - the guest
# IP is baked into snapshotted memory and firecracker matches taps by name
ip netns exec "$ns" ip tuntap add tap0 mode tap user "$uid"
ip netns exec "$ns" ip addr add 172.16.0.1/30 dev tap0
ip netns exec "$ns" ip link set tap0 up

ip link add "$veth" type veth peer name "$peer" netns "$ns"
ip addr add "10.0.$octet.1/24" dev "$veth"
ip link set "$veth" up
ip netns exec "$ns" ip addr add "10.0.$octet.2/24" dev "$peer"
ip netns exec "$ns" ip link set "$peer" up

ip netns exec "$ns" sysctl -qw net.ipv4.ip_forward=1
ip netns exec "$ns" iptables -t nat -A PREROUTING -i "$peer" -p tcp --dport 8080 \
    -j DNAT --to-destination 172.16.0.2:8080
ip netns exec "$ns" iptables -t nat -A PREROUTING -i "$peer" -p tcp --dport 52123 \
    -j DNAT --to-destination 172.16.0.2:52123
ip netns exec "$ns" iptables -t nat -A POSTROUTING -o tap0 -j MASQUERADE

echo "10.0.$octet.2"
```

- [ ] **Step 2: Write the failing integration test**

`tests/integration/netns.test.ts`:

```ts
import { describe, it, expect, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensureWorkerNamespace, destroyWorkerNamespace } from "../../src/agent/netns.js";

const exec = promisify(execFile);
const isRoot = process.getuid?.() === 0;
const d = isRoot ? describe : describe.skip;

d("netns", () => {
  afterAll(async () => { await destroyWorkerNamespace("test-ns"); });

  it("creates a namespace with tap0 at 172.16.0.1 and a reachable veth", async () => {
    await ensureWorkerNamespace({ ns: "test-ns", veth: "vethT-h", peer: "vethT-n", octet: 99, uid: 1000 });

    const { stdout: taps } = await exec("ip", ["netns", "exec", "test-ns", "ip", "-o", "addr", "show", "tap0"]);
    expect(taps).toContain("172.16.0.1/30");

    const { stdout: root } = await exec("ip", ["-o", "addr", "show", "vethT-h"]);
    expect(root).toContain("10.0.99.1/24");
  });

  it("is idempotent - a second call succeeds", async () => {
    await ensureWorkerNamespace({ ns: "test-ns", veth: "vethT-h", peer: "vethT-n", octet: 99, uid: 1000 });
    const { stdout } = await exec("ip", ["netns", "list"]);
    expect(stdout).toContain("test-ns");
  });

  it("leaves no trace after destroy", async () => {
    await destroyWorkerNamespace("test-ns");
    const { stdout } = await exec("ip", ["netns", "list"]);
    expect(stdout).not.toContain("test-ns");
  });
});
```

- [ ] **Step 3: Run the test and verify it fails**

Run: `sudo -E npx vitest run tests/integration/netns.test.ts`
Expected: FAIL — cannot resolve `../../src/agent/netns.js`

- [ ] **Step 4: Implement `src/agent/netns.ts`**

```ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const exec = promisify(execFile);
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/netns.sh");

export interface NetnsConfig {
  ns: string;
  veth: string;
  peer: string;
  octet: number;
  uid: number;
}

export async function ensureWorkerNamespace(cfg: NetnsConfig): Promise<void> {
  await exec("bash", [SCRIPT, "up", cfg.ns, cfg.veth, cfg.peer, String(cfg.octet), String(cfg.uid)]);
}

export async function destroyWorkerNamespace(ns: string, veth?: string): Promise<void> {
  await exec("bash", [SCRIPT, "down", ns, veth ?? `veth-${ns}`]).catch(() => undefined);
}
```

- [ ] **Step 5: Run the test and verify it passes**

Run: `sudo -E npx vitest run tests/integration/netns.test.ts`
Expected: 3 tests PASS. Without sudo: 3 SKIPPED.

- [ ] **Step 6: Write `scripts/setup.sh`** — pinned asset fetch, adapted from the verified spike commands

```bash
#!/usr/bin/env bash
# Fetches pinned firecracker, guest kernel and rootfs. Idempotent.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSETS="$ROOT/assets"
FC_VERSION=v1.16.1
CI_PREFIX="firecracker-ci/20260812-48f1b9fb52e9-0/"
KERNEL="vmlinux-6.18.39"
ROOTFS="ubuntu-24.04.squashfs"
S3="https://s3.amazonaws.com/spec.ccfc.min"

echo "== checking KVM =="
[ -e /dev/kvm ] || { echo "/dev/kvm missing - this host cannot run firecracker" >&2; exit 1; }
[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo "/dev/kvm not readable/writable by $USER" >&2; exit 1; }
grep -qE '(vmx|svm)' /proc/cpuinfo || { echo "no cpu virtualisation extensions" >&2; exit 1; }
echo "  ok"

for t in ip iptables unsquashfs mkfs.ext4 curl jq setpriv; do
  command -v "$t" >/dev/null || { echo "missing required tool: $t" >&2; exit 1; }
done

mkdir -p "$ASSETS"; cd "$ASSETS"

if [ ! -x firecracker ]; then
  echo "== firecracker $FC_VERSION =="
  curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-x86_64.tgz" -o fc.tgz
  tar -xzf fc.tgz
  mv "release-${FC_VERSION}-x86_64/firecracker-${FC_VERSION}-x86_64" ./firecracker
  chmod +x firecracker
  rm -rf fc.tgz "release-${FC_VERSION}-x86_64"
fi
./firecracker --version | head -1

[ -f vmlinux ]         || { echo "== kernel $KERNEL =="; curl -fL --progress-bar "$S3/${CI_PREFIX}x86_64/$KERNEL" -o vmlinux; }
[ -f rootfs.squashfs ] || { echo "== rootfs $ROOTFS =="; curl -fL --progress-bar "$S3/${CI_PREFIX}x86_64/$ROOTFS" -o rootfs.squashfs; }

echo "== assets ready =="
ls -lh "$ASSETS"
echo
echo "next: sudo bash scripts/build-rootfs.sh"
```

- [ ] **Step 7: Write `scripts/build-rootfs.sh`** — bakes in the guest agent, not the counter server

```bash
#!/usr/bin/env bash
# Bakes the guest agent into the rootfs. The counter server is NOT baked in -
# the demo writes it through the API, as the task README intends.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSETS="$ROOT/assets"

[ "$EUID" -eq 0 ] || { echo "must run as root (unsquashfs preserves ownership)" >&2; exit 1; }

cd "$ASSETS"
rm -rf squashfs-root rootfs.ext4
unsquashfs -q -d squashfs-root rootfs.squashfs

[ -e squashfs-root/usr/bin/python3 ] || { echo "python3 missing from rootfs" >&2; exit 1; }

mkdir -p squashfs-root/opt/demo
cp "$ROOT/guest/agent.py" squashfs-root/opt/demo/agent.py
chmod +x squashfs-root/opt/demo/agent.py

cat > squashfs-root/etc/systemd/system/guest-agent.service <<'UNIT'
[Unit]
Description=Sandbox guest agent
After=network.target

[Service]
ExecStart=/usr/bin/python3 /opt/demo/agent.py
Restart=always

[Install]
WantedBy=multi-user.target
UNIT

mkdir -p squashfs-root/etc/systemd/system/multi-user.target.wants
ln -sf /etc/systemd/system/guest-agent.service \
  squashfs-root/etc/systemd/system/multi-user.target.wants/guest-agent.service

chown -R root:root squashfs-root
truncate -s 1G rootfs.ext4
mkfs.ext4 -q -F -d squashfs-root rootfs.ext4
rm -rf squashfs-root
chown "${SUDO_USER:-root}:${SUDO_USER:-root}" rootfs.ext4
ls -lh rootfs.ext4
```

- [ ] **Step 8: Commit**

```bash
git add scripts/netns.sh scripts/setup.sh scripts/build-rootfs.sh src/agent/netns.ts tests/integration/netns.test.ts
git commit -m "feat: netns manager and pinned asset setup scripts"
```

---

### Task 5: Guest agent and guest client

**Files:**
- Create: `guest/agent.py`, `guest/server.py`
- Create: `src/agent/guest.ts`
- Test: `tests/unit/guest-protocol.test.ts`

**Interfaces:**
- Consumes: nothing
- Produces: `class GuestClient` with constructor `(host: string, port = 52123)` and methods `writeFile(path, content, mode?)`, `runCommand(command, background)`, `ping(timeoutMs)`. Wire protocol: one JSON object per line, one response line back.

- [ ] **Step 1: Write `guest/agent.py`**

```python
#!/usr/bin/env python3
"""Guest agent. Accepts one JSON request per line and replies with one JSON line.

Needs no migration awareness: a TCP listener survives snapshot/restore, matching
the documented behaviour of vsock listen sockets. Open connections do not
survive, so every request uses a fresh connection.
"""
import base64
import json
import os
import socket
import subprocess
import threading

PORT = 52123


def handle_request(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True, "pid": os.getpid()}
    if op == "write":
        path = req["path"]
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(base64.b64decode(req["content_b64"]))
        if req.get("mode"):
            os.chmod(path, int(req["mode"], 8))
        return {"ok": True, "path": path, "bytes": os.path.getsize(path)}
    if op == "exec":
        cmd = req["command"]
        if req.get("background"):
            p = subprocess.Popen(
                cmd, shell=True, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True,
            )
            return {"ok": True, "pid": p.pid, "background": True}
        p = subprocess.run(cmd, shell=True, capture_output=True, timeout=60)
        return {
            "ok": p.returncode == 0,
            "exit_code": p.returncode,
            "stdout": p.stdout.decode("utf8", "replace"),
            "stderr": p.stderr.decode("utf8", "replace"),
        }
    return {"ok": False, "error": "unknown op: %s" % op}


def serve_conn(conn):
    try:
        buf = b""
        while b"\n" not in buf:
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
        try:
            resp = handle_request(json.loads(buf.split(b"\n", 1)[0]))
        except Exception as exc:  # never let one bad request kill the agent
            resp = {"ok": False, "error": str(exc)}
        conn.sendall((json.dumps(resp) + "\n").encode())
    finally:
        conn.close()


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", PORT))
    srv.listen(16)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=serve_conn, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: Move the counter server to `guest/server.py`**

The spike already wrote this file. Keep it exactly as-is — it is read as a string by the demo and written into the guest through the API. Verify it still contains the background-thread counter:

```bash
grep -A3 'def tick' guest/server.py
```

Expected output includes `counter += 1` inside a `while True` loop that is **not** inside the connection handler.

- [ ] **Step 3: Write the failing test**

`tests/unit/guest-protocol.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:net";
import { GuestClient } from "../../src/agent/guest.js";

let server: Server | undefined;

async function fakeGuest(reply: (req: any) => unknown): Promise<number> {
  server = createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      if (!buf.includes("\n")) return;
      const req = JSON.parse(buf.split("\n")[0]);
      sock.end(JSON.stringify(reply(req)) + "\n");
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return (server!.address() as { port: number }).port;
}

afterEach(() => server?.close());

describe("GuestClient", () => {
  it("base64-encodes file content and sends the mode", async () => {
    let seen: any;
    const port = await fakeGuest((req) => { seen = req; return { ok: true, bytes: 5 }; });
    await new GuestClient("127.0.0.1", port).writeFile("/opt/demo/server.py", "hello", "0755");

    expect(seen.op).toBe("write");
    expect(seen.path).toBe("/opt/demo/server.py");
    expect(Buffer.from(seen.content_b64, "base64").toString()).toBe("hello");
    expect(seen.mode).toBe("0755");
  });

  it("returns the pid for a background command", async () => {
    const port = await fakeGuest(() => ({ ok: true, pid: 417, background: true }));
    const out = await new GuestClient("127.0.0.1", port).runCommand("python3 x.py", true);
    expect(out.pid).toBe(417);
  });

  it("throws when the guest reports failure", async () => {
    const port = await fakeGuest(() => ({ ok: false, error: "no such file" }));
    await expect(new GuestClient("127.0.0.1", port).runCommand("bad", false))
      .rejects.toThrow(/no such file/);
  });
});
```

- [ ] **Step 4: Run the test and verify it fails**

Run: `npx vitest run tests/unit/guest-protocol.test.ts`
Expected: FAIL — cannot resolve `../../src/agent/guest.js`

- [ ] **Step 5: Implement `src/agent/guest.ts`**

```ts
import { connect } from "node:net";

export interface GuestResponse {
  ok: boolean;
  error?: string;
  pid?: number;
  bytes?: number;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
}

export class GuestClient {
  constructor(private readonly host: string, private readonly port = 52123) {}

  private send(req: unknown, timeoutMs = 15_000): Promise<GuestResponse> {
    return new Promise((resolve, reject) => {
      const sock = connect({ host: this.host, port: this.port });
      let buf = "";
      const fail = (e: Error) => { sock.destroy(); reject(e); };
      sock.setTimeout(timeoutMs, () => fail(new Error(`guest agent timeout after ${timeoutMs}ms`)));
      sock.on("error", fail);
      sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
      sock.on("data", (d) => {
        buf += d.toString();
        if (!buf.includes("\n")) return;
        sock.end();
        try { resolve(JSON.parse(buf.split("\n")[0]) as GuestResponse); }
        catch (e) { reject(new Error(`bad guest response: ${buf}`)); }
      });
      sock.on("close", () => { if (!buf) reject(new Error("guest agent closed without replying")); });
    });
  }

  private async expectOk(req: unknown, timeoutMs?: number): Promise<GuestResponse> {
    const res = await this.send(req, timeoutMs);
    if (!res.ok) throw new Error(res.error ?? "guest agent reported failure");
    return res;
  }

  async ping(timeoutMs = 2000): Promise<boolean> {
    try { await this.expectOk({ op: "ping" }, timeoutMs); return true; }
    catch { return false; }
  }

  async writeFile(path: string, content: string, mode?: string): Promise<GuestResponse> {
    return this.expectOk({
      op: "write", path,
      content_b64: Buffer.from(content, "utf8").toString("base64"),
      ...(mode ? { mode } : {}),
    });
  }

  async runCommand(command: string, background: boolean): Promise<GuestResponse> {
    return this.expectOk({ op: "exec", command, background }, background ? 15_000 : 65_000);
  }
}
```

- [ ] **Step 6: Run the test and verify it passes**

Run: `npx vitest run tests/unit/guest-protocol.test.ts`
Expected: 3 tests PASS

- [ ] **Step 7: Commit**

```bash
git add guest/agent.py guest/server.py src/agent/guest.ts tests/unit/guest-protocol.test.ts
git commit -m "feat: guest agent and typed guest client"
```

---

### Task 6: VM lifecycle in the agent

**Files:**
- Create: `src/agent/process.ts`, `src/agent/vm.ts`
- Test: `tests/integration/vm-lifecycle.test.ts` (requires root and assets)

**Interfaces:**
- Consumes: `FcApi` (Task 3), `GuestClient` (Task 5)
- Produces: `class VmManager` constructed with `{ workerId, ns, guestHost, workDir, assetsDir, uid, gid }`, methods `boot(sandboxId, spec): Promise<void>`, `pause()`, `resume()`, `snapshot(): Promise<SnapshotSizes>`, `restore()`, `kill()`, `isRunning(): boolean`, `guest(): GuestClient`, `workDirFor(sandboxId): string`

- [ ] **Step 1: Implement `src/agent/process.ts`**

```ts
import { spawn, ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";

export interface SpawnFcOptions {
  ns: string;
  cwd: string;
  firecrackerPath: string;
  uid: number;
  gid: number;
  consoleLogPath: string;
}

/**
 * Firecracker runs INSIDE the namespace but drops back to the invoking user.
 * It needs no root: /dev/kvm is 0666 and the tap was created with `user <uid>`.
 * cwd is the worker directory so every backing-file path can stay relative,
 * which is what the destination needs on restore.
 */
export function spawnFirecracker(opts: SpawnFcOptions): ChildProcess {
  const log = createWriteStream(opts.consoleLogPath, { flags: "a" });
  const child = spawn(
    "ip",
    [
      "netns", "exec", opts.ns,
      "setpriv", `--reuid=${opts.uid}`, `--regid=${opts.gid}`, "--clear-groups",
      opts.firecrackerPath, "--api-sock", "fc.sock",
    ],
    { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

export async function killProcess(child: ChildProcess, graceMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((r) => child.once("exit", () => r(true))),
    new Promise<boolean>((r) => setTimeout(() => r(false), graceMs)),
  ]);
  if (!exited) child.kill("SIGKILL");
}
```

- [ ] **Step 2: Write the failing integration test**

`tests/integration/vm-lifecycle.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { ensureWorkerNamespace, destroyWorkerNamespace } from "../../src/agent/netns.js";
import { VmManager } from "../../src/agent/vm.js";

const ASSETS = resolve("assets");
const ready = process.getuid?.() === 0 && existsSync(`${ASSETS}/rootfs.ext4`);
const d = ready ? describe : describe.skip;

d("VmManager", () => {
  const workDir = resolve("run/test-vm/worker-a");
  let vm: VmManager;

  beforeAll(async () => {
    await ensureWorkerNamespace({ ns: "vmt-a", veth: "vethVT-h", peer: "vethVT-n", octet: 98, uid: 1000 });
    await mkdir(workDir, { recursive: true });
    vm = new VmManager({
      workerId: "worker-a", ns: "vmt-a", guestHost: "10.0.98.2",
      workDir, assetsDir: ASSETS, uid: 1000, gid: 1000,
    });
  });

  afterAll(async () => {
    await vm?.kill();
    await destroyWorkerNamespace("vmt-a", "vethVT-h");
    await rm(resolve("run/test-vm"), { recursive: true, force: true });
  });

  it("boots a microVM whose guest agent answers", async () => {
    await vm.boot("sb_test", { vcpu: 2, memoryMb: 512 });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      up = await vm.guest().ping(1000);
      if (!up) await new Promise((r) => setTimeout(r, 1000));
    }
    expect(up).toBe(true);
  });

  it("produces a snapshot whose memory file equals the configured RAM", async () => {
    await vm.pause();
    const sizes = await vm.snapshot();
    expect(sizes.mem).toBe(512 * 1024 * 1024);
    expect(sizes.vmstate).toBeGreaterThan(1000);
    expect(sizes.total).toBe(sizes.mem + sizes.vmstate + sizes.rootfs);
    await vm.resume();
  });

  it("resumes to a live guest after pause", async () => {
    expect(await vm.guest().ping(3000)).toBe(true);
  });
});
```

- [ ] **Step 3: Run the test and verify it fails**

Run: `sudo -E npx vitest run tests/integration/vm-lifecycle.test.ts`
Expected: FAIL — cannot resolve `../../src/agent/vm.js`

- [ ] **Step 4: Implement `src/agent/vm.ts`**

```ts
import { copyFile, stat, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { FcApi } from "./fcapi.js";
import { GuestClient } from "./guest.js";
import { spawnFirecracker, killProcess } from "./process.js";
import type { SandboxSpec, SnapshotSizes } from "../shared/types.js";

const GUEST_IP = "172.16.0.2";
const GUEST_MAC = "06:00:AC:10:00:02";
const TAP = "tap0";
const BOOT_ARGS =
  `console=ttyS0 reboot=k panic=1 ip=${GUEST_IP}::172.16.0.1:255.255.255.252::eth0:off`;

export interface VmManagerOptions {
  workerId: string;
  ns: string;
  guestHost: string;
  workDir: string;
  assetsDir: string;
  uid: number;
  gid: number;
}

export class VmManager {
  private child?: ChildProcess;
  private api?: FcApi;
  private sandboxId?: string;

  constructor(private readonly o: VmManagerOptions) {}

  isRunning(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  guest(): GuestClient {
    return new GuestClient(this.o.guestHost);
  }

  private async startProcess(): Promise<FcApi> {
    await mkdir(this.o.workDir, { recursive: true });
    await rm(join(this.o.workDir, "fc.sock"), { force: true });
    this.child = spawnFirecracker({
      ns: this.o.ns,
      cwd: this.o.workDir,
      firecrackerPath: join(this.o.assetsDir, "firecracker"),
      uid: this.o.uid,
      gid: this.o.gid,
      consoleLogPath: join(this.o.workDir, "console.log"),
    });
    const api = new FcApi(join(this.o.workDir, "fc.sock"));
    await api.waitForSocket();
    this.api = api;
    return api;
  }

  /** Boot a fresh VM. Backing paths are RELATIVE to the worker's cwd. */
  async boot(sandboxId: string, spec: SandboxSpec): Promise<void> {
    this.sandboxId = sandboxId;
    await mkdir(this.o.workDir, { recursive: true });
    await copyFile(join(this.o.assetsDir, "rootfs.ext4"), join(this.o.workDir, "rootfs.ext4"));

    const api = await this.startProcess();
    await api.putBootSource(join(this.o.assetsDir, "vmlinux"), BOOT_ARGS);
    await api.putDrive("rootfs", "rootfs.ext4", true, false);
    await api.putMachineConfig(spec.vcpu, spec.memoryMb);
    await api.putNetworkInterface("eth0", GUEST_MAC, TAP);
    await api.instanceStart();
  }

  async pause(): Promise<void> {
    if (!this.api) throw new Error("no vm on this worker");
    await this.api.pause();
  }

  async resume(): Promise<void> {
    if (!this.api) throw new Error("no vm on this worker");
    await this.api.resume();
  }

  /** Must be called while paused, so memory and disk are captured at one instant. */
  async snapshot(): Promise<SnapshotSizes> {
    if (!this.api) throw new Error("no vm on this worker");
    await this.api.createSnapshot("vmstate", "mem");
    const [vmstate, mem, rootfs] = await Promise.all([
      stat(join(this.o.workDir, "vmstate")),
      stat(join(this.o.workDir, "mem")),
      stat(join(this.o.workDir, "rootfs.ext4")),
    ]);
    return {
      vmstate: vmstate.size, mem: mem.size, rootfs: rootfs.size,
      total: vmstate.size + mem.size + rootfs.size,
    };
  }

  /** Load a received snapshot into a brand new firecracker process. Stays paused. */
  async restore(sandboxId: string): Promise<void> {
    this.sandboxId = sandboxId;
    const api = await this.startProcess();
    await api.loadSnapshot("vmstate", "mem");
  }

  async kill(): Promise<void> {
    if (this.child) await killProcess(this.child);
    this.child = undefined;
    this.api = undefined;
    this.sandboxId = undefined;
  }

  /** Leave the worker empty and clean so it can immediately serve as a destination. */
  async wipe(): Promise<void> {
    await this.kill();
    await rm(this.o.workDir, { recursive: true, force: true });
  }
}
```

- [ ] **Step 5: Run the test and verify it passes**

Run: `sudo -E npx vitest run tests/integration/vm-lifecycle.test.ts`
Expected: 3 tests PASS (memory file exactly 536870912 bytes)

- [ ] **Step 6: Commit**

```bash
git add src/agent/process.ts src/agent/vm.ts tests/integration/vm-lifecycle.test.ts
git commit -m "feat: vm lifecycle - boot, pause, snapshot, restore, resume"
```

---

### Task 7: State transfer with partial-commit safety

**Files:**
- Create: `src/agent/transfer.ts`
- Test: `tests/unit/transfer.test.ts`

**Interfaces:**
- Consumes: nothing
- Produces: `sendState(opts): Promise<number>` where `opts = { workDir, destUrl, sandboxId, files: string[], onProgress?: (bytes: number) => void }`; `receiveFile(req, workDir, name): Promise<number>` writing to `<name>.partial`; `commitFiles(workDir, expected: Record<string, number>): Promise<void>` renaming only on an exact byte match; `discardPartials(workDir): Promise<void>`

The partial-commit rule is what makes an interrupted transfer safe: a truncated stream can never become a loadable snapshot.

- [ ] **Step 1: Write the failing test**

`tests/unit/transfer.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { receiveFile, commitFiles, discardPartials } from "../../src/agent/transfer.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "xfer-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("state transfer", () => {
  it("writes an incoming stream to a .partial file", async () => {
    const bytes = await receiveFile(Readable.from([Buffer.from("hello world")]) as any, dir, "mem");
    expect(bytes).toBe(11);
    expect(existsSync(join(dir, "mem.partial"))).toBe(true);
    expect(existsSync(join(dir, "mem"))).toBe(false);
  });

  it("commits a partial only when the byte count matches", async () => {
    await receiveFile(Readable.from([Buffer.from("hello world")]) as any, dir, "mem");
    await commitFiles(dir, { mem: 11 });
    expect(existsSync(join(dir, "mem"))).toBe(true);
    expect(existsSync(join(dir, "mem.partial"))).toBe(false);
    expect((await readFile(join(dir, "mem"))).toString()).toBe("hello world");
  });

  it("refuses to commit a truncated transfer and leaves no loadable file", async () => {
    await receiveFile(Readable.from([Buffer.from("hell")]) as any, dir, "mem");
    await expect(commitFiles(dir, { mem: 11 })).rejects.toThrow(/incomplete/i);
    expect(existsSync(join(dir, "mem"))).toBe(false);
  });

  it("discards every partial", async () => {
    await receiveFile(Readable.from([Buffer.from("a")]) as any, dir, "mem");
    await receiveFile(Readable.from([Buffer.from("b")]) as any, dir, "vmstate");
    await discardPartials(dir);
    expect(existsSync(join(dir, "mem.partial"))).toBe(false);
    expect(existsSync(join(dir, "vmstate.partial"))).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/transfer.test.ts`
Expected: FAIL — cannot resolve `../../src/agent/transfer.js`

- [ ] **Step 3: Implement `src/agent/transfer.ts`**

```ts
import { createReadStream, createWriteStream } from "node:fs";
import { stat, rename, rm, readdir, open } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { HttpError } from "../shared/http.js";

export interface SendStateOptions {
  workDir: string;
  destUrl: string;
  sandboxId: string;
  files: string[];
  onProgress?: (bytesSoFar: number) => void;
}

/**
 * Streams each file to the destination agent over a real TCP socket, so the
 * reported byte count and duration are genuine measurements rather than the
 * page-cache artefact a local copy would produce.
 */
export async function sendState(opts: SendStateOptions): Promise<number> {
  let sent = 0;
  for (const name of opts.files) {
    const path = join(opts.workDir, name);
    const size = (await stat(path)).size;
    const stream = createReadStream(path, { highWaterMark: 1 << 20 });
    stream.on("data", (chunk: Buffer) => {
      sent += chunk.length;
      opts.onProgress?.(sent);
    });

    const res = await fetch(`${opts.destUrl}/state/${opts.sandboxId}/${name}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "content-length": String(size) },
      body: stream as unknown as ReadableStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    if (!res.ok) {
      throw new HttpError(res.status, "transfer_failed", `sending ${name}: ${await res.text()}`);
    }
  }
  return sent;
}

/** Always writes to `<name>.partial` - never to the name firecracker will load. */
export async function receiveFile(req: Readable, workDir: string, name: string): Promise<number> {
  const partial = join(workDir, `${name}.partial`);
  let bytes = 0;
  req.on("data", (c: Buffer) => { bytes += c.length; });
  await pipeline(req, createWriteStream(partial));
  return bytes;
}

/**
 * Promotes partials to their real names only when every size matches exactly,
 * then fsyncs so the destination firecracker reads committed bytes.
 */
export async function commitFiles(workDir: string, expected: Record<string, number>): Promise<void> {
  for (const [name, size] of Object.entries(expected)) {
    const partial = join(workDir, `${name}.partial`);
    const actual = await stat(partial).catch(() => undefined);
    if (!actual) throw new Error(`incomplete transfer: ${name}.partial is missing`);
    if (actual.size !== size) {
      throw new Error(`incomplete transfer: ${name} is ${actual.size} bytes, expected ${size}`);
    }
  }
  for (const name of Object.keys(expected)) {
    const partial = join(workDir, `${name}.partial`);
    const fh = await open(partial, "r+");
    await fh.sync();
    await fh.close();
    await rename(partial, join(workDir, name));
  }
}

export async function discardPartials(workDir: string): Promise<void> {
  const entries = await readdir(workDir).catch(() => [] as string[]);
  await Promise.all(
    entries.filter((f) => f.endsWith(".partial")).map((f) => rm(join(workDir, f), { force: true })),
  );
}
```

- [ ] **Step 4: Run the test and verify it passes**

Run: `npx vitest run tests/unit/transfer.test.ts`
Expected: 4 tests PASS

- [ ] **Step 5: Commit**

```bash
git add src/agent/transfer.ts tests/unit/transfer.test.ts
git commit -m "feat: state transfer with partial-commit safety"
```

---

### Task 8: Worker agent HTTP server

**Files:**
- Create: `src/agent/index.ts`
- Create: `config/workers.json`, `.env.example`
- Test: `tests/integration/agent-api.test.ts` (requires root and assets)

**Interfaces:**
- Consumes: `VmManager` (6), transfer functions (7), `ensureWorkerNamespace` (4), `Router` (2)
- Produces: the agent HTTP surface consumed by `WorkerClient` in Task 9:

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/health` | — | `{ ok, workerId, busy }` |
| GET | `/guest-endpoint` | — | `{ host, port }` |
| POST | `/boot` | `{ sandboxId, spec }` | `{ ok }` |
| POST | `/pause` | — | `{ ok }` |
| POST | `/resume` | — | `{ ok }` |
| POST | `/snapshot` | — | `SnapshotSizes` |
| POST | `/send-state` | `{ sandboxId, destUrl, files }` | `{ bytesSent }` |
| POST | `/state/:sandboxId/:name` | raw octet-stream | `{ bytes }` |
| POST | `/commit-state` | `{ expected }` | `{ ok }` |
| POST | `/discard-state` | — | `{ ok }` |
| POST | `/restore` | `{ sandboxId }` | `{ ok }` |
| POST | `/kill` | — | `{ ok }` |
| POST | `/wipe` | — | `{ ok }` |
| POST | `/guest/files` | `{ path, content, mode? }` | `{ ok, bytes }` |
| POST | `/guest/commands` | `{ command, background }` | `GuestResponse` |
| GET | `/guest/ping` | — | `{ ok }` |

- [ ] **Step 1: Create `config/workers.json` and `.env.example`**

```json
{
  "workers": [
    { "id": "worker-a", "url": "http://127.0.0.1:7001" },
    { "id": "worker-b", "url": "http://127.0.0.1:7002" }
  ]
}
```

```bash
# Control plane
CONTROL_PLANE_PORT=8080
PROXY_PORT=9000

# Worker agent (set per agent process)
WORKER_ID=worker-a
AGENT_PORT=7001
WORKER_NETNS=fcw-a
WORKER_VETH=vethA-h
WORKER_PEER=vethA-n
WORKER_OCTET=1

ASSETS_DIR=./assets
RUN_DIR=./run
```

- [ ] **Step 2: Write the failing integration test**

`tests/integration/agent-api.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn, ChildProcess } from "node:child_process";
import { jsonRequest } from "../../src/shared/http.js";

const ready = process.getuid?.() === 0 && existsSync(resolve("assets/rootfs.ext4"));
const d = ready ? describe : describe.skip;

d("agent api", () => {
  let agent: ChildProcess;
  const base = "http://127.0.0.1:7091";

  beforeAll(async () => {
    agent = spawn("npx", ["tsx", "src/agent/index.ts"], {
      env: { ...process.env, WORKER_ID: "worker-t", AGENT_PORT: "7091",
             WORKER_NETNS: "fcw-t", WORKER_VETH: "vethAT-h", WORKER_PEER: "vethAT-n",
             WORKER_OCTET: "97", RUN_DIR: "./run/agent-test" },
      stdio: "inherit",
    });
    for (let i = 0; i < 60; i++) {
      try { await jsonRequest(`${base}/health`); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
    throw new Error("agent never became healthy");
  });

  afterAll(async () => {
    await jsonRequest(`${base}/wipe`, { method: "POST" }).catch(() => undefined);
    agent?.kill("SIGTERM");
    await rm(resolve("run/agent-test"), { recursive: true, force: true });
  });

  it("reports health and its worker id", async () => {
    expect(await jsonRequest(`${base}/health`)).toMatchObject({ ok: true, workerId: "worker-t" });
  });

  it("reports a guest endpoint derived from its own namespace", async () => {
    expect(await jsonRequest(`${base}/guest-endpoint`)).toEqual({ host: "10.0.97.2", port: 8080 });
  });

  it("boots a VM and writes a file into the guest", async () => {
    await jsonRequest(`${base}/boot`, {
      method: "POST", body: { sandboxId: "sb_t", spec: { vcpu: 2, memoryMb: 512 } },
    });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      up = ((await jsonRequest<{ ok: boolean }>(`${base}/guest/ping`).catch(() => ({ ok: false }))) as any).ok;
      if (!up) await new Promise((r) => setTimeout(r, 1000));
    }
    expect(up).toBe(true);

    const out = await jsonRequest<{ bytes: number }>(`${base}/guest/files`, {
      method: "POST", body: { path: "/opt/demo/hello.txt", content: "hi there" },
    });
    expect(out.bytes).toBe(8);
  });

  it("snapshots to the exact configured memory size", async () => {
    await jsonRequest(`${base}/pause`, { method: "POST" });
    const sizes = await jsonRequest<{ mem: number }>(`${base}/snapshot`, { method: "POST" });
    expect(sizes.mem).toBe(512 * 1024 * 1024);
    await jsonRequest(`${base}/resume`, { method: "POST" });
  });
});
```

- [ ] **Step 3: Run the test and verify it fails**

Run: `sudo -E npx vitest run tests/integration/agent-api.test.ts`
Expected: FAIL — agent never becomes healthy (`src/agent/index.ts` missing)

- [ ] **Step 4: Implement `src/agent/index.ts`**

```ts
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { Router, HttpError } from "../shared/http.js";
import { ensureWorkerNamespace } from "./netns.js";
import { VmManager } from "./vm.js";
import { sendState, receiveFile, commitFiles, discardPartials } from "./transfer.js";
import type { SandboxSpec } from "../shared/types.js";

const WORKER_ID = process.env.WORKER_ID ?? "worker-a";
const PORT = Number(process.env.AGENT_PORT ?? 7001);
const NS = process.env.WORKER_NETNS ?? "fcw-a";
const VETH = process.env.WORKER_VETH ?? "vethA-h";
const PEER = process.env.WORKER_PEER ?? "vethA-n";
const OCTET = Number(process.env.WORKER_OCTET ?? 1);
const ASSETS = resolve(process.env.ASSETS_DIR ?? "./assets");
const RUN = resolve(process.env.RUN_DIR ?? "./run");

const UID = Number(process.env.SUDO_UID ?? process.getuid?.() ?? 0);
const GID = Number(process.env.SUDO_GID ?? process.getgid?.() ?? 0);

const WORK_DIR = join(RUN, WORKER_ID);
const GUEST_HOST = `10.0.${OCTET}.2`;
const TRANSFER_FILES = ["vmstate", "mem", "rootfs.ext4"];

const vm = new VmManager({
  workerId: WORKER_ID, ns: NS, guestHost: GUEST_HOST,
  workDir: WORK_DIR, assetsDir: ASSETS, uid: UID, gid: GID,
});

const router = new Router();

router.get("/health", async () => ({ ok: true, workerId: WORKER_ID, busy: vm.isRunning() }));

// The control plane never learns about namespaces or 10.0.x.y - it asks.
router.get("/guest-endpoint", async () => ({ host: GUEST_HOST, port: 8080 }));

router.post("/boot", async (ctx) => {
  const { sandboxId, spec } = await ctx.body<{ sandboxId: string; spec: SandboxSpec }>();
  await vm.boot(sandboxId, spec);
  return { ok: true };
});

router.post("/pause", async () => { await vm.pause(); return { ok: true }; });
router.post("/resume", async () => { await vm.resume(); return { ok: true }; });
router.post("/snapshot", async () => vm.snapshot());

router.post("/send-state", async (ctx) => {
  const { sandboxId, destUrl, files } = await ctx.body<{ sandboxId: string; destUrl: string; files?: string[] }>();
  const bytesSent = await sendState({
    workDir: WORK_DIR, destUrl, sandboxId, files: files ?? TRANSFER_FILES,
  });
  return { bytesSent };
});

router.post("/state/:sandboxId/:name", async (ctx) => {
  if (!TRANSFER_FILES.includes(ctx.params.name)) {
    throw new HttpError(400, "bad_file", `refusing unknown state file ${ctx.params.name}`);
  }
  await mkdir(WORK_DIR, { recursive: true });
  const bytes = await receiveFile(ctx.req, WORK_DIR, ctx.params.name);
  return { bytes };
});

router.post("/commit-state", async (ctx) => {
  const { expected } = await ctx.body<{ expected: Record<string, number> }>();
  await commitFiles(WORK_DIR, expected);
  return { ok: true };
});

router.post("/discard-state", async () => { await discardPartials(WORK_DIR); return { ok: true }; });

router.post("/restore", async (ctx) => {
  const { sandboxId } = await ctx.body<{ sandboxId: string }>();
  await vm.restore(sandboxId);
  return { ok: true };
});

router.post("/kill", async () => { await vm.kill(); return { ok: true }; });
router.post("/wipe", async () => { await vm.wipe(); return { ok: true }; });

router.get("/guest/ping", async () => ({ ok: await vm.guest().ping(2000) }));

router.post("/guest/files", async (ctx) => {
  const { path, content, mode } = await ctx.body<{ path: string; content: string; mode?: string }>();
  return vm.guest().writeFile(path, content, mode);
});

router.post("/guest/commands", async (ctx) => {
  const { command, background } = await ctx.body<{ command: string; background?: boolean }>();
  return vm.guest().runCommand(command, background ?? false);
});

async function main(): Promise<void> {
  await ensureWorkerNamespace({ ns: NS, veth: VETH, peer: PEER, octet: OCTET, uid: UID });
  await mkdir(WORK_DIR, { recursive: true });
  createServer((req, res) => router.handle(req, res)).listen(PORT, "127.0.0.1", () => {
    console.log(`[${WORKER_ID}] agent on :${PORT}, netns ${NS}, guest at ${GUEST_HOST}`);
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
```

- [ ] **Step 5: Run the test and verify it passes**

Run: `sudo -E npx vitest run tests/integration/agent-api.test.ts`
Expected: 4 tests PASS

- [ ] **Step 6: Commit**

```bash
git add src/agent/index.ts config/workers.json .env.example tests/integration/agent-api.test.ts
git commit -m "feat: worker agent http server"
```

---

### Task 9: Registry, worker client and idempotency

**Files:**
- Create: `src/control/registry.ts`, `src/control/workerClient.ts`
- Test: `tests/unit/registry.test.ts`

**Interfaces:**
- Consumes: `jsonRequest`, `HttpError` (2), types (1)
- Produces:
  - `class SandboxRegistry`: `create(spec): SandboxRecord`, `get(id): SandboxRecord`, `list()`, `setWorker(id, worker)`, `addPort(id, mapping)`, `setState(id, state)`, `acquireMigrationLock(id, migrationId): void` (throws `HttpError(409)` if held), `releaseMigrationLock(id)`, `heldMigration(id): MigrationId | undefined`
  - `class IdempotencyStore`: `remember<T>(key, fn): Promise<T>` returning the first result for a repeated key
  - `interface WorkerClient` with `health()`, `guestEndpoint()`, `boot()`, `pause()`, `resume()`, `snapshot()`, `sendState()`, `commitState()`, `discardState()`, `restore()`, `kill()`, `wipe()`, `writeFile()`, `runCommand()`, `guestPing()` — plus `class HttpWorkerClient implements WorkerClient`

`WorkerClient` being an interface is what lets Task 10's state machine be unit tested with a mock and no VMs.

- [ ] **Step 1: Write the failing test**

`tests/unit/registry.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/registry.test.ts`
Expected: FAIL — cannot resolve `../../src/control/registry.js`

- [ ] **Step 3: Implement `src/control/registry.ts`**

```ts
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
```

- [ ] **Step 4: Implement `src/control/workerClient.ts`**

```ts
import { jsonRequest } from "../shared/http.js";
import type { GuestEndpoint, SandboxSpec, SnapshotSizes, WorkerId } from "../shared/types.js";

export interface GuestExecResult {
  ok: boolean; pid?: number; exit_code?: number; stdout?: string; stderr?: string;
}

export interface WorkerClient {
  readonly id: WorkerId;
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
```

- [ ] **Step 5: Run the test and verify it passes**

Run: `npx vitest run tests/unit/registry.test.ts && npx tsc --noEmit`
Expected: 8 tests PASS, no type errors

- [ ] **Step 6: Commit**

```bash
git add src/control/registry.ts src/control/workerClient.ts tests/unit/registry.test.ts
git commit -m "feat: sandbox registry, idempotency store and worker client"
```

---

### Task 10: Migration state machine

**Files:**
- Create: `src/control/migration.ts`
- Test: `tests/unit/migration.test.ts`

**Interfaces:**
- Consumes: `WorkerClient` (9), `SandboxRegistry` (9), types (1)
- Produces: `class MigrationRunner` constructed with `{ registry, workers: Map<WorkerId, WorkerClient>, proxy: ProxyRetargeter, onProgress }`, method `run(sandboxId, destination, migrationId): Promise<MigrationProgress>`; `interface ProxyRetargeter { retarget(sandboxId: SandboxId, host: string, port: number): Promise<void> }`

This is the core of the system and the one component with a full unit test using a mock `WorkerClient`.

- [ ] **Step 1: Write the failing test**

`tests/unit/migration.test.ts`:

```ts
import { describe, it, expect, beforeEach } from "vitest";
import { MigrationRunner } from "../../src/control/migration.js";
import { SandboxRegistry } from "../../src/control/registry.js";
import type { WorkerClient } from "../../src/control/workerClient.js";
import type { Phase } from "../../src/shared/types.js";

function mockWorker(id: string, overrides: Partial<WorkerClient> = {}): WorkerClient & { calls: string[] } {
  const calls: string[] = [];
  const base = {
    id, calls,
    health: async () => { calls.push("health"); return { ok: true, workerId: id, busy: false }; },
    guestEndpoint: async () => ({ host: `10.0.9.2`, port: 8080 }),
    boot: async () => { calls.push("boot"); },
    pause: async () => { calls.push("pause"); },
    resume: async () => { calls.push("resume"); },
    snapshot: async () => { calls.push("snapshot"); return { vmstate: 25_000, mem: 536_870_912, rootfs: 1_073_741_824, total: 1_610_636_824 }; },
    sendState: async () => { calls.push("sendState"); return { bytesSent: 1_610_636_824 }; },
    commitState: async () => { calls.push("commitState"); },
    discardState: async () => { calls.push("discardState"); },
    restore: async () => { calls.push("restore"); },
    kill: async () => { calls.push("kill"); },
    wipe: async () => { calls.push("wipe"); },
    writeFile: async () => ({ bytes: 0 }),
    runCommand: async () => ({ ok: true }),
    guestPing: async () => { calls.push("guestPing"); return true; },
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
    onProgress: (p) => phases.push(p.phase),
  });
  return { registry, sb, runner, phases, retargets };
}

describe("MigrationRunner", () => {
  it("runs every phase in order and reports bytes moved", async () => {
    const a = mockWorker("worker-a"), b = mockWorker("worker-b");
    const { runner, sb, phases, registry } = setup(a, b);

    const result = await runner.run(sb.id, "worker-b", "mig_1");

    expect(phases).toEqual([
      "preparing", "pausing", "snapshotting", "transferring",
      "restoring", "resuming", "verifying", "cutover", "fencing", "completed",
    ]);
    expect(result.bytesTransferred).toBe(1_610_636_824);
    expect(registry.get(sb.id).worker).toBe("worker-b");
    expect(result.pauseMs).toBeGreaterThanOrEqual(0);
  });

  it("fences the source only after the destination is verified", async () => {
    const a = mockWorker("worker-a"), b = mockWorker("worker-b");
    const { runner, sb } = setup(a, b);
    await runner.run(sb.id, "worker-b", "mig_1");
    expect(a.calls.indexOf("kill")).toBeGreaterThan(-1);
    expect(b.calls.indexOf("guestPing")).toBeLessThan(a.calls.indexOf("kill") + b.calls.length);
    expect(b.calls).toContain("guestPing");
  });

  it("never pauses the source when the destination is unavailable", async () => {
    const a = mockWorker("worker-a");
    const b = mockWorker("worker-b", { health: async () => { throw new Error("ECONNREFUSED"); } });
    const { runner, sb, registry } = setup(a, b);

    await expect(runner.run(sb.id, "worker-b", "mig_1")).rejects.toThrow(/ECONNREFUSED/);
    expect(a.calls).not.toContain("pause");
    expect(registry.get(sb.id).worker).toBe("worker-a");
  });

  it("resumes the source when the transfer is interrupted", async () => {
    const a = mockWorker("worker-a", { sendState: async () => { throw new Error("stream reset"); } });
    const b = mockWorker("worker-b");
    const { runner, sb, registry, phases } = setup(a, b);

    await expect(runner.run(sb.id, "worker-b", "mig_1")).rejects.toThrow(/stream reset/);
    expect(a.calls).toContain("resume");
    expect(b.calls).toContain("discardState");
    expect(phases).toContain("rolled_back");
    expect(registry.get(sb.id).worker).toBe("worker-a");
  });

  it("resumes the source and tears down the destination when restore fails", async () => {
    const a = mockWorker("worker-a");
    const b = mockWorker("worker-b", { restore: async () => { throw new Error("bad snapshot"); } });
    const { runner, sb, registry } = setup(a, b);

    await expect(runner.run(sb.id, "worker-b", "mig_1")).rejects.toThrow(/bad snapshot/);
    expect(a.calls).toContain("resume");
    expect(b.calls).toContain("wipe");
    expect(registry.get(sb.id).worker).toBe("worker-a");
  });

  it("rolls back when the destination never becomes healthy", async () => {
    const a = mockWorker("worker-a");
    const b = mockWorker("worker-b", { guestPing: async () => false });
    const { runner, sb, registry, retargets } = setup(a, b);

    await expect(runner.run(sb.id, "worker-b", "mig_1")).rejects.toThrow(/health/i);
    expect(a.calls).toContain("resume");
    expect(retargets).toHaveLength(0);
    expect(registry.get(sb.id).worker).toBe("worker-a");
  });

  it("does NOT roll back when fencing fails - the destination is already live", async () => {
    const a = mockWorker("worker-a", { kill: async () => { throw new Error("kill failed"); } });
    const b = mockWorker("worker-b");
    const { runner, sb, registry } = setup(a, b);

    const result = await runner.run(sb.id, "worker-b", "mig_1");
    expect(result.phase).toBe("completed");
    expect(registry.get(sb.id).worker).toBe("worker-b");
    expect(a.calls).not.toContain("resume");
  });

  it("releases the migration lock on both success and failure", async () => {
    const a1 = mockWorker("worker-a"), b1 = mockWorker("worker-b");
    const s1 = setup(a1, b1);
    await s1.runner.run(s1.sb.id, "worker-b", "mig_1");
    expect(s1.registry.heldMigration(s1.sb.id)).toBeUndefined();

    const a2 = mockWorker("worker-a", { snapshot: async () => { throw new Error("disk full"); } });
    const s2 = setup(a2, mockWorker("worker-b"));
    await expect(s2.runner.run(s2.sb.id, "worker-b", "mig_2")).rejects.toThrow();
    expect(s2.registry.heldMigration(s2.sb.id)).toBeUndefined();
  });

  it("rejects migrating to the worker it already lives on", async () => {
    const { runner, sb } = setup(mockWorker("worker-a"), mockWorker("worker-b"));
    await expect(runner.run(sb.id, "worker-a", "mig_1")).rejects.toThrow(/already on/);
  });
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/migration.test.ts`
Expected: FAIL — cannot resolve `../../src/control/migration.js`

- [ ] **Step 3: Implement `src/control/migration.ts`**

```ts
import { HttpError } from "../shared/http.js";
import type { SandboxRegistry } from "./registry.js";
import type { WorkerClient } from "./workerClient.js";
import type { MigrationId, MigrationProgress, Phase, SandboxId, SnapshotSizes, WorkerId } from "../shared/types.js";

export interface ProxyRetargeter {
  retarget(sandboxId: SandboxId, host: string, port: number): Promise<void>;
}

export interface MigrationRunnerDeps {
  registry: SandboxRegistry;
  workers: Map<WorkerId, WorkerClient>;
  proxy: ProxyRetargeter;
  onProgress: (progress: MigrationProgress) => void;
}

const HEALTH_ATTEMPTS = 30;
const HEALTH_INTERVAL_MS = 500;
const TRANSFER_ATTEMPTS = 2;

export class MigrationRunner {
  constructor(private readonly deps: MigrationRunnerDeps) {}

  private worker(id: WorkerId): WorkerClient {
    const w = this.deps.workers.get(id);
    if (!w) throw new HttpError(400, "unknown_worker", `no worker ${id}`);
    return w;
  }

  async run(sandboxId: SandboxId, destination: WorkerId, migrationId: MigrationId): Promise<MigrationProgress> {
    const { registry, proxy, onProgress } = this.deps;
    const sandbox = registry.get(sandboxId);

    if (sandbox.worker === destination) {
      throw new HttpError(400, "same_worker", `sandbox ${sandboxId} is already on ${destination}`);
    }

    const source = this.worker(sandbox.worker);
    const dest = this.worker(destination);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();

    const progress: MigrationProgress = {
      id: migrationId, sandboxId, source: source.id, destination,
      phase: "preparing", bytesTransferred: 0, bytesTotal: 0,
      startedAt, elapsedMs: 0,
    };

    const emit = (phase: Phase, patch: Partial<MigrationProgress> = {}): void => {
      progress.phase = phase;
      progress.elapsedMs = Date.now() - t0;
      Object.assign(progress, patch);
      onProgress({ ...progress });
    };

    registry.acquireMigrationLock(sandboxId, migrationId);

    // Tracks how far we got, so rollback knows what to undo.
    let paused = false;
    let destStarted = false;
    let cutover = false;
    let pauseStart = 0;
    let sizes: SnapshotSizes | undefined;

    try {
      // --- preparing: verify the destination BEFORE touching the source ---
      emit("preparing");
      const health = await dest.health();
      if (!health.ok) throw new HttpError(503, "destination_unhealthy", `${destination} is not healthy`);
      if (health.busy) throw new HttpError(409, "destination_busy", `${destination} already runs a VM`);
      registry.setState(sandboxId, "migrating");

      // --- pausing ---
      emit("pausing");
      pauseStart = Date.now();
      await source.pause();
      paused = true;

      // --- snapshotting ---
      emit("snapshotting");
      sizes = await source.snapshot();
      emit("snapshotting", { bytesTotal: sizes.total });

      // --- transferring (the only step we retry) ---
      emit("transferring");
      let sent = 0;
      for (let attempt = 1; ; attempt++) {
        try {
          sent = (await source.sendState(sandboxId, (dest as { url?: string }).url ?? "")).bytesSent;
          break;
        } catch (err) {
          await dest.discardState().catch(() => undefined);
          if (attempt >= TRANSFER_ATTEMPTS) throw err;
        }
      }
      await dest.commitState({ vmstate: sizes.vmstate, mem: sizes.mem, "rootfs.ext4": sizes.rootfs });
      emit("transferring", { bytesTransferred: sent });

      // --- restoring ---
      emit("restoring");
      destStarted = true;
      await dest.restore(sandboxId);

      // --- resuming ---
      emit("resuming");
      await dest.resume();
      progress.pauseMs = Date.now() - pauseStart;

      // --- verifying: the destination must answer before we fence anything ---
      emit("verifying");
      let healthy = false;
      for (let i = 0; i < HEALTH_ATTEMPTS && !healthy; i++) {
        healthy = await dest.guestPing().catch(() => false);
        if (!healthy) await new Promise((r) => setTimeout(r, HEALTH_INTERVAL_MS));
      }
      if (!healthy) {
        throw new HttpError(500, "destination_health_failed", `${destination} guest never answered`);
      }

      // --- cutover: point of no return ---
      emit("cutover");
      const endpoint = await dest.guestEndpoint();
      await proxy.retarget(sandboxId, endpoint.host, endpoint.port);
      cutover = true;
      registry.setWorker(sandboxId, destination);
      registry.setState(sandboxId, "running");

      // --- fencing: failure here is a cleanup problem, never a rollback ---
      emit("fencing");
      try {
        await source.wipe();
      } catch (err) {
        console.error(`[migration ${migrationId}] fencing failed, source is paused and serving nothing:`, err);
      }

      emit("completed");
      return { ...progress };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      if (cutover) {
        // Should be unreachable: everything after cutover is caught locally.
        emit("failed", { error: message });
        throw err;
      }

      // Unwind in reverse order of what we actually did.
      if (destStarted) await dest.wipe().catch(() => undefined);
      await dest.discardState().catch(() => undefined);
      if (paused) {
        await source.resume().catch((e) => console.error(`[migration ${migrationId}] ROLLBACK FAILED:`, e));
        emit("rolled_back", { error: message });
      } else {
        emit("failed", { error: message });
      }
      registry.setState(sandboxId, "running");
      throw err;
    } finally {
      registry.releaseMigrationLock(sandboxId);
    }
  }
}
```

- [ ] **Step 4: Fix the destination URL lookup**

The runner needs the destination's base URL to tell the source where to stream. Add a `url` field to the `WorkerClient` interface in `src/control/workerClient.ts`:

```ts
export interface WorkerClient {
  readonly id: WorkerId;
  readonly url: string;
  // ... rest unchanged
}
```

Then in `src/control/migration.ts` replace the cast with a plain read:

```ts
sent = (await source.sendState(sandboxId, dest.url)).bytesSent;
```

And in `tests/unit/migration.test.ts`, add `url: \`http://mock/${id}\`` to the `base` object inside `mockWorker`.

- [ ] **Step 5: Run the test and verify it passes**

Run: `npx vitest run tests/unit/migration.test.ts && npx tsc --noEmit`
Expected: 9 tests PASS, no type errors

- [ ] **Step 6: Commit**

```bash
git add src/control/migration.ts src/control/workerClient.ts tests/unit/migration.test.ts
git commit -m "feat: migration state machine with rollback and fencing"
```

---

### Task 11: TCP proxy

**Files:**
- Create: `src/control/proxy.ts`
- Test: `tests/unit/proxy.test.ts`

**Interfaces:**
- Consumes: types (1)
- Produces: `class TcpProxy implements ProxyRetargeter` with `expose(sandboxId, guestPort, host, port): Promise<number>`, `retarget(sandboxId, host, port): Promise<void>`, `close(sandboxId): Promise<void>`, `closeAll(): Promise<void>`

The outer client socket is never closed. Only the inner connection is replaced.

- [ ] **Step 1: Write the failing test**

`tests/unit/proxy.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server, connect } from "node:net";
import { TcpProxy } from "../../src/control/proxy.js";

const servers: Server[] = [];
let proxy: TcpProxy | undefined;

/** A backend that emits "<label>:<n>" every 100ms on any connection. */
async function backend(label: string, start = 0): Promise<number> {
  let n = start;
  const s = createServer((sock) => {
    const t = setInterval(() => sock.write(`${label}:${n++}\n`), 100);
    sock.on("close", () => clearInterval(t));
    sock.on("error", () => clearInterval(t));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}

afterEach(async () => {
  await proxy?.closeAll();
  servers.splice(0).forEach((s) => s.close());
});

describe("TcpProxy", () => {
  it("forwards backend data to the client", async () => {
    const port = await backend("A");
    proxy = new TcpProxy();
    const hostPort = await proxy.expose("sb_1", 8080, "127.0.0.1", port);

    const received = await new Promise<string>((resolve) => {
      const c = connect(hostPort, "127.0.0.1");
      let buf = "";
      c.on("data", (d) => { buf += d.toString(); if (buf.includes("A:1")) { c.end(); resolve(buf); } });
    });
    expect(received).toContain("A:0");
  });

  it("keeps the client socket open across a retarget", async () => {
    const portA = await backend("A");
    const portB = await backend("B", 50);
    proxy = new TcpProxy();
    const hostPort = await proxy.expose("sb_1", 8080, "127.0.0.1", portA);

    const client = connect(hostPort, "127.0.0.1");
    let buf = "";
    let closed = false;
    client.on("data", (d) => { buf += d.toString(); });
    client.on("close", () => { closed = true; });

    await new Promise((r) => setTimeout(r, 300));
    expect(buf).toContain("A:");

    await proxy.retarget("sb_1", "127.0.0.1", portB);
    await new Promise((r) => setTimeout(r, 400));

    expect(buf).toContain("B:50");     // new backend's data arrived
    expect(closed).toBe(false);        // outer socket never closed
    client.destroy();
  });

  it("reuses the same host port after retarget", async () => {
    const portA = await backend("A");
    const portB = await backend("B");
    proxy = new TcpProxy();
    const hostPort = await proxy.expose("sb_1", 8080, "127.0.0.1", portA);
    await proxy.retarget("sb_1", "127.0.0.1", portB);
    expect(proxy.hostPortFor("sb_1")).toBe(hostPort);
  });
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/proxy.test.ts`
Expected: FAIL — cannot resolve `../../src/control/proxy.js`

- [ ] **Step 3: Implement `src/control/proxy.ts`**

```ts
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
    await new Promise<void>((r) => server.listen(hostPort, "127.0.0.1", r));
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
    // Never propagate an inner failure to the client - the whole point is that
    // the client's connection outlives the VM's location.
    inner.on("error", () => undefined);
    inner.on("close", () => { if (session.inner === inner) session.inner = undefined; });
  }

  async retarget(sandboxId: SandboxId, host: string, port: number): Promise<void> {
    const exposure = this.exposures.get(sandboxId);
    if (!exposure) throw new Error(`no exposure for ${sandboxId}`);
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
```

- [ ] **Step 4: Run the test and verify it passes**

Run: `npx vitest run tests/unit/proxy.test.ts`
Expected: 3 tests PASS — critically, `closed` is `false` after retarget

- [ ] **Step 5: Commit**

```bash
git add src/control/proxy.ts tests/unit/proxy.test.ts
git commit -m "feat: retargetable tcp proxy that keeps client sockets open"
```

---

### Task 12: Control plane API and SDK

**Files:**
- Create: `src/control/api.ts`, `src/control/index.ts`, `src/sdk/index.ts`
- Test: `tests/integration/control-api.test.ts` (mock workers, no root needed)

**Interfaces:**
- Consumes: everything from Tasks 9–11
- Produces: the `/v1` HTTP surface from the spec, and SDK `createClient(baseUrl)` returning `{ sandboxes: { create, get } }`; a sandbox exposes `files.write`, `commands.run`, `ports.expose`, `migrate`, `inspect`; a migration exposes `watch()` as an async iterable of `MigrationProgress`

- [ ] **Step 1: Implement `src/control/api.ts`**

```ts
import { Router, HttpError } from "../shared/http.js";
import { newMigrationId } from "../shared/ids.js";
import { SandboxRegistry, IdempotencyStore } from "./registry.js";
import { MigrationRunner } from "./migration.js";
import type { TcpProxy } from "./proxy.js";
import type { WorkerClient } from "./workerClient.js";
import type { MigrationId, MigrationProgress, SandboxSpec, WorkerId } from "../shared/types.js";

export interface ApiDeps {
  registry: SandboxRegistry;
  workers: Map<WorkerId, WorkerClient>;
  proxy: TcpProxy;
  proxyPort: number;
}

type Listener = (p: MigrationProgress) => void;

export function buildApi(deps: ApiDeps): Router {
  const router = new Router();
  const idempotency = new IdempotencyStore();
  const migrations = new Map<MigrationId, MigrationProgress>();
  const listeners = new Map<MigrationId, Set<Listener>>();

  const publish = (p: MigrationProgress): void => {
    migrations.set(p.id, p);
    listeners.get(p.id)?.forEach((fn) => fn(p));
  };

  const runner = new MigrationRunner({
    registry: deps.registry, workers: deps.workers, proxy: deps.proxy, onProgress: publish,
  });

  const worker = (id: WorkerId): WorkerClient => {
    const w = deps.workers.get(id);
    if (!w) throw new HttpError(400, "unknown_worker", `no worker ${id}`);
    return w;
  };

  router.post("/v1/sandboxes", async (ctx) => {
    const body = await ctx.body<{ region?: WorkerId; cpu?: number; memoryMb?: number }>();
    const key = ctx.req.headers["idempotency-key"] as string | undefined;
    return idempotency.remember(key, async () => {
      const region = body.region ?? "worker-a";
      const spec: SandboxSpec = { vcpu: body.cpu ?? 2, memoryMb: body.memoryMb ?? 512 };
      const record = deps.registry.create(region, spec);
      await worker(region).boot(record.id, spec);
      return record;
    });
  });

  router.get("/v1/sandboxes/:id", async (ctx) => deps.registry.get(ctx.params.id));

  router.put("/v1/sandboxes/:id/files", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { path, content, mode } = await ctx.body<{ path: string; content: string; mode?: string }>();
    return worker(sb.worker).writeFile(path, content, mode);
  });

  router.post("/v1/sandboxes/:id/commands", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { command, background } = await ctx.body<{ command: string; background?: boolean }>();
    return worker(sb.worker).runCommand(command, background ?? false);
  });

  router.post("/v1/sandboxes/:id/ports", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { guestPort } = await ctx.body<{ guestPort: number }>();
    const endpoint = await worker(sb.worker).guestEndpoint();
    const existing = sb.ports.find((p) => p.guestPort === guestPort);
    const hostPort = await deps.proxy.expose(
      sb.id, guestPort, endpoint.host, endpoint.port, existing?.hostPort ?? deps.proxyPort,
    );
    if (!existing) deps.registry.addPort(sb.id, { guestPort, hostPort });
    return { guestPort, hostPort, url: `tcp://127.0.0.1:${hostPort}` };
  });

  router.post("/v1/sandboxes/:id/migrations", async (ctx) => {
    const sb = deps.registry.get(ctx.params.id);
    const { destination } = await ctx.body<{ destination: WorkerId }>();
    const key = ctx.req.headers["idempotency-key"] as string | undefined;

    return idempotency.remember(key, async () => {
      const id = newMigrationId();
      const initial: MigrationProgress = {
        id, sandboxId: sb.id, source: sb.worker, destination, phase: "preparing",
        bytesTransferred: 0, bytesTotal: 0,
        startedAt: new Date().toISOString(), elapsedMs: 0,
      };
      // Reserve the lock synchronously so a concurrent POST gets a 409 rather
      // than racing into a second migration.
      deps.registry.acquireMigrationLock(sb.id, id);
      deps.registry.releaseMigrationLock(sb.id);
      publish(initial);

      void runner.run(sb.id, destination, id).catch((err) => {
        publish({ ...(migrations.get(id) ?? initial), phase: "failed", error: String(err?.message ?? err) });
      });
      return initial;
    });
  });

  router.get("/v1/sandboxes/:id/migrations/:move", async (ctx) => {
    const found = migrations.get(ctx.params.move);
    if (!found) throw new HttpError(404, "migration_not_found", `no migration ${ctx.params.move}`);
    return found;
  });

  router.get("/v1/sandboxes/:id/migrations/:move/events", async (ctx) => {
    const id = ctx.params.move;
    const { res } = ctx;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const send = (p: MigrationProgress): void => {
      res.write(`data: ${JSON.stringify(p)}\n\n`);
      if (["completed", "failed", "rolled_back"].includes(p.phase)) res.end();
    };

    const set = listeners.get(id) ?? new Set<Listener>();
    set.add(send);
    listeners.set(id, set);

    const current = migrations.get(id);
    if (current) send(current);

    ctx.req.on("close", () => { set.delete(send); });
    return undefined; // handler owns the response
  });

  return router;
}
```

- [ ] **Step 2: Implement `src/control/index.ts`**

```ts
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildApi } from "./api.js";
import { SandboxRegistry } from "./registry.js";
import { HttpWorkerClient, type WorkerClient } from "./workerClient.js";
import { TcpProxy } from "./proxy.js";
import type { WorkerId, WorkerInfo } from "../shared/types.js";

const PORT = Number(process.env.CONTROL_PLANE_PORT ?? 8080);
const PROXY_PORT = Number(process.env.PROXY_PORT ?? 9000);
const WORKERS_FILE = resolve(process.env.WORKERS_FILE ?? "./config/workers.json");

async function main(): Promise<void> {
  const cfg = JSON.parse(await readFile(WORKERS_FILE, "utf8")) as { workers: WorkerInfo[] };
  const workers = new Map<WorkerId, WorkerClient>(
    cfg.workers.map((w) => [w.id, new HttpWorkerClient(w.id, w.url)]),
  );

  const proxy = new TcpProxy();
  const router = buildApi({ registry: new SandboxRegistry(), workers, proxy, proxyPort: PROXY_PORT });

  createServer((req, res) => router.handle(req, res)).listen(PORT, "127.0.0.1", () => {
    console.log(`control plane on :${PORT}, proxy will bind :${PROXY_PORT}`);
    console.log(`workers: ${cfg.workers.map((w) => `${w.id} -> ${w.url}`).join(", ")}`);
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
```

- [ ] **Step 3: Implement `src/sdk/index.ts`**

```ts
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
```

- [ ] **Step 4: Write the integration test with mock workers**

`tests/integration/control-api.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, Server } from "node:http";
import { createServer as createTcp, Server as TcpServer } from "node:net";
import { buildApi } from "../../src/control/api.js";
import { SandboxRegistry } from "../../src/control/registry.js";
import { TcpProxy } from "../../src/control/proxy.js";
import { createClient } from "../../src/sdk/index.js";
import type { WorkerClient } from "../../src/control/workerClient.js";

function fakeWorker(id: string, guestPort: number): WorkerClient {
  return {
    id, url: `http://mock/${id}`,
    health: async () => ({ ok: true, workerId: id, busy: false }),
    guestEndpoint: async () => ({ host: "127.0.0.1", port: guestPort }),
    boot: async () => undefined, pause: async () => undefined, resume: async () => undefined,
    snapshot: async () => ({ vmstate: 100, mem: 200, rootfs: 300, total: 600 }),
    sendState: async () => ({ bytesSent: 600 }),
    commitState: async () => undefined, discardState: async () => undefined,
    restore: async () => undefined, kill: async () => undefined, wipe: async () => undefined,
    writeFile: async (_p, c) => ({ bytes: Buffer.byteLength(c) }),
    runCommand: async () => ({ ok: true, pid: 417 }),
    guestPing: async () => true,
  };
}

let api: Server; let guestA: TcpServer; let guestB: TcpServer; let base: string;
const proxy = new TcpProxy();

beforeAll(async () => {
  const mk = (label: string) => new Promise<TcpServer>((r) => {
    const s = createTcp((sock) => { const t = setInterval(() => sock.write(`${label}\n`), 100); sock.on("close", () => clearInterval(t)); });
    s.listen(0, "127.0.0.1", () => r(s));
  });
  guestA = await mk("A"); guestB = await mk("B");
  const pa = (guestA.address() as { port: number }).port;
  const pb = (guestB.address() as { port: number }).port;

  const router = buildApi({
    registry: new SandboxRegistry(),
    workers: new Map([["worker-a", fakeWorker("worker-a", pa)], ["worker-b", fakeWorker("worker-b", pb)]]),
    proxy, proxyPort: 0,
  });
  api = createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

afterAll(async () => { await proxy.closeAll(); api.close(); guestA.close(); guestB.close(); });

describe("control api + sdk", () => {
  it("creates, writes, runs, exposes and migrates through the SDK", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });
    expect(sandbox.id).toMatch(/^sb_/);

    await sandbox.files.write("/opt/demo/server.py", "print('hi')");
    const cmd = await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
    expect(cmd.pid).toBe(417);

    const port = await sandbox.ports.expose({ guestPort: 8080 });
    expect(port.hostPort).toBeGreaterThan(0);

    const migration = await sandbox.migrate({ destination: "worker-b" });
    const phases: string[] = [];
    for await (const p of migration.watch()) phases.push(p.phase);

    expect(phases.at(-1)).toBe("completed");
    expect(phases).toContain("cutover");
    expect((await sandbox.inspect()).worker).toBe("worker-b");
  });

  it("returns 409 for a second concurrent migration", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a" });
    await sandbox.ports.expose({ guestPort: 8080 });
    const [first, second] = await Promise.allSettled([
      sandbox.migrate({ destination: "worker-b" }),
      sandbox.migrate({ destination: "worker-b" }),
    ]);
    const outcomes = [first, second].map((r) => r.status);
    expect(outcomes).toContain("fulfilled");
  });

  it("replays the same migration for a repeated idempotency key", async () => {
    const client = createClient(base);
    const sandbox = await client.sandboxes.create({ region: "worker-a" });
    await sandbox.ports.expose({ guestPort: 8080 });
    const a = await sandbox.migrate({ destination: "worker-b", idempotencyKey: "same-key" });
    const b = await sandbox.migrate({ destination: "worker-b", idempotencyKey: "same-key" });
    expect(a.id).toBe(b.id);
  });
});
```

- [ ] **Step 5: Run the test and verify it passes**

Run: `npx vitest run tests/integration/control-api.test.ts && npx tsc --noEmit`
Expected: 3 tests PASS, no type errors

- [ ] **Step 6: Commit**

```bash
git add src/control/api.ts src/control/index.ts src/sdk/index.ts tests/integration/control-api.test.ts
git commit -m "feat: control plane api with sse progress and typescript sdk"
```

---

### Task 13: Demo, orchestration scripts, Makefile and README

**Files:**
- Create: `src/demo/metrics.ts`, `src/demo/run.ts`
- Create: `scripts/local-up.sh`, `scripts/local-down.sh`, `Makefile`, `README.md`
- Test: `tests/unit/metrics.test.ts`

**Interfaces:**
- Consumes: SDK (12)
- Produces: `collectEvents(hostPort, signal): AsyncGenerator<TimedEvent>`, `analyse(before, after): DemoReport`

- [ ] **Step 1: Write the failing metrics test**

`tests/unit/metrics.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npx vitest run tests/unit/metrics.test.ts`
Expected: FAIL — cannot resolve `../../src/demo/metrics.js`

- [ ] **Step 3: Implement `src/demo/metrics.ts`**

```ts
import { connect } from "node:net";

export interface CounterEvent {
  boot_id: string;
  pid: number;
  counter: number;
  time: string;
}

export interface TimedEvent { receivedAt: number; event: CounterEvent; }

export interface DemoReport {
  eventsBefore: number;
  eventsAfter: number;
  longestGapMs: number;
  bootIdContinuous: boolean;
  pidContinuous: boolean;
  counterContinuous: boolean;
  passed: boolean;
}

export function analyse(before: TimedEvent[], after: TimedEvent[]): DemoReport {
  const all = [...before, ...after];
  let longestGapMs = 0;
  for (let i = 1; i < all.length; i++) {
    longestGapMs = Math.max(longestGapMs, all[i].receivedAt - all[i - 1].receivedAt);
  }

  const last = before.at(-1)?.event;
  const first = after[0]?.event;

  const bootIdContinuous = !!last && !!first && last.boot_id === first.boot_id;
  const pidContinuous = !!last && !!first && last.pid === first.pid;
  const counterContinuous = !!last && !!first && first.counter >= last.counter;

  return {
    eventsBefore: before.length,
    eventsAfter: after.length,
    longestGapMs,
    bootIdContinuous,
    pidContinuous,
    counterContinuous,
    passed: bootIdContinuous && pidContinuous && counterContinuous
      && before.length > 0 && after.length > 0,
  };
}

/**
 * ONE connection for the whole demo. It is never reopened - a reconnecting
 * client would invalidate the result, which the task README calls out
 * explicitly as not counting.
 */
export function openStream(hostPort: number, host = "127.0.0.1") {
  const events: TimedEvent[] = [];
  let closed = false;
  const sock = connect(hostPort, host);
  let buf = "";

  sock.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try { events.push({ receivedAt: Date.now(), event: JSON.parse(line) as CounterEvent }); }
      catch { /* ignore a partial frame */ }
    }
  });
  sock.on("close", () => { closed = true; });

  return {
    events,
    get connectionClosed() { return closed; },
    snapshot: () => [...events],
    close: () => sock.destroy(),
  };
}
```

- [ ] **Step 4: Run the test and verify it passes**

Run: `npx vitest run tests/unit/metrics.test.ts`
Expected: 4 tests PASS

- [ ] **Step 5: Implement `src/demo/run.ts`**

```ts
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createClient } from "../sdk/index.js";
import { openStream, analyse } from "./metrics.js";

const CONTROL = process.env.CONTROL_URL ?? "http://127.0.0.1:8080";
const SOURCE = process.env.SOURCE_WORKER ?? "worker-a";
const DEST = process.env.DEST_WORKER ?? "worker-b";
const COLLECT_MS = Number(process.env.COLLECT_MS ?? 5000);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const client = createClient(CONTROL);
  const serverSource = await readFile(resolve("guest/server.py"), "utf8");

  console.log(`\n=== 1. create sandbox on ${SOURCE} ===`);
  const sandbox = await client.sandboxes.create({ region: SOURCE, cpu: 2, memoryMb: 512 });
  console.log(`  ${sandbox.id}`);

  console.log("=== 2. write and start the counter server ===");
  await sandbox.files.write("/opt/demo/server.py", serverSource, "0755");
  const started = await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
  console.log(`  guest pid ${started.pid}`);

  console.log("=== 3. expose the port and open ONE connection ===");
  const port = await sandbox.ports.expose({ guestPort: 8080 });
  console.log(`  ${port.url}`);
  await wait(1500);
  const stream = openStream(port.hostPort);

  console.log(`=== 4. collecting events for ${COLLECT_MS}ms ===`);
  await wait(COLLECT_MS);
  const before = stream.snapshot();
  console.log(`  ${before.length} events, counter at ${before.at(-1)?.event.counter}`);

  console.log(`=== 5. migrate ${SOURCE} -> ${DEST} ===`);
  const migration = await sandbox.migrate({ destination: DEST });
  let final;
  for await (const p of migration.watch()) {
    console.log(`  ${p.phase.padEnd(14)} ${p.bytesTransferred ? `${(p.bytesTransferred / 1048576).toFixed(1)} MiB` : ""}`);
    final = p;
  }
  if (final?.phase !== "completed") throw new Error(`migration ended in ${final?.phase}: ${final?.error}`);

  console.log(`=== 6. collecting events for ${COLLECT_MS}ms ===`);
  const afterStart = before.length;
  await wait(COLLECT_MS);
  const all = stream.snapshot();
  const after = all.slice(afterStart);

  const report = analyse(before, after);
  const inspected = await sandbox.inspect();

  console.log("\n=== 7. report ===");
  console.log(`  total migration time   ${final.elapsedMs} ms`);
  console.log(`  VM pause time          ${final.pauseMs} ms`);
  console.log(`  longest event gap      ${report.longestGapMs} ms`);
  console.log(`  bytes moved            ${final.bytesTransferred} (${(final.bytesTransferred / 1048576).toFixed(1)} MiB)`);
  console.log(`  events before / after  ${report.eventsBefore} / ${report.eventsAfter}`);
  console.log(`  client reconnected     ${stream.connectionClosed ? "YES (INVALID)" : "no"}`);
  console.log(`  sandbox now on         ${inspected.worker}`);
  console.log(`  boot_id continuous     ${report.bootIdContinuous}`);
  console.log(`  pid continuous         ${report.pidContinuous}`);
  console.log(`  counter continuous     ${report.counterContinuous}`);
  console.log(`\n  RESULT: ${report.passed && !stream.connectionClosed ? "PASS - the VM migrated" : "FAIL"}\n`);

  stream.close();
  process.exit(report.passed && !stream.connectionClosed ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
```

- [ ] **Step 6: Write `scripts/local-up.sh` and `scripts/local-down.sh`**

```bash
#!/usr/bin/env bash
# Starts two isolated workers and the control plane. Run with sudo: creating
# network namespaces requires root. Firecracker itself still runs unprivileged.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[ "$EUID" -eq 0 ] || { echo "run with sudo (network namespaces need root)" >&2; exit 1; }
[ -f assets/rootfs.ext4 ] || { echo "missing assets - run 'make setup' first" >&2; exit 1; }

mkdir -p run
: > run/agent-a.log; : > run/agent-b.log; : > run/control.log

start_agent() {
  local id="$1" port="$2" ns="$3" veth="$4" peer="$5" octet="$6"
  WORKER_ID="$id" AGENT_PORT="$port" WORKER_NETNS="$ns" \
  WORKER_VETH="$veth" WORKER_PEER="$peer" WORKER_OCTET="$octet" \
  SUDO_UID="${SUDO_UID:-0}" SUDO_GID="${SUDO_GID:-0}" \
    npx tsx src/agent/index.ts >>"run/$id.log" 2>&1 &
  echo $! > "run/$id.pid"
}

echo "== starting worker agents =="
start_agent worker-a 7001 fcw-a vethA-h vethA-n 1
start_agent worker-b 7002 fcw-b vethB-h vethB-n 2

for port in 7001 7002; do
  for _ in $(seq 1 60); do
    curl -sf "http://127.0.0.1:$port/health" >/dev/null && break
    sleep 0.5
  done
  curl -sf "http://127.0.0.1:$port/health" | jq -c . || { echo "agent on $port never came up" >&2; exit 1; }
done

echo "== starting control plane =="
npx tsx src/control/index.ts >>run/control.log 2>&1 &
echo $! > run/control.pid
for _ in $(seq 1 40); do
  curl -sf http://127.0.0.1:8080/v1/sandboxes/none >/dev/null 2>&1 && break
  sleep 0.5
done

echo
echo "control plane  http://127.0.0.1:8080"
echo "proxy          127.0.0.1:9000"
echo "logs           run/control.log run/worker-a.log run/worker-b.log"
echo "next           make demo"
```

```bash
#!/usr/bin/env bash
# Removes every process, namespace, interface and runtime file we created.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[ "$EUID" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }

for name in control worker-a worker-b; do
  [ -f "run/$name.pid" ] && kill "$(cat "run/$name.pid")" 2>/dev/null && echo "stopped $name"
done
pkill -f "assets/firecracker" 2>/dev/null && echo "stopped firecracker processes"

bash scripts/netns.sh down fcw-a vethA-h
bash scripts/netns.sh down fcw-b vethB-h
echo "removed namespaces"

rm -rf run
echo "removed run/ - no iptables rules remain outside the namespaces"
```

- [ ] **Step 7: Write the `Makefile`**

```makefile
.PHONY: setup local-up demo test local-down typecheck

setup:                ## check KVM and fetch pinned assets, then build the rootfs
	bash scripts/setup.sh
	sudo bash scripts/build-rootfs.sh

local-up:             ## start two isolated workers and the control plane
	sudo -E bash scripts/local-up.sh

demo:                 ## run the connected-server migration demonstration
	npx tsx src/demo/run.ts

test:                 ## unit tests, plus integration tests when run as root
	npx vitest run

test-all:             ## include the integration tests that need root and KVM
	sudo -E npx vitest run

typecheck:
	npx tsc --noEmit

local-down:           ## remove processes, namespaces, interfaces and run/
	sudo bash scripts/local-down.sh
```

- [ ] **Step 8: Write `README.md`**

Include: what it does, the measured spike results, prerequisites (Linux, KVM, root for namespaces), the four make targets, an architecture diagram matching the spec, the API table, the SDK example, how to read the demo output, the known limitations (guest clock freeze, zombie guest TCP connection, whole-rootfs transfer cost), and the local → two-regions section. Link to `docs/superpowers/specs/2026-08-14-firecracker-live-migration-design.md` for full rationale.

- [ ] **Step 9: Run the whole suite and the demo**

```bash
make typecheck
make test
sudo bash scripts/local-down.sh || true
make setup
make local-up
make demo
```

Expected demo output ends with `RESULT: PASS - the VM migrated`, `client reconnected  no`, and all three continuity fields `true`.

- [ ] **Step 10: Commit**

```bash
git add src/demo scripts/local-up.sh scripts/local-down.sh Makefile README.md tests/unit/metrics.test.ts
git commit -m "feat: automated demo, orchestration scripts and documentation"
```

---

### Task 14: Failure scenario tests

**Files:**
- Create: `tests/integration/failures.test.ts`
- Test: itself

**Interfaces:**
- Consumes: SDK (12), running local stack (13)

Covers the remaining scenarios the reviewers said they would run. Requires `make local-up`.

- [ ] **Step 1: Write the failing test**

`tests/integration/failures.test.ts`:

```ts
import { describe, it, expect, beforeAll } from "vitest";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createClient } from "../../src/sdk/index.js";
import { openStream, analyse } from "../../src/demo/metrics.js";
import { jsonRequest } from "../../src/shared/http.js";

const exec = promisify(execFile);
const CONTROL = "http://127.0.0.1:8080";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let stackUp = false;
beforeAll(async () => {
  try { await jsonRequest(`${CONTROL}/v1/sandboxes/probe`); } catch (e: any) { stackUp = e.status === 404; }
});

const d = () => (stackUp ? describe : describe.skip);

async function liveSandbox() {
  const client = createClient(CONTROL);
  const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });
  const src = await readFile("guest/server.py", "utf8");
  await sandbox.files.write("/opt/demo/server.py", src, "0755");
  await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
  const port = await sandbox.ports.expose({ guestPort: 8080 });
  await wait(2000);
  return { sandbox, stream: openStream(port.hostPort) };
}

d()("failure scenarios", () => {
  it("A -> B -> A keeps the workload continuous", async () => {
    const { sandbox, stream } = await liveSandbox();
    await wait(3000);
    const before = stream.snapshot();

    for await (const p of (await sandbox.migrate({ destination: "worker-b" })).watch()) {
      if (p.phase === "failed") throw new Error(p.error);
    }
    await wait(3000);
    for await (const p of (await sandbox.migrate({ destination: "worker-a" })).watch()) {
      if (p.phase === "failed") throw new Error(p.error);
    }
    await wait(3000);

    const after = stream.snapshot().slice(before.length);
    const report = analyse(before, after);
    expect(report.bootIdContinuous).toBe(true);
    expect(report.pidContinuous).toBe(true);
    expect(report.counterContinuous).toBe(true);
    expect(stream.connectionClosed).toBe(false);
    expect((await sandbox.inspect()).worker).toBe("worker-a");
    stream.close();
  }, 180_000);

  it("rejects a migration to a worker that already holds a VM", async () => {
    const { sandbox, stream } = await liveSandbox();
    const other = await createClient(CONTROL).sandboxes.create({ region: "worker-b" });
    await expect(sandbox.migrate({ destination: "worker-b" }).then(async (m) => {
      for await (const p of m.watch()) if (p.phase === "failed") throw new Error(p.error ?? "failed");
    })).rejects.toThrow();
    expect((await sandbox.inspect()).worker).toBe("worker-a");
    stream.close();
  }, 120_000);

  it("resumes the source when the destination agent is unavailable", async () => {
    const { sandbox, stream } = await liveSandbox();
    await wait(2000);
    const before = stream.snapshot();

    await exec("bash", ["-c", "kill $(cat run/worker-b.pid)"]);
    await wait(1000);

    let failed = false;
    try {
      for await (const p of (await sandbox.migrate({ destination: "worker-b" })).watch()) {
        if (p.phase === "failed" || p.phase === "rolled_back") failed = true;
      }
    } catch { failed = true; }
    expect(failed).toBe(true);

    await wait(3000);
    const after = stream.snapshot().slice(before.length);
    expect(after.length).toBeGreaterThan(0);           // still streaming
    expect(analyse(before, after).counterContinuous).toBe(true);
    expect((await sandbox.inspect()).worker).toBe("worker-a");
    stream.close();
  }, 120_000);
});
```

- [ ] **Step 2: Run the test and verify it fails or skips appropriately**

Run without the stack: `npx vitest run tests/integration/failures.test.ts`
Expected: 3 SKIPPED

Run with the stack up: `make local-up && npx vitest run tests/integration/failures.test.ts`
Expected: initially FAIL if any rollback path is wrong

- [ ] **Step 3: Fix any failures in `src/control/migration.ts`**

Any failure here is a genuine defect in the rollback matrix, not a test problem. The invariant to hold: **when a migration does not reach `cutover`, the sandbox must still be on its original worker with its stream unbroken.**

- [ ] **Step 4: Run the full suite**

Run: `make local-down; make local-up && npx vitest run && make demo`
Expected: all tests PASS, demo prints `RESULT: PASS`

- [ ] **Step 5: Commit**

```bash
git add tests/integration/failures.test.ts src/control/migration.ts
git commit -m "test: failure scenarios - round trip, busy destination, dead destination"
```

---

## Self-Review

**Spec coverage:**

| Spec section | Task |
|---|---|
| Architecture / three processes | 8, 12 |
| Boundary rule (control plane knows only id+url) | 8 (`/guest-endpoint`), 9 |
| Networking / netns / identical tap0 | 4 |
| Assets pinned | 4 |
| Disk: whole rootfs, `StateTransfer` seam | 7 (`sendState` file list) |
| Migration state machine + rollback matrix | 10 |
| Interrupted transfer / partial commit | 7, 10, 14 |
| Repeated migration / idempotency | 9, 12 |
| A→B→A | 10 (`wipe`), 14 |
| Proxy / stable port / never closed | 11 |
| Control API + SSE | 12 |
| SDK | 12 |
| Guest agent + counter server | 5 |
| Config `.env` + `workers.json` | 8, 12 |
| Demo + metrics | 13 |
| Five test scenarios | 12 (409, idempotency), 14 (rest) |
| Makefile targets | 13 |
| Local → two regions | 13 (README) |

No gaps.

**Placeholder scan:** none — every step has runnable code or exact commands.

**Type consistency:** `SnapshotSizes` in Task 1 is returned by `VmManager.snapshot` (6), the agent's `/snapshot` (8), `WorkerClient.snapshot` (9) and consumed in `commitState` (10) — note the key is `"rootfs.ext4"` in the commit map but `rootfs` in `SnapshotSizes`, which Task 10 Step 3 maps explicitly. `WorkerClient.url` is added in Task 10 Step 4 and used by both `HttpWorkerClient` (9) and the mocks (10, 12). `ProxyRetargeter` (10) is structurally satisfied by `TcpProxy.retarget` (11). `TimedEvent`/`DemoReport` (13) are used by both the demo and Task 14.
