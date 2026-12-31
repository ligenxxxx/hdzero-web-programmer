/**
 * High level CH341A operations used by the HDZero programmer.
 *
 * All of this mirrors hdzero_programmer/ch341.py:
 *   - three flash chip selects through CH341SetOutput (board specific pin values)
 *   - SPI flash primitives (JEDEC id, write enable, page program, erases, status)
 *   - I2C register access for the monitor settings / heartbeat
 */

import { Ch341Error } from './transport/ch341-link.js';

export const SPI_FLASH_CMD = {
  WRITE_ENABLE: 0x06,
  WRITE_DISABLE: 0x04,
  READ_STATUS_1: 0x05,
  READ_DATA: 0x03,
  PAGE_PROGRAM: 0x02,
  SECTOR_ERASE_4K: 0x20,
  BLOCK_ERASE_64K: 0xd8,
  CHIP_ERASE: 0xc7,
  JEDEC_ID: 0x9f,
};

/**
 * CH341SetOutput() arguments copied from ch341.py. The upper byte of iSetDataOut is
 * what reaches the CH341's control pins (ERR/PEMP/SLCT/WAIT/DATAS/ADDRS), which is how
 * the HDZero hardware multiplexes the three flash chips.
 */
export const FLASH_SELECT = [
  { enable: 0x03, dir: 0x0000ff00, data: 0x00004300 },
  { enable: 0x03, dir: 0x0000ff00, data: 0x00008300 },
  { enable: 0x03, dir: 0x0000ff00, data: 0x0000c800 },
];

export const FLASH_RELEASE = { enable: 0x03, dir: 0x0000ff00, data: 0x0000c200 };

export const EVENT_FLASH = {
  f5680: { enable: 0x03, dir: 0xffffffff, data: 0xffff40ff },
  fpga: { enable: 0x03, dir: 0xffffffff, data: 0xffff80ff },
};

export const MONITOR_I2C_DEVICE = 0x65; // 7 bit address of the FPGA

export const MONITOR_READ_REG = {
  brightness: 0x22,
  contrast: 0x23,
  saturation: 0x24,
  backlight: 0x25,
  cellCount: 0x26,
  warningCellVoltage: 0x27,
  osd: 0x28,
  fpgaVersion: 0xff,
};

/** Documented ranges / defaults for the monitor settings (min, max, default). */
export const MONITOR_RANGES = {
  brightness: [0, 254, 136],
  contrast: [0, 254, 86],
  saturation: [0, 254, 143],
  backlight: [1, 100, 80],
  cellCount: [1, 6, 1],
  warningCellVoltage: [28, 42, 28],
};

/** Defaults used by the "Reset settings" button (official HDZero programmer values). */
export const MONITOR_DEFAULTS = {
  brightness: 136,
  contrast: 86,
  saturation: 143,
  backlight: 80,
  cellCount: 1,
  warningCellVoltage: 28,
  osd: 1,
};

export const MONITOR_WRITE_REG = {
  heart: 0x13,
  brightness: 0x14,
  contrast: 0x15,
  saturation: 0x16,
  backlight: 0x17,
  cellCount: 0x18,
  warningCellVoltage: 0x19,
  osd: 0x1a,
};

export const VD = {
  vtxFlashId: [0xef4014, 0x5e6014],
  monitorFlashId: 0xef4018,
};

export class Ch341Programmer {
  /** @param {import('./transport/ch341-link.js').Ch341Link} link */
  constructor(link) {
    this.link = link;
    /** I2C bus sequence used for register reads: 'repeated' or 'split'. */
    this.i2cReadMode = 'repeated';
  }

  setI2cReadMode(mode) {
    this.i2cReadMode = mode === 'split' ? 'split' : 'repeated';
  }

  get kind() {
    return this.link.kind;
  }

  // ------------------------------------------------------------------ chip select

