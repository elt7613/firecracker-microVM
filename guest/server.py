#!/usr/bin/env python3
"""Counter server that proves a microVM really migrated.

boot_id  - changes on every kernel boot, so a reboot is detectable
pid      - changes if the process restarts
counter  - resets to 0 if the process restarts

All three stay continuous across a snapshot/restore migration. The counter is
driven by a background thread rather than by the connection, so a client that
reconnects sees the value the process kept counting to, not a fresh start.
"""
import json
import os
import socket
import threading
import time

PORT = 8080

with open("/proc/sys/kernel/random/boot_id") as f:
    BOOT_ID = f.read().strip()
PID = os.getpid()

counter = 0


def tick():
    global counter
    while True:
        time.sleep(1)
        counter += 1


def event():
    return json.dumps(
        {
            "boot_id": BOOT_ID,
            "pid": PID,
            "counter": counter,
            "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
    )


def handle(conn):
    try:
        while True:
            conn.sendall((event() + "\n").encode())
            time.sleep(1)
    except OSError:
        pass
    finally:
        conn.close()


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", PORT))
    srv.listen(8)

    threading.Thread(target=tick, daemon=True).start()

    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
