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

  it("rejects on premature socket close (not hangs)", async () => {
    dir = await mkdtemp(join(tmpdir(), "fcapi-"));
    const sock = join(dir, "fc.sock");
    server = createServer((req, res) => {
      res.writeHead(200);
      res.write("partial");
      // Destroy socket without ending response, simulating abrupt connection loss
      res.socket?.destroy();
    });
    await new Promise<void>((r) => server!.listen(sock, r));
    const api = new FcApi(sock);

    // Test must complete quickly with a timeout, not hang forever
    // Accept either "connection closed" or "socket hang up" — both indicate connection loss
    await expect(
      Promise.race([
        api.request("PATCH", "/vm", { state: "Paused" }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("request hung")), 2000)),
      ])
    ).rejects.toThrow(/connection closed before response completed|socket hang up/);
  });
});
