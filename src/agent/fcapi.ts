import { request as httpRequest } from "node:http";
import { stat } from "node:fs/promises";
import { HttpError } from "../shared/http.js";

export class FcApi {
  constructor(private readonly socketPath: string) {}

  request(method: string, path: string, body: unknown): Promise<void> {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      let settled = false;
      let endFired = false;
      const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };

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
          res.on("error", (err) => settle(() => reject(err)));
          res.on("end", () => {
            endFired = true;
            const text = Buffer.concat(chunks).toString();
            if ((res.statusCode ?? 500) >= 400) {
              let msg = text;
              try { msg = JSON.parse(text).fault_message ?? text; } catch { /* keep raw */ }
              settle(() => reject(new HttpError(res.statusCode ?? 500, "firecracker_error", `${method} ${path}: ${msg}`)));
            } else settle(() => resolve());
          });
          res.on("close", () => {
            if (!endFired) settle(() => reject(new Error(`${method} ${path}: connection closed before response completed`)));
          });
        },
      );
      req.on("error", (err) => settle(() => reject(err)));
      req.end(payload);
    });
  }

  async waitForSocket(timeoutMs = 6000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try { await stat(this.socketPath); return; } catch (err) { lastError = err; await new Promise((r) => setTimeout(r, 50)); }
    }
    const cause = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`firecracker api socket never appeared: ${this.socketPath} (last error: ${cause})`);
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
