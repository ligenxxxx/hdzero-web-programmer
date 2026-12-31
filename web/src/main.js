/**
 * Application controller: connection management, tab/monitor handling and the three
 * flashing flows (VTX / Monitor / Event VRX).
 */

import { Cancelled, checkCancel, connectMonitor, connectVtx, createCancelToken, flashEventVrxOnce, flashVtxOnce, parseEventVrxFirmware, parseMonitorFirmware, sleep, writeFlashImage } from './flows.js';
import { Ch341Error, SerialQueue, toHex } from './transport/ch341-link.js';
import { connectDevice, detectAccess, TRANSPORT } from './transport/access.js';
import { detectMonitor, probeMonitorI2c } from './monitor-probe.js';
import { WebUsbCh341Link } from './transport/webusb.js';
import { Ch341Programmer, MONITOR_DEFAULTS, MONITOR_RANGES, MONITOR_READ_REG, MONITOR_WRITE_REG, VD } from './programmer.js';
import { downloadFirmware, FALLBACK_VTX, loadCatalog } from './catalog.js';
import { extractFirmwareFromZip } from './zip.js';
import { Ui } from './ui.js';
import {
  ELRS_VIDS,
  STM32_VID,
  flashRadio,
  grantedPorts,
  probeRadio,
  requestElrsPort,
  requestRadioPort,
  serialSupported,
} from './radio.js';

const bus = new SerialQueue();
const BRIDGE_URL = new URLSearchParams(location.search).get('bridge') || undefined;
// When the bridge serves the page itself the API lives on the same origin (and port).
const BRIDGE_CANDIDATES = BRIDGE_URL
  ? [BRIDGE_URL]
  : /^https?:$/.test(location.protocol)
    ? [location.origin]
    : [];

const state = {
  transport: new URLSearchParams(location.search).get('transport') || TRANSPORT.AUTO,
  link: null,
  programmer: null,
  tab: 'vtx',
  catalog: null,
  selectedTarget: null,
  mode: 'online',
  version: '',
  localFile: null,
  running: false,
  cancelToken: null,
  traceEnabled: false,
  monitor: { running: false, alive: false, paused: false, heart: 0, heartRunning: false, settings: null },
};

const ui = new Ui({
  onConnect: () => connectFlow({ allowPrompt: true }),
  onDisconnect: () => disconnectFlow(),
  onTransportChange: (value) => {
    state.transport = value;
    if (state.link) disconnectFlow(false);
    if (value === TRANSPORT.MOCK) connectFlow({ allowPrompt: false });
    else passiveDetect();
  },
  onTab: (tab) => switchTab(tab),
  onFlash: () => handleFlash(),
  onSelectTarget: (name) => selectTarget(name),
  onVersion: (tag) => {
    state.version = tag;
    updateFlashButton();
  },
  onMode: (mode) => {
    state.mode = mode;
    updateFlashButton();
  },
  onLocalFile: (file) => loadLocalFile(file),
  onMonitorReset: () => {
    resetMonitorSettings().catch((err) => {
      ui.log('warn', `Monitor reset failed: ${err.message}`);
      ui.status(`Monitor reset failed: ${err.message}`, 'error');
    });
  },
  onCheckRadio: () => checkRadio(),
  onMonitorChange: (change) => {
    writeMonitorSetting(change).catch((err) => {
      ui.log('warn', `Monitor write failed: ${err.message}`);
      ui.status(`Monitor write failed: ${err.message}`, 'error');
    });
  },
  onTrace: (enabled) => {
    state.traceEnabled = enabled;
    ui.log('info', enabled ? 'USB packet trace enabled (may be slow).' : 'USB packet trace disabled.');
  },
});

let monitorTimer = 0;
let heartTimer = 0;

/** Read register that reflects each writable setting (used for verification). */
const MONITOR_READBACK_REG = {
  brightness: MONITOR_READ_REG.brightness,
  contrast: MONITOR_READ_REG.contrast,
  saturation: MONITOR_READ_REG.saturation,
  backlight: MONITOR_READ_REG.backlight,
  cellCount: MONITOR_READ_REG.cellCount,
  warningCellVoltage: MONITOR_READ_REG.warningCellVoltage,
  osd: MONITOR_READ_REG.osd,
};

// ----------------------------------------------------------------------------- boot

init().catch((err) => {
  ui.status(err.message, 'error');
  ui.log('error', err.message);
});

