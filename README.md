# HDZero Programmer (web)

Browser rewrite of the [HDZero programmer](https://github.com/ligenxxxx/hdzero_programmer):
flash HDZero VTX firmware, update and configure the HDZero monitor, flash Event VRX firmware
and program the HDZero radio — straight from Chrome or Edge, without installing anything.

The CH341A bridge chip is driven either **directly over WebUSB** or through a small **local
bridge** (WCH `CH341DLL` on Windows, `libusb` elsewhere) when the browser cannot claim the
device. Both paths run the same flashing code.

The interface follows the [hd-zero.com](https://www.hd-zero.com) visual language: white
surfaces, black type, the brand red `#EA492E` and the official logo.

![VTX tab](docs/screenshot-vtx.png)

## Quick start

Open **`HDZeroProgrammer.html`** — one self-contained file, no server, no build step, no
dependencies. Everything (CSS, JavaScript, images and the ESP flashing library) is inlined.

| Your setup | What to do |
| --- | --- |
| Windows with the WCH CH341 driver | run `HDZeroBridge.exe` (or `bridge\start_bridge.bat`): it opens the page itself and the device is already connected |
| Windows with WinUSB (Zadig), macOS, Linux | open the HTML, click **Connect** and pick the CH341 device |
| No hardware, just looking around | append `?transport=mock` (`HDZeroProgrammer.html?transport=mock`) |

`file://` works: Chrome treats local files as a secure context, so `navigator.usb`,
`navigator.serial` and fetching the firmware lists from GitHub all work from a double click.
If a browser or policy blocks WebUSB for local files, either use the local bridge or serve
the page over http:

```bat
start.bat            :: Windows: serve web/ on 127.0.0.1:8080 and open the browser
```
```bash
./start.sh           # macOS / Linux
```

## Hosting it, and what "offline" means

Three ways to get the app to other people:

| Where | Good for | Works offline? |
| --- | --- | --- |
| `HDZeroProgrammer.html` in the repo (or attached to a GitHub **Release**) | one download, double click | **yes** — no server, no network needed for flashing |
| **GitHub Pages** (Settings → Pages → *Deploy from a branch*, branch `main`, folder `/ (root)`) | open in a browser without downloading anything | no, it is a normal web page |
| `start.bat` / `start.sh` locally | development, and keeping WebUSB on `http://127.0.0.1` | yes |

GitHub Pages works out of the box: the root `index.html` redirects to `web/index.html`, so
`https://<user>.github.io/<repo>/` opens the application. Pages serves over **https**, which
is a secure context — WebUSB and Web Serial are available there. Only the local bridge is
slightly more restricted from a public page (Chrome asks for local-network access), which is
why a locally served page is the smoother setup for the WCH driver.

What the app needs from the network, and what happens without it:

* the release lists from `api.github.com` (online firmware dropdown) — without it the status
  bar says so and the VTX table falls back to a built-in copy of the id table, so **local
  file flashing still works**;
* the VTX sprite sheet from `raw.githubusercontent.com` — without it the cards fall back to
  plain text labels.

Everything else (USB transfers, the local bridge on `127.0.0.1`, zipping/unzipping, flashing)
runs entirely on the machine. A single-file build copied to a USB stick therefore flashes
VTX / Monitor / Event VRX / Radio completely offline.

## Device access: WebUSB vs local bridge

| Situation | Access path | What runs |
| --- | --- | --- |
| Device bound to WinUSB (Windows + Zadig), or macOS/Linux where no driver claims it | **WebUSB** | nothing — the page talks to the chip directly |
| Windows with the original WCH CH341 driver installed | **Local bridge** | `bridge/hdzero_bridge.py` calls `CH341DLL.DLL`, like the Python app did |
| No device (demo, tests) | **Simulated device** | in-page emulation of the CH341, SPI flash and monitor I²C slave |

Detection is automatic: the page first tries an already-authorised WebUSB device, then a
device it can open through the bridge, and finally offers the WebUSB picker when you click
*Connect*. The transport dropdown lets you force `WebUSB`, `Local bridge` or `Simulated
device` if you want to be explicit.

### Windows with the WCH driver — run the bridge

The bridge is also a tiny web server: start it with `--open` and it serves the single-file
page **on its own port** and opens it in the default browser. Same origin, so there is no
CORS or private-network prompt, and the page connects immediately.

Two ways to get there:

```bat
HDZeroBridge.exe                 :: standalone, no Python needed (releases page)
bridge\start_bridge.bat          :: double click when Python 3 is installed
python bridge\hdzero_bridge.py --open
```

`HDZeroBridge.exe` is built by `bridge/build_exe.bat` (PyInstaller) or automatically by the
`.github/workflows/windows-bridge.yml` workflow, which attaches it to every `v*` tag. It looks
for `CH341DLL` / `CH341DLLA64.DLL` in the usual WCH install locations; pass `--dll <path>` if
yours lives elsewhere. The helper needs no third-party Python packages, prints the backend it
picked, and should stay open while flashing. It answers Chrome's private-network preflight, so
even a page served from GitHub Pages can reach the API on `127.0.0.1:8765`.

### Windows with WinUSB — use WebUSB

Bind `1A86:5512` to WinUSB with [Zadig](https://zadig.akeo.ie/); the browser can then open the
device itself and the CH341DLL is no longer involved.

### macOS / Linux

WebUSB works out of the box; the same helper can also drive the chip through `libusb` (same
packets, useful when WebUSB is unavailable):

```bash
python3 bridge/hdzero_bridge.py --backend libusb
```

On Linux the kernel `ch341` driver may claim the interface — `sudo modprobe -r ch341` before
connecting if Chrome reports the device as busy.

## What it does

* **VTX** — pick the model (id table parsed from `hdzero-vtx/src/common.h`), choose a release
  from GitHub or a local `.bin` / `.zip`, then erase, write the target id at `0x10000`, write
  the firmware and verify it by CRC. After a successful flash it waits for the next VTX of the
  same model and flashes it automatically until you press *Cancel*.
* **Monitor** — live settings (brightness, contrast, saturation, backlight, cell count up to
  6S, warning cell voltage), the **OSD switch** and **Reset settings** (factory defaults).
  Everything goes over I²C at address `0x65`, including the 10 Hz heartbeat, plus firmware
  updates of the three images (5680 / FPGA / 8339) in one container file. The monitor is
  detected through I²C, not through its SPI flash id: some units report `0x000000` for the
  flash while their FPGA works fine (measured on hardware).
* **Event VRX** — chip erase of both flashes (including the ~65 s FPGA erase wait), then the
  5680 and FPGA images in 2560-byte chunks.
* **Radio** — programs the HDZero radio (ELRS TX, ELRS backpack and the STM32) from a
  `hd-zero/hdzero-radio` release. This one talks to the radio's **USB serial ports** (Web
  Serial) instead of the CH341: `ATPING` / `ATPGTX` / `ATPGBP` / `ATPROG`, ESP32 and
  ESP32-C3 flashing through [esptool-js](https://github.com/espressif/esptool-js), XMODEM for
  the STM32. Ports are discovered automatically — the first flash asks for permission once
  (and once more for the ELRS bootloader port, which only exists mid-flash), then runs
  without further clicks. A failed ELRS step does not abort the sequence: the STM32 is still
  updated and the result is reported like the Python `update_error_flag`.

Firmware comes from the same GitHub releases the Python app uses (`hd-zero/hdzero-vtx`,
`hd-zero/hdzero-radio`, `ligenxxxx/event-vrx`, `ligenxxxx/hv`). Archives are unpacked in the
browser with `DecompressionStream`, so no third-party zip library is needed. `api.github.com`
allows 60 unauthenticated requests per hour and IP; when the limit is hit (or the network is
down) the VTX model table falls back to a built-in copy of the id table, local files still
flash, and the status bar explains what happened.

## Repository layout

```
HDZeroProgrammer.html    the single-file build (double click this)
start.bat / start.sh     optional local server so WebUSB is available over http
web/                     application sources: index.html, styles.css, src/*.js, assets/
web/src/transport/       CH341 links: WebUSB, local bridge, simulated device
web/vendor/              vendored esptool-js bundle (Apache-2.0) + licence
bridge/hdzero_bridge.py  CH341 helper: serves the page and exposes the API on one port
bridge/start_bridge.bat  Windows launcher (needs Python 3), opens the page
bridge/build_exe.bat     builds the standalone HDZeroBridge.exe with PyInstaller
.github/workflows/       builds that exe on Windows and attaches it to v* releases
tools/build_single_file.py  builds HDZeroProgrammer.html from web/
tests/                   browser, bridge, heartbeat and real-hardware test suites
docs/                    screenshots
hdzero_programmer/       original Python implementation (git submodule, reference only)
```

The Python implementation is a submodule of
[hd-zero/hdzero_programmer](https://github.com/ligenxxxx/hdzero_programmer); clone with
`--recurse-submodules` (or run `git submodule update --init`) to get it. Every byte sequence,
address and timing in this rewrite was ported from it.

### Building the single file

`HDZeroProgrammer.html` is generated. After changing anything under `web/`:

```bash
python3 tools/build_single_file.py          # write the file
python3 tools/build_single_file.py --check  # fail if it is stale (CI friendly)
```

The builder flattens the ES modules into one classic script, inlines the CSS, images and the
esptool-js bundle, and refuses to build if a module is missing from its module list or a
top-level name collides.

## Tests

```bash
./tests/run.sh
```

* `tests/test.html` — CH341 packet level (exact bytes for `setOutput`, `setStream`, SPI
  framing and bit reversal, I²C frames), ZIP extraction, catalogue parsing, all flashing
  flows against the simulated programmer, radio container/XMODEM tests and a full radio flow
  driven through a fake serial port.
* `tests/e2e.html` — boots the real page in an iframe (simulated device), selects firmware
  files and clicks through VTX → Monitor → Event VRX → Radio, verifying flash contents, UI
  state and that connecting a monitor never rewrites its settings. Runs twice: against
  `web/` and against the single-file build.
* `tests/bridge_test.py` — starts `bridge/hdzero_bridge.py --mock` and exercises the HTTP API
  the page uses (CORS preflight, SPI/I²C ops, error handling).
* `tests/heartbeat_test.py` — measures the monitor heartbeat in a real browser with real
  timers; it must be 10 Hz.
* the suite also checks that the single-file build is up to date and that it works when opened
  directly from disk.

### Real hardware checks

With the programmer plugged in and the bridge running:

```bash
python3 bridge/hdzero_bridge.py --backend libusb   # or the default DLL backend on Windows

# monitor: detect, read settings, move a slider, verify the device followed, restore
python3 tests/hardware_monitor_test.py

# VTX: flash a firmware file through the UI, then read the chip back and compare
python3 tests/hardware_vtx_test.py ~/Desktop/HDZERO_TX.bin hdzero_race_v1 56
```

## How it works

The CH341 packet layout was recovered from the WCH `CH341DLL.DLL` shipped with the Python
project (disassembly of `CH341SetOutput`, `CH341SetStream`, `CH341StreamSPI4`) and
cross-checked against flashrom's `ch341a_spi` programmer:

* **SPI** — `0xA8` plus up to 31 payload bytes per 32-byte bulk packet, every payload byte
  bit-reversed, one reply byte per payload byte, bulk OUT `0x02` / IN `0x82`.
* **Chip select** — UIO stream `0xAB`: assert `0x80|0x36/0x35/0x33/0x27`, release `0x80|0x37`.
* **Pin control** (`CH341SetOutput`) — an 11-byte `0xA1 0x6A …` packet. The board selects the
  three flash chips with `0x4300`, `0x8300`, `0xC800` and releases them with `0xC200`; Event
  VRX uses the full 32-bit masks `0xFFFF40FF` / `0xFFFF80FF`.
* **CH341SetStream** — `0xAA 0x60|(mode & 0x0F) 0x00`.
* **I²C** — `0xAA` stream: `0x74` start, `0x80|len` out, `0xC0` in, `0x75` stop. Register
  reads use a repeated start and read **one byte**: the monitor FPGA returns the value only,
  with no ACK/status byte (a 2-byte read blocks forever — measured). An absent device answers
  `0xFF`, which is what presence detection uses.
* **Heartbeat** — the monitor applies written settings on its heartbeat, so the app sends
  register `0x13` at exactly **10 Hz** (a 100 ms grid with drift compensation; missed ticks
  are skipped rather than bursted). Writing settings without heartbeats has no effect.
* **Flash ids** — the VTX flash id is only used to detect that a VTX is attached. Older
  units use `0xEF4014` / `0x5E6014`; newer ones a PUYA P25D80H (`0x856014`), so any real
  JEDEC id counts (`0x000000` / `0xFFFFFF` mean "no chip on the bus").

Monitor details follow the official [hd-zero/hdzero-programmer](https://github.com/hd-zero/hdzero-programmer):
OSD is register `0x1A` (read back from `0x28`), and *Reset settings* writes brightness 136,
contrast 86, saturation 143, backlight 80, cell count 1 (auto), warning cell voltage 2.8 V
and OSD on.

### Differences from the Python version

Deliberate and limited to the UI: downloads run in the page instead of a worker thread,
`Cancel` is a normal button, progress is computed from bytes written, the monitor menu is
centred, the monitor is detected over I²C when its flash id is unreadable, and the monitor
settings are no longer written back on connect (the Python version did, which could zero the
brightness after a failed read). One corner case is also handled differently: `ch341.py`
re-reads the Event VRX file after its 2560-byte loop (already at EOF) and writes one extra
256-byte page past the 5680 image; that write is dropped here, the partial last chunk is
written once by the page loop.

### Hardware verification status

Verified against a physical programmer with the libusb backend (which sends exactly the same
packets as the WebUSB link):

* VTX flashing end to end — Race V1 (PUYA P25D80H), CRC verified, target id `0x56`, full
  read-back comparison;
* monitor detection, settings read/write, OSD and reset register writes;
* the CH341 packet layer, including the flash-select values.

Not verified on hardware yet: the radio path (no radio available — the AT/XMODEM logic is
covered by tests with a simulated serial port) and the monitor *firmware* update (the
measured unit's SPI flash did not answer on any chip select). If a board revision needs
different flash-select values they live in one place: `web/src/programmer.js`
(`FLASH_SELECT` / `EVENT_FLASH`).

## Troubleshooting

* **"Connecting VTX …" never finishes.** The flash id shown in the log tells you whether a
  chip answered; `0x000000` / `0xFFFFFF` means the VTX or cable is not connected properly.
* **Monitor is detected but the sliders do nothing.** The app writes a register and reads it
  back; the log shows `brightness: wrote 200, device reports 255` when the write never
  reached the FPGA. Try the local bridge to tell a WebUSB problem from a cabling problem.
* **Monitor brightness looks low after connecting.** The app only reads on connect and starts
  the heartbeat; if the brightness still drops, switch to another tab (that stops the
  heartbeat) and check whether it recovers.
* **Programmer not found on Windows.** Either bind the CH341 to WinUSB (WebUSB) or install the
  WCH driver and start the bridge.
* **"GitHub API rate limit reached".** `api.github.com` allows 60 unauthenticated requests per
  hour per IP; local files still flash, and the online release list works again within an hour.
* **Linux: device busy.** `sudo modprobe -r ch341` before connecting.
* **A previous session left the device stalled** (`LIBUSB_ERROR_OVERFLOW` / timeouts): every
  bridge `open` clears both endpoints; replugging the programmer always works.

## Third-party components

* [esptool-js](https://github.com/espressif/esptool-js) 0.8.1, Apache-2.0 — vendored as
  `web/vendor/esptool-js.js` with its licence in `web/vendor/esptool-js.LICENSE`; used for
  ESP32 / ESP32-C3 flashing over Web Serial.
* The protocol work references flashrom's `ch341a_spi` programmer (GPL-2.0) as documentation;
  no flashrom code is included.
* `libusb` is used through `ctypes` by the bridge's `--backend libusb` (LGPL-2.1, provided by
  the system or Homebrew).

## License

No license file has been chosen for this repository yet — add one before publishing. The
vendored `esptool-js` bundle keeps its Apache-2.0 licence.
