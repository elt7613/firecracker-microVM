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
  // Without this, a failure to open the log file (or any other stream error)
  // is an unhandled 'error' event and kills the agent process.
  log.on("error", (err) => console.error(`[vm] console log stream error (${opts.consoleLogPath}):`, err));

  const child = spawn(
    "ip",
    [
      "netns", "exec", opts.ns,
      "setpriv", `--reuid=${opts.uid}`, `--regid=${opts.gid}`, "--clear-groups",
      opts.firecrackerPath, "--api-sock", "fc.sock",
    ],
    { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  // Without this, a spawn failure (e.g. `ip` missing from PATH) is an
  // unhandled 'error' event on the child and kills the agent process.
  child.on("error", (err) => console.error(`[vm] failed to spawn firecracker in netns ${opts.ns}:`, err));
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  // Close the log stream once there is nothing left to write to it - otherwise
  // every spawn leaks one open file descriptor for the lifetime of the agent.
  child.once("exit", () => log.end());
  return child;
}

export async function killProcess(child: ChildProcess, graceMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((r) => child.once("exit", () => r(true))),
    new Promise<boolean>((r) => setTimeout(() => r(false), graceMs)),
  ]);
  if (!exited) {
    child.kill("SIGKILL");
    // Wait for the actual exit - without this, wipe() can rm -rf the working
    // directory while firecracker still holds `mem` open, e.g. mid-flush.
    await new Promise<void>((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      child.once("exit", () => r());
    });
  }
}
