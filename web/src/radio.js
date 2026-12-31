/**
 * HDZero radio programming over Web Serial.
 *
 * The radio is a USB composite device: an STM32 with a virtual COM port that speaks a
 * small AT command set, which in turn puts the two ESP radios (ELRS TX / ELRS backpack)
 * into their bootloaders.
 *
 * Sequence (identical to the official hd-zero/hdzero-programmer):
 *   1. STM32: "ATPING"  -> answers "HDZero" when the radio is alive
 *   2. STM32: "ATPGTX"  -> ELRS TX ESP32 reboots into its bootloader -> esptool flashes it
 *   3. STM32: "ATPGBP"  -> ELRS backpack ESP32-C3 reboots -> esptool flashes it
 *   4. STM32: "ATPROG"  -> STM32 bootloader -> XMODEM transfer of hdzero_radio_stm32.bin
 *
 * ESP flashing uses esptool-js (Apache-2.0), vendored in web/vendor/esptool-js.js.
 */

import { unzip } from './zip.js';
import { Cancelled } from './flows.js';

export const STM32_VID = 0x0483; // STMicroelectronics virtual COM port
export const ELRS_VIDS = [0x1a86, 0x10c4, 0x303a]; // CH340, CP210x, native USB-JTAG

const RADIO_BAUD = 115200;
const ESP_BAUD = 460800;

let esptoolCache = null;

/** Load esptool-js: bundled global in the single file build, dynamic import otherwise. */
export async function loadEsptool() {
  if (esptoolCache) return esptoolCache;
  if (globalThis.__esptool) {
    esptoolCache = globalThis.__esptool;
    return esptoolCache;
  }
  esptoolCache = await import('../vendor/esptool-js.js');
  return esptoolCache;
}

export function serialSupported() {
  return typeof navigator !== 'undefined' && !!navigator.serial;
}

export async function grantedPorts(vendorIds) {
  if (!serialSupported()) return [];
  const ports = await navigator.serial.getPorts();
  return ports.filter((port) => {
    const info = port.getInfo();
    return vendorIds.includes(info.usbVendorId);
  });
}

export async function requestRadioPort() {
  return navigator.serial.requestPort({ filters: [{ usbVendorId: STM32_VID }] });
}

export async function requestElrsPort() {
  return navigator.serial.requestPort({ filters: ELRS_VIDS.map((usbVendorId) => ({ usbVendorId })) });
}

/** Buffered reader/writer around a Web Serial port. */
class SerialLink {
  #port;
  #reader = null;
  #writer = null;
  #buffer = new Uint8Array(0);
  #loop = null;
  #closed = false;

  constructor(port) {
    this.#port = port;
  }

  static async open(port, baudRate = RADIO_BAUD) {
    const link = new SerialLink(port);
    await port.open({ baudRate, bufferSize: 65536, flowControl: 'none' });
    link.#reader = port.readable.getReader();
    link.#writer = port.writable.getWriter();
    link.#start();
    return link;
  }

