import { connect } from "node:net";

export interface GuestResponse {
  ok: boolean;
  error?: string;
  pid?: number;
  bytes?: number;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
}

export class GuestClient {
  constructor(private readonly host: string, private readonly port = 52123) {}

  private send(req: unknown, timeoutMs = 15_000): Promise<GuestResponse> {
    return new Promise((resolve, reject) => {
      const sock = connect({ host: this.host, port: this.port });
      let buf = "";
      const fail = (e: Error) => { sock.destroy(); reject(e); };
      sock.setTimeout(timeoutMs, () => fail(new Error(`guest agent timeout after ${timeoutMs}ms`)));
      sock.on("error", fail);
      sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
      sock.on("data", (d) => {
        buf += d.toString();
        if (!buf.includes("\n")) return;
        sock.end();
        try { resolve(JSON.parse(buf.split("\n")[0]) as GuestResponse); }
        catch (e) { reject(new Error(`bad guest response: ${buf}`)); }
      });
      sock.on("close", () => { if (!buf) reject(new Error("guest agent closed without replying")); });
    });
  }

  private async expectOk(req: unknown, timeoutMs?: number): Promise<GuestResponse> {
    const res = await this.send(req, timeoutMs);
    if (!res.ok) throw new Error(res.error ?? "guest agent reported failure");
    return res;
  }

  async ping(timeoutMs = 2000): Promise<boolean> {
    try { await this.expectOk({ op: "ping" }, timeoutMs); return true; }
    catch { return false; }
  }

  async writeFile(path: string, content: string, mode?: string): Promise<GuestResponse> {
    return this.expectOk({
      op: "write", path,
      content_b64: Buffer.from(content, "utf8").toString("base64"),
      ...(mode ? { mode } : {}),
    });
  }

  async runCommand(command: string, background: boolean): Promise<GuestResponse> {
    return this.expectOk({ op: "exec", command, background }, background ? 15_000 : 65_000);
  }
}
