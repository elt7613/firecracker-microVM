# Firecracker Live Migration — Design

**Date:** 2026-08-14
**Status:** Approved, ready for implementation planning

## Problem

Move a running Firecracker microVM from one worker to another while a client stays
connected. The VM and the server process inside it must continue from the same
state: same kernel boot, same PID, same in-process counter. A short interruption is
expected and must be measured, not hidden.

Firecracker provides snapshot and restore. It does not provide migration. This
design covers everything around that primitive: compatible workers, state transfer,
writable disk, a stable client address, destination readiness, source fencing,
rollback, and progress reporting.

## Spike findings

Before designing, we built the migration by hand as throwaway shell scripts
(`scripts/spike/`). Every number below is measured on the target machine — a bare
metal AMD Ryzen 5 5500U, 7 GB RAM, `/dev/kvm` mode 0666 — with Firecracker v1.16.1,
guest kernel 6.18.39 and an Ubuntu 24.04 rootfs.

**Migration across two network namespaces succeeded:**

```
boot_id  SAME      3929c5b5-cedd-44a7-8dd2-d483bef51494
pid      SAME      1030
counter  CONTINUED 2 -> 2
```

| Phase | Measured |
|---|---|
| pause | 9 ms |
| snapshot write | 714 ms |
| transfer (see caveat) | 64 ms |
| load | 127 ms |
| resume | 12 ms |
| health check | 38 ms |
| **VM pause time** | **917 ms** |
| **total migration** | **1273 ms** |

| Artifact | Size |
|---|---|
| memory file | 536,870,912 B — exactly `mem_size_mib` |
| vmstate | 25,665 B |
| rootfs | 1,073,741,824 B |
| **total moved** | **1,610,638,401 B (1536 MiB)** |

**Caveat, carried into the implementation:** the 64 ms transfer and the 127 ms load
are page-cache artifacts of a local `cat` with no socket and no `fsync`. They are not
transfer measurements. The implementation streams over a real TCP socket between
agents and fsyncs before load, so reported numbers are honest. An earlier cold-cache
run measured load at 634 ms, which is closer to the truth.

**What the spike settled:**

1. Snapshot/restore preserves `boot_id`, PID and in-process state across a killed
   Firecracker process. The counter resuming at exactly its paused value (`2 -> 2`)
   is the signature of a genuine freeze — a restart yields `0`.
2. Restore works into a *different* network namespace holding an identically named
   `tap0` at the same address.
3. Relative backing-file paths satisfy Firecracker's requirement that the
   destination see files "at the same relative paths to the new Firecracker
   process". Workers therefore get independent directories.
4. Guest wall-clock freezes across migration (`08:45:49 -> 08:45:49`), exactly as
   the Firecracker docs warn.
5. The rootfs was 67% of bytes moved and barely changes.

## Architecture

Three long-lived host processes:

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

**Control plane + proxy** share one Node process because they share sandbox state.
The control plane owns the registry (which sandbox lives on which worker) and drives
migrations. The proxy holds client connections and forwards to the current worker.

**Worker agent** owns exactly one network namespace, one working directory, and at
most one Firecracker process. It makes no migration decisions; it executes
instructions. Internal API: `boot`, `snapshot`, `send-state`, `receive-state`,
`restore`, `resume`, `kill`, `health`, `guest-endpoint`.

**The guest** is untouched by migration and contains no migration-aware code.

### Why separate agent processes

The transfer is a real socket stream, so `bytesTransferred` and transfer duration
are genuine measurements rather than a local file copy. Failure injection (kill the
destination, cut the stream mid-flight) is real rather than simulated. And moving a
worker to another host becomes a URL change.

### Boundary rule

The control plane knows only `{id, url}` per worker. It never knows about network
namespaces, TAP names, or `10.0.1.2`. When it needs a guest endpoint it asks the
agent. Every host-specific detail stays inside the agent — the only component that
changes for a real two-host deployment.

## Networking

Both workers present an **identical** guest-facing network, because the guest's IP
lives in snapshotted memory and Firecracker matches TAP devices by name. Network
namespaces make that possible on one host.

```
root ns --10.0.1.1--> [ fcw-a: vethA-n 10.0.1.2 --DNAT--> tap0 172.16.0.1 --> guest 172.16.0.2 ]
root ns --10.0.2.1--> [ fcw-b: vethB-n 10.0.2.2 --DNAT--> tap0 172.16.0.1 --> guest 172.16.0.2 ]
```

Per namespace: `tap0` at `172.16.0.1/30`, a veth pair to the root namespace, DNAT on
veth ingress to the guest, and MASQUERADE toward the TAP so replies return.

