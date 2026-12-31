/**
 * CH341A driver over WebUSB.
 *
 * Protocol notes (verified against the WCH CH341DLL.DLL disassembly and against the
 * flashrom `ch341a_spi` programmer, which is the reference implementation):
 *
 *  - Bulk OUT EP 0x02 / bulk IN EP 0x82, interface 0.
 *  - SPI transfer: one 32 byte packet per 31 payload bytes, first byte 0xA8, payload
 *    bytes bit-reversed, the device answers with one byte per payload byte.
 *  - Chip select / pin control is done with the UIO stream command 0xAB.
 *  - CH341SetOutput() is a single 11 byte 0xA1 packet (see setOutput()).
 *  - CH341SetStream() is [0xAA, 0x60 | (mode & 0xF), 0x00].
 *  - I2C is the 0xAA stream: STA 0x74, OUT 0x80|len, IN 0xC0, STO 0x75, END 0x00.
 */

import { CH341_PIDS, CH341_VID, Ch341Error, Ch341Link, reverseByte } from './ch341-link.js';

const CMD = {
  SET_OUTPUT: 0xa1,
  SPI_STREAM: 0xa8,
  I2C_STREAM: 0xaa,
  UIO_STREAM: 0xab,
};

const UIO = {
  DIR: 0x40,
  OUT: 0x80,
  END: 0x20,
};

const I2C = {
  STA: 0x74,
  STO: 0x75,
  OUT: 0x80,
  IN: 0xc0,
  END: 0x00,
};

/** UIO output value for CS0..CS3 asserted (one bit low), matching CH341StreamSPI4's iChipSelect. */
const CS_ASSERT = [0x36, 0x35, 0x33, 0x27];
const CS_IDLE = 0x37;
const PACKET_DATA_LEN = 31;

const SPI_STREAM_MODE = 0x80;

export class WebUsbCh341Link extends Ch341Link {
  #device = null;
  #iface = 0;
  #epOut = 0x02;
  #epIn = 0x82;
  #trace = null;
  #i2cSplitFrames = false;

  constructor(device = null) {
    super();
    this.#device = device;
  }

  get kind() {
    return 'webusb';
  }

  get label() {
    return this.#device ? `WebUSB CH341 (${this.#device.productName || 'CH341A'})` : 'WebUSB CH341';
  }

  get connected() {
    return !!(this.#device && this.#device.opened);
  }

  get device() {
    return this.#device;
  }

  setTrace(fn) {
    this.#trace = fn;
  }

  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.usb;
  }

  static isSupportedDevice(device) {
    return !!device && device.vendorId === CH341_VID && CH341_PIDS.includes(device.productId);
  }

  /** Devices already authorized by the user (survive page reloads). */
  static async grantedDevices() {
    if (!WebUsbCh341Link.supported) return [];
    try {
      const devices = await navigator.usb.getDevices();
      return devices.filter((d) => WebUsbCh341Link.isSupportedDevice(d));
    } catch {
      return [];
    }
  }

  /** Must be called from a user gesture. */
  static async requestDevice() {
    if (!WebUsbCh341Link.supported) {
      throw new Ch341Error('WebUSB is not available in this browser. Use Chrome/Edge on https:// or localhost.', {
        code: 'WEBUSB_UNSUPPORTED',
      });
    }
    const device = await navigator.usb.requestDevice({
      filters: [{ vendorId: CH341_VID }],
    });
    if (!WebUsbCh341Link.isSupportedDevice(device)) {
      throw new Ch341Error(`Selected device is not a CH341A (${device.vendorId}:${device.productId}).`, {
        code: 'NOT_CH341',
      });
    }
    return device;
  }

