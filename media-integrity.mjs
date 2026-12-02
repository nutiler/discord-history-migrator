import crypto from 'node:crypto';

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Deliberately narrow: never ignore all metadata or compare only file sizes.
// The two accepted rewrites below were observed in the real Discord test export.
function withoutNonVisualExif(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG)) return null;
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  const kept = [bytes.subarray(0, 8)];
  let removedBytes = 0,
    ended = false;
  for (let offset = 8; offset < bytes.length; ) {
    if (offset + 12 > bytes.length || ended) return null;
    const length = bytes.readUInt32BE(offset),
      end = offset + length + 12;
    if (end > bytes.length) return null;
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    if (offset === 8 && (type !== 'IHDR' || length !== 13)) return null;
    if (type === 'eXIf') {
      if (!dimensionOnlyExif(bytes.subarray(offset + 8, end - 4), width, height)) return null;
      removedBytes += length + 12;
    } else kept.push(bytes.subarray(offset, end));
    if (type === 'IEND') {
      if (length !== 0 || end !== bytes.length) return null;
      ended = true;
    }
    offset = end;
  }
  return ended && removedBytes ? { bytes: Buffer.concat(kept), removedBytes } : null;
}

function dimensionOnlyExif(data, width, height) {
  // Accept only dimensional tags and an optional identity orientation, recursively
  // inside TIFF IFDs. Unknown tags, thumbnails, color transforms, and rotations
  // remain errors, rather than potentially hiding a visual change.
  try {
    const order = data.subarray(0, 2).toString('ascii');
    if (!['II', 'MM'].includes(order)) return false;
    const u16 = (offset) =>
      order === 'II' ? data.readUInt16LE(offset) : data.readUInt16BE(offset);
    const u32 = (offset) =>
      order === 'II' ? data.readUInt32LE(offset) : data.readUInt32BE(offset);
    if (u16(2) !== 42) return false;
    const visited = new Set();
    let entries = 0;
    function ifd(offset) {
      if (!offset) return true;
      if (visited.has(offset) || offset < 8 || offset + 2 > data.length) return false;
      visited.add(offset);
      const count = u16(offset);
      if ((entries += count) > 128 || offset + 2 + count * 12 + 4 > data.length) return false;
      for (let i = 0; i < count; i++) {
        const pos = offset + 2 + i * 12;
        const tag = u16(pos),
          type = u16(pos + 2),
          n = u32(pos + 4);
        if (n !== 1 || ![3, 4].includes(type)) return false;
        const value = type === 3 ? u16(pos + 8) : u32(pos + 8);
        if (tag === 0x8769) {
          if (type !== 4 || !ifd(value)) return false;
        } else if (tag === 0x0112) {
          if (value !== 1) return false;
        } else if ([0x0100, 0xa002].includes(tag)) {
          if (value !== width) return false;
        } else if ([0x0101, 0xa003].includes(tag)) {
          if (value !== height) return false;
        } else return false;
      }
      return ifd(u32(offset + 2 + count * 12));
    }
    return ifd(u32(4));
  } catch {
    return false;
  }
}

function movieTimestampRanges(bytes) {
  // ISO BMFF / QuickTime atoms. Only the calendar creation/modification fields
  // in mvhd/tkhd/mdhd qualify; track timing, rotation, codecs, and mdat never do.
  const ranges = [];
  let boxes = 0,
    hasFormat = false,
    hasMovie = false;
  function walk(start, end, parents) {
    for (let offset = start; offset < end; ) {
      if (++boxes > 10000 || offset + 8 > end) throw new Error('Invalid atom table');
      let size = bytes.readUInt32BE(offset),
        header = 8;
      const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      if (size === 1) {
        if (offset + 16 > end) throw new Error('Invalid extended atom');
        const large = bytes.readBigUInt64BE(offset + 8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Oversized atom');
        size = Number(large);
        header = 16;
      } else if (size === 0) size = end - offset;
      if (size < header || offset + size > end) throw new Error('Invalid atom bounds');
      const payload = offset + header,
        stop = offset + size;
      if (!parents.length && type === 'ftyp') hasFormat = true;
      if (!parents.length && type === 'moov') hasMovie = true;
      const location = [...parents, type].join('/');
      if (['moov/mvhd', 'moov/trak/tkhd', 'moov/trak/mdia/mdhd'].includes(location)) {
        const version = bytes[payload];
        if (![0, 1].includes(version)) throw new Error('Unknown header version');
        const length = version === 0 ? 8 : 16;
        if (payload + 4 + length + 8 > stop) throw new Error('Short timestamp header');
        ranges.push({ start: payload + 4, length, location });
      }
      if (['moov', 'moov/trak', 'moov/trak/mdia'].includes(location))
        walk(payload, stop, [...parents, type]);
      offset = stop;
    }
  }
  try {
    walk(0, bytes.length, []);
    return hasFormat && hasMovie && ranges.length ? ranges : null;
  } catch {
    return null;
  }
}

export function compareMediaBytes(original, copied) {
  original = Buffer.from(original);
  copied = Buffer.from(copied);
  const base = {
    originalBytes: original.length,
    copiedBytes: copied.length,
    originalDigest: digest(original),
    copiedDigest: digest(copied),
  };
  if (original.equals(copied))
    return { ...base, ok: true, status: 'exact', detail: 'Exact original bytes.' };
  const png = withoutNonVisualExif(original);
  if (png && png.bytes.equals(copied))
    return {
      ...base,
      ok: true,
      status: 'metadata-only',
      kind: 'png-exif-removed',
      detail: `Discord removed ${png.removedBytes} bytes of non-visual PNG EXIF metadata; every remaining byte, including image data and color profile, is identical.`,
    };
  if (original.length === copied.length) {
    const ranges = movieTimestampRanges(original);
    if (ranges) {
      const normalized = Buffer.from(original);
      let cleared = 0;
      for (const range of ranges) {
        const before = original.subarray(range.start, range.start + range.length);
        const after = copied.subarray(range.start, range.start + range.length);
        if (before.equals(after)) continue;
        if (after.some((value) => value !== 0))
          return {
            ...base,
            ok: false,
            status: 'changed',
            detail: 'Unexpected video metadata or media content change.',
          };
        normalized.fill(0, range.start, range.start + range.length);
        cleared++;
      }
      if (cleared && normalized.equals(copied))
        return {
          ...base,
          ok: true,
          status: 'metadata-only',
          kind: 'movie-dates-cleared',
          detail: `Discord cleared creation/modification dates in ${cleared} container headers; every other byte, including audio/video data and playback timing, is identical.`,
        };
    }
  }
  return {
    ...base,
    ok: false,
    status: 'changed',
    detail: 'Attachment bytes changed beyond a recognized non-visual metadata rewrite.',
  };
}