  #start() {
    this.#loop = (async () => {
      try {
        for (;;) {
          const { value, done } = await this.#reader.read();
          if (done) break;
          if (value && value.length) this.#append(value);
        }
      } catch {
        /* port closed */
      }
    })();
  }

  #append(chunk) {
    const next = new Uint8Array(this.#buffer.length + chunk.length);
    next.set(this.#buffer, 0);
    next.set(chunk, this.#buffer.length);
    this.#buffer = next;
  }

  take() {
    const out = this.#buffer;
    this.#buffer = new Uint8Array(0);
    return out;
  }

  async write(text) {
    await this.#writer.write(new TextEncoder().encode(text));
  }

  async writeBytes(bytes) {
    await this.#writer.write(bytes);
  }

  /** Next byte, or null on timeout. */
  async readByte(timeoutMs = 1000) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (this.#buffer.length) {
        const byte = this.#buffer[0];
        this.#buffer = this.#buffer.subarray(1);
        return byte;
      }
      if (performance.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Wait until the accumulated text contains something (or the timeout hits). */
  async readText(timeoutMs = 1000) {
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
    return new TextDecoder().decode(this.take());
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#reader?.cancel();
    } catch {
      /* ignore */
    }
    try {
      this.#reader?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.#writer?.close();
    } catch {
      /* ignore */
    }
    try {
      this.#loop = null;
      await this.#port.close();
    } catch {
      /* ignore */
    }
  }

  get port() {
    return this.#port;
  }
}

function crc16xmodem(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/**
 * XMODEM sender (checksum or CRC mode, detected from the receiver's first byte).
 * Mirrors what the Python xmodem library does for `modem.send(stream)`.
 */
export async function xmodemSend(link, data, { onProgress, signal } = {}) {
  const ACK = 0x06;
  const NAK = 0x15;
  const CAN = 0x18;
  const EOT = 0x04;

  let crcMode = false;
  const deadline = performance.now() + 30000;
  for (;;) {
    if (signal && signal.cancelled) throw new Cancelled();
    const byte = await link.readByte(1000);
    if (byte === null) {
      if (performance.now() > deadline) throw new Error('XMODEM: the STM32 bootloader did not answer.');
      continue;
    }
    if (byte === 0x43) {
      crcMode = true;
      break;
    }
    if (byte === NAK) {
      crcMode = false;
      break;
    }
    if (byte === CAN) throw new Error('XMODEM: cancelled by the device.');
  }

  const blockSize = 128;
  const blocks = Math.ceil(data.length / blockSize);
  for (let index = 0; index < blocks; index++) {
    if (signal && signal.cancelled) throw new Cancelled();
    const chunk = new Uint8Array(blockSize).fill(0x1a);
    chunk.set(data.subarray(index * blockSize, index * blockSize + blockSize));

    const packet = new Uint8Array(3 + blockSize + (crcMode ? 2 : 1));
    packet[0] = 0x01; // SOH
    packet[1] = (index + 1) & 0xff;
    packet[2] = 0xff - packet[1];
    packet.set(chunk, 3);
    if (crcMode) {
      const crc = crc16xmodem(chunk);
      packet[3 + blockSize] = (crc >> 8) & 0xff;
      packet[3 + blockSize + 1] = crc & 0xff;
    } else {
      let sum = 0;
      for (const byte of chunk) sum = (sum + byte) & 0xff;
      packet[3 + blockSize] = sum;
    }

    let acked = false;
    for (let attempt = 0; attempt < 10 && !acked; attempt++) {
      await link.writeBytes(packet);
      const reply = await link.readByte(3000);
      if (reply === ACK) acked = true;
      else if (reply === CAN) throw new Error('XMODEM: cancelled by the device.');
      else if (reply === null) throw new Error(`XMODEM: no ACK for block ${index + 1}.`);
    }
    if (!acked) throw new Error(`XMODEM: block ${index + 1} was not acknowledged.`);
    if (onProgress) onProgress((index + 1) / blocks);
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    await link.writeBytes(Uint8Array.from([EOT]));
    const reply = await link.readByte(3000);
    if (reply === ACK) return;
    if (reply === CAN) throw new Error('XMODEM: cancelled by the device.');
  }
  throw new Error('XMODEM: end of transfer was not acknowledged.');
}

/** Open the radio port, send ATPING and return the answer (null when it stays silent). */
export async function probeRadio(port) {
  const link = await SerialLink.open(port, RADIO_BAUD);
  try {
    await link.write('ATPING\r\n');
    const reply = await link.readText(1000);
    return reply && reply.trim() ? reply : null;
  } finally {
    await link.close();
  }
}

async function findPort(vendorIds) {
  const ports = await grantedPorts(vendorIds);
  return ports.length ? ports[0] : null;
}

/**
 * Wait for a port to be granted. The ELRS port only exists while the radio sits in its
 * bootloader, so the very first flash has to ask the user for permission mid-flight
 * (Web Serial needs a click). `onNeedPort` is called once to highlight the button.
 */
async function waitForPort(vendorIds, timeoutMs = 8000, onNeedPort = null) {
  let announced = false;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const port = await findPort(vendorIds);
    if (port) return port;
    if (!announced && onNeedPort) {
      announced = true;
      onNeedPort();
    }
    if (performance.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

export async function parseRadioFirmware(bytes) {
  const entries = await unzip(bytes);
  const get = (name) => entries.get(name) || null;
  const images = {
    stm32: get('hdzero_radio_stm32.bin'),
    elrsTx: [
      { address: 0x1000, data: get('elrs_tx/bootloader.bin') },
      { address: 0x8000, data: get('elrs_tx/partitions.bin') },
      { address: 0xe000, data: get('elrs_tx/boot_app0.bin') },
      { address: 0x10000, data: get('elrs_tx/firmware.bin') },
    ],
    elrsBackpack: [
      { address: 0x0000, data: get('elrs_backpack/bootloader.bin') },
      { address: 0x8000, data: get('elrs_backpack/partitions.bin') },
      { address: 0xe000, data: get('elrs_backpack/boot_app0.bin') },
      { address: 0x10000, data: get('elrs_backpack/firmware.bin') },
    ],
  };
  const missing = [];
  if (!images.stm32) missing.push('hdzero_radio_stm32.bin');
  for (const image of [...images.elrsTx, ...images.elrsBackpack]) {
    if (!image.data) missing.push('elrs_*/…');
  }
  if (missing.length) {
    throw new Error(`Radio firmware archive is missing files: ${[...new Set(missing)].join(', ')}`);
  }
  return images;
}

/**
 * Flash one ESP radio.
 * @param {'esp32'|'esp32c3'} chip
 */
async function flashEsp(port, files, chip, { onProgress, log }) {
  const { ESPLoader, Transport } = await loadEsptool();
  const transport = new Transport(port, true);
  const terminal = {
    clean() {},
    writeLine(line) {
      log?.(line);
    },
    write(line) {
      if (line && line.trim()) log?.(line.trim());
    },
  };
  const loader = new ESPLoader({ transport, baudrate: ESP_BAUD, terminal, debugLogging: false });
  const detected = await loader.main();
  log?.(`ESP detected: ${detected} (expected ${chip})`);
  await loader.writeFlash({
    fileArray: files.map((file) => ({ data: file.data, address: file.address })),
    flashSize: 'keep',
    flashMode: 'keep',
    flashFreq: 'keep',
    eraseAll: false,
    compress: true,
    reportProgress: (fileIndex, written, total) => {
      if (onProgress) onProgress(fileIndex, written, total);
    },
  });
  await loader.after('hard_reset');
  try {
    transport.disconnect?.();
  } catch {
    /* ignore */
  }
}

/**
 * Full radio flash - mirrors the official program_radio.py + ch341.py state machine:
 *
 *   RADIO_UPDATE_ELRS_TX       -> ATPGTX + esptool (ESP32)
 *   RADIO_UPDATE_ELRS_BACKPACK -> ATPGBP + esptool (ESP32-C3)
 *   RADIO_UPDATE_STM32         -> ATPROG + XMODEM (STM32)
 *
 * Like the Python version, a failed ELRS step does not stop the sequence: the STM32 is
 * still updated and the caller reports RADIO_UPDATE_ELRS_FAILED at the end
 * (`update_error_flag` in ch341.py).
 *
 * @param {object} options
 * @param {Uint8Array} options.firmware radio container (zip)
 * @param {Function} [options.onStage] (stage, label)
 * @param {Function} [options.onProgress] (0..1)
 * @param {Function} [options.log]
 * @param {object} [options.signal] cancel token
 * @param {Function} [options.requestRadioPort] called to prompt for the radio port (user gesture)
 * @param {Function} [options.onNeedElrsPort] called when the ELRS bootloader port needs permission
 */
export async function flashRadio({
  firmware,
  onStage,
  onProgress,
  log,
  signal,
  requestRadioPort,
  onNeedElrsPort,
}) {
  const stage = onStage || (() => {});
  const progress = onProgress || (() => {});
  const images = await parseRadioFirmware(firmware);
  const cancelled = () => {
    if (signal && signal.cancelled) throw new Cancelled();
  };

  // ---- 1. connect (ch341_status.RADIO_DISCONNECTED -> RADIO_CONNECTED) ----
  stage('connect', 'Connecting radio …');
  let radioPort = await findPort([STM32_VID]);
  if (!radioPort && requestRadioPort) {
    radioPort = await requestRadioPort();
  }
  if (!radioPort) {
    throw new Error('Radio port not selected - use "Select radio port" once, then flash again.');
  }

  let reply = null;
  const connectDeadline = performance.now() + 10000;
  for (;;) {
    cancelled();
    try {
      reply = await probeRadio(radioPort);
    } catch (err) {
      log?.(`ATPING failed: ${err.message}`);
      reply = null;
    }
    if (reply) break;
    if (performance.now() > connectDeadline) {
      throw new Error('The radio did not answer ATPING. Check the cable and that the radio is on.');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!/HDZero/.test(reply)) {
    // radio_is_active() returns 2 in that case; the Python code still continues.
    log?.('The radio answered without "HDZero" - continuing anyway.');
  } else {
    log?.(`Radio answered: ${reply.trim()}`);
  }
  progress(0.02);

  // ---- 2. ELRS TX (ESP32) ----
  let elrsOk = true;
  stage('elrs-tx', 'Flashing ELRS TX …');
  try {
    let port = await findPort([STM32_VID]);
    let link = await SerialLink.open(port || radioPort, RADIO_BAUD);
    await link.write('ATPGTX\r\n');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await link.close();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const txPort = await waitForPort(ELRS_VIDS, 60000, onNeedElrsPort);
    if (!txPort) throw new Error('the ELRS TX did not appear as a serial port');
    await flashEsp(txPort, images.elrsTx, 'esp32', {
      log,
      onProgress: (fileIndex, written, total) => {
        progress(0.05 + 0.4 * ((fileIndex + written / total) / images.elrsTx.length));
      },
    });
    progress(0.45);
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    elrsOk = false;
    log?.(`ELRS TX failed: ${err.message}`);
  }
  cancelled();
  await new Promise((resolve) => setTimeout(resolve, 1500));

  // ---- 3. ELRS backpack (ESP32-C3) ----
  stage('elrs-backpack', 'Flashing ELRS backpack …');
  try {
    const port = await waitForPort([STM32_VID], 10000);
    if (!port) throw new Error('the radio did not come back after the ELRS TX step');
    const link = await SerialLink.open(port, RADIO_BAUD);
    await link.write('ATPGBP\r\n');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await link.close();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const backpackPort = await waitForPort(ELRS_VIDS, 60000, onNeedElrsPort);
    if (!backpackPort) throw new Error('the ELRS backpack did not appear as a serial port');
    await flashEsp(backpackPort, images.elrsBackpack, 'esp32c3', {
      log,
      onProgress: (fileIndex, written, total) => {
        progress(0.45 + 0.35 * ((fileIndex + written / total) / images.elrsBackpack.length));
      },
    });
    progress(0.8);
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    elrsOk = false;
    log?.(`ELRS backpack failed: ${err.message}`);
  }
  cancelled();
  await new Promise((resolve) => setTimeout(resolve, 1500));

  // ---- 4. STM32 (XMODEM) ----
  stage('stm32', 'Flashing radio (STM32) …');
  let stm32Ok = true;
  try {
    const port = await waitForPort([STM32_VID], 10000);
    if (!port) throw new Error('the radio did not come back after the backpack step');
    let link = await SerialLink.open(port, RADIO_BAUD);
    for (let i = 0; i < 3; i++) await link.write('ATPROG\r\n');
    await new Promise((resolve) => setTimeout(resolve, 500));
    await link.close();
    await new Promise((resolve) => setTimeout(resolve, 500));

    const bootPort = await waitForPort([STM32_VID], 10000);
    if (!bootPort) throw new Error('the STM32 bootloader did not appear');
    link = await SerialLink.open(bootPort, RADIO_BAUD);
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (let i = 0; i < 3; i++) await link.write('XXX');
    await new Promise((resolve) => setTimeout(resolve, 500));
    link.take(); // drop the echo

    await xmodemSend(link, images.stm32, {
      signal,
      onProgress: (fraction) => progress(0.82 + 0.16 * fraction),
    });

    for (let i = 0; i < 3; i++) await link.write('ccc');
    await new Promise((resolve) => setTimeout(resolve, 500));
    await link.close();
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    stm32Ok = false;
    log?.(`STM32 update failed: ${err.message}`);
  }

  progress(1);
  if (!stm32Ok) {
    stage('stm32-failed', 'Update firmware failed, repower the radio and try again.');
    return { ok: false, stm32Ok, elrsOk };
  }
  if (!elrsOk) {
    stage('elrs-failed', 'Update ELRS failed, repower the radio and try again.');
    return { ok: false, stm32Ok, elrsOk };
  }
  stage('done', 'Firmware updated, repower the radio now.');
  return { ok: true, stm32Ok, elrsOk };
}
