import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { compareMediaBytes } from '../media-integrity.mjs';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, out.length - 4)), out.length - 4);
  return out;
}
function dimensionExif() {
  // Same 56-byte TIFF layout as the affected iPhone screenshot; dimensions 1x1.
  const bytes = Buffer.from(
    '4d4d002a00000008000187690004000000010000001a000000000002a00200040000000100000492a003000400000001000009e400000000',
    'hex',
  );
  bytes.writeUInt32BE(1, 36);
  bytes.writeUInt32BE(1, 48);
  return bytes;
}
function orientationExif(value) {
  const b = Buffer.alloc(26);
  b.write('MM');
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8);
  b.writeUInt16BE(0x112, 10);
  b.writeUInt16BE(3, 12);
  b.writeUInt32BE(1, 14);
  b.writeUInt16BE(value, 18);
  return b;
}
function png({ exif, pixel = 70, profile = 1 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('iCCP', Buffer.from([profile])),
    ...(exif ? [chunk('eXIf', exif)] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, pixel, 20, 30, 255]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function atom(type, data) {
  const out = Buffer.alloc(8 + data.length);
  out.writeUInt32BE(out.length);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  return out;
}
function movie({
  date = 123456,
  version = 0,
  duration = 5000,
  sample = 'audio/video sample',
} = {}) {
  function timeHeader() {
    const b = Buffer.alloc(version ? 32 : 20);
    b[0] = version;
    if (version) {
      b.writeBigUInt64BE(BigInt(date), 4);
      b.writeBigUInt64BE(BigInt(date), 12);
      b.writeUInt32BE(1000, 20);
      b.writeBigUInt64BE(BigInt(duration), 24);
    } else {
      b.writeUInt32BE(date, 4);
      b.writeUInt32BE(date, 8);
      b.writeUInt32BE(1000, 12);
      b.writeUInt32BE(duration, 16);
    }
    return b;
  }
  return Buffer.concat([
    atom('ftyp', Buffer.from('qt  \0\0\0\0qt  ')),
    atom(
      'moov',
      Buffer.concat([
        atom('mvhd', timeHeader()),
        atom(
          'trak',
          Buffer.concat([atom('tkhd', timeHeader()), atom('mdia', atom('mdhd', timeHeader()))]),
        ),
      ]),
    ),
    atom('mdat', Buffer.from(sample)),
  ]);
}

test('the observed 68-byte PNG EXIF removal preserves every other byte', () => {
  const before = png({ exif: dimensionExif() }),
    after = png();
  assert.equal(before.length - after.length, 68);
  const result = compareMediaBytes(before, after);
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'png-exif-removed');
  assert.equal(result.status, 'metadata-only');
});

test('PNG pixels, profiles, rotations, and unknown EXIF tags cannot be hidden by metadata removal', () => {
  assert.equal(compareMediaBytes(png({ exif: dimensionExif() }), png({ pixel: 71 })).ok, false);
  assert.equal(compareMediaBytes(png({ exif: dimensionExif() }), png({ profile: 2 })).ok, false);
  assert.equal(compareMediaBytes(png({ exif: orientationExif(6) }), png()).ok, false);
  const unknown = orientationExif(1);
  unknown.writeUInt16BE(0xa001, 10);
  assert.equal(compareMediaBytes(png({ exif: unknown }), png()).ok, false);
  assert.equal(compareMediaBytes(png({ exif: orientationExif(1) }), png()).ok, true);
});

test('cleared QuickTime dates are recognized for both 32-bit and 64-bit headers', () => {
  for (const version of [0, 1]) {
    const before = movie({ version }),
      after = movie({ version, date: 0 });
    assert.equal(before.length, after.length);
    const result = compareMediaBytes(before, after);
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'movie-dates-cleared');
  }
});

test('equal-length video payload changes, playback timing changes, and unexpected dates fail', () => {
  const original = movie();
  assert.equal(
    compareMediaBytes(original, movie({ date: 0, sample: 'audio/VIDEO sample' })).ok,
    false,
  );
  assert.equal(compareMediaBytes(original, movie({ date: 0, duration: 9000 })).ok, false);
  assert.equal(compareMediaBytes(original, movie({ date: 77 })).ok, false);
});

test('exact bytes pass, other formats and malformed containers fail closed on differences', () => {
  const same = Buffer.from('unchanged bytes');
  assert.equal(compareMediaBytes(same, same).status, 'exact');
  assert.equal(compareMediaBytes(same, Buffer.from('different bytes')).ok, false);
  assert.equal(
    compareMediaBytes(movie().subarray(0, 55), movie({ date: 0 }).subarray(0, 55)).ok,
    false,
  );
  assert.equal(
    compareMediaBytes(png({ exif: dimensionExif() }).subarray(0, 50), png().subarray(0, 50)).ok,
    false,
  );
});
