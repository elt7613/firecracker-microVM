import { describe, it, expect, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensureWorkerNamespace, destroyWorkerNamespace } from "../../src/agent/netns.js";

const exec = promisify(execFile);
const isRoot = process.getuid?.() === 0;
const d = isRoot ? describe : describe.skip;

d("netns", () => {
  afterAll(async () => { await destroyWorkerNamespace("test-ns", "vethT-h"); });

  it("creates a namespace with tap0 at 172.16.0.1 and a reachable veth", async () => {
    await ensureWorkerNamespace({ ns: "test-ns", veth: "vethT-h", peer: "vethT-n", octet: 99, uid: 1000 });

    const { stdout: taps } = await exec("ip", ["netns", "exec", "test-ns", "ip", "-o", "addr", "show", "tap0"]);
    expect(taps).toContain("172.16.0.1/30");

    const { stdout: root } = await exec("ip", ["-o", "addr", "show", "vethT-h"]);
    expect(root).toContain("10.0.99.1/24");
  });

  it("is idempotent - a second call succeeds", async () => {
    await ensureWorkerNamespace({ ns: "test-ns", veth: "vethT-h", peer: "vethT-n", octet: 99, uid: 1000 });
    const { stdout } = await exec("ip", ["netns", "list"]);
    expect(stdout).toContain("test-ns");
  });

  it("leaves no trace after destroy", async () => {
    await destroyWorkerNamespace("test-ns", "vethT-h");
    const { stdout } = await exec("ip", ["netns", "list"]);
    expect(stdout).not.toContain("test-ns");
  });
});
