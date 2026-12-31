/**
 * DOM layer: builds the VTX grid, monitor sliders, status bar, log and wires events.
 * No business logic here - callbacks are provided by main.js.
 */

const $ = (id) => document.getElementById(id);

const MONITOR_CONTROLS = [
  { key: 'brightness', label: 'Brightness', min: 0, max: 254, fallback: 128 },
  { key: 'contrast', label: 'Contrast', min: 0, max: 254, fallback: 64 },
  { key: 'saturation', label: 'Saturation', min: 0, max: 254, fallback: 64 },
  { key: 'backlight', label: 'Backlight', min: 1, max: 100, fallback: 100 },
  {
    key: 'cellCount',
    label: 'Cell count',
    min: 1,
    max: 5,
    fallback: 1,
    format: (value) => ['Auto', '2S', '3S', '4S', '5S', '6S'][Math.max(0, Math.min(5, value - 1))],
  },
  {
    key: 'warningCellVoltage',
    label: 'Warning cell voltage',
    min: 28,
    max: 42,
    fallback: 28,
    format: (value) => (value / 10).toFixed(1),
  },
];

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`cannot load ${url}`));
    image.src = url;
  });
}

function prettyName(name) {
  return String(name).replace(/_/g, ' ').toUpperCase();
}

export class Ui {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.locked = false;
    this.monitorEnabled = false;
    this.currentTab = 'vtx';
    this.monitorRows = new Map();
    this.osdRow = null;
    this.resetBtn = null;
    this.logCount = 0;

    this.pill = $('connPill');
    this.connectBtn = $('connectBtn');
    this.disconnectBtn = $('disconnectBtn');
    this.transportSelect = $('transportSelect');
    this.tabs = [...document.querySelectorAll('.tab')];
    this.panels = new Map([...document.querySelectorAll('[data-panel]')].map((el) => [el.dataset.panel, el]));
    this.versionSelect = $('versionSelect');
    this.fileInput = $('fileInput');
    this.fileName = $('fileName');
    this.pickFileBtn = $('pickFileBtn');
    this.flashBtn = $('flashBtn');
    this.progressFill = $('progressFill');
    this.statusText = $('statusText');
    this.logPanel = $('logPanel');
    this.logText = $('logText');
    this.monitorHint = $('monitorHint');

