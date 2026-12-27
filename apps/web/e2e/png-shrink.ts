// PNG decoder and palette encoder for the README screenshots (docs/media/).
// A Playwright PNG of 1440 x 900 with the locked film grain has about 670 KB.
// A 256-colour median-cut palette PNG of the same shot has about 190 KB.
// The module is pure: no file I/O and no timers. It uses only node:zlib (no npm dependency).
import { deflateSync, inflateSync } from "node:zlib";

/** The size limit of one screenshot: 400 KB, read as 400000 bytes. */
export const MAX_SHOT_BYTES = 400000;

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  /** 3 = RGB, 4 = RGBA. */
  readonly channels: 3 | 4;
  /** Row-major pixels, no filter bytes. */
  readonly pixels: Uint8Array;
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU32(bytes: Uint8Array, off: number): number {
  return ((bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!) >>> 0;
}

function writeU32(bytes: Uint8Array, off: number, value: number): void {
  bytes[off] = (value >>> 24) & 0xff;
  bytes[off + 1] = (value >>> 16) & 0xff;
  bytes[off + 2] = (value >>> 8) & 0xff;
  bytes[off + 3] = value & 0xff;
}

function chunkType(bytes: Uint8Array, off: number): string {
  return String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!);
}

function hasSignature(png: Uint8Array): boolean {
  if (png.length < SIGNATURE.length) return false;
  return SIGNATURE.every((b, i) => png[i] === b);
}

/** Reads only the signature and the IHDR chunk. */
export function readPngSize(png: Uint8Array): { width: number; height: number } {
  if (!hasSignature(png) || png.length < 8 + 8 + 13 || chunkType(png, 12) !== "IHDR") {
    throw new Error("not a PNG");
  }
  return { width: readU32(png, 16), height: readU32(png, 20) };
}

interface PngChunk {
  readonly type: string;
  readonly data: Uint8Array;
}

/** Splits a PNG into its chunks and checks the CRC of each chunk. */
function readChunks(png: Uint8Array): PngChunk[] {
  if (!hasSignature(png)) throw new Error("not a PNG");
  const chunks: PngChunk[] = [];
  let off = 8;
  while (off < png.length) {
    if (off + 12 > png.length) throw new Error("PNG: truncated chunk");
    const len = readU32(png, off);
    const end = off + 12 + len;
    if (end > png.length) throw new Error("PNG: truncated chunk");
    const type = chunkType(png, off + 4);
    const crc = readU32(png, off + 8 + len);
    if (crc32(png, off + 4, off + 8 + len) !== crc) throw new Error(`PNG: CRC mismatch in chunk ${type}`);
    chunks.push({ type, data: png.subarray(off + 8, off + 8 + len) });
    off = end;
    if (type === "IEND") break;
  }
  return chunks;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Removes the filter of each row. Returns the raw bytes, row-major, without filter bytes. */
function unfilter(raw: Uint8Array, height: number, rowBytes: number, bpp: number): Uint8Array {
  if (raw.length < height * (rowBytes + 1)) throw new Error("PNG: image data is too short");
  const out = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)]!;
    const src = y * (rowBytes + 1) + 1;
    const dst = y * rowBytes;
    const prev = dst - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const v = raw[src + x]!;
      const a = x >= bpp ? out[dst + x - bpp]! : 0;
      const b = y > 0 ? out[prev + x]! : 0;
      let pred: number;
      switch (filter) {
        case 0:
          pred = 0;
          break;
        case 1:
          pred = a;
          break;
        case 2:
          pred = b;
          break;
        case 3:
          pred = (a + b) >> 1;
          break;
        case 4: {
          const c = x >= bpp && y > 0 ? out[prev + x - bpp]! : 0;
          pred = paeth(a, b, c);
          break;
        }
        default:
          throw new Error(`PNG: unknown filter type ${filter} in row ${y}`);
      }
      out[dst + x] = (v + pred) & 0xff;
    }
  }
  return out;
}

