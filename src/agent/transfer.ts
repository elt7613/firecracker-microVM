import { createReadStream, createWriteStream } from "node:fs";
import { stat, rename, rm, readdir, open } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { HttpError } from "../shared/http.js";

export interface SendStateOptions {
  workDir: string;
  destUrl: string;
  sandboxId: string;
  files: string[];
  onProgress?: (bytesSoFar: number) => void;
}

/**
 * Streams each file to the destination agent over a real TCP socket, so the
 * reported byte count and duration are genuine measurements rather than the
 * page-cache artefact a local copy would produce.
 */
export async function sendState(opts: SendStateOptions): Promise<number> {
  let sent = 0;
  for (const name of opts.files) {
    const path = join(opts.workDir, name);
    const size = (await stat(path)).size;
    const stream = createReadStream(path, { highWaterMark: 1 << 20 });
    stream.on("data", (chunk: string | Buffer) => {
      const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      sent += len;
      opts.onProgress?.(sent);
    });

    const res = await fetch(`${opts.destUrl}/state/${opts.sandboxId}/${name}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "content-length": String(size) },
      body: stream as unknown as ReadableStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    if (!res.ok) {
      throw new HttpError(res.status, "transfer_failed", `sending ${name}: ${await res.text()}`);
    }
  }
  return sent;
}

/**
 * Always writes to `<name>.partial` - never to the name firecracker will load.
 * Counts bytes by checking file size after pipeline completes, avoiding the
 * flowing-mode problem of attaching a data listener before pipeline takes ownership.
 */
export async function receiveFile(req: Readable, workDir: string, name: string): Promise<number> {
  const partial = join(workDir, `${name}.partial`);
  await pipeline(req, createWriteStream(partial));
  const bytes = (await stat(partial)).size;
  return bytes;
}

/**
 * Promotes partials to their real names only when every size matches exactly,
 * then fsyncs so the destination firecracker reads committed bytes.
 */
export async function commitFiles(workDir: string, expected: Record<string, number>): Promise<void> {
  for (const [name, size] of Object.entries(expected)) {
    const partial = join(workDir, `${name}.partial`);
    const actual = await stat(partial).catch(() => undefined);
    if (!actual) throw new Error(`incomplete transfer: ${name}.partial is missing`);
    if (actual.size !== size) {
      throw new Error(`incomplete transfer: ${name} is ${actual.size} bytes, expected ${size}`);
    }
  }
  for (const name of Object.keys(expected)) {
    const partial = join(workDir, `${name}.partial`);
    const fh = await open(partial, "r+");
    await fh.sync();
    await fh.close();
    await rename(partial, join(workDir, name));
  }
}

export async function discardPartials(workDir: string): Promise<void> {
  const entries = await readdir(workDir).catch(() => [] as string[]);
  await Promise.all(
    entries.filter((f) => f.endsWith(".partial")).map((f) => rm(join(workDir, f), { force: true })),
  );
}
