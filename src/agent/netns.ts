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

export async function destroyWorkerNamespace(ns: string, veth: string): Promise<void> {
  await exec("bash", [SCRIPT, "down", ns, veth]).catch(() => undefined);
}
