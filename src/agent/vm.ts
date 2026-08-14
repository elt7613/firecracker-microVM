import { copyFile, stat, rm, mkdir, chown } from "node:fs/promises";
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
const GUEST_BOOT_TIMEOUT_MS = 60_000;

export interface VmManagerOptions {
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

  constructor(private readonly o: VmManagerOptions) {}

  isRunning(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  guest(): GuestClient {
    return new GuestClient(this.o.guestHost);
  }

  /**
   * The agent runs as root (network namespaces need it) but firecracker is
   * dropped to the invoking user via setpriv. Anything we create for it must
   * therefore be owned by that user, or firecracker cannot create its API
   * socket, write its snapshot files, or open the rootfs read-write - it exits
   * immediately and the socket never appears.
   */
  private async giveToFirecracker(path: string): Promise<void> {
    await chown(path, this.o.uid, this.o.gid).catch((err) => {
      // A failure here means firecracker's API socket never appears (it can't
      // create it, write snapshot files, or open the rootfs read-write) - the
      // eventual waitForSocket() timeout is otherwise the only symptom, with
      // no clue why. Log the real cause.
      console.error(`[vm] failed to chown ${path} to ${this.o.uid}:${this.o.gid}:`, err);
    });
  }

  private async startProcess(): Promise<FcApi> {
    await mkdir(this.o.workDir, { recursive: true });
    await this.giveToFirecracker(this.o.workDir);
    await rm(join(this.o.workDir, "fc.sock"), { force: true });
    const child = spawnFirecracker({
      ns: this.o.ns,
      cwd: this.o.workDir,
      firecrackerPath: join(this.o.assetsDir, "firecracker"),
      uid: this.o.uid,
      gid: this.o.gid,
      consoleLogPath: join(this.o.workDir, "console.log"),
    });
    this.child = child;
    try {
      const api = new FcApi(join(this.o.workDir, "fc.sock"));
      await api.waitForSocket();
      this.api = api;
      return api;
    } catch (err) {
      // Don't leak a firecracker process that never became reachable - a
      // failed boot must not leave an orphan holding tap0.
      await killProcess(child);
      if (this.child === child) this.child = undefined;
      throw err;
    }
  }

  /** Boot a fresh VM. Backing paths are RELATIVE to the worker's cwd. */
  async boot(sandboxId: string, spec: SandboxSpec): Promise<void> {
    if (this.isRunning()) {
      throw new Error("a firecracker process is already running on this worker - kill/wipe it first");
    }
    await mkdir(this.o.workDir, { recursive: true });
    await this.giveToFirecracker(this.o.workDir);
    await copyFile(join(this.o.assetsDir, "rootfs.ext4"), join(this.o.workDir, "rootfs.ext4"));
    await this.giveToFirecracker(join(this.o.workDir, "rootfs.ext4"));

    const api = await this.startProcess();
    await api.putBootSource(join(this.o.assetsDir, "vmlinux"), BOOT_ARGS);
    await api.putDrive("rootfs", "rootfs.ext4", true, false);
    await api.putMachineConfig(spec.vcpu, spec.memoryMb);
    await api.putNetworkInterface("eth0", GUEST_MAC, TAP);
    await api.instanceStart();

    // InstanceStart only means the vCPUs are running. The guest still has to
    // boot Linux and start its agent, which takes a couple of seconds - so
    // returning here would hand back a sandbox that refuses the very next
    // request. boot() resolves only once the guest can actually accept work.
    await this.waitForGuest(GUEST_BOOT_TIMEOUT_MS);
  }

  /** Poll the in-guest agent until it answers, or give up. */
  private async waitForGuest(timeoutMs: number): Promise<void> {
    const guest = this.guest();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await guest.ping(1000)) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(
      `guest agent did not answer on ${this.o.guestHost}:52123 within ${timeoutMs}ms ` +
        `(see ${join(this.o.workDir, "console.log")})`,
    );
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
    if (this.isRunning()) {
      throw new Error("a firecracker process is already running on this worker - kill/wipe it first");
    }
    // The transferred files were written by the agent as root. Firecracker runs
    // as the invoking user and needs rootfs.ext4 read-write, so hand all three
    // over before starting it.
    for (const f of ["vmstate", "mem", "rootfs.ext4"]) {
      await this.giveToFirecracker(join(this.o.workDir, f));
    }
    const api = await this.startProcess();
    await api.loadSnapshot("vmstate", "mem");
  }

  async kill(): Promise<void> {
    if (this.child) await killProcess(this.child);
    this.child = undefined;
    this.api = undefined;
  }

  /** Leave the worker empty and clean so it can immediately serve as a destination. */
  async wipe(): Promise<void> {
    await this.kill();
    await rm(this.o.workDir, { recursive: true, force: true });
  }
}
