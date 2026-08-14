import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  body<T>(): Promise<T>;
}

type Handler = (ctx: RouteCtx) => Promise<unknown>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  private add(method: string, path: string, handler: Handler): void {
    this.routes.push({ method, segments: path.split("/").filter(Boolean), handler });
  }

  get(path: string, h: Handler): void { this.add("GET", path, h); }
  post(path: string, h: Handler): void { this.add("POST", path, h); }
  put(path: string, h: Handler): void { this.add("PUT", path, h); }

  private match(method: string, url: string): { route: Route; params: Record<string, string> } | undefined {
    const parts = url.split("?")[0].split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const seg = route.segments[i];
        if (seg.startsWith(":")) {
          try {
            params[seg.slice(1)] = decodeURIComponent(parts[i]);
          } catch {
            ok = false;
            break;
          }
        } else if (seg !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route, params };
    }
    return undefined;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let found: { route: Route; params: Record<string, string> } | undefined;
    try {
      found = this.match(req.method ?? "GET", req.url ?? "/");
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "bad_request", message: "malformed request" } }));
      }
      return;
    }
    if (!found) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: `no route for ${req.method} ${req.url}` } }));
      return;
    }
    const ctx: RouteCtx = {
      req, res,
      params: found.params,
      body: <T>() => readJson<T>(req),
    };
    try {
      const out = await found.route.handler(ctx);
      // A handler that writes the response itself (SSE, raw streams) returns undefined.
      if (res.writableEnded || out === undefined) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(500, "internal", String((err as Error)?.message ?? err));
      if (res.headersSent) {
        if (res.writable) res.end();
        return;
      }
      res.writeHead(e.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: e.code, message: e.message } }));
    }
  }
}

export function readJson<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({} as T);
      try { resolve(JSON.parse(raw) as T); } catch (e) { reject(new HttpError(400, "bad_json", String(e))); }
    });
    req.on("error", reject);
  });
}

export interface JsonRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function jsonRequest<T>(url: string, opts: JsonRequestOptions = {}): Promise<T> {
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    if (!res.ok) {
      throw new HttpError(res.status, "http_error", text);
    }
    throw new HttpError(502, "bad_json", text);
  }
  if (!res.ok) {
    const code = (parsed as any)?.error?.code ?? "http_error";
    const message = (parsed as any)?.error?.message ?? text;
    throw new HttpError(res.status, code, message);
  }
  return parsed as T;
}
