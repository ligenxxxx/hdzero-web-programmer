/**
 * Simulated CH341A + SPI flash + I2C device.
 *
 * Purpose:
 *   - run the whole UI and the complete flashing flows without hardware (demo mode)
 *   - automated browser tests (tests/test.html) can verify the real flashing algorithms
 *
 * It implements the same low level contract as the WebUSB / bridge links by decoding
 * the actual CH341 packet semantics (setOutput board wiring, SPI flash commands, ...).
 */

import { Ch341Error, Ch341Link } from './ch341-link.js';

const FLASH_CMD = {
  WRITE_ENABLE: 0x06,
  WRITE_DISABLE: 0x04,
  READ_STATUS: 0x05,
  READ_DATA: 0x03,
  PAGE_PROGRAM: 0x02,
  SECTOR_ERASE: 0x20,
  BLOCK_ERASE: 0xd8,
  CHIP_ERASE: 0xc7,
  JEDEC_ID: 0x9f,
};

class MockFlash {
  constructor(name, size, jedecId, options = {}) {
    this.name = name;
    this.size = size;
    this.jedecId = jedecId;
    this.data = new Uint8Array(size).fill(0xff);
    this.busyMs = { program: 2, sector: 8, block: 20, chip: 40, ...options.busyMs };
    this.busyUntil = 0;
    this.wel = false;
    this.reset();
  }

  reset() {
    this.state = 'cmd';
    this.op = null;
    this.addrBytes = [];
    this.addr = 0;
    this.idIndex = 0;
    this.statusIndex = 0;
    this.pageStart = 0;
  }

  isBusy() {
    return performance.now() < this.busyUntil;
  }

  #setBusy(kind) {
    this.busyUntil = performance.now() + (this.busyMs[kind] || 1);
  }

  begin() {
    this.reset();
  }

  end() {
    // A real W25Q clears the write enable latch when the program/erase completes.
    if (this.wrote) {
      this.wel = false;
      this.wrote = false;
    }
    this.reset();
  }

  /** Consume one MOSI byte, return one MISO byte. */
  xfer(byte) {
    switch (this.state) {
      case 'cmd':
        return this.#command(byte);
      case 'addr': {
        this.addrBytes.push(byte);
        if (this.addrBytes.length === 3) {
          this.addr = (this.addrBytes[0] << 16) | (this.addrBytes[1] << 8) | this.addrBytes[2];
          this.addr %= this.size;
          this.#addressComplete();
        }
        return 0xff;
      }
      case 'read': {
        const value = this.data[this.addr];
        this.addr = (this.addr + 1) % this.size;
        return value;
      }
      case 'program': {
        if (!this.wel) return 0xff;
        const pageOffset = this.addr & 0xff;
        this.data[this.addr] = this.data[this.addr] & byte;
        this.addr = (this.addr & ~0xff) + ((pageOffset + 1) & 0xff);
        this.wrote = true;
        this.#setBusy('program');
        return 0xff;
      }
      case 'id': {
        const shift = 16 - this.idIndex * 8;
        const value = this.idIndex < 3 ? (this.jedecId >> shift) & 0xff : 0xff;
        this.idIndex++;
        return value;
      }
      case 'status': {
        if (this.statusIndex++ > 0) return 0xff;
        return (this.isBusy() ? 0x01 : 0x00) | (this.wel ? 0x02 : 0x00);
      }
      default:
        return 0xff;
    }
  }

  #command(byte) {
    this.op = byte;
    switch (byte) {
      case FLASH_CMD.JEDEC_ID:
        this.state = 'id';
        this.idIndex = 0;
        return 0xff;
      case FLASH_CMD.READ_STATUS:
        this.state = 'status';
        this.statusIndex = 0;
        return 0xff;
      case FLASH_CMD.WRITE_ENABLE:
        this.wel = true;
        this.state = 'idle';
        return 0xff;
      case FLASH_CMD.WRITE_DISABLE:
        this.wel = false;
        this.state = 'idle';
        return 0xff;
      case FLASH_CMD.READ_DATA:
        this.state = 'addr';
        this.addrBytes = [];
        return 0xff;
      case FLASH_CMD.PAGE_PROGRAM:
        this.state = 'addr';
        this.addrBytes = [];
        return 0xff;
      case FLASH_CMD.SECTOR_ERASE:
      case FLASH_CMD.BLOCK_ERASE:
        this.state = 'addr';
        this.addrBytes = [];
        return 0xff;
      case FLASH_CMD.CHIP_ERASE: {
        if (this.wel) {
          this.data.fill(0xff);
          this.wrote = true;
          this.#setBusy('chip');
        }
        this.state = 'idle';
        return 0xff;
      }
      default:
        this.state = 'idle';
        return 0xff;
    }
  }

  #addressComplete() {
    switch (this.op) {
      case FLASH_CMD.READ_DATA:
        this.state = 'read';
        break;
      case FLASH_CMD.PAGE_PROGRAM:
        this.state = 'program';
        break;
      case FLASH_CMD.SECTOR_ERASE: {
        if (this.wel) {
          const base = this.addr & ~0xfff;
          this.data.fill(0xff, base, Math.min(base + 0x1000, this.size));
          this.wrote = true;
          this.#setBusy('sector');
        }
        this.state = 'idle';
        break;
      }
      case FLASH_CMD.BLOCK_ERASE: {
        if (this.wel) {
          const base = this.addr & ~0xffff;
          this.data.fill(0xff, base, Math.min(base + 0x10000, this.size));
          this.wrote = true;
          this.#setBusy('block');
        }
        this.state = 'idle';
        break;
      }
      default:
        this.state = 'idle';
    }
  }
}