async function init() {
  if (state.transport !== TRANSPORT.AUTO) ui.setTransport(state.transport);
  ui.setTab('vtx');
  ui.renderTargets(null, '');
  ui.setFlashState('disabled', 'Flash VTX');
  ui.log('info', 'HDZero Programmer (web) started.');
  refreshRadioStatus();
  if (location.protocol === 'file:') {
    ui.log('info', 'Opened from a file:// URL: WebUSB works where the browser allows it; the local bridge always does.');
  }
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason && event.reason.message ? event.reason.message : String(event.reason);
    ui.log('error', `Unhandled error: ${reason}`);
  });
  watchUsbEvents();
  loadCatalogAndRender();
  await passiveDetect();
  const initialTab = new URLSearchParams(location.search).get('tab');
  if (initialTab && ['vtx', 'monitor', 'eventvrx', 'radio'].includes(initialTab)) switchTab(initialTab);
  window.addEventListener('beforeunload', () => {
    try {
      state.link?.close();
    } catch {
      /* ignore */
    }
  });
}

async function loadCatalogAndRender() {
  try {
    const catalog = await loadCatalog({ onProgress: (message) => ui.status(message, 'busy') });
    state.catalog = catalog;
    await ui.renderTargets(catalog.vtx, catalog.spriteUrl, { onSelect: selectTarget });
    for (const warning of catalog.warnings) ui.log('warn', warning);
    if (catalog.warnings.length) ui.status(catalog.warnings[0], 'error');
    // Do not overwrite the connection hint when no programmer is attached yet.
    else if (state.link) ui.status('Ready.', 'info');
    if (state.tab === 'vtx' && catalog.vtx.length) selectTarget(catalog.vtx[0].name);
    else populateVersions();
    updateFlashButton();
  } catch (err) {
    ui.log('error', err.message);
    ui.status(`Firmware list unavailable: ${err.message} Local files can still be flashed.`, 'error');
    state.catalog = { vtx: FALLBACK_VTX.map((entry) => ({ ...entry, versions: [] })), monitor: [], eventVrx: [], spriteUrl: '', warnings: [] };
    await ui.renderTargets(state.catalog.vtx, '', { onSelect: selectTarget });
    if (state.tab === 'vtx' && state.catalog.vtx.length) selectTarget(state.catalog.vtx[0].name);
    else populateVersions();
    updateFlashButton();
  }
}

// ------------------------------------------------------------------------- connection

async function passiveDetect() {
  if (state.link) return;
  if (state.transport === TRANSPORT.MOCK) {
    await connectFlow({ allowPrompt: false });
    return;
  }
  ui.setConnection({ state: 'off', label: 'Looking for devices …' });
  const detection = await detectAccess({ bridgeUrls: BRIDGE_CANDIDATES, bridgeUrl: BRIDGE_URL });
  if (detection.granted.length > 0 || detection.bridge) {
    try {
      const { link, via, notice } = await connectDevice(TRANSPORT.AUTO, { detection, allowPrompt: false });
      await attachLink(link, via, notice);
      return;
    } catch (err) {
      ui.log('warn', `Automatic connection failed: ${err.message}`);
    }
  }
  const bridgePreferred = state.transport === TRANSPORT.BRIDGE || !detection.webusbSupported;
  ui.setConnection({
    state: 'off',
    label: detection.bridge
      ? 'Programmer not connected'
      : bridgePreferred
        ? 'Local bridge not running'
        : 'Programmer not connected',
    detail: detection.bridgeError || '',
  });
  const hint = detection.bridge
    ? 'The local bridge is running but no programmer is attached. Plug it in and click Connect.'
    : bridgePreferred
      ? 'Start the local bridge (python bridge/hdzero_bridge.py), plug in the programmer and click Connect.'
      : location.protocol === 'file:'
        ? 'Click Connect and pick the CH341. If the WCH driver owns it, run bridge/hdzero_bridge.py (or start.bat) and reconnect.'
        : 'Plug in the programmer and click Connect (use WinUSB for WebUSB, or start the local bridge with the WCH driver).';
  ui.status(hint, 'info');
}

async function connectFlow({ allowPrompt = true } = {}) {
  if (state.running) return;
  ui.setConnection({ state: 'busy', label: 'Connecting …' });
  try {
    const detection = await detectAccess({ bridgeUrls: BRIDGE_CANDIDATES, bridgeUrl: BRIDGE_URL });
    const { link, via, notice } = await connectDevice(state.transport, { detection, allowPrompt });
    await attachLink(link, via, notice);
  } catch (err) {
    ui.setConnection({ state: 'error', label: 'Not connected', detail: err.message });
    ui.status(err.message, 'error');
    ui.log('error', err.message);
    if (allowPrompt) ui.showHelp(err.message);
  }
}