    this.#wire();
    this.#buildMonitorSliders();
    this.setMode('online');
  }

  #wire() {
    this.connectBtn.addEventListener('click', () => this.handlers.onConnect?.());
    this.disconnectBtn.addEventListener('click', () => this.handlers.onDisconnect?.());
    this.transportSelect.addEventListener('change', () => this.handlers.onTransportChange?.(this.transportSelect.value));
    this.tabs.forEach((tab) => tab.addEventListener('click', () => this.handlers.onTab?.(tab.dataset.tab)));
    this.flashBtn.addEventListener('click', () => this.handlers.onFlash?.());
    this.pickFileBtn.addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files && this.fileInput.files[0];
      if (file) this.handlers.onLocalFile?.(file);
    });
    this.versionSelect.addEventListener('change', () => this.handlers.onVersion?.(this.versionSelect.value));
    document.querySelectorAll('input[name="fwmode"]').forEach((input) => {
      input.addEventListener('change', () => {
        if (input.checked) this.handlers.onMode?.(input.value);
      });
    });
    $('logToggle').addEventListener('click', () => {
      const hidden = this.logPanel.hidden;
      this.logPanel.hidden = !hidden;
      $('logToggle').textContent = hidden ? 'Hide log' : 'Show log';
    });
    $('clearLogBtn').addEventListener('click', () => {
      this.logText.textContent = '';
      this.logCount = 0;
    });
    $('traceCheck').addEventListener('change', (event) => this.handlers.onTrace?.(event.target.checked));
    $('checkRadioBtn').addEventListener('click', () => this.handlers.onCheckRadio?.());
    $('serialPromptBtn').addEventListener('click', () => {
      const handler = this.serialPromptHandler;
      this.hideSerialPrompt();
      if (handler) handler();
    });
    $('helpBtn').addEventListener('click', () => this.showHelp());
    $('helpCloseBtn').addEventListener('click', () => $('helpDialog').close());
    $('retryBridgeBtn').addEventListener('click', () => {
      $('helpDialog').close();
      this.handlers.onConnect?.();
    });
  }

  // ------------------------------------------------------------------ connection

  setConnection({ state = 'off', label = 'Not connected', detail = '' } = {}) {
    this.pill.textContent = label;
    this.pill.className = 'pill';
    if (state === 'on') this.pill.classList.add('pill-on');
    else if (state === 'busy') this.pill.classList.add('pill-busy');
    else if (state === 'error') this.pill.classList.add('pill-error');
    else this.pill.classList.add('pill-off');
    this.pill.title = detail || label;

    const connected = state === 'on' || state === 'busy';
    this.connected = connected;
    this.connectBtn.hidden = connected;
    this.disconnectBtn.hidden = !connected;
    this.transportSelect.disabled = connected || this.locked;
  }

  setTransport(value) {
    this.transportSelect.value = value;
  }

  getTransport() {
    return this.transportSelect.value;
  }

  // ------------------------------------------------------------------ tabs / locking

  setTab(name) {
    this.currentTab = name;
    this.tabs.forEach((tab) => {
      const active = tab.dataset.tab === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    for (const [panelName, panel] of this.panels) panel.hidden = panelName !== name;
  }

  setLocked(locked) {
    this.locked = locked;
    this.#refreshEnabled();
  }

  #refreshEnabled() {
    const interactive = !this.locked;
    this.tabs.forEach((tab) => {
      tab.disabled = !interactive;
    });
    this.transportSelect.disabled = !interactive || !!this.connected;
    this.connectBtn.disabled = !interactive;
    this.disconnectBtn.disabled = !interactive;
    this.pickFileBtn.disabled = !interactive;
    this.versionSelect.disabled = !interactive || this.versionSelect.options.length <= 1;
    document.querySelectorAll('input[name="fwmode"]').forEach((input) => {
      input.disabled = !interactive;
    });
    document.querySelectorAll('.vtx-card').forEach((card) => {
      card.disabled = !interactive;
    });
    for (const row of this.monitorRows.values()) {
      row.input.disabled = !interactive || !this.monitorEnabled;
    }
    if (this.osdRow) this.osdRow.input.disabled = !interactive || !this.monitorEnabled;
    if (this.resetBtn) this.resetBtn.disabled = !interactive || !this.monitorEnabled;
  }

  // ------------------------------------------------------------------ vtx targets

  async renderTargets(targets, spriteUrl, { onSelect } = {}) {
    const grid = $('vtxGrid');
    grid.innerHTML = '';

    if (targets == null) {
      for (let index = 0; index < 4; index++) {
        const skeleton = document.createElement('div');
        skeleton.className = 'vtx-skeleton';
        grid.appendChild(skeleton);
      }
      return;
    }

    if (targets.length === 0) {
      grid.innerHTML =
        '<p class="muted">No VTX models available. Check the connection to GitHub, or flash a local firmware file.</p>';
      return;
    }

    let cell = null;
    try {
      const image = await loadImage(spriteUrl);
      if (image.naturalHeight && image.naturalWidth) {
        cell = {
          width: image.naturalWidth,
          rowHeight: image.naturalHeight / targets.length,
          totalHeight: image.naturalHeight,
        };
      }
    } catch {
      cell = null;
    }

    for (let index = 0; index < targets.length; index++) {
      const target = targets[index];
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'vtx-card';
      card.dataset.name = target.name;
      card.setAttribute('aria-label', prettyName(target.name));
      card.title = prettyName(target.name);

      const thumb = document.createElement('span');
      thumb.className = 'vtx-thumb';
      if (cell) {
        thumb.style.backgroundImage = `url("${spriteUrl}")`;
        thumb.style.backgroundSize = `${cell.width}px ${cell.totalHeight}px`;
        thumb.style.backgroundPosition = `0 ${Math.round(-index * cell.rowHeight)}px`;
      } else {
        thumb.classList.remove('vtx-thumb');
        thumb.className = 'vtx-fallback';
        thumb.textContent = prettyName(target.name);
      }
      card.appendChild(thumb);

      const label = document.createElement('span');
      label.className = 'vtx-name';
      label.textContent = prettyName(target.name);
      card.appendChild(label);
      card.title = `${prettyName(target.name)} · VTX id 0x${target.id.toString(16).padStart(2, '0')}`;

      card.addEventListener('click', () => onSelect?.(target.name));
      grid.appendChild(card);
    }
  }

  selectTarget(name) {
    document.querySelectorAll('.vtx-card').forEach((card) => {
      card.classList.toggle('is-selected', card.dataset.name === name);
    });
  }

  // ------------------------------------------------------------------ firmware bar

  setVersions(tags, { placeholder = 'Select version', selected = '' } = {}) {
    const previous = selected || this.versionSelect.value;
    this.versionSelect.innerHTML = '';
    const head = document.createElement('option');
    head.value = '';
    head.textContent = tags.length ? placeholder : 'No versions available';
    this.versionSelect.appendChild(head);
    for (const tag of tags) {
      const option = document.createElement('option');
      option.value = tag;
      option.textContent = tag;
      this.versionSelect.appendChild(option);
    }
    if (previous && tags.includes(previous)) this.versionSelect.value = previous;
    this.#refreshEnabled();
  }

  getVersion() {
    return this.versionSelect.value;
  }

  setMode(mode) {
    document.querySelectorAll('input[name="fwmode"]').forEach((input) => {
      input.checked = input.value === mode;
    });
  }

  setLocalFile(name) {
    this.fileName.textContent = name || 'no file selected';
    this.fileName.title = name || '';
  }

  setFlashState(state, label) {
    this.flashBtn.textContent = label;
    this.flashBtn.className = 'btn';
    if (state === 'cancel') {
      this.flashBtn.classList.add('btn-danger');
      this.flashBtn.disabled = false;
    } else if (state === 'ready') {
      this.flashBtn.classList.add('btn-primary');
      this.flashBtn.disabled = false;
    } else {
      this.flashBtn.classList.add('btn-primary');
      this.flashBtn.disabled = true;
    }
  }

  setProgress(value) {
    const fraction = value == null ? 0 : Math.max(0, Math.min(1, value));
    this.progressFill.style.width = `${(fraction * 100).toFixed(1)}%`;
    this.progressFill.classList.toggle('is-done', fraction >= 1);
    this.progressFill.classList.remove('is-error');
  }

  markProgressError() {
    this.progressFill.classList.add('is-error');
    this.progressFill.classList.remove('is-done');
  }

  status(text, kind = 'info') {
    this.statusText.textContent = text;
    this.statusText.className = 'status-text';
    if (kind === 'busy') this.statusText.classList.add('is-busy');
    else if (kind === 'ok') this.statusText.classList.add('is-ok');
    else if (kind === 'error') this.statusText.classList.add('is-error');
  }

  // ------------------------------------------------------------------ monitor

  #buildMonitorSliders() {
    const container = $('monitorSliders');
    for (const control of MONITOR_CONTROLS) {
      const row = document.createElement('div');
      row.className = 'slider-row';

      const label = document.createElement('label');
      label.className = 'slider-label';
      label.textContent = control.label;
      label.htmlFor = `slider-${control.key}`;

      const input = document.createElement('input');
      input.type = 'range';
      input.id = `slider-${control.key}`;
      input.min = String(control.min);
      input.max = String(control.max);
      input.step = '1';
      input.value = String(control.fallback);
      input.disabled = true;

      const value = document.createElement('span');
      value.className = 'slider-value';

      row.append(label, input, value);
      container.appendChild(row);
      this.monitorRows.set(control.key, { row, input, value, control });

      let timer = 0;
      input.addEventListener('input', () => {
        const current = Number(input.value);
        this.#paintSlider(control, input, value, current);
        clearTimeout(timer);
        timer = setTimeout(() => this.handlers.onMonitorChange?.({ key: control.key, value: current }), 80);
      });
    }
    this.setMonitorValues({});
    this.#buildMonitorExtras();
  }

  #buildMonitorExtras() {
    const container = $('monitorSliders');

    const osdRow = document.createElement('div');
    osdRow.className = 'slider-row';
    const osdLabel = document.createElement('label');
    osdLabel.className = 'slider-label';
    osdLabel.textContent = 'Enable OSD';
    osdLabel.htmlFor = 'osdToggle';
    const osdCheck = document.createElement('label');
    osdCheck.className = 'check';
    const osdInput = document.createElement('input');
    osdInput.type = 'checkbox';
    osdInput.id = 'osdToggle';
    osdInput.disabled = true;
    const osdHint = document.createElement('span');
    osdHint.textContent = 'show the on-screen display';
    osdCheck.append(osdInput, osdHint);
    const osdEmpty = document.createElement('span');
    osdRow.append(osdLabel, osdCheck, osdEmpty);
    container.appendChild(osdRow);
    this.osdRow = { input: osdInput };

    osdInput.addEventListener('change', () => this.handlers.onMonitorChange?.({ key: 'osd', value: osdInput.checked ? 1 : 0 }));

    const resetRow = document.createElement('div');
    resetRow.className = 'slider-row';
    const resetLabel = document.createElement('span');
    resetLabel.className = 'slider-label';
    resetLabel.textContent = 'Reset';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-ghost';
    resetBtn.id = 'resetSettings';
    resetBtn.textContent = 'Reset settings to defaults';
    resetBtn.disabled = true;
    resetBtn.addEventListener('click', () => this.handlers.onMonitorReset?.());
    const resetEmpty = document.createElement('span');
    resetRow.append(resetLabel, resetBtn, resetEmpty);
    container.appendChild(resetRow);
    this.resetBtn = resetBtn;
  }

  #paintSlider(control, input, valueLabel, current) {
    const percent = ((current - control.min) / (control.max - control.min)) * 100;
    input.style.setProperty('--fill', `${percent}%`);
    valueLabel.textContent = control.format ? control.format(current) : String(current);
  }

  setMonitorValues(values = {}) {
    for (const { input, value, control } of this.monitorRows.values()) {
      const raw = values[control.key];
      const current = Number.isFinite(raw)
        ? Math.max(control.min, Math.min(control.max, Math.round(raw)))
        : control.fallback;
      input.value = String(current);
      this.#paintSlider(control, input, value, current);
    }
    if (this.osdRow) this.osdRow.input.checked = Number(values.osd) === 1;
  }

  getMonitorValues() {
    const out = {};
    for (const [key, row] of this.monitorRows) out[key] = Number(row.input.value);
    if (this.osdRow) out.osd = this.osdRow.input.checked ? 1 : 0;
    return out;
  }

  setMonitorEnabled(enabled) {
    this.monitorEnabled = enabled;
    for (const row of this.monitorRows.values()) {
      row.input.disabled = !enabled || this.locked;
    }
    if (this.osdRow) this.osdRow.input.disabled = !enabled || this.locked;
    if (this.resetBtn) this.resetBtn.disabled = !enabled || this.locked;
  }

  setMonitorHint(text) {
    this.monitorHint.textContent = text;
  }

  // ------------------------------------------------------------------ log / help

  log(level, text) {
    if (this.logCount > 800) {
      this.logText.textContent = '';
      this.logCount = 0;
    }
    const time = new Date().toLocaleTimeString(undefined, { hour12: false });
    const line = document.createElement('div');
    line.className = `l-${level}`;
    line.textContent = `${time}  ${text}`;
    this.logText.appendChild(line);
    this.logCount++;
    this.logText.scrollTop = this.logText.scrollHeight;
  }

  showHelp(error) {
    const dialog = $('helpDialog');
    const errorBox = $('helpError');
    if (error) {
      errorBox.hidden = false;
      errorBox.textContent = error;
    } else {
      errorBox.hidden = true;
    }
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  setRadioStatus(text) {
    const element = $('radioStatus');
    if (element) element.textContent = text;
  }

  showSerialPrompt(text, handler) {
    this.serialPromptHandler = handler;
    $('serialPromptText').textContent = text;
    $('serialPrompt').hidden = false;
  }

  hideSerialPrompt() {
    this.serialPromptHandler = null;
    $('serialPrompt').hidden = true;
  }

  setRadioCheckStatus(text, ok) {
    const element = $('radioCheckStatus');
    if (!element) return;
    element.textContent = text;
    element.className = ok === false ? 'is-error' : ok ? 'is-ok' : 'muted';
  }

  setTraceChecked(checked) {
    $('traceCheck').checked = checked;
  }
}
