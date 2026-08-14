import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createServer } from "node:http";
import { receiveFile, commitFiles, discardPartials, sendState } from "../../src/agent/transfer.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "xfer-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("state transfer", () => {
  it("writes an incoming stream to a .partial file", async () => {
    const bytes = await receiveFile(Readable.from([Buffer.from("hello world")]) as any, dir, "mem");
    expect(bytes).toBe(11);
    expect(existsSync(join(dir, "mem.partial"))).toBe(true);
    expect(existsSync(join(dir, "mem"))).toBe(false);
  });

  it("commits a partial only when the byte count matches", async () => {
    await receiveFile(Readable.from([Buffer.from("hello world")]) as any, dir, "mem");
    await commitFiles(dir, { mem: 11 });
    expect(existsSync(join(dir, "mem"))).toBe(true);
    expect(existsSync(join(dir, "mem.partial"))).toBe(false);
    expect((await readFile(join(dir, "mem"))).toString()).toBe("hello world");
  });

  it("refuses to commit a truncated transfer and leaves no loadable file", async () => {
    await receiveFile(Readable.from([Buffer.from("hell")]) as any, dir, "mem");
    await expect(commitFiles(dir, { mem: 11 })).rejects.toThrow(/incomplete/i);
    expect(existsSync(join(dir, "mem"))).toBe(false);
  });

  it("discards every partial", async () => {
    await receiveFile(Readable.from([Buffer.from("a")]) as any, dir, "mem");
    await receiveFile(Readable.from([Buffer.from("b")]) as any, dir, "vmstate");
    await discardPartials(dir);
    expect(existsSync(join(dir, "mem.partial"))).toBe(false);
    expect(existsSync(join(dir, "vmstate.partial"))).toBe(false);
  });

  it("sendState transfers files with exact byte count across all chunks", async () => {
    const sendDir = await mkdtemp(join(tmpdir(), "send-"));
    const receiveDir = await mkdtemp(join(tmpdir(), "recv-"));
    try {
      // Create a file larger than 1 MiB (highWaterMark) to span multiple chunks
      const content = Buffer.alloc(2 * 1024 * 1024, "test data");
      const testFile = join(sendDir, "large.bin");
      await writeFile(testFile, content);

      // Set up a local HTTP server that receives the file
      let receivedBytes = 0;
      let receivedContent: Buffer[] = [];
      const server = createServer(async (req, res) => {
        if (req.method === "POST" && req.url?.startsWith("/state/")) {
          try {
            receivedBytes = await receiveFile(req, receiveDir, "large.bin");
            res.writeHead(200);
            res.end();
          } catch (err) {
            res.writeHead(500);
            res.end(String(err));
          }
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      const port = await new Promise<number>((resolve) => {
        server.listen(0, () => resolve((server.address() as any).port));
      });

      try {
        // Send the file via sendState
        const sent = await sendState({
          workDir: sendDir,
          destUrl: `http://localhost:${port}`,
          sandboxId: "test-sb",
          files: ["large.bin"],
        });

        // Verify bytes sent match file size
        expect(sent).toBe(2 * 1024 * 1024);
        expect(receivedBytes).toBe(2 * 1024 * 1024);

        // Verify the received file matches byte-for-byte
        const received = await readFile(join(receiveDir, "large.bin.partial"));
        expect(received.length).toBe(content.length);
        expect(received.equals(content)).toBe(true);
      } finally {
        server.close();
      }
    } finally {
      await rm(sendDir, { recursive: true, force: true });
      await rm(receiveDir, { recursive: true, force: true });
    }
  });
});