async function attachLink(link, via, notice) {
  state.link = link;
  state.programmer = new Ch341Programmer(link);
  link.setTrace?.((direction, bytes) => {
    if (state.traceEnabled) ui.log('trace', `${direction} ${toHex(bytes)}`);
  });
  if (typeof link.setProfile === 'function') await link.setProfile(mockProfileForTab());
  ui.setConnection({ state: 'on', label: link.label, detail: `Connected via ${via}` });
  ui.log('ok', `Connected via ${via}: ${link.label}${notice ? ` (${notice})` : ''}`);
  updateFlashButton();
  if (state.tab === 'monitor') startMonitorSession();
}

async function disconnectFlow(updateUi = true) {
  cancelRunning();
  stopMonitorSession();
  const link = state.link;
  state.link = null;
  state.programmer = null;
  if (link) {
    try {
      await link.close();
    } catch {
      /* ignore */
    }
    ui.log('info', 'Disconnected.');
  }
  if (updateUi !== false) {
    ui.setConnection({ state: 'off', label: 'Not connected' });
    updateFlashButton();
  }
}

/** Re-open the link if the device was unplugged / the bridge restarted. */
async function ensureLink() {
  if (!state.link) throw new Ch341Error('No programmer connected.', { code: 'NO_DEVICE' });
  if (state.link.connected) return state.link;
  ui.setConnection({ state: 'busy', label: 'Reconnecting …' });
  try {
    await state.link.reacquire();
  } catch (err) {
    ui.setConnection({ state: 'error', label: 'Programmer unplugged', detail: err.message });
    throw err;
  }
  ui.setConnection({ state: 'on', label: state.link.label });
  ui.log('ok', 'Programmer reconnected.');
  return state.link;
}

function watchUsbEvents() {
  if (!navigator.usb) return;
  navigator.usb.addEventListener('connect', (event) => {
    if (!WebUsbCh341Link.isSupportedDevice(event.device)) return;
    ui.log('info', 'USB device connected.');
    if (!state.link && state.transport !== TRANSPORT.BRIDGE) connectFlow({ allowPrompt: false });
  });
  navigator.usb.addEventListener('disconnect', (event) => {
    if (!state.link || state.link.kind !== 'webusb') return;
    if (state.link.device !== event.device) return;
    ui.log('warn', 'USB device disconnected.');
    if (!state.running) {
      ui.setConnection({ state: 'error', label: 'Programmer unplugged' });
      if (state.monitor.alive) {
        state.monitor.alive = false;
        ui.setMonitorEnabled(false);
        ui.setMonitorHint('Monitor disconnected.');
      }
    }
  });
}

// ------------------------------------------------------------------------------- tabs

function switchTab(tab) {
  if (state.running) return;
  state.tab = tab;
  ui.setTab(tab);
  stopMonitorSession();
  if (state.link && typeof state.link.setProfile === 'function') {
    state.link.setProfile(mockProfileForTab()).catch(() => {});
  }
  if (tab === 'monitor' && state.link) startMonitorSession();
  populateVersions();
  updateFlashButton();
}

function mockProfileForTab() {
  return state.tab === 'monitor' ? 'monitor' : state.tab === 'eventvrx' ? 'event' : 'vtx';
}

function selectTarget(name) {
  state.selectedTarget = name;
  ui.selectTarget(name);
  if (state.tab === 'vtx') populateVersions();
  updateFlashButton();
}

function populateVersions() {
  if (!state.catalog) return;
  state.version = '';
  if (state.tab === 'vtx') {
    const target = state.catalog.vtx.find((entry) => entry.name === state.selectedTarget);
    const tags = target ? target.versions.map((version) => version.tag) : [];
    ui.setVersions(tags, { placeholder: tags.length ? 'Select firmware version' : 'No online firmware' });
  } else if (state.tab === 'monitor') {
    const tags = state.catalog.monitor.map((version) => version.tag);
    ui.setVersions(tags, { placeholder: tags.length ? 'Select firmware version' : 'No online firmware' });
  } else if (state.tab === 'radio') {
    const tags = (state.catalog.radio || []).map((version) => version.tag);
    ui.setVersions(tags, { placeholder: tags.length ? 'Select firmware version' : 'No online firmware' });
  } else {
    const tags = state.catalog.eventVrx.map((version) => version.tag);
    ui.setVersions(tags, { placeholder: tags.length ? 'Select firmware version' : 'No online firmware' });
  }
}

