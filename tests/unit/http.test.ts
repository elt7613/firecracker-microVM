import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:http";
import { Router, jsonRequest, HttpError } from "../../src/shared/http.js";

let server: Server | undefined;

async function listen(router: Router): Promise<string> {
  server = createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const addr = server!.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(() => server?.close());

describe("Router", () => {
  it("routes and returns json", async () => {
    const r = new Router();
    r.get("/hello", async () => ({ msg: "hi" }));
    const base = await listen(r);
    expect(await jsonRequest<{ msg: string }>(`${base}/hello`)).toEqual({ msg: "hi" });
  });

  it("extracts path params", async () => {
    const r = new Router();
    r.get("/things/:id/sub/:sub", async (ctx) => ctx.params);
    const base = await listen(r);
    expect(await jsonRequest(`${base}/things/abc/sub/9`)).toEqual({ id: "abc", sub: "9" });
  });

  it("parses a json body", async () => {
    const r = new Router();
    r.post("/echo", async (ctx) => await ctx.body());
    const base = await listen(r);
    const out = await jsonRequest(`${base}/echo`, { method: "POST", body: { a: 1 } });
    expect(out).toEqual({ a: 1 });
  });

  it("maps HttpError to its status and surfaces it to the caller", async () => {
    const r = new Router();
    r.get("/boom", async () => { throw new HttpError(409, "conflict", "already running"); });
    const base = await listen(r);
    await expect(jsonRequest(`${base}/boom`)).rejects.toMatchObject({
      status: 409, code: "conflict",
    });
  });

  it("returns 404 for unknown routes", async () => {
    const base = await listen(new Router());
    await expect(jsonRequest(`${base}/nope`)).rejects.toMatchObject({ status: 404 });
  });

  it("allows handlers to write their own response and return undefined", async () => {
    const r = new Router();
    r.get("/custom", async (ctx) => {
      ctx.res.writeHead(200, { "content-type": "text/plain" });
      ctx.res.write("custom response");
      ctx.res.end();
      return undefined;
    });
    const base = await listen(r);
    const res = await fetch(`${base}/custom`);
    const text = await res.text();
    expect(text).toBe("custom response");
  });

  it("handles errors from SSE handlers that write headers without crashing", async () => {
    const r = new Router();
    r.get("/sse", async (ctx) => {
      ctx.res.writeHead(200, { "content-type": "text/event-stream" });
      ctx.res.write("data: chunk\n\n");
      throw new HttpError(500, "stream_error", "stream failed");
    });
    const base = await listen(r);
    // This should not throw an unhandled rejection or crash the process.
    // The error happened after headers were sent, so the response should just end.
    try {
      await fetch(`${base}/sse`);
    } catch {
      // Request may fail due to premature connection close, which is fine.
    }
    // If we get here, the process didn't crash, which is the goal.
    expect(true).toBe(true);
  });
});
