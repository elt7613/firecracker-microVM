import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server, connect } from "node:net";
import { TcpProxy } from "../../src/control/proxy.js";

const servers: Server[] = [];
let proxy: TcpProxy | undefined;

/** A backend that emits "<label>:<n>" every 100ms on any connection. */
async function backend(label: string, start = 0): Promise<number> {
  let n = start;
  const s = createServer((sock) => {
    const t = setInterval(() => sock.write(`${label}:${n++}\n`), 100);
    sock.on("close", () => clearInterval(t));
    sock.on("error", () => clearInterval(t));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}

afterEach(async () => {
  await proxy?.closeAll();
  servers.splice(0).forEach((s) => s.close());
});

describe("TcpProxy", () => {
  it("forwards backend data to the client", async () => {
    const port = await backend("A");
    proxy = new TcpProxy();
    const hostPort = await proxy.expose("sb_1", 8080, "127.0.0.1", port);

    const received = await new Promise<string>((resolve) => {
      const c = connect(hostPort, "127.0.0.1");
      let buf = "";
      c.on("data", (d) => { buf += d.toString(); if (buf.includes("A:1")) { c.end(); resolve(buf); } });
    });
    expect(received).toContain("A:0");
  });

  it("keeps the client socket open across a retarget", async () => {
    const portA = await backend("A");
    const portB = await backend("B", 50);
    proxy = new TcpProxy();
    const hostPort = await proxy.expose("sb_1", 8080, "127.0.0.1", portA);

    const client = connect(hostPort, "127.0.0.1");
    let buf = "";
    let closed = false;
    client.on("data", (d) => { buf += d.toString(); });
    client.on("close", () => { closed = true; });

    await new Promise((r) => setTimeout(r, 300));
    expect(buf).toContain("A:");

    await proxy.retarget("sb_1", "127.0.0.1", portB);
    await new Promise((r) => setTimeout(r, 400));

    expect(buf).toContain("B:50");     // new backend's data arrived
    expect(closed).toBe(false);        // outer socket never closed
    client.destroy();
  });

  it("reuses the same host port after retarget", async () => {
    const portA = await backend("A");
    const portB = await backend("B");
    proxy = new TcpProxy();
    const hostPort = await proxy.expose("sb_1", 8080, "127.0.0.1", portA);
    await proxy.retarget("sb_1", "127.0.0.1", portB);
    expect(proxy.hostPortFor("sb_1")).toBe(hostPort);
  });
});