function updateFlashButton() {
  if (state.running) return;
  const labels = { vtx: 'Flash VTX', monitor: 'Flash Monitor', eventvrx: 'Flash Event VRX', radio: 'Flash Radio' };
  const label = labels[state.tab] || 'Flash';
  const hasSource = state.mode === 'online' ? !!state.version : !!state.localFile;
  const needsCh341 = state.tab !== 'radio';
  let ready = hasSource && (!needsCh341 || (!!state.link && state.link.connected));
  if (state.tab === 'vtx') ready = ready && !!state.selectedTarget;
  ui.setFlashState(ready ? 'ready' : 'disabled', label);
}

// --------------------------------------------------------------------- firmware input

async function loadLocalFile(file) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    state.localFile = { name: file.name, bytes };
    state.mode = 'local';
    ui.setMode('local');
    ui.setLocalFile(file.name);
    ui.log('info', `Local firmware selected: ${file.name} (${bytes.length} bytes).`);
    updateFlashButton();
  } catch (err) {
    ui.status(`Cannot read ${file.name}: ${err.message}`, 'error');
  }
}

async function resolveFirmware(kind) {
  if (state.mode === 'local') {
    if (!state.localFile) throw new Error('Choose a local firmware file first.');
    let bytes = state.localFile.bytes;
    if (state.localFile.name.toLowerCase().endsWith('.zip')) {
      const extracted = await extractFirmwareFromZip(bytes);
      bytes = extracted.bytes;
    }
    return { bytes, name: state.localFile.name };
  }

  const entry = selectedOnlineEntry(kind);
  if (!entry) throw new Error('Select a firmware version first.');

  ui.status('Downloading firmware ...', 'busy');
  ui.setProgress(0);
  const data = await downloadFirmware(entry.url, {
    onProgress: (fraction) => ui.setProgress(fraction * 0.2),
  });
  state.cancelToken && checkCancel(state.cancelToken);

  if (kind === 'vtx' || entry.url.toLowerCase().endsWith('.zip')) {
    const extracted = await extractFirmwareFromZip(data);
    return { bytes: extracted.bytes, name: `${entry.tag}/${extracted.name}` };
  }
  return { bytes: data, name: entry.tag };
}

function selectedOnlineEntry(kind) {
  if (!state.catalog) return null;
  if (kind === 'vtx') {
    const target = state.catalog.vtx.find((entry) => entry.name === state.selectedTarget);
    return target ? target.versions.find((version) => version.tag === state.version) || null : null;
  }
  const list =
    kind === 'monitor' ? state.catalog.monitor : kind === 'radio' ? state.catalog.radio || [] : state.catalog.eventVrx;
  return list.find((version) => version.tag === state.version) || null;
}

// ----------------------------------------------------------------------------- flashing

async function handleFlash() {
  if (state.running) {
    state.cancelToken?.cancel();
    ui.status('Cancelling …', 'busy');
    return;
  }
  if (!state.link && state.tab !== 'radio') {
    ui.status('Connect the programmer first.', 'error');
    return;
  }
  try {
    if (state.tab === 'vtx') await runVtxFlow();
    else if (state.tab === 'monitor') await runMonitorFlow();
    else if (state.tab === 'radio') await runRadioFlow();
    else await runEventVrxFlow();
  } catch (err) {
    if (err instanceof Cancelled) {
      ui.status('Cancelled.', 'info');
      ui.log('warn', 'Cancelled by user.');
      ui.setProgress(0);
    } else {
      ui.status(err.message, 'error');
      ui.log('error', err.message);
      ui.markProgressError();
    }
  } finally {
    finishRun();
  }
}

function beginRun(label) {
  state.running = true;
  state.cancelToken = createCancelToken();
  state.monitor.paused = true;
  ui.setLocked(true);
  ui.setFlashState('cancel', 'Cancel');
  ui.setProgress(0);
  ui.status(label, 'busy');
}

function finishRun() {
  state.running = false;
  state.cancelToken = null;
  state.monitor.paused = false;
  ui.setLocked(false);
  updateFlashButton();
  if (state.tab === 'monitor' && state.link && !state.monitor.running) startMonitorSession();
}

function cancelRunning() {
  state.cancelToken?.cancel();
}

