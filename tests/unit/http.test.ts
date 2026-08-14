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
});
