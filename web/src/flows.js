/**
 * Flashing flows for the three HDZero device families.
 *
 * These are a direct port of ch341.py / main_window.py. Byte sequences, addresses,
 * timings and validation rules are kept identical so the hardware behaves the same.
 */

import { Ch341Error } from './transport/ch341-link.js';
import { VD } from './programmer.js';

export class Cancelled extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'Cancelled';
  }
}

export function createCancelToken() {
  return {
    cancelled: false,
    cancel() {
      this.cancelled = true;
    },
  };
}

export function checkCancel(signal) {
  if (signal && signal.cancelled) throw new Cancelled();
}

export function sleep(signal, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && signal.cancelled) reject(new Cancelled());
      else resolve();
    }, ms);
  });
}

// --------------------------------------------------------------------------- VTX

/**
 * A JEDEC id that actually came from a chip: all zero / all ones means "no flash on the
 * bus". The Python version only accepted 0xEF4014/0x5E6014, but newer VTXs use e.g. the
 * PUYA P25D80H (0x856014), which made the tool wait forever for a VTX.
 */
export function isPlausibleFlashId(id) {
  return id !== 0x000000 && id !== 0xffffff && id !== 0xffffffff;
}

/** Same three-way id check as ch341.py connect_vtx(), with a generic id match. */
export async function connectVtx(programmer) {
  const ids = [];
  for (let i = 0; i < 3; i++) {
    await programmer.selectFlash(i);
    ids.push(await programmer.readFlashId());
  }
  const allEqual = ids[0] === ids[1] && ids[1] === ids[2];
  return allEqual && isPlausibleFlashId(ids[0]);
}

/**
 * Erase, write the target id and the firmware, then verify the CRC.
 * @returns {Promise<{ok:boolean, written:number, read:number}>}
 */
export async function flashVtxOnce(programmer, { firmware, targetId, onProgress, signal }) {
  const progress = onProgress || (() => {});
  checkCancel(signal);

  // flash_erase_vtx(): 64K block at 0 + 4K sector at 0x10000
  progress(0.01, 'Erasing flash ...');
  await programmer.eraseBlock64(0, { timeoutMs: 20000 });
  await programmer.eraseSector4k(0x10000, { timeoutMs: 20000 });

  checkCancel(signal);
  // flash_write_target_id()
  progress(0.02, 'Writing target id ...');
  await programmer.writeEnable();
  await programmer.programPage(0x10000, Uint8Array.from([targetId & 0xff]), 1);
  await programmer.writeDisable();
  await programmer.waitBusy({ timeoutMs: 20000 });

  const pageCount = Math.ceil(firmware.length / 256);
  let writeSum = 0;
  let readSum = 0;
  const page = new Uint8Array(256);

  for (let index = 0; index < pageCount; index++) {
    checkCancel(signal);
    const address = index * 256;
    page.fill(0xff);
    page.set(firmware.subarray(address, address + 256));

    await programmer.writePage(address, page, 256);

    const back = await programmer.readBytes(address, 256);
    for (let i = 0; i < 256; i++) {
      writeSum += page[i];
      readSum += back[i];
    }
    progress(0.02 + (0.97 * (index + 1)) / pageCount, 'Writing firmware ...');
  }

  return { ok: writeSum === readSum, written: writeSum, read: readSum };
}

// ----------------------------------------------------------------------- MONITOR

/**
 * Monitor firmware container: 2 byte header, then three little endian sizes
 * (5680, FPGA, 8339) followed by the three images.
 */