async function runVtxFlow() {
  const target = state.catalog?.vtx.find((entry) => entry.name === state.selectedTarget);
  if (!target) throw new Error('Select a VTX model first.');
  const firmware = await resolveFirmware('vtx');
  if (!firmware.bytes.length || firmware.bytes.length >= 65536) {
    throw new Error('Firmware file is invalid (VTX firmware must be smaller than 64 KB).');
  }

  beginRun('Connecting VTX …');
  const signal = state.cancelToken;

  await bus.run(async () => {
    ui.status('Connecting VTX …', 'busy');
    await waitFor(vtxPresent, { signal, poll: 150 });
    const flashId = await state.programmer.readFlashId();
    ui.log(
      'ok',
      `VTX connected (flash id 0x${flashId.toString(16).padStart(6, '0')}).`,
    );

    for (;;) {
      checkCancel(signal);
      ui.status('Erasing flash …', 'busy');
      const result = await flashVtxOnce(state.programmer, {
        firmware: firmware.bytes,
        targetId: target.id,
        signal,
        onProgress: (fraction, text) => {
          ui.setProgress(fraction);
          if (text) ui.status(text, 'busy');
        },
      });

      if (result.ok) {
        ui.setProgress(1);
        ui.status('Firmware updated. Unplug the VTX and connect the next one, or click Cancel to finish.', 'ok');
        ui.log('ok', `VTX ${target.name} (id 0x${target.id.toString(16)}) written: ${firmware.bytes.length} bytes, CRC ok.`);
      } else {
        ui.markProgressError();
        ui.status('Firmware verification failed. Disconnect/reconnect the VTX to try again, or click Cancel to finish.', 'error');
        ui.log('error', `CRC mismatch (wrote ${result.written}, read ${result.read}).`);
      }

      // Keep the result message on screen while waiting for the next VTX.
      await waitFor(async () => !(await vtxPresentQuiet()), { signal, poll: 250 });
      ui.log('info', 'VTX removed, waiting for the next one …');
      await waitFor(vtxPresentQuiet, { signal, poll: 250 });
      ui.setProgress(0);
      ui.log('ok', 'New VTX detected, flashing …');
    }
  });
}

async function runMonitorFlow() {
  const firmware = await resolveFirmware('monitor');
  const images = parseMonitorFirmware(firmware.bytes);
  const totalBytes = images.reduce((sum, image) => sum + image.bytes.length, 0);

  beginRun('Connecting Monitor …');
  const signal = state.cancelToken;

  await bus.run(() => waitFor(async () => {
    await ensureLink();
    return connectMonitor(state.programmer);
  }, { signal, poll: 250 }));
  ui.log('ok', 'Monitor connected.');

  await bus.run(async () => {
    let written = 0;
    // One generic message: the individual images (5680 / FPGA / 8339) are an
    // implementation detail the user does not need to see.
    ui.status('Writing firmware …', 'busy');
    for (const image of images) {
      checkCancel(signal);
      await state.programmer.selectFlash(image.chip);
      await writeFlashImage(state.programmer, image.bytes, {
        signal,
        onBytes: (count) => {
          written += count;
          ui.setProgress(totalBytes ? written / totalBytes : 0);
        },
      });
    }
    await state.programmer.releaseFlash();
  });

  ui.setProgress(1);
  ui.status('Firmware updated.', 'ok');
  ui.log('ok', `Monitor firmware written (${totalBytes} bytes).`);
}

async function runRadioFlow() {
  // Ask for the radio port right away: Web Serial needs the click's user gesture, and the
  // firmware download below could take long enough to lose it.
  if (!(await grantedPorts([STM32_VID])).length) {
    beginRun('Waiting for serial port permission …');
    try {
      await requestRadioPort();
    } catch (err) {
      ui.status(`Serial port permission denied: ${err.message}`, 'error');
      throw err;
    }
  }

  const firmware = await resolveFirmware('radio');
  if (!state.running) beginRun('Connecting radio …');
  const signal = state.cancelToken;

  const result = await flashRadio({
    firmware: firmware.bytes,
    signal,
    requestRadioPort: () => requestRadioPort(),
    onNeedElrsPort: () => {
      ui.status('The radio is in its bootloader — grant access to the ELRS port to continue.', 'busy');
      ui.log('warn', 'ELRS bootloader port needs permission (one click, then it is remembered).');
      ui.showSerialPrompt('The radio is in its bootloader. Grant access to the ELRS port to continue:', async () => {
        try {
          await requestElrsPort();
          ui.log('ok', 'ELRS port access granted.');
        } catch (err) {
          ui.log('error', `ELRS port permission denied: ${err.message}`);
        }
      });
    },
    log: (message) => ui.log('info', message),
    onStage: (stageName, label) => {
      if (label) ui.status(label, stageName.endsWith('failed') ? 'error' : 'busy');
      ui.log('info', `radio stage: ${stageName}`);
    },
    onProgress: (fraction) => ui.setProgress(fraction),
  });

  if (!result.ok) {
    ui.markProgressError();
    const message = result.stm32Ok
      ? 'Update ELRS failed, repower the radio and try again.'
      : 'Update firmware failed, repower the radio and try again.';
    ui.status(message, 'error');
    ui.log('error', message);
  } else {
    ui.setProgress(1);
    ui.status('Firmware updated, repower the radio now.', 'ok');
    ui.log('ok', 'Radio firmware written (ELRS TX, ELRS backpack, STM32).');
  }
  ui.hideSerialPrompt();
  refreshRadioStatus();
}