/** Decodes an 8-bit, non-interlaced PNG of colour type 2 (RGB), 3 (palette, expanded to RGB) or 6 (RGBA). */
export function decodePng(png: Uint8Array): DecodedPng {
  const chunks = readChunks(png);
  const head = chunks[0];
  if (!head || head.type !== "IHDR" || head.data.length !== 13) throw new Error("not a PNG");
  const width = readU32(head.data, 0);
  const height = readU32(head.data, 4);
  const bitDepth = head.data[8]!;
  const colourType = head.data[9]!;
  const interlace = head.data[12]!;
  if (bitDepth !== 8) throw new Error(`PNG: bit depth ${bitDepth} is not supported`);
  if (interlace !== 0) throw new Error(`PNG: interlace ${interlace} is not supported`);
  let bpp: number;
  if (colourType === 2) bpp = 3;
  else if (colourType === 6) bpp = 4;
  else if (colourType === 3) bpp = 1;
  else throw new Error(`PNG: colour type ${colourType} is not supported`);

  const idat = concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.data));
  if (idat.length === 0) throw new Error("PNG: no IDAT chunk");
  const raw = new Uint8Array(inflateSync(idat));
  const data = unfilter(raw, height, width * bpp, bpp);

  if (colourType === 2) return { width, height, channels: 3, pixels: data };
  if (colourType === 6) return { width, height, channels: 4, pixels: data };

  const plte = chunks.find((c) => c.type === "PLTE");
  if (!plte || plte.data.length % 3 !== 0 || plte.data.length === 0) throw new Error("PNG: palette image without a valid PLTE");
  const entries = plte.data.length / 3;
  const pixels = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    const k = data[p]!;
    if (k >= entries) throw new Error(`PNG: palette index ${k} is out of range`);
    pixels[p * 3] = plte.data[k * 3]!;
    pixels[p * 3 + 1] = plte.data[k * 3 + 1]!;
    pixels[p * 3 + 2] = plte.data[k * 3 + 2]!;
  }
  return { width, height, channels: 3, pixels };
}

/** Packs each pixel as 0xRRGGBB. Throws for an RGBA pixel with alpha other than 255. */
function packColours(image: DecodedPng): Uint32Array {
  const count = image.width * image.height;
  const ch = image.channels;
  if (image.pixels.length < count * ch) throw new Error("PNG: pixel data is too short");
  const keys = new Uint32Array(count);
  for (let p = 0; p < count; p++) {
    const i = p * ch;
    if (ch === 4 && image.pixels[i + 3] !== 255) throw new Error(`PNG: pixel ${p} has alpha other than 255`);
    keys[p] = ((image.pixels[i]! << 16) | (image.pixels[i + 1]! << 8) | image.pixels[i + 2]!) >>> 0;
  }
  return keys;
}

function channelOf(key: number, channel: number): number {
  return (key >>> (16 - channel * 8)) & 0xff;
}

interface Box {
  start: number;
  end: number;
}

/**
 * Median cut over the distinct colours. `colours` is sorted and has no duplicates; `counts` holds the pixel count of each.
 * Returns the palette (RGB triples) and the box index of each distinct colour.
 */
