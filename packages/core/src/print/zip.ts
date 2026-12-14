// A ZIP of files stored as they are (no compression: they're JPEGs already), for downloading
// every card's print-ready picture at once.

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The ZIP's bytes as parts to join in order. Names are UTF-8; at most 65,535 files under 4 GB. */
export function zipStore(files: { name: string; data: Uint8Array }[], when = new Date()): Uint8Array[] {
  // A ZIP without its 64-bit extension can't say where a file starts past 4 GB, or hold more than 65,535 files.
  const total = files.reduce((n, f) => n + f.data.length + 100 + f.name.length * 3, 22);
  if (total >= 0xffffffff || files.length > 0xffff) throw new Error("That's too much for one ZIP: make it from fewer cards, or at a lower resolution.");
  const enc = new TextEncoder();
  const time = ((when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1)) & 0xffff;
  const date = (((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate()) & 0xffff;
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true); // stored
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, f.data.length, true);
    local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), name, f.data);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, 0, true);
    dir.setUint16(12, time, true);
    dir.setUint16(14, date, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, f.data.length, true);
    dir.setUint32(24, f.data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const dirSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, dirSize, true);
  end.setUint32(16, offset, true);
  return [...parts, ...central, new Uint8Array(end.buffer)];
}

export interface UnzippedFile {
  name: string;
  data: Uint8Array;
}

/** Decompress a raw DEFLATE stream with a hard streaming byte ceiling to guard against zip bombs. */
async function inflateRaw(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser can't open compressed ZIP files.");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Write the compressed payload concurrently while streaming the decompressed output,
  // swallowing writer abort errors when the reader cancels early on an oversized stream.
  let aborted = false;
  const writeDone = (async () => {
    try {
      await writer.write(new Uint8Array(compressed));
      await writer.close();
    } catch (e) {
      if (!aborted) throw e;
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      total += value.length;
      if (total > maxBytes) {
        aborted = true;
        await reader.cancel().catch(() => undefined);
        await writer.abort().catch(() => undefined);
        throw new Error("That ZIP archive is too large to open.");
      }
      chunks.push(value);
    }
  } catch (e) {
    aborted = true;
    await reader.cancel().catch(() => undefined);
    await writer.abort().catch(() => undefined);
    throw e;
  } finally {
    await writeDone.catch(() => undefined);
  }

  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Read a ZIP archive's entries (stored or deflated; skips directory entries).
 * Bounded by `maxEntries` and `maxTotalBytes` and checked against each entry's CRC-32 and size.
 */
export async function unzipEntries(
  bytes: Uint8Array,
  opts: { maxEntries?: number; maxTotalBytes?: number } = {},
): Promise<UnzippedFile[]> {
  const maxEntries = opts.maxEntries ?? 2000;
  const maxTotalBytes = opts.maxTotalBytes ?? 512 * 1024 * 1024;
  if (bytes.length < 22) throw new Error("That file isn't a valid ZIP archive.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate the End of Central Directory signature (0x06054b50) within the last 65,557 bytes.
  let eocd = -1;
  const minPos = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("That file isn't a valid ZIP archive.");
  const count = view.getUint16(eocd + 10, true);
  const dirSize = view.getUint32(eocd + 12, true);
  const dirOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
    throw new Error("ZIP64 archives aren't supported here — export a smaller pack.");
  }
  if (count > maxEntries) throw new Error(`That ZIP holds more than ${maxEntries} files.`);
  if (dirOffset > bytes.length || dirSize > bytes.length - dirOffset) throw new Error("That ZIP archive is truncated.");

  const dec = new TextDecoder("utf-8");
  const out: UnzippedFile[] = [];
  const dirEnd = dirOffset + dirSize;
  let pos = dirOffset;
  let totalOut = 0;
  for (let i = 0; i < count; i++) {
    if (pos > dirEnd - 46 || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("That ZIP archive's directory is damaged.");
    }
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error("ZIP64 entries aren't supported here — export a smaller pack.");
    }
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > dirEnd) throw new Error("That ZIP archive's directory is truncated.");
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos = entryEnd;
    if (name.endsWith("/")) continue;
    const remaining = maxTotalBytes - totalOut;
    if (uncompSize > remaining) throw new Error("That ZIP archive is too large to open.");
    if (localOffset > bytes.length - 30 || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error("That ZIP archive has a damaged entry.");
    }
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart > bytes.length || compSize > bytes.length - dataStart) throw new Error("That ZIP archive is truncated.");
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    let data: Uint8Array;
    if (method === 0) {
      if (compSize !== uncompSize) throw new Error(`That ZIP archive is damaged (${name} has mismatched stored size).`);
      data = raw.slice();
    } else if (method === 8) {
      data = await inflateRaw(raw, remaining);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${name}.`);
    }
    if (data.length !== uncompSize) {
      throw new Error(`That ZIP archive is damaged (${name} decompressed to the wrong size).`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`That ZIP archive is damaged (${name} failed integrity check).`);
    }
    totalOut += data.length;
    if (totalOut > maxTotalBytes) throw new Error("That ZIP archive is too large to open.");
    out.push({ name, data });
  }
  return out;
}
