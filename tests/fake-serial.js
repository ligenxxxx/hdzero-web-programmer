/**
 * Fake Web Serial radio for tests.
 *
 * Emulates the HDZero radio's STM32 AT interface, the ELRS bootloader port appearing
 * mid-flow, the XMODEM receiver and a stub esptool-js, so the whole flashRadio()
 * sequence can be verified without hardware.
 */

const STM32_VID = 0x0483;
const ELRS_VID = 0x1a86;

class FakePort {
  constructor(bus, kind, present = true) {
    this.bus = bus;
    this.kind = kind;
    this.present = present;
    this.rx = [];
    this.pending = null;
    this.isOpen = false;
  }

  getInfo() {
    return this.kind === 'stm32'
      ? { usbVendorId: STM32_VID, usbProductId: 0x5740 }
      : { usbVendorId: ELRS_VID, usbProductId: 0x7523 };
  }

  async open() {
    if (!this.present) throw new Error('fake serial: device not present');
    this.isOpen = true;
  }

  async close() {
    this.isOpen = false;
  }

  get readable() {
    return {
      getReader: () => ({
        read: () => this.#next(),
        cancel: async () => {},
        releaseLock: () => {},
      }),
    };
  }

  get writable() {
    return {
      getWriter: () => ({
        write: async (bytes) => this.bus.onWrite(this.kind, new Uint8Array(bytes)),
        close: async () => {},
      }),
    };
  }

  #next() {
    if (this.rx.length) return Promise.resolve({ value: this.rx.shift(), done: false });
    return new Promise((resolve) => {
      this.pending = resolve;
    });
  }

  push(bytes) {
    const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (this.pending) {
      const resolve = this.pending;
      this.pending = null;
      resolve({ value, done: false });
    } else {
      this.rx.push(value);
    }
  }
}

export class FakeRadioBus {
  constructor(options = {}) {
    this.events = [];
    this.stm32Blocks = [];
    this.stm32Data = null;
    this.esptoolFlashes = [];
    this.failTx = !!options.failTx;
    this.failBackpack = !!options.failBackpack;
    this.silent = !!options.silent; // radio does not answer ATPING
    this.stm32Port = new FakePort(this, 'stm32');
    this.elrsPort = null;
    this.granted = [this.stm32Port];
    this.crcTimer = null;
    this.collectBlocks = false;
  }

  serial() {
    return {
      ports: this.granted,
      getPorts: async () => this.granted.slice(),
      requestPort: async () => this.stm32Port,
    };
  }

  /** Make the ELRS bootloader port appear (the ESP re-enumerates as CH340). */
  #openElrsPort() {
    if (this.elrsPort) return;
    this.elrsPort = new FakePort(this, 'elrs');
    this.granted.push(this.elrsPort);
  }

  #startXmodem() {
    if (this.crcTimer) return;
    // An XMODEM receiver repeats 'C' until the first block arrives.
    const tick = () => {
      if (!this.collectBlocks) return;
      this.stm32Port.push(Uint8Array.from([0x43]));
      this.crcTimer = setTimeout(tick, 50);
    };
    this.collectBlocks = true;
    tick();
  }

  onWrite(kind, bytes) {
    if (kind !== 'stm32') return;
    if (bytes.length && (bytes[0] === 0x01 || bytes[0] === 0x04)) {
      this.#onXmodem(bytes);
      return;
    }
    const text = new TextDecoder().decode(bytes);
    if (!text.trim()) return;
    this.events.push(text);
    switch (text) {
      case 'ATPING\r\n':
        if (!this.silent) this.stm32Port.push(new TextEncoder().encode('HDZero v1.0.3\r\n'));
        break;
      case 'ATPGTX\r\n':
        this.events.push('bootloader:tx');
        this.pendingChip = 'esp32';
        this.#openElrsPort();
        break;
      case 'ATPGBP\r\n':
        this.events.push('bootloader:backpack');
        this.pendingChip = 'esp32c3';
        this.#openElrsPort();
        break;
      case 'ATPROG\r\n':
        this.events.push('bootloader:stm32');
        break;
      case 'XXX':
        this.#startXmodem();
        break;
      case 'ccc':
        this.events.push('stm32:finish');
        break;
      default:
        break;
    }
  }

  #onXmodem(bytes) {
    if (bytes[0] === 0x04) {
      this.stm32Data = new Uint8Array(this.stm32Blocks.length * 128);
      this.stm32Blocks.forEach((block, index) => this.stm32Data.set(block, index * 128));
      this.collectBlocks = false;
      clearTimeout(this.crcTimer);
      this.crcTimer = null;
      this.events.push('xmodem:eot');
      this.stm32Port.push(Uint8Array.from([0x06]));
      return;
    }
    const block = bytes.subarray(3, 3 + 128);
    this.stm32Blocks.push(new Uint8Array(block));
    this.stm32Port.push(Uint8Array.from([0x06]));
  }

  recordFlash(chip, flash) {
    if (chip === 'esp32' && this.failTx) throw new Error('simulated ELRS TX failure');
    if (chip === 'esp32c3' && this.failBackpack) throw new Error('simulated backpack failure');
    this.esptoolFlashes.push({
      chip,
      files: flash.fileArray.map((file) => ({ address: file.address, size: file.data.length })),
      baudrate: this.currentBaudrate,
    });
  }
}

/** Stub esptool-js + navigator.serial. Returns a restore function. */
export function installFakeSerial(bus) {
  const serial = bus.serial();
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'serial');
  Object.defineProperty(navigator, 'serial', { value: serial, configurable: true, writable: true });

  const previousEsptool = globalThis.__esptool;
  globalThis.__fakeRadioBus = bus;

  class FakeTransport {
    constructor(port) {
      this.port = port;
    }
    async disconnect() {}
  }
  class FakeLoader {
    constructor(options) {
      this.options = options;
      const current = globalThis.__fakeRadioBus;
      current.currentBaudrate = options.baudrate;
      this.chip = current.pendingChip || 'esp32';
    }
    async main() {
      return this.chip;
    }
    async writeFlash(flash) {
      globalThis.__fakeRadioBus.recordFlash(this.chip, flash);
    }
    async after() {}
  }
  globalThis.__esptool = { Transport: FakeTransport, ESPLoader: FakeLoader };

  return () => {
    if (descriptor) Object.defineProperty(navigator, 'serial', descriptor);
    else delete navigator.serial;
    globalThis.__esptool = previousEsptool;
    delete globalThis.__fakeRadioBus;
  };
}