async function refreshRadioStatus() {
  if (!serialSupported()) {
    ui.setRadioStatus('Web Serial is not available in this browser');
    return;
  }
  const radio = await grantedPorts([STM32_VID]);
  ui.setRadioStatus(radio.length ? 'Radio: port granted' : 'Radio: not connected yet');
}

async function checkRadio() {
  try {
    if (!(await grantedPorts([STM32_VID])).length) {
      await requestRadioPort();
      refreshRadioStatus();
    }
    const ports = await grantedPorts([STM32_VID]);
    const reply = await probeRadio(ports[0]);
    ui.setRadioStatus(reply ? `Radio answered: ${reply.trim()}` : 'Radio: no answer');
    ui.log(reply ? 'ok' : 'warn', reply ? `Radio answered: ${reply.trim()}` : 'Radio did not answer ATPING.');
  } catch (err) {
    ui.setRadioStatus(`Radio check failed: ${err.message}`);
    ui.log('warn', `Radio check failed: ${err.message}`);
  }
}

async function runEventVrxFlow() {
  const firmware = await resolveFirmware('event');
  parseEventVrxFirmware(firmware.bytes);

  beginRun('Connecting Event VRX …');
  const signal = state.cancelToken;

  await bus.run(async () => {
    await ensureLink();
    await state.link.setStream(0x81); // connect_event_vrx()
    ui.log('info', 'Event VRX connected, erasing flashes …');
    await flashEventVrxOnce(state.programmer, firmware.bytes, {
      signal,
      onProgress: (fraction, text) => {
        ui.setProgress(fraction);
        if (text) ui.status(text, 'busy');
      },
    });
  });

  ui.setProgress(1);
  ui.status('Firmware updated.', 'ok');
  ui.log('ok', `Event VRX firmware written (${firmware.bytes.length} bytes).`);
}

/** Poll `fn` until it returns true, while staying cancellable. */
async function waitFor(fn, { signal, poll = 150 } = {}) {
  let lastError = '';
  let lastErrorAt = 0;
  for (;;) {
    checkCancel(signal);
    let ok = false;
    try {
      ok = await fn();
    } catch (err) {
      if (err instanceof Cancelled) throw err;
      // Polling a missing device must not flood the log.
      const now = performance.now();
      if (err.message !== lastError || now - lastErrorAt > 3000) {
        ui.log('warn', `Device access failed: ${err.message}`);
        lastError = err.message;
        lastErrorAt = now;
      }
      ok = false;
    }
    if (ok) return;
    await sleep(signal, poll);
  }
}

async function vtxPresent() {
  await ensureLink();
  return connectVtx(state.programmer);
}

