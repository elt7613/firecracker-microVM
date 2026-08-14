import { spawn, ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";

export interface SpawnFcOptions {
  ns: string;
  cwd: string;
  firecrackerPath: string;
  uid: number;
  gid: number;
  consoleLogPath: string;
}

/**
 * Firecracker runs INSIDE the namespace but drops back to the invoking user.
 * It needs no root: /dev/kvm is 0666 and the tap was created with `user <uid>`.
 * cwd is the worker directory so every backing-file path can stay relative,
 * which is what the destination needs on restore.
 */
export function spawnFirecracker(opts: SpawnFcOptions): ChildProcess {
  const log = createWriteStream(opts.consoleLogPath, { flags: "a" });
  const child = spawn(
    "ip",
    [
      "netns", "exec", opts.ns,
      "setpriv", `--reuid=${opts.uid}`, `--regid=${opts.gid}`, "--clear-groups",
      opts.firecrackerPath, "--api-sock", "fc.sock",
    ],
    { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

export async function killProcess(child: ChildProcess, graceMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((r) => child.once("exit", () => r(true))),
    new Promise<boolean>((r) => setTimeout(() => r(false), graceMs)),
  ]);
  if (!exited) child.kill("SIGKILL");
}
