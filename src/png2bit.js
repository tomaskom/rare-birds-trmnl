'use strict';

const zlib = require('zlib');

// Precompute CRC32 table per PNG specification
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Quantize an 8-bit grayscale value [0..255] to 2-bit TRMNL OG shade [0..3]:
 *   0 -> #000000 (Black)
 *   1 -> #555555 (Dark Grey)
 *   2 -> #AAAAAA (Light Grey)
 *   3 -> #FFFFFF (White)
 */
function quantize2Bit(lum) {
  if (lum < 43) return 0;
  if (lum < 128) return 1;
  if (lum < 213) return 2;
  return 3;
}

/**
 * Encode an RGBA pixel buffer into a crisp, undithered 2-bit Grayscale PNG
 * (PNG color type 0, bit depth 2) compatible with TRMNL OG firmware v1.6.0+
 * and standard web browsers.
 */
function encode2BitGrayscalePng(rgba, width, height) {
  const rowBytes = Math.ceil(width / 4);
  // Each scanline has 1 leading filter byte (0 = None) + packed 2-bit pixels
  const raw = Buffer.alloc((rowBytes + 1) * height);

  for (let y = 0; y < height; y++) {
    const rowOutOffset = y * (rowBytes + 1);
    raw[rowOutOffset] = 0; // Filter type: None

    let byteVal = 0;
    let bitPos = 6; // 6, 4, 2, 0 (MSB first per PNG spec)
    let outIdx = rowOutOffset + 1;

    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      // Standard Rec. 601 luminance
      const lum = (77 * r + 150 * g + 29 * b) >> 8;
      const shade = quantize2Bit(lum);

      byteVal |= shade << bitPos;
      if (bitPos === 0) {
        raw[outIdx++] = byteVal;
        byteVal = 0;
        bitPos = 6;
      } else {
        bitPos -= 2;
      }
    }

    if (bitPos !== 6) {
      raw[outIdx] = byteVal;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 2; // bit depth: 2-bit (4 shades of gray)
  ihdr[9] = 0; // color type: 0 (Grayscale)
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  const compressed = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = {
  quantize2Bit,
  encode2BitGrayscalePng,
};