async function vtxPresentQuiet() {
  try {
    return await vtxPresent();
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------- monitor live

function startMonitorSession() {
  if (state.monitor.running) return;
  if (!state.link) {
    ui.setMonitorHint('Connect the programmer to read and change monitor settings.');
    return;
  }
  state.monitor.running = true;
  state.monitor.alive = false;
  state.monitor.heartNext = 0;
  ui.setMonitorHint('Looking for a monitor …');
  ui.log('info', 'Monitor session started.');
  if (!state.monitor.heartRunning) {
    state.monitor.heartRunning = true;
    heartLoop();
  }
  scheduleMonitorPoll(0);
}

function stopMonitorSession() {
  state.monitor.running = false;
  state.monitor.alive = false;
  ui.setMonitorEnabled(false);
  clearTimeout(monitorTimer);
  clearTimeout(heartTimer);
  state.monitor.heartRunning = false;
}

function scheduleMonitorPoll(delay) {
  clearTimeout(monitorTimer);
  monitorTimer = setTimeout(monitorPoll, delay);
}

async function monitorPoll() {
  if (!state.monitor.running) return;
  if (state.monitor.paused) {
    scheduleMonitorPoll(400);
    return;
  }

  let detected = false;
  let settings = null;
  let detection = null;
  let probe = null;
  try {
    const result = await bus.run(async () => {
      await ensureLink();
      const presence = await detectMonitor(state.programmer);
      if (!presence.present) return { present: false, presence };
      if (state.monitor.alive) return { present: true, presence };
      // First contact: let the FPGA settle, find the working I2C sequence and read all
      // settings in one go.
      await state.link.delayMs(300);
      const probed = await probeMonitorI2c(state.programmer);
      return { present: true, presence, probe: probed, values: probed.best.values };
    });
    detected = result.present;
    settings = result.values || null;
    detection = result.presence || null;
    probe = result.probe || null;
  } catch (err) {
    if (!(err instanceof Ch341Error)) ui.log('warn', `Monitor poll: ${err.message}`);
  }

  if (!state.monitor.running) return;

  if (detected) {
    if (!state.monitor.alive) {
      state.monitor.alive = true;
      if (detection && detection.via === 'i2c') {
        ui.log(
          'warn',
          `Monitor flash id is 0x${(detection.flashId >>> 0).toString(16).padStart(6, '0')} (unreadable) - ` +
            'detecting the monitor through I2C instead.',
        );
      } else if (detection && detection.flashId !== VD.monitorFlashId) {
        ui.log(
          'info',
          `Monitor flash id 0x${(detection.flashId >>> 0).toString(16).padStart(6, '0')} ` +
            `(expected 0x${VD.monitorFlashId.toString(16)}).`,
        );
      }
      if (probe) {
        ui.log(
          probe.viable ? 'ok' : 'warn',
          `I2C read mode: ${probe.best.mode} (repeated ${probe.results[0].score}/7, split ${probe.results[1].score}/7).`,
        );
      }
      const normalized = normalizeMonitorSettings(settings || {});
      state.monitor.settings = normalized;
      ui.setMonitorValues(normalized);
      ui.setMonitorEnabled(true);
      ui.setMonitorHint('Monitor connected');
      ui.log(
        'ok',
        `Monitor connected: brightness=${normalized.brightness} contrast=${normalized.contrast} ` +
          `saturation=${normalized.saturation} backlight=${normalized.backlight} ` +
          `cells=${normalized.cellCount} warn=${normalized.warningCellVoltage / 10}V`,
      );

      // Reading is enough: the sliders now mirror the monitor and every change is
      // written explicitly. (Writing the values straight back would overwrite registers
      // that read as "not present", e.g. cell count without a battery.)
      const invalid = invalidMonitorReadings(settings || {});
      if (invalid.length) {
        ui.log('warn', `Some monitor values are outside the documented range: ${invalid.join(', ')} (kept as read).`);
      }
    }
  } else if (state.monitor.alive) {
    state.monitor.alive = false;
    ui.setMonitorEnabled(false);
    ui.setMonitorHint('Monitor disconnected.');
    ui.log('warn', 'Monitor disconnected.');
  }

  scheduleMonitorPoll(state.monitor.alive ? 300 : 400);
}

/**
 * The monitor expects its USB heartbeat exactly 10 times per second (100 ms), like the
 * Python app's UI refresh loop. Scheduling "100 ms after the previous write finished"
 * drifts below 10 Hz because every write costs a USB round trip, so the next tick is
 * compensated against the start time of the current one. Missed ticks are skipped (never
 * bursted) when the queue is busy with something else.
 */
const HEART_INTERVAL_MS = 100;

async function heartLoop() {
  if (!state.monitor.heartRunning) return;
  if (!state.monitor.heartNext) state.monitor.heartNext = performance.now();
  const tickAt = state.monitor.heartNext;

  if (state.monitor.alive && !state.monitor.paused && state.link && state.link.connected) {
    const value = (state.monitor.heart + 1) & 0xff;
    state.monitor.heart = value;
    try {
      await bus.run(() => state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.heart, value));
      state.monitor.heartTicks = (state.monitor.heartTicks || 0) + 1;
    } catch {
      /* the poll loop reports connection problems */
    }
  }

  // Fixed 100 ms grid anchored at the start of the session: each tick schedules the next
  // one against the grid (not against "now"), so a slow write does not stretch the period.
  // If we fall a full interval behind (busy queue, background tab) the grid is restarted
  // instead of sending a burst of catch-up heartbeats.
  state.monitor.heartNext = tickAt + HEART_INTERVAL_MS;
  const delay = state.monitor.heartNext - performance.now();
  if (delay < 0) {
    state.monitor.heartNext = performance.now() + HEART_INTERVAL_MS;
    heartTimer = setTimeout(heartLoop, HEART_INTERVAL_MS);
  } else {
    heartTimer = setTimeout(heartLoop, delay);
  }
}

/** Reset every monitor setting to the official defaults (writes them all back). */
async function resetMonitorSettings() {
  if (!state.monitor.alive || !state.link) {
    ui.status('Connect a monitor first.', 'error');
    return;
  }
  const defaults = { ...MONITOR_DEFAULTS };
  ui.setMonitorValues(defaults);
  await bus.run(async () => {
    await ensureLink();
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.brightness, defaults.brightness);
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.contrast, defaults.contrast);
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.saturation, defaults.saturation);
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.backlight, defaults.backlight);
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.cellCount, defaults.cellCount);
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.warningCellVoltage, defaults.warningCellVoltage);
    await state.programmer.writeMonitorRegister(MONITOR_WRITE_REG.osd, defaults.osd);
  });
  state.monitor.settings = { ...defaults, fpgaVersion: (state.monitor.settings && state.monitor.settings.fpgaVersion) || 0 };
  ui.log(
    'ok',
    `Monitor settings reset: brightness=${defaults.brightness} contrast=${defaults.contrast} ` +
      `saturation=${defaults.saturation} backlight=${defaults.backlight} cells=${defaults.cellCount} ` +
      `warn=${defaults.warningCellVoltage / 10}V osd=${defaults.osd ? 'on' : 'off'}`,
  );
  ui.status('Monitor settings reset to defaults.', 'ok');
}