function medianCut(
  colours: Uint32Array,
  counts: Uint32Array,
  maxColours: number,
): { palette: Uint8Array; indexOf: Uint8Array } {
  const order = new Int32Array(colours.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  const boxes: Box[] = [{ start: 0, end: colours.length }];

  while (boxes.length < maxColours) {
    // The box with the most distinct colours. A tie goes to the first box.
    let pick = -1;
    let most = 1;
    boxes.forEach((b, i) => {
      if (b.end - b.start > most) {
        most = b.end - b.start;
        pick = i;
      }
    });
    if (pick < 0) break;
    const box = boxes[pick]!;

    // The channel with the largest value range. A tie goes to the lower channel (R, then G, then B).
    let channel = 0;
    let widest = -1;
    for (let c = 0; c < 3; c++) {
      let lo = 255;
      let hi = 0;
      for (let i = box.start; i < box.end; i++) {
        const v = channelOf(colours[order[i]!]!, c);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo > widest) {
        widest = hi - lo;
        channel = c;
      }
    }

    const part = order.subarray(box.start, box.end);
    part.sort((x, y) => {
      const d = channelOf(colours[x]!, channel) - channelOf(colours[y]!, channel);
      return d !== 0 ? d : colours[x]! - colours[y]!;
    });

    // The pixel-count-weighted median. Both halves keep at least one colour.
    let total = 0;
    for (let i = 0; i < part.length; i++) total += counts[part[i]!]!;
    let cum = 0;
    let split = 1;
    for (let i = 0; i < part.length; i++) {
      cum += counts[part[i]!]!;
      if (cum * 2 >= total) {
        split = i + 1;
        break;
      }
    }
    split = Math.min(Math.max(split, 1), part.length - 1);

    boxes.splice(pick, 1, { start: box.start, end: box.start + split }, { start: box.start + split, end: box.end });
  }

  const palette = new Uint8Array(boxes.length * 3);
  const indexOf = new Uint8Array(colours.length);
  boxes.forEach((b, k) => {
    let n = 0;
    let r = 0;
    let g = 0;
    let bl = 0;
    for (let i = b.start; i < b.end; i++) {
      const u = order[i]!;
      const w = counts[u]!;
      const key = colours[u]!;
      n += w;
      r += channelOf(key, 0) * w;
      g += channelOf(key, 1) * w;
      bl += channelOf(key, 2) * w;
      indexOf[u] = k;
    }
    palette[k * 3] = Math.round(r / n);
    palette[k * 3 + 1] = Math.round(g / n);
    palette[k * 3 + 2] = Math.round(bl / n);
  });
  return { palette, indexOf };
}

/** The position of `key` in the sorted array `sorted`. The key must be in the array. */
function findSorted(sorted: Uint32Array, key: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  writeU32(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/**
 * Encodes an image as an 8-bit palette PNG (colour type 3, filter 0 on each row, zlib level 9).
 * With maxColours distinct colours or fewer, the palette holds the exact colours. Else it uses median cut, with no dithering.
 */
export function encodePalettePng(image: DecodedPng, maxColours = 256): Uint8Array {
  if (!Number.isInteger(maxColours) || maxColours < 2 || maxColours > 256) {
    throw new Error(`maxColours must be an integer from 2 to 256, got ${maxColours}`);
  }
  const { width, height } = image;
  const keys = packColours(image);

  // The distinct colours, sorted, with the pixel count of each.
  const sorted = keys.slice().sort();
  let distinct = 0;
  for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) distinct++;
  const colours = new Uint32Array(distinct);
  const counts = new Uint32Array(distinct);
  let u = -1;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i] !== sorted[i - 1]) {
      u++;
      colours[u] = sorted[i]!;
    }
    counts[u] = counts[u]! + 1;
  }

  let palette: Uint8Array;
  let indexOf: Uint8Array;
  if (distinct <= maxColours) {
    palette = new Uint8Array(distinct * 3);
    indexOf = new Uint8Array(distinct);
    for (let i = 0; i < distinct; i++) {
      palette[i * 3] = channelOf(colours[i]!, 0);
      palette[i * 3 + 1] = channelOf(colours[i]!, 1);
      palette[i * 3 + 2] = channelOf(colours[i]!, 2);
      indexOf[i] = i;
    }
  } else {
    ({ palette, indexOf } = medianCut(colours, counts, maxColours));
  }

  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x] = indexOf[findSorted(colours, keys[y * width + x]!)]!;
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 3;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return concat([
    Uint8Array.from(SIGNATURE),
    makeChunk("IHDR", ihdr),
    makeChunk("PLTE", palette),
    makeChunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
    makeChunk("IEND", new Uint8Array(0)),
  ]);
}

/**
 * Returns the input unchanged if it has maxBytes or fewer. Else it returns a 256-colour palette PNG.
 * The palette result can still be larger than maxBytes: the caller checks the size.
 */
export function shrinkPng(
  png: Uint8Array,
  maxBytes: number = MAX_SHOT_BYTES,
): { png: Uint8Array; method: "original" | "palette" } {
  if (png.length <= maxBytes) return { png, method: "original" };
  return { png: encodePalettePng(decodePng(png)), method: "palette" };
}