  async #apply(pin) {
    await this.link.setOutput(pin.enable, pin.dir, pin.data);
  }

  /** VTX / monitor chip select (0, 1, 2) - values taken from ch341.py. */
  async selectFlash(index) {
    const pin = FLASH_SELECT[index];
    if (!pin) throw new Error(`invalid flash select ${index}`);
    await this.#apply(pin);
  }

  async releaseFlash() {
    await this.#apply(FLASH_RELEASE);
  }

  /** Event VRX has two flashes selected with the full 32 bit pin mask. */
  async selectEventFlash(which) {
    const pin = EVENT_FLASH[which];
    if (!pin) throw new Error(`invalid event flash ${which}`);
    await this.#apply(pin);
  }

  // ------------------------------------------------------------------ SPI helpers

  /** One SPI transfer (CS0 asserted by the link). */
  async spi(bytes) {
    return this.link.spiTransfer(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes), 0);
  }

  async readFlashId() {
    const result = await this.spi([SPI_FLASH_CMD.JEDEC_ID, 0x9f, 0x9f, 0x9f, 0x9f, 0x9f]);
    // The chip answers while the command is shifted in, so the id is one byte late,
    // exactly like the DLL buffer layout used by ch341.py (buffer[1..3]).
    const id = (result[1] << 16) | (result[2] << 8) | result[3];
    return id >>> 0;
  }

  async writeEnable() {
    await this.spi([SPI_FLASH_CMD.WRITE_ENABLE]);
  }

  async writeDisable() {
    await this.spi([SPI_FLASH_CMD.WRITE_DISABLE]);
  }

  async isBusy() {
    const result = await this.spi([SPI_FLASH_CMD.READ_STATUS_1, 0x00]);
    return (result[1] & 0x01) !== 0;
  }

  async waitBusy({ timeoutMs = 30000, pollMs = 2 } = {}) {
    const start = performance.now();
    for (;;) {
      if (!(await this.isBusy())) return;
      if (performance.now() - start > timeoutMs) {
        throw new Ch341Error('Flash is still busy (timeout).', { code: 'FLASH_BUSY' });
      }
      await this.link.delayMs(pollMs);
    }
  }

  async eraseBlock64(address, options = {}) {
    await this.#erase(
      [SPI_FLASH_CMD.BLOCK_ERASE_64K, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff],
      options,
    );
  }

  async eraseSector4k(address, options = {}) {
    // ch341.py masks the address bytes with 0x1f; kept for bit-exact compatibility.
    await this.#erase(
      [
        SPI_FLASH_CMD.SECTOR_ERASE_4K,
        (address >>> 16) & 0x1f,
        (address >>> 8) & 0x1f,
        address & 0x1f,
      ],
      options,
    );
  }

  /** Full chip erase; the caller decides how long to wait (large flashes take ~60 s). */
  async chipErase() {
    await this.link.spiBatch([{ data: Uint8Array.from([SPI_FLASH_CMD.WRITE_ENABLE]) }, { data: Uint8Array.from([SPI_FLASH_CMD.CHIP_ERASE]) }, { data: Uint8Array.from([SPI_FLASH_CMD.WRITE_DISABLE]) }], 0);
  }

  /** write enable -> erase -> wait -> write disable (order used by ch341.py). */
  async #erase(command, options) {
    await this.writeEnable();
    await this.spi(command);
    await this.waitBusy(options);
    await this.writeDisable();
  }

  /** Page program. `data` is padded with 0xFF up to `length` bytes (default 256). */
  async programPage(address, data, length = data.length) {
    const payload = new Uint8Array(4 + length).fill(0xff);
    payload[0] = SPI_FLASH_CMD.PAGE_PROGRAM;
    payload[1] = (address >>> 16) & 0xff;
    payload[2] = (address >>> 8) & 0xff;
    payload[3] = address & 0xff;
    payload.set(data.subarray(0, Math.min(length, data.length)), 4);
    await this.link.spiBatch(
      [
        { data: Uint8Array.from([SPI_FLASH_CMD.WRITE_ENABLE]) },
        { data: payload },
        { data: Uint8Array.from([SPI_FLASH_CMD.WRITE_DISABLE]) },
      ],
      0,
    );
  }

  /** Program one page and wait for the flash to finish (256 byte page). */
  async writePage(address, data, length = 256) {
    await this.programPage(address, data, length);
    await this.waitBusy();
  }

  async readBytes(address, length) {
    const command = new Uint8Array(4 + length).fill(0xff);
    command[0] = SPI_FLASH_CMD.READ_DATA;
    command[1] = (address >>> 16) & 0xff;
    command[2] = (address >>> 8) & 0xff;
    command[3] = address & 0xff;
    const result = await this.spi(command);
    return result.subarray(4, 4 + length);
  }

  // ------------------------------------------------------------------ monitor I2C

  async readMonitorRegister(reg) {
    return this.link.i2cRead(MONITOR_I2C_DEVICE, reg, { mode: this.i2cReadMode });
  }

  async writeMonitorRegister(reg, value) {
    await this.link.i2cWrite(MONITOR_I2C_DEVICE, reg, value & 0xff);
  }

  async readMonitorSettings() {
    const read = (reg) => this.readMonitorRegister(reg);
    return {
      brightness: await read(MONITOR_READ_REG.brightness),
      contrast: await read(MONITOR_READ_REG.contrast),
      saturation: await read(MONITOR_READ_REG.saturation),
      backlight: await read(MONITOR_READ_REG.backlight),
      cellCount: await read(MONITOR_READ_REG.cellCount),
      warningCellVoltage: await read(MONITOR_READ_REG.warningCellVoltage),
      osd: await read(MONITOR_READ_REG.osd),
      fpgaVersion: await read(MONITOR_READ_REG.fpgaVersion),
    };
  }
}
