import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { receiveFile, commitFiles, discardPartials } from "../../src/agent/transfer.js";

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
});
