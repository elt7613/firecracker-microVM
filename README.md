# Firecracker live migration

Moves a running [Firecracker](https://github.com/firecracker-microvm/firecracker)
microVM from one worker to another while a client stays connected to a server
running inside it. The VM and the server process continue from the same state —
same kernel boot, same PID, same in-process counter — and the client observes only
a short, measured interruption.

Firecracker gives snapshot and restore. Everything else — compatible workers, real
state transfer over a socket, a stable client address, destination readiness,
source fencing, rollback and progress reporting — is built here. No provider
snapshot/migration/managed-sandbox API is used; this only borrows Linux hosts with
KVM.

Full design rationale, the spike that produced the numbers below, and the
migration state machine live in
[`docs/superpowers/specs/2026-08-14-firecracker-live-migration-design.md`](docs/superpowers/specs/2026-08-14-firecracker-live-migration-design.md).

## Measured results

Firecracker **v1.16.1**, guest kernel **vmlinux 6.18.39**, rootfs
**ubuntu-24.04**, guest **512 MB / 2 vCPU**, two network namespaces on one
bare-metal AMD Ryzen 5 5500U host.

### `make demo` — the real end-to-end run

A live migration of a running Python counter server from worker-a to worker-b,
across a single client connection that was never reopened:

```
boot_id continuous     true
pid continuous         true
counter continuous     true
client reconnected     no
sandbox now on         worker-b
RESULT: PASS - the VM migrated
```

| Metric | Measured |
|---|---|
| VM pause time | **4991 ms** |
| total migration time | **5182 ms** |
| longest client-visible event gap | **5099 ms** |
| bytes moved | **1,610,638,401 B (1536 MiB)** |
| events collected before / after | 5 / 7 |

The pause is dominated by moving bytes, not by Firecracker. On a full-snapshot
path the VM is paused for the entire transfer, so guest RAM size *is* the pause
budget — which is why guests here are 512 MB rather than the 2 GB the task
description uses as an example.

### Why the numbers are bigger than the earlier prototype

Before any of this code existed, the migration was prototyped by hand and
reported a 917 ms pause with a 64 ms transfer. **Those transfer figures were not
real.** They were page-cache artefacts of a local `cat` with no socket and no
`fsync`. This implementation streams over a real TCP socket between worker agents
and `fsync`s before load, so the 4991 ms above is what a migration actually
costs. Reporting the smaller number would have been the more flattering choice
and the wrong one.

Component sizes are unchanged and worth noting:

| Artifact | Size |
|---|---|
| memory file | 536,870,912 B — exactly the configured RAM |
| vmstate | 25,665 B |
| rootfs | 1,073,741,824 B |

**The rootfs is 67% of every migration and it barely changes.** That is the
single largest available win: staging a read-only base on both workers and
moving only a small writable scratch drive would cut roughly two-thirds of the
pause. This build moves the whole rootfs instead — always correct, no overlayfs,
no boot-time risk — and the transfer sits behind a `StateTransfer` seam so a
delta implementation can drop in without touching the state machine. See
[Limitations](#limitations).

## Prerequisites

- Linux with KVM: `/dev/kvm` must exist and be accessible to the invoking user
  (mode `0666` or equivalent group membership). Firecracker itself runs
  unprivileged — only namespace setup needs root.
- Root (`sudo`) for `make local-up`, `make local-down` and the rootfs build in
  `make setup` — creating network namespaces, veths and iptables rules requires it.
- `ip`, `iptables`, `unsquashfs`, `mkfs.ext4`, `curl`, `jq`, `setpriv` on `PATH`.
- Node.js >= 20.

## Quick start

```bash
make setup      # check KVM, fetch pinned Firecracker/kernel/rootfs (~130 MB), build rootfs.ext4
make local-up   # start two isolated workers (netns fcw-a, fcw-b) and the control plane
make demo       # run the connected-server migration demonstration
make local-down # tear everything down: processes, namespaces, interfaces, run/
```

## Make targets

| Target | Does |
|---|---|
| `make setup` | Checks KVM, downloads pinned Firecracker/kernel/rootfs, bakes the guest agent into a writable `assets/rootfs.ext4` |
| `make local-up` | Starts `worker-a` (`:7001`, netns `fcw-a`) and `worker-b` (`:7002`, netns `fcw-b`) agent processes, then the control plane + proxy (`:8080` / `:9000`) |
| `make demo` | Runs `src/demo/run.ts`: creates a sandbox, writes and starts the counter server, opens one client connection, migrates it, and reports measured results |
| `make local-down` | Kills the agent/control-plane processes and any leftover Firecracker process, tears down both network namespaces, removes `run/` |
| `make test` | `npx vitest run` — unit tests always; the netns/vm-lifecycle/agent-api integration tests run too if invoked as root; `failures.test.ts` additionally needs `make local-up` already running regardless of root |
| `make test-all` | Same, run under `sudo -E` so the integration tests that need namespaces and KVM also run |
| `make typecheck` | `npx tsc --noEmit` |

## Architecture

Three long-lived host processes, matching the design doc:

```
                          ┌──────────────────────────────────┐
  demo client ──TCP:9000──│  proxy                           │
                          │  control plane        :8080      │
                          │   - sandbox registry             │
                          │   - migration state machine      │
                          └────┬────────────────────┬────────┘
                          HTTP │                    │ HTTP
                    ┌──────────▼──────┐   ┌─────────▼───────┐
                    │ worker-agent-a  │   │ worker-agent-b  │
                    │ :7001           │   │ :7002           │
                    │ netns fcw-a     │   │ netns fcw-b     │
                    │ tap0 172.16.0.1 │   │ tap0 172.16.0.1 │
                    │ firecracker     │   │ firecracker     │
                    │   guest .0.2    │   │   guest .0.2    │
                    └─────────────────┘   └─────────────────┘
                              └──── state stream (TCP) ────┘
```

**Control plane + proxy** share one Node process because they share sandbox state:
the control plane owns the registry (which sandbox lives on which worker) and
drives migrations; the proxy holds the client's outer TCP connection and forwards
to whichever worker currently hosts the VM.

**Worker agent** owns exactly one network namespace, one working directory, and at
most one Firecracker process. It makes no migration decisions, only executes
instructions: `boot`, `snapshot`, `send-state`, `receive-state`, `restore`,
`resume`, `kill`, `health`, `guest-endpoint`.

**The guest** is untouched by migration — no migration-aware code inside it.

The control plane knows only `{id, url}` per worker; every namespace/TAP/IP detail
stays inside the agent, which is the only component that changes for a real
two-host deployment (see below).

## Control API

```
POST /v1/sandboxes                        create a microVM
GET  /v1/sandboxes/:id                    inspect VM and current region
PUT  /v1/sandboxes/:id/files              write a file into the guest
POST /v1/sandboxes/:id/commands           run a command in the guest
POST /v1/sandboxes/:id/ports              expose a guest port
POST /v1/sandboxes/:id/migrations         start a migration
GET  /v1/sandboxes/:id/migrations/:move   migration status snapshot
GET  /v1/sandboxes/:id/migrations/:move/events   SSE progress stream
```

IDs are `sb_<hex>` / `mig_<hex>` (a random hex token, not a nanoid). POSTs accept an `Idempotency-Key` header —
a repeat returns the original result. A second in-flight migration on the same
sandbox gets `409` carrying the existing migration ID. Errors are
`{error: {code, message}}` with real status codes.

## SDK example

```ts
import { createClient } from "./src/sdk/index.js";

const client = createClient("http://127.0.0.1:8080");
const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });

await sandbox.files.write("/opt/demo/server.py", serverSource, "0755");
await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });

const port = await sandbox.ports.expose({ guestPort: 8080 });

const migration = await sandbox.migrate({ destination: "worker-b" });
for await (const progress of migration.watch()) {
  console.log(progress.phase, progress.bytesTransferred);
}
```

`migration.watch()` is an async generator over Server-Sent Events, terminating on
a terminal phase (`completed`, `failed` or `rolled_back`). The state machine moves
through:

```
preparing → pausing → snapshotting → transferring → restoring
          → resuming → verifying → cutover → fencing → completed
```

## Reading the demo output

`make demo` (`src/demo/run.ts`) does not simulate anything:

1. Creates one sandbox on `worker-a`, writes `guest/server.py` into it through the
   API, and starts it in the background.
2. Exposes guest port 8080 through the proxy and opens **exactly one** TCP
   connection to the resulting host port. That connection is never closed and
   never reopened for the rest of the run — a reconnecting client would
   invalidate the demonstration, so the final report prints
   `client reconnected` and the run **fails** if it is ever `YES (INVALID)`.
3. Collects real counter events for `COLLECT_MS` (default 5000ms), then migrates
   the sandbox to `worker-b` and streams `migration.watch()` progress live.
4. Collects events again after migration and compares the last event before the
   boundary against the first event after it.

The final report is the deliverable, not a claim:

```
=== 7. report ===
  total migration time   5182 ms
  VM pause time          4991 ms
  longest event gap      5099 ms
  bytes moved            1610638401 (1536.0 MiB)
  events before / after  5 / 7
  client reconnected     no
  sandbox now on         worker-b
  boot_id continuous     true
  pid continuous         true
  counter continuous     true

  RESULT: PASS - the VM migrated
```

`make demo` exits non-zero if the client ever reconnected, or if `boot_id`, `pid`
or `counter` failed to stay continuous across the migration boundary — a passing
run is not optional or best-effort, it is asserted.

Environment variables the demo reads: `CONTROL_URL` (default
`http://127.0.0.1:8080`), `SOURCE_WORKER` (`worker-a`), `DEST_WORKER`
(`worker-b`), `COLLECT_MS` (`5000`).

## Known limitations

- **Guest wall clock freezes across migration** — observed `08:45:49 → 08:45:49`
  in the spike. Firecracker's own docs warn of this; nothing here corrects it.
- **Zombie guest TCP connection** — after restore, the guest still believes its
  old TCP connection to the previous proxy socket is open, since that state lived
  only in RAM. The guest accumulates one stuck writer thread per migration until
  TCP timeout. Harmless at demo scale, documented rather than hidden.
- **Whole rootfs moves on every migration** — no overlayfs or differential
  transfer; the full 1 GB rootfs is retransferred each time. Simple and always
  correct, at the cost of bytes moved. The measured rootfs was 67% of total bytes
  moved in the spike. `StateTransfer` is behind an interface so a chunked-delta
  implementation could be added later without touching the state machine.

## From two local workers to two regions

The design already accommodates this; nothing about the control plane or SDK
changes shape. What changes:

1. **Worker URLs** — point `config/workers.json` at the internal IPs of two real
   hosts. This is the only change visible to the control plane or SDK.
2. **Agent binds a routable interface** rather than loopback, firewalled to the
   peer worker and the control plane.
3. **Guest endpoint indirection** — the agent already reports its guest endpoint
   on request; it returns a host-forwarded port instead of a namespace address.
4. **Compatible hosts** — identical guest image and host kernel version (KVM state
   has different semantics across kernel versions), identical CPU model pinned via
   `--min-cpu-platform`. Cross-vendor Intel↔AMD is unsupported; a Firecracker CPU
   template can normalize CPUID across generations of the same vendor.
5. **Transfer cost** — pause time is dominated by moving the memory file, so a
   cross-region hop of 512 MB is seconds, not milliseconds. zstd on the memory
   stream is the highest-leverage addition; a mostly idle guest compresses roughly
   10×.
6. **Provisioning** — Terraform for the two worker instances plus a control host
   with a static external IP as the stable client address.

## Configuration

`.env` (see `.env.example`) for scalars, `config/workers.json` for the worker
registry:

```json
{ "workers": [
  { "id": "worker-a", "url": "http://127.0.0.1:7001" },
  { "id": "worker-b", "url": "http://127.0.0.1:7002" }
]}
```

No cloud credentials exist anywhere in the running system.
