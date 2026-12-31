/**
 * CH341A driver through the local bridge helper (bridge/hdzero_bridge.py).
 *
 * This is the path for Windows machines where the WCH CH341 driver is installed:
 * such a device is not accessible through WebUSB, but the helper process can call
 * CH341DLL.DLL exactly like the old Python application did.
 */

import { Ch341Error, Ch341Link } from './ch341-link.js';

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765';

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export class BridgeCh341Link extends Ch341Link {
  #base;
  #opened = false;
  #info = null;
  #trace = null;
  #requestId = 0;

  constructor(baseUrl = DEFAULT_BRIDGE_URL) {
    super();
    this.#base = String(baseUrl).replace(/\/+$/, '');
  }

  get kind() {
    return 'bridge';
  }

  get label() {
    const drv = this.#info?.driver ? ` · ${this.#info.driver}` : '';
    return `Local bridge${drv}`;
  }

  get connected() {
    return this.#opened;
  }

  get baseUrl() {
    return this.#base;
  }

  get info() {
    return this.#info;
  }

  setTrace(fn) {
    this.#trace = fn;
  }

  /** Query the helper without opening the device. Throws when it is not running. */
  static async ping(baseUrl = DEFAULT_BRIDGE_URL, timeoutMs = 1500) {
    const base = String(baseUrl).replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${base}/api/ping`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      return { ...data, baseUrl: base };
    } finally {
      clearTimeout(timer);
    }
  }

  async open() {
    const data = await this.#post('/api/open', {});
    this.#opened = !!data.opened;
    this.#info = data.info || this.#info;
    if (!this.#opened) throw new Ch341Error('The bridge could not open the CH341 device.');
  }

  async close() {
    try {
      await this.#post('/api/close', {});
    } catch {
      /* ignore */
    }
    this.#opened = false;
  }

  async setStream(mode) {
    await this.#post('/api/setStream', { mode });
  }

  /** Only meaningful for the bridge's simulated backend; ignored by real hardware. */
  async setProfile(profile) {
    try {
      await this.#post('/api/profile', { profile });
    } catch {
      /* older helper versions */
    }
  }

  async setOutput(enable, dir, data) {
    await this.#post('/api/setOutput', { enable, dir, data });
  }

  async spiTransfer(data, cs = 0) {
    const response = await this.#post('/api/spiTransfer', {
      cs,
      data: bytesToBase64(data),
    });
    const out = base64ToBytes(response.data || '');
    if (this.#trace) this.#trace('spi', out);
    if (out.length !== data.length) {
      throw new Ch341Error(`Bridge returned ${out.length} bytes for a ${data.length} byte transfer.`);
    }
    return out;
  }

  async spiBatch(items, cs = 0) {
    const payload = items.map((item) =>
      item.delay != null ? { delay: item.delay } : { data: bytesToBase64(item.data) },
    );
    const response = await this.#post('/api/spiBatch', { cs, items: payload }, 120000);
    return (response.results || []).map((entry) => (entry == null ? null : base64ToBytes(entry)));
  }

  async i2cRead(dev, reg) {
    const response = await this.#post('/api/i2cRead', { dev, reg });
    return response.value & 0xff;
  }

  async i2cWrite(dev, reg, value) {
    await this.#post('/api/i2cWrite', { dev, reg, value: value & 0xff });
  }

  async #post(path, body, timeoutMs = 30000) {
    const id = ++this.#requestId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.#base}${path}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Ch341Error(`Bridge request ${path} failed: HTTP ${response.status}`, {
          code: 'BRIDGE_HTTP',
        });
      }
      const data = await response.json();
      if (!data.ok) {
        throw new Ch341Error(data.error || `Bridge request ${path} failed`, {
          code: data.code || 'BRIDGE_ERROR',
          disconnected: !!data.disconnected,
        });
      }
      return data;
    } catch (err) {
      if (err instanceof Ch341Error) throw err;
      if (err.name === 'AbortError') {
        throw new Ch341Error(`Bridge request ${path} timed out (request #${id}).`, {
          code: 'BRIDGE_TIMEOUT',
        });
      }
      throw new Ch341Error(
        `Cannot reach the local bridge at ${this.#base}. Start it with "python hdzero_bridge.py".`,
        { code: 'BRIDGE_UNREACHABLE', cause: err },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
