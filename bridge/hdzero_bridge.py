#!/usr/bin/env python3
"""
HDZero web programmer - local CH341 bridge.

Why this exists
---------------
WebUSB can only drive a device that is bound to a WinUSB (or libusb compatible)
driver.  Windows machines that already have the WCH CH341 driver installed own the
device through CH341WDM.SYS, so the browser cannot claim it.  This tiny helper keeps
using the proven CH341DLL.DLL calls from the original Python application and exposes
them to the web page over HTTP on 127.0.0.1.

Usage
-----
    python bridge/hdzero_bridge.py                 # auto detect DLL, port 8765
    python bridge/hdzero_bridge.py --port 9000
    python bridge/hdzero_bridge.py --mock          # no hardware, simulated device

The page finds it automatically (auto detect) or when "Local bridge" is selected.

Requires Python 3.8+, no third party packages.
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import ctypes.util
import json
import os
import platform
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "1.0.0"
DEFAULT_PORT = 8765
DEFAULT_HOST = "127.0.0.1"

# CH341 command/status values (kept in sync with web/src/transport/webusb.js)
FLASH_CMD_READ_STATUS = 0x05
FLASH_CMD_JEDEC_ID = 0x9F
FLASH_CMD_READ_DATA = 0x03
FLASH_CMD_PAGE_PROGRAM = 0x02
FLASH_CMD_WRITE_ENABLE = 0x06
FLASH_CMD_WRITE_DISABLE = 0x04
FLASH_CMD_SECTOR_ERASE = 0x20
FLASH_CMD_BLOCK_ERASE = 0xD8
FLASH_CMD_CHIP_ERASE = 0xC7


APP_PAGE_NAME = "HDZeroProgrammer.html"


def find_app_page() -> Path | None:
    """Locate HDZeroProgrammer.html: next to the script/exe, one level up, or bundled."""
    roots = []
    if getattr(sys, "_MEIPASS", None):  # PyInstaller onefile
        roots.append(Path(sys._MEIPASS))
    if getattr(sys, "frozen", False):
        roots.append(Path(sys.executable).resolve().parent)
    roots.append(Path(__file__).resolve().parent)
    roots.append(Path(__file__).resolve().parent.parent)
    for root in roots:
        page = root / APP_PAGE_NAME
        if page.is_file():
            return page
    return None


class BridgeError(Exception):
    def __init__(self, message: str, code: str = "BRIDGE_ERROR", disconnected: bool = False):
        super().__init__(message)
        self.code = code
        self.disconnected = disconnected


# --------------------------------------------------------------------------- DLL backend


def _is_64bit() -> bool:
    return ctypes.sizeof(ctypes.c_void_p) == 8


def find_dll(explicit: str | None = None) -> Path | None:
    """Locate the WCH CH341 DLL matching the Python interpreter bitness."""
    names = ["CH341DLLA64.DLL", "CH341DLL.DLL"] if _is_64bit() else ["CH341DLL.DLL"]
    here = Path(__file__).resolve().parent
    roots = []
    if explicit:
        roots.append(Path(explicit).expanduser())
    roots.extend(
        [
            here,
            here.parent / "hdzero_programmer" / "resource" / "driver",
            Path(os.environ.get("WINDIR", r"C:\Windows")) / "System32",
            Path(os.environ.get("WINDIR", r"C:\Windows")) / "SysWOW64",
        ]
    )
    for root in roots:
        if root.is_file():
            return root
        for name in names:
            candidate = root / name
            if candidate.is_file():
                return candidate
    return None


class DllBackend:
    """Thin wrapper around CH341DLL.DLL - same calls as hdzero_programmer/ch341.py."""

    name = "ch341dll"

    def __init__(self, dll_path: Path):
        if os.name != "nt":
            raise BridgeError("CH341DLL.DLL requires Windows.", code="PLATFORM")
        self.dll_path = dll_path
        self.dll = ctypes.WinDLL(str(dll_path))
        self.index = 0
        self.opened = False
        self._configure()

    def _configure(self) -> None:
        dll = self.dll
        uint = ctypes.c_ulong
        # OpenDevice returns a handle / negative error value.
        dll.CH341OpenDevice.argtypes = [uint]
        dll.CH341OpenDevice.restype = ctypes.c_void_p
        dll.CH341CloseDevice.argtypes = [uint]
        dll.CH341CloseDevice.restype = None
        dll.CH341SetStream.argtypes = [uint, uint]
        dll.CH341SetStream.restype = ctypes.c_bool
        dll.CH341SetOutput.argtypes = [uint, uint, uint, uint]
        dll.CH341SetOutput.restype = ctypes.c_bool
        dll.CH341StreamSPI4.argtypes = [uint, uint, uint, ctypes.c_void_p]
        dll.CH341StreamSPI4.restype = ctypes.c_bool
        dll.CH341ReadI2C.argtypes = [uint, uint, uint, ctypes.POINTER(ctypes.c_ubyte)]
        dll.CH341ReadI2C.restype = ctypes.c_bool
        dll.CH341WriteI2C.argtypes = [uint, uint, uint, uint]
        dll.CH341WriteI2C.restype = ctypes.c_bool
        dll.CH341SetDelaymS.argtypes = [uint, uint]
        dll.CH341SetDelaymS.restype = ctypes.c_bool

    # -- lifecycle ---------------------------------------------------------
    def open(self) -> None:
        if self.opened:
            return
        handle = self.dll.CH341OpenDevice(self.index)
        # The DLL returns 0/INVALID_HANDLE_VALUE when the device is missing.
        value = ctypes.cast(handle, ctypes.c_void_p).value or 0
        if value == 0 or (value & 0xFFFFFFFF) == 0xFFFFFFFF:
            raise BridgeError(
                "CH341 device not found. Install the WCH driver and plug in the programmer.",
                code="NO_DEVICE",
                disconnected=True,
            )
        self.opened = True

    def close(self) -> None:
        if self.opened:
            try:
                self.dll.CH341CloseDevice(self.index)
            finally:
                self.opened = False

    # -- operations --------------------------------------------------------
    def set_stream(self, mode: int) -> None:
        self._require_open()
        if not self.dll.CH341SetStream(self.index, mode & 0xFFFFFFFF):
            raise BridgeError("CH341SetStream failed")

    def set_output(self, enable: int, direction: int, data: int) -> None:
        self._require_open()
        if not self.dll.CH341SetOutput(self.index, enable & 0xFFFFFFFF, direction & 0xFFFFFFFF, data & 0xFFFFFFFF):
            raise BridgeError("CH341SetOutput failed")

    def spi_transfer(self, data: bytes, cs: int) -> bytes:
        self._require_open()
        if not data:
            return b""
        buffer = ctypes.create_string_buffer(bytes(data), len(data))
        if not self.dll.CH341StreamSPI4(self.index, cs & 0xFFFFFFFF, len(data), ctypes.cast(buffer, ctypes.c_void_p)):
            raise BridgeError("CH341StreamSPI4 failed", code="SPI_FAILED", disconnected=True)
        return buffer.raw[: len(data)]

    def i2c_read(self, device: int, register: int) -> int:
        self._require_open()
        value = ctypes.c_ubyte(0xFF)
        if not self.dll.CH341ReadI2C(self.index, device & 0xFF, register & 0xFF, ctypes.byref(value)):
            raise BridgeError("CH341ReadI2C failed")
        return value.value

    def i2c_write(self, device: int, register: int, value: int) -> None:
        self._require_open()
        if not self.dll.CH341WriteI2C(self.index, device & 0xFF, register & 0xFF, value & 0xFF):
            raise BridgeError("CH341WriteI2C failed")

    def delay_ms(self, ms: int) -> None:
        if ms > 0:
            try:
                self.dll.CH341SetDelaymS(self.index, ms)
            except Exception:  # pragma: no cover - best effort
                time.sleep(ms / 1000.0)

    def _require_open(self) -> None:
        if not self.opened:
            raise BridgeError("Device is not open.", code="NOT_OPEN", disconnected=True)

    def info(self) -> dict:
        return {"backend": self.name, "dll": str(self.dll_path), "bitness": 64 if _is_64bit() else 32}


# --------------------------------------------------------------------------- mock backend


class _FakeFlash:
    def __init__(self, size: int, jedec_id: int, busy_ms: dict[str, int] | None = None):
        self.size = size
        self.jedec = jedec_id
        self.data = bytearray(b"\xff" * size)
        self.busy_ms = busy_ms or {"program": 2, "sector": 6, "block": 15, "chip": 30}
        self.busy_until = 0.0
        self.wel = False
        self.wrote = False
        self.reset()

    def reset(self) -> None:
        self.state = "cmd"
        self.op = 0
        self.addr_bytes: list[int] = []
        self.addr = 0
        self.id_index = 0
        self.status_index = 0

    def busy(self) -> bool:
        return time.monotonic() < self.busy_until

    def _set_busy(self, kind: str) -> None:
        self.busy_until = time.monotonic() + self.busy_ms.get(kind, 1) / 1000.0

    def begin(self) -> None:
        self.reset()

    def end(self) -> None:
        # A real W25Q clears the write enable latch when the program/erase completes.
        if self.wrote:
            self.wel = False
            self.wrote = False
        self.reset()

    def transfer(self, byte: int) -> int:
        if self.state == "cmd":
            return self._command(byte)
        if self.state == "addr":
            self.addr_bytes.append(byte)
            if len(self.addr_bytes) == 3:
                self.addr = ((self.addr_bytes[0] << 16) | (self.addr_bytes[1] << 8) | self.addr_bytes[2]) % self.size
                return self._address_done()
            return 0xFF
        if self.state == "read":
            value = self.data[self.addr]
            self.addr = (self.addr + 1) % self.size
            return value
        if self.state == "program":
            if self.wel:
                self.data[self.addr] = self.data[self.addr] & byte
                page_offset = self.addr & 0xFF
                self.addr = (self.addr & ~0xFF) + ((page_offset + 1) & 0xFF)
                self.wrote = True
                self._set_busy("program")
            return 0xFF
        if self.state == "id":
            value = (self.jedec >> (16 - self.id_index * 8)) & 0xFF if self.id_index < 3 else 0xFF
            self.id_index += 1
            return value
        if self.state == "status":
            if self.status_index > 0:
                return 0xFF
            self.status_index += 1
            return (0x01 if self.busy() else 0x00) | (0x02 if self.wel else 0x00)
        return 0xFF

    def _command(self, byte: int) -> int:
        self.op = byte
        if byte == FLASH_CMD_JEDEC_ID:
            self.state = "id"
            self.id_index = 0
        elif byte == FLASH_CMD_READ_STATUS:
            self.state = "status"
            self.status_index = 0
        elif byte == FLASH_CMD_WRITE_ENABLE:
            self.wel = True
            self.state = "idle"
        elif byte == FLASH_CMD_WRITE_DISABLE:
            self.wel = False
            self.state = "idle"
        elif byte in (FLASH_CMD_READ_DATA, FLASH_CMD_PAGE_PROGRAM, FLASH_CMD_SECTOR_ERASE, FLASH_CMD_BLOCK_ERASE):
            self.state = "addr"
            self.addr_bytes = []
        elif byte == FLASH_CMD_CHIP_ERASE:
            if self.wel:
                self.data = bytearray(b"\xff" * self.size)
                self.wrote = True
                self._set_busy("chip")
            self.state = "idle"
        else:
            self.state = "idle"
        return 0xFF

    def _address_done(self) -> int:
        if self.op == FLASH_CMD_READ_DATA:
            self.state = "read"
        elif self.op == FLASH_CMD_PAGE_PROGRAM:
            self.state = "program"
        elif self.op == FLASH_CMD_SECTOR_ERASE and self.wel:
            base = self.addr & ~0xFFF
            self.data[base : min(base + 0x1000, self.size)] = b"\xff" * min(0x1000, self.size - base)
            self.wrote = True
            self._set_busy("sector")
            self.state = "idle"
        elif self.op == FLASH_CMD_BLOCK_ERASE and self.wel:
            base = self.addr & ~0xFFFF
            self.data[base : min(base + 0x10000, self.size)] = b"\xff" * min(0x10000, self.size - base)
            self.wrote = True
            self._set_busy("block")
            self.state = "idle"
        else:
            self.state = "idle"
        return 0xFF


def _find_libusb() -> str | None:
    """Locate libusb for the libusb backend (macOS / Linux)."""
    candidates = [
        "/opt/homebrew/lib/libusb-1.0.dylib",
        "/usr/local/lib/libusb-1.0.dylib",
        "/usr/lib/x86_64-linux-gnu/libusb-1.0.so.0",
        "/usr/lib/aarch64-linux-gnu/libusb-1.0.so.0",
        "/usr/lib/libusb-1.0.so.0",
    ]
    for path in candidates:
        if Path(path).exists():
            return path
    found = ctypes.util.find_library("usb-1.0")
    return found


class LibusbBackend:
    """Direct CH341A access through libusb (macOS / Linux). Same packets as the WebUSB link."""

    name = "libusb"
    VID = 0x1A86
    PID = 0x5512
    EP_OUT = 0x02
    EP_IN = 0x82

    def __init__(self, library: str | None = None):
        ctypes.util.find_library  # ensure the module is imported
        path = library or _find_libusb()
        if not path:
            raise BridgeError("libusb not found", code="PLATFORM")
        self.library_path = path
        lib = ctypes.CDLL(path)
        lib.libusb_init.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
        lib.libusb_open_device_with_vid_pid.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_uint16]
        lib.libusb_open_device_with_vid_pid.restype = ctypes.c_void_p
        lib.libusb_claim_interface.argtypes = [ctypes.c_void_p, ctypes.c_int]
        lib.libusb_release_interface.argtypes = [ctypes.c_void_p, ctypes.c_int]
        lib.libusb_bulk_transfer.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_void_p,
                                             ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.c_uint]
        lib.libusb_bulk_transfer.restype = ctypes.c_int
        lib.libusb_clear_halt.argtypes = [ctypes.c_void_p, ctypes.c_ubyte]
        lib.libusb_clear_halt.restype = ctypes.c_int
        lib.libusb_close.argtypes = [ctypes.c_void_p]
        self.lib = lib
        self.ctx = ctypes.c_void_p()
        self.handle = None
        if lib.libusb_init(ctypes.byref(self.ctx)) != 0:
            raise BridgeError("libusb_init failed")
        self.opened = False

    def open(self) -> None:
        # Opening also acts as a cheap reset: a previous session that was killed mid-transfer
        # can leave a stalled endpoint or queued bytes behind, which shows up as
        # LIBUSB_ERROR_OVERFLOW on the next 1-byte transfer.
        if self.handle is None:
            handle = self.lib.libusb_open_device_with_vid_pid(self.ctx, self.VID, self.PID)
            if not handle:
                raise BridgeError(
                    "CH341 device not found (or the kernel driver owns it). Plug it in and retry.",
                    code="NO_DEVICE",
                    disconnected=True,
                )
            if self.lib.libusb_claim_interface(handle, 0) != 0:
                self.lib.libusb_close(handle)
                raise BridgeError("cannot claim CH341 interface (kernel driver in use?)", code="BUSY")
            self.handle = handle
        self.lib.libusb_clear_halt(self.handle, self.EP_IN)
        self.lib.libusb_clear_halt(self.handle, self.EP_OUT)
        self.opened = True
        self.set_stream(0x80)

    def close(self) -> None:
        if self.handle:
            self.lib.libusb_release_interface(self.handle, 0)
            self.lib.libusb_close(self.handle)
            self.handle = None
        self.opened = False

    def info(self) -> dict:
        return {"backend": self.name, "dll": self.library_path, "bitness": 64 if _is_64bit() else 32}

    # -- low level ---------------------------------------------------------
    def _out(self, data: bytes) -> None:
        if not self.opened:
            raise BridgeError("Device is not open.", code="NOT_OPEN", disconnected=True)
        payload = bytes(data)
        buffer = ctypes.create_string_buffer(payload, len(payload))
        n = ctypes.c_int(0)
        rc = self.lib.libusb_bulk_transfer(self.handle, self.EP_OUT, buffer, len(payload),
                                           ctypes.byref(n), 2000)
        if rc != 0:
            raise BridgeError(f"USB write failed (libusb {rc})", code="USB_WRITE", disconnected=True)

    def _in(self, length: int, timeout: int = 2000) -> bytes:
        # NOTE: pass a writable buffer object - passing buffer.raw[:n] hands libusb a
        # temporary bytes copy and every read comes back as zeros.
        buffer = (ctypes.c_ubyte * length)()
        n = ctypes.c_int(0)
        rc = self.lib.libusb_bulk_transfer(self.handle, self.EP_IN, ctypes.byref(buffer), length,
                                           ctypes.byref(n), timeout)
        if rc != 0:
            raise BridgeError(f"USB read failed (libusb {rc})", code="USB_READ", disconnected=True)
        return bytes(buffer[: n.value])

    # -- operations --------------------------------------------------------
    def set_stream(self, mode: int) -> None:
        self._out(bytes([0xAA, 0x60 | (mode & 0x0F), 0x00]))

    def set_output(self, enable: int, direction: int, data: int) -> None:
        self._out(bytes([
            0xA1, 0x6A, enable & 0x1F,
            (data >> 8) & 0xEF,
            (((direction >> 8) & 0xEF) | 0x10) & 0xFF,
            data & 0xFF, direction & 0xFF,
            (data >> 16) & 0x0F, 0, 0, 0,
        ]))

    @staticmethod
    def _reverse(byte: int) -> int:
        out = 0
        for i in range(8):
            out |= ((byte >> i) & 1) << (7 - i)
        return out

    def spi_transfer(self, data: bytes, cs: int) -> bytes:
        if not data:
            return b""
        self._out(bytes([0xAB, 0x80 | ([0x36, 0x35, 0x33, 0x27][cs & 3]), 0x7F, 0x20]))
        result = bytearray()
        try:
            for offset in range(0, len(data), 31):
                chunk = data[offset:offset + 31]
                self._out(bytes([0xA8] + [self._reverse(b) for b in chunk]))
                rx = self._in(len(chunk))
                result += bytes(self._reverse(b) for b in rx)
        finally:
            try:
                self._out(bytes([0xAB, 0xB7, 0x20]))
            except Exception:  # noqa: BLE001
                pass
        return bytes(result)

    def i2c_read(self, device: int, register: int) -> int:
        address = (device << 1) & 0xFF
        self._out(bytes([0xAA, 0x74, 0x82, address, register & 0xFF,
                         0x74, 0x81, address | 1, 0xC0, 0x75, 0x00]))
        rx = self._in(1)
        return rx[0] if rx else 0xFF

    def i2c_write(self, device: int, register: int, value: int) -> None:
        self._out(bytes([0xAA, 0x74, 0x83, (device << 1) & 0xFF, register & 0xFF, value & 0xFF, 0x75, 0x00]))

    def delay_ms(self, ms: int) -> None:
        if ms > 0:
            time.sleep(ms / 1000.0)


class MockBackend:
    """Simulated programmer, mirrors web/src/transport/mock.js."""

    name = "mock"

    def __init__(self):
        self.opened = False
        self.profile = "vtx"  # vtx | monitor | event
        self.chips = {
            "vtx": _FakeFlash(0x100000, 0xEF4014),
            "monitor5680": _FakeFlash(0x10000, 0xEF4014),
            "monitorFpga": _FakeFlash(0x400000, 0xEF4018),
            "monitor8339": _FakeFlash(0x1000000, 0xEF4018),
            "ev5680": _FakeFlash(0x20000, 0xEF4014),
            "evFpga": _FakeFlash(0x400000, 0xEF4018),
        }
        self.selected = self.chips["vtx"]
        self.registers = {
            0x13: 0x00,
            0x22: 128,
            0x23: 64,
            0x24: 64,
            0x25: 100,
            0x26: 1,
            0x27: 28,
            0x28: 1,
            0xFF: 0x31,
        }

    def open(self) -> None:
        self.opened = True

    def close(self) -> None:
        self.opened = False

    def info(self) -> dict:
        return {"backend": self.name, "dll": "(simulated)", "bitness": 64 if _is_64bit() else 32}

    def set_stream(self, mode: int) -> None:
        pass

    def set_output(self, enable: int, direction: int, data: int) -> None:
        self._require_open()
        sel = (data >> 8) & 0xFF
        if ((direction >> 8) & 0xFF) == 0xFF and (data & 0xFFFF) == 0x40FF:
            self.selected = self.chips["ev5680"]
        elif ((direction >> 8) & 0xFF) == 0xFF and (data & 0xFFFF) == 0x80FF:
            self.selected = self.chips["evFpga"]
        elif ((direction >> 8) & 0xFF) == 0xFF and (data & 0xFFFF) == 0xC8FF:
            self.selected = self.chips["monitor8339"]
        elif sel == 0x43:
            self.selected = self.chips["vtx" if self.profile == "vtx" else "monitor5680"]
        elif sel == 0x83:
            self.selected = self.chips["vtx" if self.profile == "vtx" else "monitorFpga"]
        elif sel == 0xC8:
            self.selected = self.chips["vtx" if self.profile == "vtx" else "monitor8339"]
        elif sel == 0xC2:
            self.selected = None

    def spi_transfer(self, data: bytes, cs: int) -> bytes:
        self._require_open()
        chip = self.selected
        if chip is None:
            return b"\xff" * len(data)
        out = bytearray()
        chip.begin()
        for byte in data:
            out.append(chip.transfer(byte))
        chip.end()
        return bytes(out)

    def i2c_read(self, device: int, register: int) -> int:
        self._require_open()
        if device != 0x65:
            return 0xFF
        return int(self.registers.get(register, 0xFF))

    def i2c_write(self, device: int, register: int, value: int) -> None:
        self._require_open()
        if device != 0x65:
            return
        mapping = {0x14: 0x22, 0x15: 0x23, 0x16: 0x24, 0x17: 0x25, 0x18: 0x26, 0x19: 0x27, 0x1A: 0x28}
        if register == 0x13:
            self.registers[0x13] = value & 0xFF
        elif register in mapping:
            self.registers[mapping[register]] = value & 0xFF

    def delay_ms(self, ms: int) -> None:
        if ms > 0:
            time.sleep(ms / 1000.0)

    def _require_open(self) -> None:
        if not self.opened:
            raise BridgeError("Device is not open.", code="NOT_OPEN")


# --------------------------------------------------------------------------- HTTP server


class Bridge:
    def __init__(self, backend):
        self.backend = backend
        self.lock = threading.Lock()

    def handle(self, path: str, payload: dict) -> dict:
        with self.lock:
            if path == "/api/open":
                if hasattr(self.backend, "profile") and payload.get("profile") in ("vtx", "monitor", "event"):
                    self.backend.profile = payload["profile"]
                self.backend.open()
                return {"ok": True, "opened": True, "info": self.backend.info()}
            if path == "/api/profile":
                if hasattr(self.backend, "profile"):
                    profile = payload.get("profile")
                    if profile in ("vtx", "monitor", "event"):
                        self.backend.profile = profile
                return {"ok": True}
            if path == "/api/close":
                self.backend.close()
                return {"ok": True, "opened": False}
            if path == "/api/setStream":
                self.backend.set_stream(int(payload["mode"]))
                return {"ok": True}
            if path == "/api/setOutput":
                self.backend.set_output(int(payload["enable"]), int(payload["dir"]), int(payload["data"]))
                return {"ok": True}
            if path == "/api/spiTransfer":
                data = base64.b64decode(payload.get("data", ""))
                out = self.backend.spi_transfer(data, int(payload.get("cs", 0)))
                return {"ok": True, "data": base64.b64encode(out).decode("ascii")}
            if path == "/api/spiBatch":
                cs = int(payload.get("cs", 0))
                results = []
                for item in payload.get("items", []):
                    if "delay" in item:
                        self.backend.delay_ms(int(item["delay"]))
                        results.append(None)
                    else:
                        data = base64.b64decode(item.get("data", ""))
                        out = self.backend.spi_transfer(data, cs)
                        results.append(base64.b64encode(out).decode("ascii"))
                return {"ok": True, "results": results}
            if path == "/api/i2cRead":
                value = self.backend.i2c_read(int(payload["dev"]), int(payload["reg"]))
                return {"ok": True, "value": value}
            if path == "/api/i2cWrite":
                self.backend.i2c_write(int(payload["dev"]), int(payload["reg"]), int(payload["value"]))
                return {"ok": True}
            raise BridgeError(f"Unknown endpoint {path}", code="NOT_FOUND")

    def status(self) -> dict:
        return {
            "ok": True,
            "service": "hdzero-bridge",
            "version": VERSION,
            "platform": platform.platform(),
            "python": platform.python_version(),
            "deviceOpen": bool(getattr(self.backend, "opened", False)),
            **self.backend.info(),
        }


class Handler(BaseHTTPRequestHandler):
    server_version = f"HDZeroBridge/{VERSION}"
    bridge: Bridge = None  # type: ignore[assignment]

    def log_message(self, fmt: str, *args) -> None:  # quiet by default
        if self.server.verbose:  # type: ignore[attr-defined]
            sys.stderr.write("[bridge] " + fmt % args + "\n")

    # -- helpers -----------------------------------------------------------
    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        # Chrome private/local network access preflight (page hosted on https).
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")

    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise BridgeError(f"Invalid JSON body: {exc}", code="BAD_REQUEST") from exc

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _app_page(self) -> None:
        page = getattr(self.server, "app_page", None)
        if page is None:
            self._json(
                {"ok": False, "error": "HDZeroProgrammer.html not found next to the bridge", "code": "NO_APP"},
                status=404,
            )
            return
        body = page.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        path_only = self.path.split("?")[0]
        if path_only in ("/", "/index.html", "/" + APP_PAGE_NAME):
            self._app_page()
        elif path_only == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif path_only == "/api/ping":
            self._json(self.bridge.status())
        elif path_only == "/api/status":
            self._json(self.bridge.status())
        else:
            self._json({"ok": False, "error": "not found", "code": "NOT_FOUND"}, status=404)

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        try:
            payload = self._read_json()
            if getattr(self.server, "verbose", False):
                sys.stderr.write(f"[bridge] {path} {json.dumps(payload)}\n")
            result = self.bridge.handle(path, payload)
            self._json(result)
        except BridgeError as exc:
            self._json({"ok": False, "error": str(exc), "code": exc.code, "disconnected": exc.disconnected})
        except Exception as exc:  # noqa: BLE001
            self._json({"ok": False, "error": f"{type(exc).__name__}: {exc}", "code": "INTERNAL"})


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CH341 local bridge for the HDZero web programmer")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"bind address (default {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"TCP port (default {DEFAULT_PORT})")
    parser.add_argument("--dll", default=None, help="explicit path to CH341DLL.DLL / CH341DLLA64.DLL")
    parser.add_argument("--mock", action="store_true", help="use a simulated device (no hardware)")
    parser.add_argument("--backend", choices=["auto", "dll", "libusb", "mock"], default="auto",
                        help="device backend (default: dll on Windows, libusb elsewhere)")
    parser.add_argument("--libusb", default=None, help="explicit path to the libusb shared library")
    parser.add_argument("--verbose", action="store_true", help="log HTTP requests")
    parser.add_argument("--open", action="store_true",
                        help="also serve HDZeroProgrammer.html and open it in the browser")
    parser.add_argument("--no-app", action="store_true", help="do not serve the web page at /")
    args = parser.parse_args(argv)

    backend = None
    choice = "mock" if args.mock else args.backend
    if choice == "auto":
        choice = "dll" if os.name == "nt" else "libusb"

    if choice == "dll":
        if os.name != "nt":
            print("! CH341DLL.DLL is Windows only.")
        else:
            dll_path = find_dll(args.dll)
            if dll_path is None:
                print("! CH341DLL.DLL not found. Install the WCH driver or pass --dll.")
            else:
                try:
                    backend = DllBackend(dll_path)
                    print(f"  using {dll_path}")
                except Exception as exc:  # noqa: BLE001
                    print(f"! cannot load {dll_path}: {exc}")
    elif choice == "libusb":
        try:
            backend = LibusbBackend(args.libusb or None)
            print(f"  using libusb ({backend.library_path})")
        except Exception as exc:  # noqa: BLE001
            print(f"! libusb backend unavailable: {exc}")
            if os.name == "nt":
                print("! On Windows install the WCH driver and use the default (dll) backend.")

    if backend is None:
        backend = MockBackend()
        print("  running in MOCK mode (simulated programmer, no hardware)")

    bridge = Bridge(backend)
    Handler.bridge = bridge
    page = None if args.no_app else find_app_page()
    if page:
        print(f"  serving {page.name} at /")
    elif args.open:
        print(f"! {APP_PAGE_NAME} not found - put it next to the bridge executable.")

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    server.verbose = args.verbose  # type: ignore[attr-defined]
    server.app_page = page  # type: ignore[attr-defined]

    url = f"http://{args.host}:{args.port}/"
    print(f"HDZero bridge {VERSION} listening on {url}")
    print("Keep this window open while the web page is connected.")
    if args.open and page:
        import webbrowser

        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        server.server_close()
        try:
            backend.close()
        except Exception:  # noqa: BLE001
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
