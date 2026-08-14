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