  async open(device = null) {
    const dev = device || this.#device;
    if (!dev) throw new Ch341Error('No USB device selected.', { code: 'NO_DEVICE' });

    await dev.open();

    if (!dev.configuration) {
      try {
        await dev.selectConfiguration(1);
      } catch (err) {
        // Some platforms already selected the only configuration.
        if (!dev.configuration) throw err;
      }
    }

    let selection = null;
    for (const iface of dev.configuration.interfaces) {
      for (const alt of iface.alternates) {
        const out = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
        const inp = alt.endpoints.find((e) => e.direction === 'in' && e.type === 'bulk');
        if (!out || !inp) continue;
        const isVendor = alt.interfaceClass === 0xff;
        if (!selection || isVendor) selection = { iface, alt, out, inp };
      }
    }
    if (!selection) {
      await dev.close().catch(() => {});
      throw new Ch341Error('No bulk endpoints found on this USB device.', { code: 'NO_ENDPOINTS' });
    }

    await dev.claimInterface(selection.iface.interfaceNumber);
    if (selection.alt.alternateSetting) {
      await dev.selectAlternateInterface(selection.iface.interfaceNumber, selection.alt.alternateSetting);
    }

    this.#device = dev;
    this.#iface = selection.iface.interfaceNumber;
    this.#epOut = selection.out.endpointNumber;
    this.#epIn = selection.inp.endpointNumber;

    await dev.clearHalt('out', this.#epOut).catch(() => {});
    await dev.clearHalt('in', this.#epIn).catch(() => {});

    // Same stream setup the DLL performs (SPI mode, 20 kHz I2C clock).
    await this.setStream(SPI_STREAM_MODE);
  }

  async close() {
    const dev = this.#device;
    if (!dev) return;
    if (dev.opened) {
      await dev.close().catch(() => {});
    }
    this.#device = dev; // keep the handle so re-open() works
  }

  /**
   * Re-open after the programmer was unplugged and plugged back in. Chrome keeps the
   * permission, so no new user gesture is required.
   */
  async reacquire() {
    const previous = this.#device;
    if (previous && previous.opened) {
      await previous.close().catch(() => {});
    }
    const candidates = [];
    if (previous) candidates.push(previous);
    for (const device of await WebUsbCh341Link.grantedDevices()) {
      if (device !== previous) candidates.push(device);
    }
    let lastError = null;
    for (const candidate of candidates) {
      try {
        await this.open(candidate);
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw (
      lastError ||
      new Ch341Error('Programmer not found. Plug it in and try again.', {
        code: 'NO_DEVICE',
        disconnected: true,
      })
    );
  }

  async setStream(mode) {
    await this.#out(new Uint8Array([CMD.I2C_STREAM, 0x60 | (mode & 0x0f), I2C.END]));
  }

  /**
   * CH341SetOutput(iEnable, iSetDirOut, iSetDataOut) exactly as the WCH DLL builds it
   * for CH341 chips with version >= 0x20 (all CH341A/B):
   *   0xA1 0x6A (iEnable & 0x1F) (data >> 8) & 0xEF ((dir >> 8) & 0xEF) | 0x10
   *   data & 0xFF dir & 0xFF (data >> 16) & 0x0F 0 0 0
   */
  async setOutput(enable, dir, data) {
    const packet = new Uint8Array([
      CMD.SET_OUTPUT,
      0x6a,
      enable & 0x1f,
      (data >>> 8) & 0xef,
      (((dir >>> 8) & 0xef) | 0x10) & 0xff,
      data & 0xff,
      dir & 0xff,
      (data >>> 16) & 0x0f,
      0,
      0,
      0,
    ]);
    await this.#out(packet);
  }

  async spiTransfer(data, cs = 0) {
    const result = new Uint8Array(data.length);
    await this.#out(
      new Uint8Array([CMD.UIO_STREAM, UIO.OUT | (CS_ASSERT[cs & 3] & 0x3f), UIO.DIR | 0x3f, UIO.END]),
    );
    let failure = null;
    try {
      for (let offset = 0; offset < data.length; offset += PACKET_DATA_LEN) {
        const chunk = data.subarray(offset, offset + PACKET_DATA_LEN);
        const packet = new Uint8Array(chunk.length + 1);
        packet[0] = CMD.SPI_STREAM;
        for (let i = 0; i < chunk.length; i++) packet[i + 1] = reverseByte(chunk[i]);
        await this.#out(packet);
        const rx = await this.#in(chunk.length);
        for (let i = 0; i < chunk.length; i++) result[offset + i] = reverseByte(rx[i]);
      }
    } catch (err) {
      failure = err;
    }
    // Always try to release CS, even after a failed transfer.
    try {
      await this.#out(new Uint8Array([CMD.UIO_STREAM, UIO.OUT | CS_IDLE, UIO.END]));
    } catch {
      /* ignore */
    }
    if (failure) throw failure;
    return result;
  }

  async spiBatch(items, cs = 0) {
    const results = [];
    for (const item of items) {
      if (item.delay != null) {
        await this.delayMs(item.delay);
        results.push(null);
      } else {
        results.push(await this.spiTransfer(item.data, cs));
      }
    }
    return results;
  }

  /**
   * Register read: START, dev+W, reg, repeated START, dev+R, read 1 byte, STOP.
   * The CH341 returns one status byte (bit 7 set = NACK) followed by the data.
   */
  /**
   * Register read. `options.mode` selects the bus sequence:
   *   'repeated' - START, dev+W, reg, repeated START, dev+R, read, STOP  (default)
   *   'split'    - START, dev+W, reg, STOP, START, dev+R, read, STOP
   *
   * The HDZero monitor FPGA (address 0x65) answers with exactly ONE byte: the register
   * value. There is no leading status/ACK byte (verified on hardware), so a 2-byte read
   * would block forever waiting for a byte that never comes.
   */
  async i2cRead(dev, reg, options = {}) {
    const mode = options.mode || (this.#i2cSplitFrames ? 'split' : 'repeated');
    try {
      return mode === 'split' ? await this.#i2cReadSplit(dev, reg) : await this.#i2cReadRepeatedStart(dev, reg);
    } catch (err) {
      if (this.#i2cSplitFrames) throw err;
      // Fall back once in case the slave does not like repeated starts.
      this.#i2cSplitFrames = true;
      return this.#i2cReadSplit(dev, reg);
    }
  }

  async #i2cReadRepeatedStart(dev, reg) {
    await this.#out(
      new Uint8Array([
        CMD.I2C_STREAM,
        I2C.STA,
        I2C.OUT | 2,
        (dev << 1) & 0xff,
        reg & 0xff,
        I2C.STA,
        I2C.OUT | 1,
        ((dev << 1) | 1) & 0xff,
        I2C.IN,
        I2C.STO,
        I2C.END,
      ]),
    );
    const rx = await this.#in(1);
    return rx[0];
  }

  async #i2cReadSplit(dev, reg) {
    await this.#out(
      new Uint8Array([CMD.I2C_STREAM, I2C.STA, I2C.OUT | 2, (dev << 1) & 0xff, reg & 0xff, I2C.STO, I2C.END]),
    );
    await this.delayMs(1);
    await this.#out(
      new Uint8Array([CMD.I2C_STREAM, I2C.STA, I2C.OUT | 1, ((dev << 1) | 1) & 0xff, I2C.IN, I2C.STO, I2C.END]),
    );
    const rx = await this.#in(1);
    return rx[0];
  }

