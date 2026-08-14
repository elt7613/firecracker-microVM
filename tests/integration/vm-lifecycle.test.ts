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