All iptables rules live **inside** namespaces, leaving the root firewall and
Docker's chains untouched. Deleting a namespace removes its rules and interfaces.

Guest networking is configured entirely by kernel boot argument, requiring no
userspace tooling in the guest:

```
ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off
```

Firecracker runs inside the namespace but drops to the invoking user via `setpriv`.
It needs no root: `/dev/kvm` is mode 0666 and the TAP is created with `user <uid>`.

## Assets and disk

Pinned by `make setup`:

| Asset | Version |
|---|---|
| firecracker | v1.16.1 |
| guest kernel | vmlinux 6.18.39 |
| rootfs | ubuntu-24.04.squashfs |
| CI prefix | `firecracker-ci/20260812-48f1b9fb52e9-0/` |

The squashfs is unpacked, the guest agent is baked in with a systemd unit, and the
result is packed into a 1 GB writable ext4. Both workers stage an identical copy.

**Disk state strategy: transfer the whole rootfs on every migration.** Simple and
always correct — no overlayfs, no boot-time risk, no lost-write window. The measured
cost is 1 GB per migration.

The transfer sits behind a `StateTransfer` interface so a chunked-delta
implementation can be added later without touching the state machine. Not built now.

## Migration state machine

```
preparing → pausing → snapshotting → transferring → restoring
          → resuming → verifying → cutover → fencing → completed
```

These strings are the `phase` values streamed to `migration.watch()`.

**Core invariant:** the source VM stays *paused but alive* until the destination
passes its health check. Rollback is therefore always `PATCH /vm {state:"Resumed"}`
on a VM that never moved — a path the spike exercised.

| Fails at | Recovery |
|---|---|
| `preparing` | Nothing touched, source still running. `503` |
| `pausing` | Source still running. Abort |
| `snapshotting` | Resume source, delete partial snapshot |
| `transferring` | Resume source, destination discards partials. One bounded retry first |
| `restoring` / `resuming` | Resume source, kill destination Firecracker, wipe destination dir |
| `verifying` | Resume source, tear down destination |
| `cutover` | Flip proxy back, resume source |
| `fencing` | **No rollback.** Destination is live; source is paused and serving nothing. Log, retry, alert |

Cutover is the point of no return. After it the system only moves forward — rolling
back would mean two live copies, violating "only one copy of the VM should be active
after cutover".

**Interrupted transfer** is caught by writing to `.partial` on the destination and
committing only on a byte-count match. A truncated stream can never become a
loadable snapshot.

**Repeated migration requests** are handled by a single-flight lock per sandbox. A
second `POST` while one is in flight returns `409` with the in-flight migration ID.
A repeated `Idempotency-Key` returns the original migration.

**Cleanup** runs in a `finally` on every terminal state: kill orphaned Firecracker
processes, remove snapshots from both sides, release the lock. A worker is either
"empty and clean" or "running exactly one VM", which is what makes A → B → A work
with no extra machinery.

## Proxy

```
client ──(outer TCP, never closed)──> proxy ──(inner TCP, replaced at cutover)──> guest
```

`ports.expose({guestPort: 8080})` allocates a stable host port. That port never
moves; only the inner target changes.

While the VM is paused the guest emits nothing, so the proxy has nothing to forward
and TCP backpressure handles the stall. Client→guest bytes get a small bounded
buffer flushed after cutover.

At cutover the proxy drops the dead inner connection and dials the destination's
guest endpoint. The outer socket is never closed.

**Known wrinkle:** after restore the guest still believes its old TCP connection is
open, since that state was in RAM. Firecracker's docs state connection state is not
guaranteed to survive. The guest accumulates one stuck writer thread per migration
until TCP timeout. Harmless at demo scale; documented rather than hidden.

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

Semantics chosen for what the README leaves open:

- IDs: `sb_<hex>`, `mig_<hex>` (a random hex token, not a nanoid)
- `Idempotency-Key` header on POSTs; a repeat returns the original result
- `409` on a second in-flight migration, carrying the existing migration ID
- Errors as `{error: {code, message}}` with real status codes
- Progress payload: `{phase, bytesTransferred, bytesTotal, startedAt, elapsedMs, error?}`

SSE rather than websockets — `migration.watch()` consumes it with plain `fetch`.

## SDK

TypeScript, matching the README's shape:

```ts
const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });
await sandbox.files.write("/opt/demo/server.py", serverSource);
await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
const port = await sandbox.ports.expose({ guestPort: 8080 });
const migration = await sandbox.migrate({ destination: "worker-b" });
for await (const progress of migration.watch()) {
  console.log(progress.phase, progress.bytesTransferred);
}
```

`memoryMb` defaults to 512 rather than the README's 2048 — guest RAM size is the
dominant term in pause time, and the host has 7 GB total.

## Guest side

