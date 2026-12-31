#!/usr/bin/env python3
"""Integration test for bridge/hdzero_bridge.py using its simulated backend."""

from __future__ import annotations

import base64
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = 8791
BASE = f"http://127.0.0.1:{PORT}"

failures: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        print(f"PASS  {name}")
    else:
        failures.append(name)
        print(f"FAIL  {name} {detail}")


def post(path: str, payload: dict | None = None, timeout: float = 10.0) -> dict:
    data = json.dumps(payload or {}).encode()
    request = urllib.request.Request(
        BASE + path, data=data, headers={"content-type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode())


def get(path: str, timeout: float = 5.0) -> dict:
    with urllib.request.urlopen(BASE + path, timeout=timeout) as response:
        return json.loads(response.read().decode())


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def unb64(text: str) -> bytes:
    return base64.b64decode(text)


def wait_for_server(process: subprocess.Popen, deadline: float = 10.0) -> bool:
    end = time.time() + deadline
    while time.time() < end:
        if process.poll() is not None:
            return False
        try:
            get("/api/ping", timeout=0.5)
            return True
        except Exception:  # noqa: BLE001
            time.sleep(0.1)
    return False


def main() -> int:
    process = subprocess.Popen(
        [sys.executable, str(ROOT / "bridge" / "hdzero_bridge.py"), "--mock", "--port", str(PORT)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        if not wait_for_server(process):
            print("bridge did not start")
            out = process.stdout.read() if process.stdout else ""
            print(out)
            return 1

        ping = get("/api/ping")
        check("ping reports the service", ping.get("service") == "hdzero-bridge", str(ping))
        check("ping reports mock backend", ping.get("backend") == "mock", str(ping))
        check("device starts closed", ping.get("deviceOpen") is False, str(ping))

        opened = post("/api/open", {"profile": "vtx"})
        check("open succeeds", opened.get("ok") is True and opened.get("opened") is True, str(opened))

        # CORS preflight must be accepted for cross origin pages.
        request = urllib.request.Request(
            BASE + "/api/open",
            method="OPTIONS",
            headers={"Origin": "https://example.com", "Access-Control-Request-Method": "POST"},
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            check("OPTIONS preflight", response.status == 204, str(response.status))
            check(
                "CORS header present",
                response.headers.get("Access-Control-Allow-Origin") == "*",
                str(dict(response.headers)),
            )

        # CH341SetOutput for the VTX programmer + JEDEC id read.
        check("setOutput", post("/api/setOutput", {"enable": 3, "dir": 0x0000FF00, "data": 0x00004300}).get("ok") is True)
        read = post("/api/spiTransfer", {"cs": 0, "data": b64(bytes([0x9F] * 6))})
        check("spiTransfer returns data", read.get("ok") is True, str(read))
        result = unb64(read["data"])
        jedec = (result[1] << 16) | (result[2] << 8) | result[3]
        check("flash id is 0xEF4014", jedec == 0xEF4014, f"got 0x{jedec:06X}")

        # Batch: write enable, program 4 bytes at 0x20, disable, delay, then read back.
        program = bytes([0x02, 0x00, 0x00, 0x20, 0xDE, 0xAD, 0xBE, 0xEF])
        readback = bytes([0x03, 0x00, 0x00, 0x20, 0xFF, 0xFF, 0xFF, 0xFF])
        batch = post(
            "/api/spiBatch",
            {
                "cs": 0,
                "items": [
                    {"data": b64(bytes([0x06]))},
                    {"data": b64(program)},
                    {"data": b64(bytes([0x04]))},
                    {"delay": 5},
                    {"data": b64(readback)},
                ],
            },
        )
        check("spiBatch result count", len(batch.get("results", [])) == 5, str(batch))
        if batch.get("ok") and len(batch.get("results", [])) == 5:
            last = unb64(batch["results"][4])
            check("page program + read back", last[4:8] == b"\xDE\xAD\xBE\xEF", last.hex())

        # I2C monitor registers.
        check("i2cWrite", post("/api/i2cWrite", {"dev": 0x65, "reg": 0x14, "value": 201}).get("ok") is True)
        value = post("/api/i2cRead", {"dev": 0x65, "reg": 0x22}).get("value")
        check("i2cRead reflects the write", value == 201, f"got {value}")
        version = post("/api/i2cRead", {"dev": 0x65, "reg": 0xFF}).get("value")
        check("i2cRead fpga version", version == 0x31, f"got {version}")

        # Errors are reported as JSON, not HTTP failures.
        bad = post("/api/nope", {})
        check("unknown endpoint reports an error", bad.get("ok") is False and bad.get("code") == "NOT_FOUND", str(bad))

        closed = post("/api/close", {})
        check("close succeeds", closed.get("ok") is True and closed.get("opened") is False, str(closed))

        after = post("/api/spiTransfer", {"cs": 0, "data": b64(bytes([0x9F] * 6))})
        check("operations after close fail cleanly", after.get("ok") is False, str(after))
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()

    print()
    if failures:
        print(f"BRIDGE TESTS FAILED: {', '.join(failures)}")
        return 1
    print("BRIDGE TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
