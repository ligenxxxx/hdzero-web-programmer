/**
 * Access detection / selection between WebUSB and the local bridge.
 *
 * Rules (as requested):
 *   - device reachable through WebUSB (WinUSB driver)  -> WebUSB
 *   - WCH driver installed (WebUSB cannot claim it)    -> local bridge helper
 *
 * The order is "try to open, use what works", so a machine that has the WCH driver
 * installed automatically falls back to the bridge, and a WinUSB setup never needs
 * the helper process.
 */

import { Ch341Error } from './ch341-link.js';
import { BridgeCh341Link, DEFAULT_BRIDGE_URL } from './bridge.js';
import { MockCh341Link } from './mock.js';
import { WebUsbCh341Link } from './webusb.js';

export const TRANSPORT = {
  AUTO: 'auto',
  WEBUSB: 'webusb',
  BRIDGE: 'bridge',
  MOCK: 'mock',
};

/**
 * Passive detection - never prompts the user.
 * @returns {Promise<{webusbSupported:boolean, granted: USBDevice[], bridge: object|null, bridgeError: string|null, bridgeUrl: string}>}
 */
export async function detectAccess({ bridgeUrl, bridgeUrls, timeoutMs = 1200 } = {}) {
  const webusbSupported = WebUsbCh341Link.supported;
  const granted = webusbSupported ? await WebUsbCh341Link.grantedDevices() : [];

  // Try an explicit URL first, then whatever page origin we are served from (the bridge also
  // serves the page, on its own port), then the default port.
  const candidates = [];
  for (const url of bridgeUrls || []) if (url) candidates.push(url);
  if (bridgeUrl) candidates.push(bridgeUrl);
  if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) candidates.push(location.origin);
  candidates.push(DEFAULT_BRIDGE_URL);

  let bridge = null;
  let bridgeError = null;
  let usedUrl = bridgeUrl || DEFAULT_BRIDGE_URL;
  for (const url of [...new Set(candidates)]) {
    try {
      bridge = await BridgeCh341Link.ping(url, timeoutMs);
      usedUrl = url;
      break;
    } catch (err) {
      bridgeError = err.message;
    }
  }
  return { webusbSupported, granted, bridge, bridgeError, bridgeUrl: usedUrl };
}

/** Pick the preferred transport for a passive detection result. */
export function suggestTransport(detection) {
  if (detection.granted.length > 0) return TRANSPORT.WEBUSB;
  if (detection.bridge) return TRANSPORT.BRIDGE;
  if (detection.webusbSupported) return TRANSPORT.WEBUSB;
  return TRANSPORT.BRIDGE;
}

/**
 * Open a device using the requested transport (or auto).
 *
 * @param {string} preference one of TRANSPORT.*
 * @param {object} options {detection, allowPrompt}
 * @returns {Promise<{link: import('./ch341-link.js').Ch341Link, via: string, notice?: string}>}
 */
export async function connectDevice(preference = TRANSPORT.AUTO, options = {}) {
  const { allowPrompt = false, detection: provided } = options;
  const detection = provided || (await detectAccess());

  if (preference === TRANSPORT.MOCK) {
    const link = new MockCh341Link('vtx');
    await link.open();
    return { link, via: TRANSPORT.MOCK };
  }

  const errors = [];

  if (preference === TRANSPORT.WEBUSB) {
    return { link: await openWebUsb(detection, allowPrompt), via: TRANSPORT.WEBUSB };
  }

  if (preference === TRANSPORT.BRIDGE) {
    return { link: await openBridge(detection), via: TRANSPORT.BRIDGE };
  }

  // ---- auto ----
  if (detection.granted.length > 0) {
    try {
      return { link: await openWebUsb(detection, false), via: TRANSPORT.WEBUSB };
    } catch (err) {
      errors.push(err);
    }
  }

  if (detection.bridge) {
    try {
      const link = await openBridge(detection);
      return {
        link,
        via: TRANSPORT.BRIDGE,
        notice: detection.granted.length
          ? 'WebUSB device was busy, using the local bridge instead.'
          : undefined,
      };
    } catch (err) {
      errors.push(err);
    }
  }

  if (detection.webusbSupported && allowPrompt) {
    try {
      return { link: await openWebUsb(detection, true), via: TRANSPORT.WEBUSB };
    } catch (err) {
      errors.push(err);
    }
  }

  const detail = errors.map((e) => e.message).filter(Boolean).join(' / ');
  throw new Ch341Error(
    detail ||
      'No programmer found. Connect the HDZero programmer, then click Connect. ' +
        'On Windows install the WCH driver and start the local bridge, or replace the driver with WinUSB (Zadig) to use WebUSB.',
    { code: 'NO_DEVICE' },
  );
}

async function openWebUsb(detection, allowPrompt) {
  if (!detection.webusbSupported) {
    throw new Ch341Error('WebUSB is not available in this browser.', { code: 'WEBUSB_UNSUPPORTED' });
  }
  const existing = detection.granted && detection.granted.length ? detection.granted[0] : null;
  let device = existing;
  if (!device) {
    if (!allowPrompt) {
      throw new Ch341Error('USB permission not granted yet.', { code: 'NEED_PERMISSION' });
    }
    device = await WebUsbCh341Link.requestDevice();
  }
  const link = new WebUsbCh341Link(device);
  await link.open();
  return link;
}

async function openBridge(detection) {
  if (!detection.bridge) {
    throw new Ch341Error(
      `Local bridge is not running (${detection.bridgeError || 'no answer on ' + detection.bridgeUrl}).`,
      { code: 'BRIDGE_UNREACHABLE' },
    );
  }
  const link = new BridgeCh341Link(detection.bridge.baseUrl || detection.bridgeUrl);
  await link.open();
  return link;
}
