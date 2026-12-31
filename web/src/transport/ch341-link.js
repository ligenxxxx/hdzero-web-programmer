/**
 * Transport abstraction for the CH341A bridge chip.
 *
 * Two concrete links are provided:
 *   - WebUsbCh341Link  : talks to the chip directly through WebUSB (WinUSB / macOS / Linux)
 *   - BridgeCh341Link  : talks to a small local helper process which uses the WCH CH341DLL
 *                        (needed on Windows when the WCH kernel driver owns the device)
 *
 * Everything above this layer (programmer + flashing flows) only uses the methods below,
 * so both access paths share exactly the same flashing logic.
 */

export const CH341_VID = 0x1a86;
/** 0x5512 = CH341A in EPP/SPI mode (what the HDZero programmer uses), 0x5523 = CH341 in parallel mode. */
export const CH341_PIDS = [0x5512, 0x5523];

export class Ch341Error extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'Ch341Error';
    this.code = options.code || 'CH341_ERROR';
    /** true when the device is gone (unplugged / driver lost) */
    this.disconnected = !!options.disconnected;
  }
}

/** Reverse the bit order of one byte. The CH341 SPI engine shifts data out LSB first. */
export function reverseByte(byte) {
  let out = 0;
  for (let i = 0; i < 8; i++) out |= ((byte >> i) & 1) << (7 - i);
  return out;
}

export function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0') + ' ';
  return s.trim();
}

/**
 * Low level interface. All operations are expected to be serialized by the caller
 * (the app uses a single task queue so USB packets can never interleave).
 */
export class Ch341Link {
  /** @returns {'webusb'|'bridge'|'mock'} */
  get kind() {
    return 'abstract';
  }

  get connected() {
    return false;
  }

  /** Human readable description shown in the UI. */
  get label() {
    return this.kind;
  }

  /** Optional packet trace hook: fn(direction, Uint8Array). */
  setTrace(_fn) {}

  async open() {
    throw new Ch341Error('open() not implemented');
  }

  async close() {}

  /** Re-open after a cable was re-plugged or the driver restarted. */
  async reacquire() {
    await this.close();
    await this.open();
  }

  /** CH341SetStream(mode) -> [0xAA, 0x60 | (mode & 0xF), 0x00] */
  async setStream(_mode) {}

  /** CH341SetOutput(enable, dir, data) -> 11 byte 0xA1 packet */
  async setOutput(_enable, _dir, _data) {}

  /** One SPI transfer with chip select asserted around it. */
  async spiTransfer(_data, _cs = 0) {
    return new Uint8Array(0);
  }

  /**
   * Execute several SPI transfers (or delays) in one round trip when the transport
   * supports it. Items: {data: Uint8Array} | {delay: ms}. Results: Uint8Array | null.
   */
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

  /** I2C register read of one byte (7 bit device address). */
  async i2cRead(_dev, _reg) {
    return 0xff;
  }

  /** I2C register write of one byte (7 bit device address). */
  async i2cWrite(_dev, _reg, _value) {}

  async delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * Serializes async work so that only one device operation happens at a time.
 * Ordering is preserved, failures do not break the chain.
 */
export class SerialQueue {
  #tail = Promise.resolve();

  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