export function parseMonitorFirmware(bytes) {
  if (!bytes || bytes.length < 14) throw new Ch341Error('Monitor firmware is too small.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size5680 = view.getUint32(2, true);
  const sizeFpga = view.getUint32(6, true);
  const size8339 = view.getUint32(10, true);
  if (!(size5680 < 65536) || !(sizeFpga < 10000000) || !(size8339 < 10000000)) {
    throw new Ch341Error('Monitor firmware header is invalid.');
  }
  const total = 14 + size5680 + sizeFpga + size8339;
  if (bytes.length < total) throw new Ch341Error('Monitor firmware is truncated.');
  let offset = 14;
  const images = [
    { name: '5680', chip: 0, bytes: bytes.subarray(offset, offset + size5680) },
    { name: 'FPGA', chip: 1, bytes: bytes.subarray(offset + size5680, offset + size5680 + sizeFpga) },
    {
      name: '8339',
      chip: 2,
      bytes: bytes.subarray(offset + size5680 + sizeFpga, offset + size5680 + sizeFpga + size8339),
    },
  ];
  return images;
}

export async function connectMonitor(programmer) {
  await programmer.selectFlash(1);
  const id = await programmer.readFlashId();
  return id === VD.monitorFlashId;
}

/**
 * fw_write_to_flash(): erase a 64K block whenever a page starts a new block, then
 * program 256 byte pages (last page padded with 0xFF).
 */
export async function writeFlashImage(programmer, image, { onProgress, signal, onBytes } = {}) {
  const pageCount = Math.ceil(image.length / 256);
  const page = new Uint8Array(256);
  let written = 0;
  for (let index = 0; index < pageCount; index++) {
    checkCancel(signal);
    const address = index * 256;
    if ((address & 0xffff) === 0) {
      await programmer.eraseBlock64(address, { timeoutMs: 30000 });
    }
    page.fill(0xff);
    page.set(image.subarray(address, address + 256));
    await programmer.writePage(address, page, 256);
    written += 256;
    if (onBytes) onBytes(256);
    if (onProgress) onProgress(Math.min(1, (index + 1) / pageCount));
  }
  return written;
}

// -------------------------------------------------------------------- EVENT VRX

/**
 * Event VRX image: 8 ASCII decimal characters with the size of the 5680 payload
 * plus 2560 bytes of header, followed by the 5680 image and the FPGA image.
 */
export function parseEventVrxFirmware(bytes) {
  if (!bytes || bytes.length < 8) throw new Ch341Error('Event VRX firmware is too small.');
  const header = new TextDecoder('ascii').decode(bytes.subarray(0, 8)).trim();
  const declared = Number.parseInt(header, 10);
  if (!Number.isFinite(declared)) throw new Ch341Error('Event VRX firmware header is invalid.');
  const size5680 = declared - 2560;
  const sizeFpga = bytes.length - 8 - size5680;
  if (size5680 <= 0 || size5680 >= 65536) throw new Ch341Error('Event VRX 5680 image size is invalid.');
  if (sizeFpga < 0 || sizeFpga >= 10000000) throw new Ch341Error('Event VRX FPGA image size is invalid.');
  return {
    size5680,
    sizeFpga,
    f5680: bytes.subarray(8, 8 + size5680),
    fpga: bytes.subarray(8 + size5680),
  };
}

/** write_SPI(): 256 byte page programs with a 2 ms settle delay after each page. */
async function writeSpi(programmer, address, data, signal) {
  let offset = 0;
  while (offset + 256 <= data.length) {
    checkCancel(signal);
    await programmer.writePage(address + offset, data.subarray(offset, offset + 256), 256);
    await programmer.link.delayMs(2);
    offset += 256;
  }
  if (offset < data.length) {
    await programmer.writePage(address + offset, data.subarray(offset), data.length - offset);
    await programmer.link.delayMs(2);
  }
}

export async function flashEventVrxOnce(programmer, fileBytes, { onProgress, signal, timing } = {}) {
  const progress = onProgress || (() => {});
  const image = parseEventVrxFirmware(fileBytes);
  const totalWork = image.size5680 + image.sizeFpga;
  const chunkSize = 2560;
  const timings = {
    eraseWaitMs: 1000,
    fpgaEraseWaitMs: 65000,
    fpgaEraseSteps: 65,
    chunkDelayMs: 100,
    ...(timing || {}),
  };

  // ---- erase 5680 ----
  progress(0.005, 'Erasing 5680 flash ...');
  await programmer.selectEventFlash('f5680');
  await programmer.link.delayMs(10);
  await programmer.chipErase();
  await sleep(signal, timings.eraseWaitMs);
  progress(0.02, 'Erasing FPGA flash ...');

  // ---- erase FPGA (chip erase of a large flash takes ~60 s) ----
  await programmer.selectEventFlash('fpga');
  await programmer.link.delayMs(10);
  await programmer.chipErase();
  for (let second = 0; second < timings.fpgaEraseSteps; second++) {
    checkCancel(signal);
    await sleep(signal, timings.fpgaEraseWaitMs / timings.fpgaEraseSteps);
    progress(0.02 + (0.06 * (second + 1)) / timings.fpgaEraseSteps, 'Waiting for FPGA flash erase ...');
  }

  // ---- write 5680 ----
  await programmer.selectEventFlash('f5680');
  await programmer.link.delayMs(10);
  let offset = 0;
  while (offset < image.f5680.length) {
    checkCancel(signal);
    const chunk = image.f5680.subarray(offset, offset + chunkSize);
    await writeSpi(programmer, offset, chunk, signal);
    offset += chunkSize;
    await sleep(signal, timings.chunkDelayMs);
    progress(0.08 + (0.55 * Math.min(offset, image.size5680)) / totalWork, 'Writing 5680 firmware ...');
  }

  // ---- write FPGA ----
  await programmer.selectEventFlash('fpga');
  await programmer.link.delayMs(10);
  offset = 0;
  while (offset < image.fpga.length) {
    checkCancel(signal);
    const chunk = image.fpga.subarray(offset, offset + chunkSize);
    await writeSpi(programmer, offset, chunk, signal);
    offset += chunkSize;
    await sleep(signal, timings.chunkDelayMs);
    progress(0.63 + (0.37 * Math.min(offset, image.sizeFpga)) / Math.max(1, totalWork), 'Writing FPGA firmware ...');
  }

  await programmer.selectEventFlash('fpga');
  progress(1, 'Firmware updated.');
  return { size5680: image.size5680, sizeFpga: image.sizeFpga };
}
