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
