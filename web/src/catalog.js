/**
 * Firmware catalogue for the HDZero programmer.
 *
 * The Python version downloads the same files into ./resource:
 *   - hdzero-vtx releases (zips with HDZERO_TX.bin)
 *   - hdzero-vtx src/common.h (VTX id table)
 *   - hdzero-vtx vtx_targets.png (sprite sheet, one 250x100 cell per VTX)
 *   - event-vrx releases
 *   - hv (monitor) releases
 *
 * GitHub serves all of these with permissive CORS headers, so the browser can fetch
 * them directly.
 */

export const SOURCES = {
  vtxReleases: 'https://api.github.com/repos/hd-zero/hdzero-vtx/releases',
  vtxCommon: 'https://raw.githubusercontent.com/hd-zero/hdzero-vtx/main/src/common.h',
  vtxSprite: 'https://raw.githubusercontent.com/hd-zero/hdzero-vtx/main/vtx_targets.png',
  eventVrxReleases: 'https://api.github.com/repos/ligenxxxx/event-vrx/releases',
  monitorReleases: 'https://api.github.com/repos/ligenxxxx/hv/releases',
  radioReleases: 'https://api.github.com/repos/hd-zero/hdzero-radio/releases',
};

export class CatalogError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'CatalogError';
    this.code = options.code || 'CATALOG_ERROR';
  }
}

/**
 * VTX id table fallback (mirrors src/common.h of hd-zero/hdzero-vtx).
 * Used when the id table cannot be downloaded so local files can still be flashed.
 */
export const FALLBACK_VTX = [
  { name: 'hdzero_whoop', id: 0x54 },
  { name: 'hdzero_whoop_lite', id: 0x55 },
  { name: 'hdzero_race_v1', id: 0x56 },
  { name: 'hdzero_race_v2', id: 0x57 },
  { name: 'hdzero_freestyle_v1', id: 0x58 },
  { name: 'foxeer_vtx', id: 0x59 },
  { name: 'hdzero_race_v3', id: 0x5a },
  { name: 'hdzero_freestyle_v2', id: 0x5b },
  { name: 'hdzero_eco', id: 0x5c },
  { name: 'hdzero_aio5', id: 0x5d },
  { name: 'hdzero_aio15', id: 0x5e },
];

async function fetchJson(url) {
  const response = await fetch(url, {
    cache: 'no-store',
    headers: { accept: 'application/vnd.github+json' },
  });
  if (!response.ok) {
    if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
      throw new CatalogError(
        'GitHub API rate limit reached. Wait an hour or flash a local firmware file instead.',
        { code: 'RATE_LIMIT' },
      );
    }
    throw new CatalogError(`Download failed (${response.status}) for ${url}`, { code: 'HTTP' });
  }
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new CatalogError(`Download failed (${response.status}) for ${url}`, { code: 'HTTP' });
  return response.text();
}

/**
 * Parse the VTX id table from common.h.
 * @returns {{name: string, id: number}[]} in file order (matches the sprite sheet order)
 */
export function parseVtxIds(commonH) {
  const lines = commonH.split(/\r?\n/);
  const targets = [];
  let inside = false;
  let name = null;
  for (const line of lines) {
    if (line.trim() === '/* define VTX ID start */') {
      inside = true;
      continue;
    }
    if (line.trim() === '/* define VTX ID end */') break;
    if (!inside) continue;
    const words = line.trim().split(/\s+/);
    let id = null;
    for (let i = 0; i < words.length; i++) {
      if (words[i] === 'defined' && i + 1 < words.length) {
        name = words[i + 1].toLowerCase();
      }
      if (words[i] === 'VTX_ID' && i + 1 < words.length) {
        id = Number.parseInt(words[i + 1], 16);
      }
    }
    if (name && Number.isFinite(id) && id !== 0) {
      targets.push({ name, id });
    }
  }
  return targets;
}

/** "https://.../hdzero_race_v1.zip" -> "hdzero_race_v1" */
export function assetBaseName(url) {
  if (!url) return null;
  const file = String(url).split('/').pop() || '';
  const dot = file.lastIndexOf('.');
  const base = dot > 0 ? file.slice(0, dot) : file;
  return base.toLowerCase();
}

function collectVersions(releases, warnings) {
  /** @type {Map<string, {tag: string, url: string}>} */
  const map = new Map();
  for (const release of releases || []) {
    const tag = release && release.tag_name;
    if (!tag) continue;
    for (const asset of release.assets || []) {
      const url = asset.browser_download_url;
      if (!url) continue;
      map.set(tag, { tag, url });
    }
  }
  if (map.size === 0) warnings.push('No firmware assets found in the release list.');
  return [...map.values()];
}

/**
 * Load everything. Individual failures are reported through `warnings` so that local
 * file flashing still works when e.g. the GitHub API is rate limited.
 */
export async function loadCatalog({ onProgress } = {}) {
  const warnings = [];
  const report = onProgress || (() => {});

  report('Downloading firmware list ...');

  const [targetsResult, releasesResult, eventResult, monitorResult, radioResult] = await Promise.allSettled([
    fetchText(SOURCES.vtxCommon).then(parseVtxIds),
    fetchJson(SOURCES.vtxReleases),
    fetchJson(SOURCES.eventVrxReleases),
    fetchJson(SOURCES.monitorReleases),
    fetchJson(SOURCES.radioReleases),
  ]);

  const targets = targetsResult.status === 'fulfilled' ? targetsResult.value : [];
  if (targetsResult.status === 'rejected') warnings.push(`VTX id table: ${targetsResult.reason.message}`);

  /** @type {{name:string, id:number, versions:{tag:string,url:string}[]}[]} */
  const vtx = targets.map((target) => ({ ...target, versions: [] }));

  if (releasesResult.status === 'fulfilled') {
    for (const release of releasesResult.value || []) {
      const tag = release && release.tag_name;
      if (!tag) continue;
      for (const asset of release.assets || []) {
        const url = asset.browser_download_url;
        if (!url) continue;
        let name = assetBaseName(url);
        if (name === 'hdzero_freestyle') name = 'hdzero_freestyle_v1';
        const target = vtx.find((entry) => entry.name === name);
        if (!target) {
          warnings.push(`Unknown VTX asset "${name}" in ${tag}.`);
          continue;
        }
        target.versions.push({ tag, url });
      }
    }
  } else {
    warnings.push(releasesResult.reason.message);
  }

  const eventVrx = eventResult.status === 'fulfilled' ? collectVersions(eventResult.value, warnings) : [];
  if (eventResult.status === 'rejected') warnings.push(`Event VRX releases: ${eventResult.reason.message}`);

  const monitor = monitorResult.status === 'fulfilled' ? collectVersions(monitorResult.value, warnings) : [];
  if (monitorResult.status === 'rejected') warnings.push(`Monitor releases: ${monitorResult.reason.message}`);

  const radio = radioResult.status === 'fulfilled' ? collectVersions(radioResult.value, warnings) : [];
  if (radioResult.status === 'rejected') warnings.push(`Radio releases: ${radioResult.reason.message}`);

  return {
    vtx,
    eventVrx,
    monitor,
    radio,
    spriteUrl: SOURCES.vtxSprite,
    warnings,
  };
}

/** Download a firmware asset and return its bytes. */
export async function downloadFirmware(url, { onProgress, signal } = {}) {
  const response = await fetch(url, { cache: 'no-store', signal });
  if (!response.ok) throw new CatalogError(`Firmware download failed (${response.status}).`, { code: 'HTTP' });
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body || !onProgress) return new Uint8Array(await response.arrayBuffer());

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (total) onProgress(received / total);
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
