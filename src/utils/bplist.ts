import { CORE_DATA_EPOCH_OFFSET } from './dates.js';

/**
 * Minimal reader for Apple binary property lists ("bplist00").
 *
 * `plutil -convert json` refuses any plist containing a date or raw data, and
 * Safari's Bookmarks.plist contains both. Parsing the binary form directly
 * handles every value type: dates become Date, data becomes Buffer.
 */
export function parseBinaryPlist(buf: Buffer): unknown {
  if (buf.length < 40 || buf.toString('latin1', 0, 6) !== 'bplist') {
    throw new Error('Not a binary property list');
  }

  const trailer = buf.length - 32;
  const offsetSize = buf[trailer + 6];
  const refSize = buf[trailer + 7];
  const numObjects = Number(buf.readBigUInt64BE(trailer + 8));
  const topObject = Number(buf.readBigUInt64BE(trailer + 16));
  const tableOffset = Number(buf.readBigUInt64BE(trailer + 24));

  if (offsetSize < 1 || refSize < 1 || tableOffset + numObjects * offsetSize > trailer) {
    throw new Error('Corrupt binary property list (bad trailer)');
  }

  const readUInt = (pos: number, size: number): number => {
    if (pos < 0 || pos + size > buf.length) throw new Error('Corrupt binary property list (out of range)');
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + buf[pos + i];
    return value;
  };

  const cache = new Map<number, unknown>();
  const inProgress = new Set<number>();

  /** Read a length: the marker's low nibble, or a following int object when it is 0xF. */
  const readLength = (pos: number, low: number): { length: number; start: number } => {
    if (low !== 0x0f) return { length: low, start: pos + 1 };
    const size = 1 << (buf[pos + 1] & 0x0f);
    return { length: readUInt(pos + 2, size), start: pos + 2 + size };
  };

  const readObject = (index: number): unknown => {
    if (cache.has(index)) return cache.get(index);
    if (index >= numObjects) throw new Error('Corrupt binary property list (bad object reference)');
    if (inProgress.has(index)) throw new Error('Corrupt binary property list (circular reference)');
    inProgress.add(index);

    const pos = readUInt(tableOffset + index * offsetSize, offsetSize);
    const marker = buf[pos];
    const high = marker >> 4;
    const low = marker & 0x0f;
    let value: unknown;

    switch (high) {
      case 0x0: // null / bool / fill
        value = marker === 0x08 ? false : marker === 0x09 ? true : null;
        break;
      case 0x1: { // integer, 2^low bytes
        const size = 1 << low;
        if (size === 8) {
          const big = buf.readBigInt64BE(pos + 1);
          value = big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
        } else if (size === 16) {
          value = (buf.readBigUInt64BE(pos + 1) << 64n) | buf.readBigUInt64BE(pos + 9);
        } else {
          value = readUInt(pos + 1, size);
        }
        break;
      }
      case 0x2: // real
        value = low === 2 ? buf.readFloatBE(pos + 1) : buf.readDoubleBE(pos + 1);
        break;
      case 0x3: // date: seconds since 2001-01-01 as a double
        value = new Date((buf.readDoubleBE(pos + 1) + CORE_DATA_EPOCH_OFFSET) * 1000);
        break;
      case 0x4: { // data
        const { length, start } = readLength(pos, low);
        value = Buffer.from(buf.subarray(start, start + length));
        break;
      }
      case 0x5: { // ASCII string
        const { length, start } = readLength(pos, low);
        value = buf.toString('latin1', start, start + length);
        break;
      }
      case 0x6: { // UTF-16BE string, length in code units
        const { length, start } = readLength(pos, low);
        const swapped = Buffer.from(buf.subarray(start, start + length * 2));
        swapped.swap16();
        value = swapped.toString('utf16le');
        break;
      }
      case 0x7: { // UTF-8 string
        const { length, start } = readLength(pos, low);
        value = buf.toString('utf8', start, start + length);
        break;
      }
      case 0x8: // UID
        value = readUInt(pos + 1, low + 1);
        break;
      case 0xa: // array
      case 0xc: { // set
        const { length, start } = readLength(pos, low);
        const items: unknown[] = [];
        for (let i = 0; i < length; i++) items.push(readObject(readUInt(start + i * refSize, refSize)));
        value = items;
        break;
      }
      case 0xd: { // dictionary: all key refs, then all value refs
        const { length, start } = readLength(pos, low);
        const dict: Record<string, unknown> = {};
        for (let i = 0; i < length; i++) {
          const key = String(readObject(readUInt(start + i * refSize, refSize)));
          // Assigning "__proto__" would swap the object's prototype instead of setting a key.
          if (key === '__proto__') continue;
          dict[key] = readObject(readUInt(start + (length + i) * refSize, refSize));
        }
        value = dict;
        break;
      }
      default:
        throw new Error(`Unsupported binary property list object type 0x${marker.toString(16)}`);
    }

    inProgress.delete(index);
    cache.set(index, value);
    return value;
  };

  return readObject(topObject);
}
