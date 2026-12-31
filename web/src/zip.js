/**
 * Minimal ZIP reader (no dependencies).
 *
 * VD firmware zips contain a single HDZERO_TX.bin; the browser can inflate the entry
 * with DecompressionStream('deflate-raw'), so we only need the central directory
 * parsing and the local file headers.
 */

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipError';
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

async function inflateRaw(data) {
  if (typeof DecompressionStream === 'undefined') {
    throw new ZipError('This browser cannot decompress zip files (DecompressionStream missing).');
  }
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function unzip(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Find the end of central directory record (max 64K comment).
  let eocd = -1;
  const start = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= start; i--) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a zip file (end of central directory not found).');

  const entryCount = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  if (offset === 0xffffffff) throw new ZipError('ZIP64 archives are not supported.');

  const entries = new Map();
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
      throw new ZipError('Corrupt zip central directory.');
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder('utf-8').decode(bytes.subarray(offset + 46, offset + 46 + nameLength));

    if (!name.endsWith('/')) {
      if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
        throw new ZipError(`Corrupt local header for ${name}.`);
      }
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) {
        entries.set(name, compressed.slice());
      } else if (method === 8) {
        entries.set(name, await inflateRaw(compressed));
      } else {
        throw new ZipError(`Unsupported compression method ${method} for ${name}.`);
      }
    }

    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

/** Return the firmware binary from a VD firmware zip. */
export async function extractFirmwareFromZip(buffer) {
  const entries = await unzip(buffer);
  const names = [...entries.keys()];
  const preferred = names.find((name) => name.split('/').pop().toLowerCase() === 'hdzero_tx.bin');
  if (preferred) return { name: preferred, bytes: entries.get(preferred) };
  const bins = names.filter((name) => name.toLowerCase().endsWith('.bin'));
  if (bins.length === 1) return { name: bins[0], bytes: entries.get(bins[0]) };
  throw new ZipError(`No HDZERO_TX.bin found in the archive (contains: ${names.join(', ') || 'nothing'}).`);
}
