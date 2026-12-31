/**
 * A fake CH341A USB device for tests.
 *
 * It implements the WebUSB `USBDevice` surface that WebUsbCh341Link uses and decodes the
 * actual CH341 command packets (0xA1 set-output, 0xAB UIO, 0xA8 SPI, 0xAA I2C). The SPI
 * flash and the board wiring are delegated to MockCh341Link, the I2C register file is
 * decoded here so that framing mistakes are caught (a wrong OUT length used to make
 * monitor writes silently do nothing).
 */

import { reverseByte } from '../web/src/transport/ch341-link.js';
import { MockCh341Link } from '../web/src/transport/mock.js';

const CMD = { SET_OUTPUT: 0xa1, SPI_STREAM: 0xa8, I2C_STREAM: 0xaa, UIO_STREAM: 0xab };
const I2C = { STA: 0x74, STO: 0x75, OUT: 0x80, IN: 0xc0 };

const WRITE_TO_READ_REG = { 0x14: 0x22, 0x15: 0x23, 0x16: 0x24, 0x17: 0x25, 0x18: 0x26, 0x19: 0x27, 0x1a: 0x28 };

export class FakeCh341UsbDevice {
  constructor(profile = 'vtx') {
    this.vendorId = 0x1a86;
    this.productId = 0x5512;
    this.productName = 'Fake CH341';
    this.opened = false;
    this.configuration = {
      interfaces: [
        {
          interfaceNumber: 0,
          alternates: [
            {
              alternateSetting: 0,
              interfaceClass: 0xff,
              endpoints: [
                { direction: 'out', type: 'bulk', endpointNumber: 2, packetSize: 32 },
                { direction: 'in', type: 'bulk', endpointNumber: 0x82, packetSize: 32 },
              ],
            },
          ],
        },
      ],
    };

    this.hardware = new MockCh341Link(profile);
    this.packets = [];

    /** I2C slave model of the monitor FPGA. */
    this.registers = { 0x13: 0, 0x22: 136, 0x23: 86, 0x24: 143, 0x25: 80, 0x26: 1, 0x27: 28, 0x28: 1, 0xff: 0x31 };
    this.i2cPointer = 0;
    this.i2cReading = false;

    this.#queue = [];
  }

  #queue;

  // ---- USBDevice surface --------------------------------------------------

  async open() {
    this.opened = true;
    await this.hardware.open();
  }

  async close() {
    this.opened = false;
    await this.hardware.close();
  }

  async selectConfiguration() {}

  async claimInterface() {}

  async selectAlternateInterface() {}

  async clearHalt() {}

  async transferOut(_endpoint, data) {
    const buffer = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.packets.push([...buffer]);
    if (!this.opened) throw new Error('fake CH341: device is not open');
    switch (buffer[0]) {
      case CMD.SET_OUTPUT:
        await this.#setOutput(buffer);
        break;
      case CMD.UIO_STREAM:
        this.#uio(buffer);
        break;
      case CMD.SPI_STREAM:
        await this.#spi(buffer.subarray(1));
        break;
      case CMD.I2C_STREAM:
        this.#i2c(buffer);
        break;
      default:
        throw new Error(`fake CH341: unknown command 0x${buffer[0].toString(16)}`);
    }
    return { status: 'ok', bytesWritten: buffer.length };
  }

  async transferIn(_endpoint, length) {
    if (this.#queue.length < length) {
      throw new Error(
        `fake CH341: asked for ${length} bytes but only ${this.#queue.length} are queued ` +
          '(packet framing mismatch)',
      );
    }
    const bytes = Uint8Array.from(this.#queue.splice(0, length));
    return { status: 'ok', data: new DataView(bytes.buffer) };
  }

  // ---- commands -----------------------------------------------------------

  async #setOutput(buffer) {
    // Rebuild the original 32-bit pin values from the packed packet fields.
    const enable = buffer[2];
    const direction = buffer[4] << 8;
    const data = (buffer[3] << 8) | buffer[5];
    await this.hardware.setOutput(enable, direction, data);
  }

  /** UIO packets carry the chip select level; a transfer spans several SPI packets. */
  #uio(buffer) {
    const value = buffer[1];
    if (value === 0x37 || (value & 0x3f) === 0x37) {
      this.hardware.endSpiTransfer();
      this.csActive = false;
      return;
    }
    if ((value & 0x80) !== 0) {
      this.hardware.beginSpiTransfer();
      this.csActive = true;
    }
  }

  async #spi(payload) {
    for (const byte of payload) {
      this.#queue.push(reverseByte(this.hardware.spiXferByte(reverseByte(byte))));
    }
  }

  #i2c(frame) {
    let index = 1;
    while (index < frame.length) {
      const command = frame[index++];
      if (command === 0x00) return; // END
      if (command === I2C.STA || command === I2C.STO) continue;
      if ((command & 0xf0) === 0x60) continue; // SET (speed / SPI width)

      if ((command & 0xc0) === I2C.OUT) {
        const count = (command & 0x3f) || 1;
        if (index + count > frame.length) {
          throw new Error(
            `fake CH341: OUT at offset ${index - 1} declares ${count} bytes but the packet ends early`,
          );
        }
        this.#i2cOut(frame.slice(index, index + count));
        index += count;
        continue;
      }

      if ((command & 0xc0) === I2C.IN) {
        const count = (command & 0x3f) || 1;
        // The monitor FPGA returns the register value only, no ACK/status byte.
        for (let i = 0; i < count; i++) this.#queue.push(this.#readRegister());
        continue;
      }

      // Anything else means the previous OUT declared the wrong number of bytes and a
      // data byte is being executed as a command. Exactly the bug this test exists for.
      throw new Error(
        `fake CH341: byte 0x${command.toString(16)} at offset ${index - 1} is not a valid I2C ` +
          'command - the preceding OUT length is probably wrong',
      );
    }
  }

  #i2cOut(bytes) {
    const address = bytes[0];
    const device = address >> 1;
    if (address & 0x01) {
      this.i2cReading = true;
      return;
    }
    this.i2cReading = false;
    if (bytes.length >= 2) {
      this.i2cPointer = bytes[1];
      if (this.i2cPointer === 0x13) {
        this.registers[0x13] = bytes[2] ?? this.registers[0x13];
        return;
      }
      const readRegister = WRITE_TO_READ_REG[this.i2cPointer];
      if (readRegister != null && bytes.length >= 3) {
        this.registers[readRegister] = bytes[2];
        return;
      }
      if (bytes.length >= 3) this.registers[this.i2cPointer] = bytes[2];
    }
    if (device !== 0x65) throw new Error(`fake CH341: unexpected I2C device 0x${device.toString(16)}`);
  }

  #readRegister() {
    const value = this.registers[this.i2cPointer] ?? 0xff;
    this.i2cPointer = (this.i2cPointer + 1) & 0xff;
    return value;
  }
}
