/**
 * Monitor I2C probing / self test.
 *
 * The monitor FPGA is a simple I2C slave, but there is no public datasheet for its bus
 * behaviour. Two register-read sequences are in use in the wild:
 *
 *   repeated: START, dev+W, reg, repeated START, dev+R, read, STOP
 *   split:    START, dev+W, reg, STOP, START, dev+R, read, STOP
 *
 * Both consume one status byte plus the data byte, so switching between them cannot
 * desynchronise the CH341 IN endpoint. At connect time both are tried and the one that
 * returns plausible register values is used for the rest of the session.
 */

import { MONITOR_RANGES, VD } from './programmer.js';

export const MONITOR_READ_MODES = ['repeated', 'split'];

/**
 * Decide whether a monitor is attached.
 *
 * The original Python tool detected it by reading the SPI flash JEDEC id (0xEF4018).
 * On real hardware that id is not always readable (observed: the monitor answers I2C
 * fine while its SPI flash reads back 0x000000), which used to leave the settings
 * sliders disabled. The I2C slave at 0x65 is the authoritative presence check, so the
 * flash id is only used as a fast path.
 */
export async function detectMonitor(programmer) {
  await programmer.selectFlash(1);
  const flashId = await programmer.readFlashId();
  if (flashId === VD.monitorFlashId) {
    return { present: true, via: 'flash', flashId };
  }
  if (flashId !== 0x000000 && flashId !== 0xffffff) {
    return { present: true, via: 'flash-unknown', flashId };
  }

  // A NACKed read returns 0xFF (verified on hardware); any other value means the FPGA
  // answered. Cell count can legitimately read 0 when no battery is attached, so it is
  // not used as a presence criterion.
  const brightness = await programmer.readMonitorRegister(0x22);
  const fpgaVersion = await programmer.readMonitorRegister(0xff);
  const present = brightness !== 0xff || fpgaVersion !== 0xff;
  return { present, via: present ? 'i2c' : 'none', flashId, brightness, fpgaVersion };
}

export function scoreMonitorSettings(values) {
  const invalid = [];
  let score = 0;
  if (!values) return { score: -1, invalid: ['no data'], max: Object.keys(MONITOR_RANGES).length + 1 };
  for (const [key, [min, max]] of Object.entries(MONITOR_RANGES)) {
    const value = Number(values[key]);
    if (Number.isFinite(value) && value >= min && value <= max) score++;
    else invalid.push(`${key}=${formatValue(values[key])}`);
  }
  const osd = Number(values.osd);
  if (osd === 0 || osd === 1) score++;
  else invalid.push(`osd=${formatValue(values.osd)}`);
  // The FPGA version is still used to score the probe, but it is not reported to the user.
  if (Number(values.fpgaVersion) > 0 && Number(values.fpgaVersion) !== 0xff) score++;
  return { score, invalid, max: Object.keys(MONITOR_RANGES).length + 2 };
}

function formatValue(value) {
  if (value == null) return String(value);
  return `0x${Number(value).toString(16)}`;
}

export function formatSettings(values) {
  if (!values) return '(unreadable)';
  return (
    `b=${values.brightness} c=${values.contrast} s=${values.saturation} l=${values.backlight} ` +
    `cell=${values.cellCount} warn=${(Number(values.warningCellVoltage) / 10).toFixed(1)}V ` +
    `osd=${Number(values.osd) === 1 ? 'on' : 'off'}`
  );
}

/**
 * Try both bus sequences and keep the plausible one.
 * @returns {Promise<{best: object, results: object[], viable: boolean}>}
 */
export async function probeMonitorI2c(programmer, { log } = {}) {
  const results = [];
  for (const mode of MONITOR_READ_MODES) {
    programmer.setI2cReadMode(mode);
    try {
      const values = await programmer.readMonitorSettings();
      const score = scoreMonitorSettings(values);
      results.push({ mode, values, ...score, error: null });
    } catch (err) {
      results.push({ mode, values: null, score: -1, invalid: [err.message], max: 7, error: err.message });
    }
  }

  const best = results.reduce((a, b) => (b.score > a.score ? b : a), results[0]);
  const viable = best.score >= 4;
  programmer.setI2cReadMode(viable ? best.mode : 'repeated');

  if (log) {
    for (const result of results) {
      log(
        `I2C ${result.mode.padEnd(8)} score ${result.score}/${result.max} · ${formatSettings(result.values)}` +
          (result.invalid && result.invalid.length ? ` · invalid: ${result.invalid.join(', ')}` : ''),
      );
    }
    log(viable ? `I2C read mode: ${best.mode}` : 'I2C read mode: no plausible answer from either sequence');
  }

  return { best, results, viable };
}

/**
 * End-to-end check of the monitor link: read the settings, change one, read it back and
 * restore it. Returns a report the UI prints into the log.
 */
export async function selfTestMonitor(programmer, { log } = {}) {
  const report = [];
  const emit = (line) => {
    report.push(line);
    if (log) log(line);
  };

  const probe = await probeMonitorI2c(programmer, { log: emit });
  const before = probe.best.values;

  if (!probe.viable || !before) {
    emit('Self test: settings could not be read - check the I2C wiring / monitor firmware.');
    return { ok: false, report, probe };
  }

  const original = before.brightness;
  const testValue = original > 150 ? original - 20 : original + 20;
  let writeOk = false;
  let readback = null;
  try {
    await programmer.writeMonitorRegister(0x14, testValue);
  } catch (err) {
    emit(`Self test: write failed: ${err.message}`);
    return { ok: false, report, probe };
  }
  for (let attempt = 0; attempt < 5 && readback !== testValue; attempt++) {
    await programmer.link.delayMs(30);
    readback = await programmer.readMonitorRegister(0x22);
  }
  writeOk = readback === testValue;
  emit(
    `Self test: wrote brightness ${testValue}, device reports ${readback} -> ${writeOk ? 'PASS' : 'FAIL'}`,
  );

  // Restore the value the monitor had before the test.
  try {
    await programmer.writeMonitorRegister(0x14, original);
  } catch {
    /* ignore */
  }

  emit(`Self test: ${writeOk ? 'monitor accepts settings' : 'monitor does not accept settings'}.`);
  return { ok: writeOk, report, probe, readback, testValue, original };
}