export class MockCh341Link extends Ch341Link {
  #profile = 'vtx';
  #present = true;
  #chips = new Map();
  #selected = null;
  #lastOutput = { enable: 0, dir: 0, data: 0 };
  #i2c = { 0x13: 0, 0x22: 136, 0x23: 86, 0x24: 143, 0x25: 80, 0x26: 1, 0x27: 28, 0x28: 1, 0xff: 0x31 };
  #opened = false;
  #trace = null;
  #transferCount = 0;

  constructor(profile = 'vtx') {
    super();
    this.#initChips();
    this.#profile = profile;
    this.#selected = this.#defaultChip();
  }

  get kind() {
    return 'mock';
  }

  get label() {
    return 'Simulated programmer (demo)';
  }

  get connected() {
    return this.#opened;
  }

  get profile() {
    return this.#profile;
  }

  async setProfile(profile) {
    this.#profile = profile;
    this.#selected = this.#defaultChip();
  }

  get present() {
    return this.#present;
  }

  /** Simulate unplugging the programmer (used by tests). */
  setPresent(present) {
    this.#present = present;
    if (!present) this.#opened = false;
  }

  setTrace(fn) {
    this.#trace = fn;
  }

  #initChips() {
    this.#chips.clear();
    this.#chips.set('vtx', new MockFlash('vtx', 0x100000, 0xef4014));
    this.#chips.set('monitor5680', new MockFlash('monitor5680', 0x10000, 0xef4014));
    this.#chips.set('monitorFpga', new MockFlash('monitorFpga', 0x400000, 0xef4018));
    this.#chips.set('monitor8339', new MockFlash('monitor8339', 0x1000000, 0xef4018));
    this.#chips.set('ev5680', new MockFlash('ev5680', 0x20000, 0xef4014));
    this.#chips.set('evFpga', new MockFlash('evFpga', 0x400000, 0xef4018));
  }

  #defaultChip() {
    return this.#chips.get(this.#profile === 'monitor' ? 'monitorFpga' : this.#profile === 'event' ? 'ev5680' : 'vtx');
  }

  /** Test helper: raw flash content. */
  chip(name) {
    const chip = this.#chips.get(name);
    if (!chip) throw new Error(`unknown mock chip ${name}`);
    return chip;
  }

  resetChips() {
    for (const chip of this.#chips.values()) chip.data.fill(0xff);
    for (const chip of this.#chips.values()) chip.busyUntil = 0;
  }

  get monitorRegisters() {
    return { ...this.#i2c };
  }

  async open() {
    if (!this.#present) {
      throw new Ch341Error('CH341 device not found.', { code: 'NO_DEVICE', disconnected: true });
    }
    this.#opened = true;
  }

  async close() {
    this.#opened = false;
  }

  async setStream(_mode) {}

  /** Replicates the board wiring of the HDZero programmer and the DLL's pin values. */
  async setOutput(enable, dir, data) {
    this.#assertOpen();
    this.#lastOutput = { enable, dir, data };
    this.#selected = this.#decodeSelection(dir, data);
    this.#trace?.('pin', new Uint8Array([enable & 0xff, (dir >>> 8) & 0xff, (data >>> 8) & 0xff]));
  }

  #decodeSelection(dir, data) {
    const sel = (data >>> 8) & 0xff;
    const wide = ((dir >>> 8) & 0xff) === 0xff;
    if (wide && (data & 0xffff) === 0x40ff) return this.#chips.get('ev5680');
    if (wide && (data & 0xffff) === 0x80ff) return this.#chips.get('evFpga');
    if (wide && (data & 0xffff) === 0xc8ff) return this.#chips.get('monitor8339');
    if (sel === 0x43) {
      return this.#profile === 'vtx' ? this.#chips.get('vtx') : this.#chips.get('monitor5680');
    }
    if (sel === 0x83) {
      return this.#profile === 'vtx' ? this.#chips.get('vtx') : this.#chips.get('monitorFpga');
    }
    if (sel === 0xc8) {
      return this.#profile === 'vtx' ? this.#chips.get('vtx') : this.#chips.get('monitor8339');
    }
    if (sel === 0xc2) return null;
    return this.#selected;
  }

  #assertOpen() {
    if (!this.#present) {
      throw new Ch341Error('CH341 device disconnected.', { code: 'NO_DEVICE', disconnected: true });
    }
    if (!this.#opened) {
      throw new Ch341Error('CH341 device is not open.', { code: 'NOT_OPEN' });
    }
  }

  async spiTransfer(data, _cs = 0) {
    this.#assertOpen();
    this.#transferCount++;
    const out = new Uint8Array(data.length);
    if (this.#selected) {
      this.beginSpiTransfer();
      for (let i = 0; i < data.length; i++) out[i] = this.spiXferByte(data[i]);
      this.endSpiTransfer();
    } else {
      out.fill(0xff);
    }
    return out;
  }

  /**
   * Byte stream access used by the USB level fake device in tests: a CH341 SPI transfer
   * spans several 32-byte packets while chip select stays asserted, so the flash state
   * machine has to live between packets, not between spiTransfer() calls.
   */
  beginSpiTransfer() {
    this.#selected?.begin();
  }

  spiXferByte(byte) {
    return this.#selected ? this.#selected.xfer(byte) : 0xff;
  }

  endSpiTransfer() {
    this.#selected?.end();
  }

  async i2cRead(dev, reg) {
    this.#assertOpen();
    if (dev !== 0x65) return 0xff;
    if (reg === 0x13) return this.#i2c[0x13];
    if (reg >= 0x22 && reg <= 0x28) return this.#i2c[reg];
    if (reg === 0xff) return this.#i2c[0xff];
    return this.#i2c[reg] ?? 0xff;
  }

  async i2cWrite(dev, reg, value) {
    this.#assertOpen();
    if (dev !== 0x65) return;
    if (reg === 0x13) {
      this.#i2c[0x13] = value & 0xff;
      return;
    }
    const map = { 0x14: 0x22, 0x15: 0x23, 0x16: 0x24, 0x17: 0x25, 0x18: 0x26, 0x19: 0x27, 0x1a: 0x28 };
    if (map[reg] != null) this.#i2c[map[reg]] = value & 0xff;
  }

  get transferCount() {
    return this.#transferCount;
  }

  get lastOutput() {
    return { ...this.#lastOutput };
  }
}