Two small Python programs. Python because the README's own example uses
`python3 /opt/demo/server.py`, because the CI rootfs already ships it, and because
adding Node would grow an image we transfer on every migration.

**Guest agent** (~60 lines, baked into the rootfs, systemd unit, TCP listener
reachable only from its worker's namespace): writes files, runs commands. Needs no
migration awareness — a TCP listener survives restore, matching the documented
behaviour of vsock listen sockets.

**Counter server** (~60 lines) is *not* baked in. The demo writes it through
`files.write` as the README intends. It emits one JSON line per second:

```json
{"boot_id":"...","pid":417,"counter":38,"time":"2026-07-25T10:00:00Z"}
```

The counter is advanced by a background thread, not by the connection. This is
deliberate: the proxy opens a *new* inner connection after cutover, and a
per-connection counter would reset to zero and prove nothing.

## Configuration

`.env` for scalars, `config/workers.json` for the worker registry.

```bash
CONTROL_PLANE_PORT=8080
PROXY_PORT=9000
ASSETS_DIR=./assets
RUN_DIR=./run
```

```json
{ "workers": [
  { "id": "worker-a", "url": "http://127.0.0.1:7001" },
  { "id": "worker-b", "url": "http://127.0.0.1:7002" }
]}
```

No cloud credentials exist anywhere in the running system. The README forbids using
a provider's snapshot or migration API; we only borrow Linux hosts.

## Demo and metrics

`make demo` runs the README's sequence end to end and reports:

| Metric | Source |
|---|---|
| total migration time | control plane, `preparing` → `completed` |
| VM pause time | `pausing` → `resuming` |
| longest event gap | client-side max delta between consecutive events |
| bytes moved | agent-to-agent socket byte count |
| boot_id continuous | compared across the migration boundary |
| PID continuous | same |
| counter continuous | monotonic, never reset |

The client opens exactly one connection and never reopens it. Any reconnect in the
client would invalidate the demo, so the harness asserts a single connection.

## Tests

Covering the five scenarios the reviewers said they would run:

1. **Successful migration** — continuity of all three fields, one client connection
2. **Unavailable destination** — agent B down; migration fails at `preparing`, source
   never pauses, stream unbroken
3. **Interrupted state transfer** — stream killed mid-flight; destination rejects the
   partial, source resumes, stream continues
4. **Repeated migration request** — concurrent POSTs; exactly one migration runs, the
   second gets `409`
5. **A → B → A under load** — round trip with the client streaming throughout

Plus unit tests for the state machine's rollback matrix with a mocked agent.

## Local to two regions

Design already accommodates it; the changes are:

1. **Worker URLs** — point `config/workers.json` at internal IPs of two hosts. This is
   the only change to the control plane or SDK.
2. **Agent binds a routable interface** rather than loopback, firewalled to the peer
   and control plane.
3. **Guest endpoint indirection** — the agent already reports its guest endpoint, so
   it returns a host-forwarded port instead of a namespace address.
4. **Compatible hosts** — identical image and host kernel version (the docs are
   explicit that KVM state has different semantics across kernels), identical CPU
   model, pinned via `--min-cpu-platform`. Cross-vendor Intel↔AMD is unsupported. A
   Firecracker CPU template normalizes CPUID where generations differ.
5. **Transfer cost** — pause time is dominated by moving the memory file, so a
   cross-region hop of 512 MB is seconds, not milliseconds. zstd on the memory stream
   is the highest-leverage addition; a mostly idle guest compresses roughly 10×.
6. **Provisioning** — Terraform for two instances plus a control host with a static
   external IP as the stable client address.

## Out of scope

Per the README: multi-tenancy, differential snapshots, dirty-page pre-copy, demand
paging, raw guest TCP connection migration, zero downtime, a distributed scheduler,
large VMs, concurrent migrations.

## Decisions

| Decision | Reason |
|---|---|
| Separate worker agent processes | Honest transfer metrics, real failure injection, cloud portability for a URL change |
| Whole-rootfs transfer | Always correct, no overlayfs risk. Delta deferred behind an interface |
| 512 MB guests | Guest RAM is the pause-time budget; host has 7 GB |
| Network namespaces | Guest IP is in snapshotted memory and TAPs match by name, so both workers must present an identical network |
| Relative backing paths | Measured to satisfy Firecracker; frees workers from identical absolute layouts |
| Python in the guest | README's own example; already in the rootfs; Node would add ~100 MB to every transfer |
| TCP guest agent, not vsock | Same restore survivability, no vsock device or CID management |
| SSE for progress | Plain `fetch` consumes it; websockets are unnecessary |
| Full snapshots only | README requires a reliable full snapshot path and excludes diff/pre-copy |