  async i2cWrite(dev, reg, value) {
    const packet = new Uint8Array([
      CMD.I2C_STREAM,
      I2C.STA,
      // OUT | <number of bytes that follow>: device address, register, value.
      // Getting this count wrong makes the CH341 treat the value byte as the next
      // command (a real bug: writes silently did nothing).
      I2C.OUT | 3,
      (dev << 1) & 0xff,
      reg & 0xff,
      value & 0xff,
      I2C.STO,
      I2C.END,
    ]);
    // Writes produce no read-back data; the CH341 acknowledges internally.
    await this.#out(packet);
  }

  async #out(bytes) {
    if (!this.#device || !this.#device.opened) {
      throw new Ch341Error('USB device is not open.', { code: 'NOT_OPEN', disconnected: true });
    }
    if (this.#trace) this.#trace('out', bytes);
    let result;
    try {
      result = await this.#device.transferOut(this.#epOut, bytes);
    } catch (err) {
      throw new Ch341Error(`USB write failed: ${err.message}`, {
        code: 'USB_WRITE',
        disconnected: err.name === 'NotFoundError' || err.name === 'NetworkError',
        cause: err,
      });
    }
    if (result.status !== 'ok') {
      throw new Ch341Error(`USB write stalled (${result.status}).`, { code: 'USB_WRITE' });
    }
  }

  async #in(length) {
    if (length === 0) return new Uint8Array(0);
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      let result;
      try {
        result = await this.#device.transferIn(this.#epIn, length - offset);
      } catch (err) {
        throw new Ch341Error(`USB read failed: ${err.message}`, {
          code: 'USB_READ',
          disconnected: err.name === 'NotFoundError' || err.name === 'NetworkError',
          cause: err,
        });
      }
      if (result.status !== 'ok' || !result.data || result.data.byteLength === 0) {
        throw new Ch341Error(`USB read stalled (${result.status}).`, { code: 'USB_READ' });
      }
      const chunk = new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
      const take = Math.min(chunk.byteLength, length - offset);
      out.set(chunk.subarray(0, take), offset);
      offset += take;
      if (this.#trace) this.#trace('in', chunk.subarray(0, take));
    }
    return out;
  }
}
