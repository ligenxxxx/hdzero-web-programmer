#!/usr/bin/env python3
"""
Runs the real-hardware monitor test in headless Chrome.

Requires a programmer + monitor plugged in and the local bridge running:

    python3 bridge/hdzero_bridge.py --backend libusb   # macOS / Linux
    python3 bridge/hdzero_bridge.py                    # Windows with the WCH driver
    python3 tests/hardware_monitor_test.py

Unlike the other browser tests this one must not run under virtual time (the monitor
applies settings on ~100 ms heartbeat ticks), so the page posts its result back to a
small HTTP server started here.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_PORT = 8800
REPORT_PORT = 8801
BRIDGE = "http://127.0.0.1:8765"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

result: dict = {}
done = threading.Event()


class ReportHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # quiet
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        try:
            result.update(json.loads(body.decode()))
        except Exception:  # noqa: BLE001
            result.update({"ok": False, "text": body.decode(errors="replace")})
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()
        done.set()


def main() -> int:
    # bridge must be running
    try:
        with urllib.request.urlopen(f"{BRIDGE}/api/ping", timeout=2) as response:
            ping = json.loads(response.read())
        print(f"bridge: {ping.get('backend')} on {ping.get('platform')}")
    except Exception as exc:  # noqa: BLE001
        print(f"local bridge is not running at {BRIDGE}: {exc}")
        print("start it with: python3 bridge/hdzero_bridge.py")
        return 2

    report_server = ThreadingHTTPServer(("127.0.0.1", REPORT_PORT), ReportHandler)
    threading.Thread(target=report_server.serve_forever, daemon=True).start()

    static = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(APP_PORT), "--bind", "127.0.0.1", "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    profile = tempfile.mkdtemp()
    chrome = None
    try:
        time.sleep(0.8)
        url = (
            f"http://127.0.0.1:{APP_PORT}/tests/hardware-monitor.html"
            f"?report=http://127.0.0.1:{REPORT_PORT}/report&bridge={BRIDGE}"
        )
        chrome = subprocess.Popen(
            [
                CHROME, "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-crash-reporter",
                "--no-first-run", "--no-default-browser-check", f"--user-data-dir={profile}", url,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if not done.wait(timeout=90):
            print("timed out waiting for the page to report")
            return 1
        print(result.get("text", "(no output)"))
        return 0 if result.get("ok") else 1
    finally:
        if chrome:
            chrome.terminate()
        static.terminate()
        report_server.shutdown()


if __name__ == "__main__":
    sys.exit(main())
