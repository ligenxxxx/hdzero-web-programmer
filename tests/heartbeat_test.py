#!/usr/bin/env python3
"""Measures the monitor heartbeat rate in a real browser (real timers, simulated device)."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_PORT = 8804
REPORT_PORT = 8805
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

result: dict = {}
done = threading.Event()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        try:
            result.update(json.loads(self.rfile.read(length).decode()))
        except Exception:  # noqa: BLE001
            result.update({"ok": False, "text": "bad payload"})
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", "0")
        self.end_headers()
        done.set()


def main() -> int:
    server = ThreadingHTTPServer(("127.0.0.1", REPORT_PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    static = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(APP_PORT), "--bind", "127.0.0.1", "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    profile = tempfile.mkdtemp()
    chrome = None
    try:
        time.sleep(0.8)
        url = f"http://127.0.0.1:{APP_PORT}/tests/heartbeat.html?report=http://127.0.0.1:{REPORT_PORT}/report"
        chrome = subprocess.Popen(
            [CHROME, "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-crash-reporter",
             "--no-first-run", "--no-default-browser-check", f"--user-data-dir={profile}", url],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if not done.wait(timeout=90):
            print("timed out waiting for the heartbeat measurement")
            return 1
        print(result.get("text", "(no output)"))
        rate = result.get("rate")
        if rate is not None:
            print(f"\nresult: {rate:.2f} Hz (expected 10.00)")
        return 0 if result.get("ok") else 1
    finally:
        if chrome:
            chrome.terminate()
        static.terminate()
        server.shutdown()


if __name__ == "__main__":
    sys.exit(main())
