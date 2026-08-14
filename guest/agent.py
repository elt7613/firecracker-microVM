#!/usr/bin/env python3
"""Guest agent. Accepts one JSON request per line and replies with one JSON line.

Needs no migration awareness: a TCP listener survives snapshot/restore, matching
the documented behaviour of vsock listen sockets. Open connections do not
survive, so every request uses a fresh connection.
"""
import base64
import json
import os
import socket
import subprocess
import threading

PORT = 52123


def handle_request(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True, "pid": os.getpid()}
    if op == "write":
        path = req["path"]
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(base64.b64decode(req["content_b64"]))
        if req.get("mode"):
            os.chmod(path, int(req["mode"], 8))
        return {"ok": True, "path": path, "bytes": os.path.getsize(path)}
    if op == "exec":
        cmd = req["command"]
        if req.get("background"):
            p = subprocess.Popen(
                cmd, shell=True, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True,
            )
            return {"ok": True, "pid": p.pid, "background": True}
        p = subprocess.run(cmd, shell=True, capture_output=True, timeout=60)
        return {
            "ok": p.returncode == 0,
            "exit_code": p.returncode,
            "stdout": p.stdout.decode("utf8", "replace"),
            "stderr": p.stderr.decode("utf8", "replace"),
        }
    return {"ok": False, "error": "unknown op: %s" % op}


def serve_conn(conn):
    try:
        buf = b""
        while b"\n" not in buf:
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
        try:
            resp = handle_request(json.loads(buf.split(b"\n", 1)[0]))
        except Exception as exc:  # never let one bad request kill the agent
            resp = {"ok": False, "error": str(exc)}
        conn.sendall((json.dumps(resp) + "\n").encode())
    finally:
        conn.close()


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", PORT))
    srv.listen(16)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=serve_conn, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
