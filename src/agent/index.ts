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
