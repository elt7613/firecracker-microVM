import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:net";
import { GuestClient } from "../../src/agent/guest.js";

let server: Server | undefined;

async function fakeGuest(reply: (req: any) => unknown): Promise<number> {
  server = createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      if (!buf.includes("\n")) return;
      const req = JSON.parse(buf.split("\n")[0]);
      sock.end(JSON.stringify(reply(req)) + "\n");
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return (server!.address() as { port: number }).port;
}

afterEach(() => server?.close());

describe("GuestClient", () => {
  it("base64-encodes file content and sends the mode", async () => {
    let seen: any;
    const port = await fakeGuest((req) => { seen = req; return { ok: true, bytes: 5 }; });
    await new GuestClient("127.0.0.1", port).writeFile("/opt/demo/server.py", "hello", "0755");

    expect(seen.op).toBe("write");
    expect(seen.path).toBe("/opt/demo/server.py");
    expect(Buffer.from(seen.content_b64, "base64").toString()).toBe("hello");
    expect(seen.mode).toBe("0755");
  });

  it("returns the pid for a background command", async () => {
    const port = await fakeGuest(() => ({ ok: true, pid: 417, background: true }));
    const out = await new GuestClient("127.0.0.1", port).runCommand("python3 x.py", true);
    expect(out.pid).toBe(417);
  });

  it("throws when the guest reports failure", async () => {
    const port = await fakeGuest(() => ({ ok: false, error: "no such file" }));
    await expect(new GuestClient("127.0.0.1", port).runCommand("bad", false))
      .rejects.toThrow(/no such file/);
  });
});