async function verifyMonitorWrite(key, value, readbackReg) {
  if (!state.monitor.alive || !state.link) return;
  try {
    const actual = await bus.run(async () => {
      await ensureLink();
      return state.programmer.readMonitorRegister(readbackReg);
    });
    if (actual === value) {
      if (state.traceEnabled) ui.log('info', `${key} = ${value} (verified).`);
    } else {
      ui.log('warn', `${key}: wrote ${value}, device reports ${actual}.`);
    }
  } catch (err) {
    ui.log('warn', `Reading ${key} back failed: ${err.message}`);
  }
}

/** Values outside the documented ranges mean the I2C read did not really work. */
function invalidMonitorReadings(values) {
  const invalid = [];
  for (const [key, [min, max]] of Object.entries(MONITOR_RANGES)) {
    const value = Number(values[key]);
    if (!Number.isFinite(value) || value < min || value > max) invalid.push(`${key}=${values[key]}`);
  }
  return invalid;
}

function normalizeMonitorSettings(values) {
  const out = {};
  for (const [key, [min, max, fallback]] of Object.entries(MONITOR_RANGES)) {
    const value = Number(values[key]);
    out[key] = Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  }
  out.osd = Number(values.osd) === 1 ? 1 : 0;
  out.fpgaVersion = Number(values.fpgaVersion) || 0;
  return out;
}

async function writeMonitorSetting({ key, value }) {
  if (state.running || !state.monitor.alive || !state.link) return;
  const reg = {
    brightness: MONITOR_WRITE_REG.brightness,
    contrast: MONITOR_WRITE_REG.contrast,
    saturation: MONITOR_WRITE_REG.saturation,
    backlight: MONITOR_WRITE_REG.backlight,
    cellCount: MONITOR_WRITE_REG.cellCount,
    warningCellVoltage: MONITOR_WRITE_REG.warningCellVoltage,
    osd: MONITOR_WRITE_REG.osd,
  }[key];
  if (!reg) return;
  const readbackReg = MONITOR_READBACK_REG[key];
  try {
    // The write and the verification read share one queue slot so the heartbeat cannot
    // interleave between them.
    await bus.run(async () => {
      await ensureLink();
      await state.programmer.writeMonitorRegister(reg, value);
    });
    if (state.monitor.settings) state.monitor.settings[key] = value;
    // The monitor applies settings on a heartbeat tick, so verify a little later and
    // never while holding the queue (the heartbeat needs it).
    if (readbackReg != null) setTimeout(() => verifyMonitorWrite(key, value, readbackReg), 350);
  } catch (err) {
    ui.log('warn', `Writing ${key} failed: ${err.message}`);
  }
}

// Small debug surface, also used by the browser smoke test.
globalThis.__hdzero = { state, ui, switchTab, connectFlow };
