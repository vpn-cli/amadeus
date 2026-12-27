// @vitest-environment node
// Locked test of run 20261227-0627-shots, subtask S1. Do not change this file.
// The tests build each input PNG here with node:zlib, so they do not depend on the decoder under test.
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  MAX_SHOT_BYTES,
  decodePng,
  encodePalettePng,
  readPngSize,
  shrinkPng,
  type DecodedPng,
} from "./png-shrink.js";

const SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([len, typeAndData, crc]);
}

function ihdr(width: number, height: number, colourType: number, bitDepth = 8, interlace = 0): Buffer {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = bitDepth;
  d[9] = colourType;
  d[10] = 0;
  d[11] = 0;
  d[12] = interlace;
  return d;
}

/** Applies PNG filter `type` to one row of raw bytes. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array, bpp: number): Buffer {
  const out = Buffer.alloc(cur.length + 1);
  out[0] = type;
  for (let x = 0; x < cur.length; x++) {
    const a = x >= bpp ? cur[x - bpp]! : 0;
    const b = prev[x]!;
    const c = x >= bpp ? prev[x - bpp]! : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[x + 1] = (cur[x]! - pred) & 0xff;
  }
  return out;
}

interface BuildOptions {
  width: number;
  height: number;
  colourType: number;
  /** Raw unfiltered bytes, row-major, height * rowBytes. */
  data: Uint8Array;
  bpp: number;
  filters?: (y: number) => number;
  plte?: Uint8Array;
  bitDepth?: number;
  interlace?: number;
  /** Number of IDAT chunks to split the compressed stream into. */
  idatParts?: number;
}

function buildPng(o: BuildOptions): Buffer {
  const rowBytes = o.data.length / o.height;
  const rows: Buffer[] = [];
  let prev: Uint8Array = new Uint8Array(rowBytes);
  for (let y = 0; y < o.height; y++) {
    const cur = o.data.subarray(y * rowBytes, (y + 1) * rowBytes);
    rows.push(filterRow(o.filters ? o.filters(y) : 0, cur, prev, o.bpp));
    prev = cur;
  }
  const z = zlib.deflateSync(Buffer.concat(rows));
  const parts = o.idatParts ?? 1;
  const idats: Buffer[] = [];
  const step = Math.ceil(z.length / parts);
  for (let i = 0; i < parts; i++) idats.push(chunk("IDAT", z.subarray(i * step, Math.min(z.length, (i + 1) * step))));
  return Buffer.concat([
    Buffer.from(SIGNATURE),
    chunk("IHDR", ihdr(o.width, o.height, o.colourType, o.bitDepth ?? 8, o.interlace ?? 0)),
    ...(o.plte ? [chunk("PLTE", o.plte)] : []),
    ...idats,
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** Deterministic pseudo-random bytes (LCG), so that each run uses the same input. */
function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

interface Chunk {
  type: string;
  data: Buffer;
}

/** Splits a PNG into chunks (test-side parser). */
function chunksOf(png: Uint8Array): Chunk[] {
  const buf = Buffer.from(png);
  expect(sameBytes(buf.subarray(0, 8), SIGNATURE)).toBe(true);
  const out: Chunk[] = [];
  let off = 8;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    out.push({ type: buf.toString("latin1", off + 4, off + 8), data: buf.subarray(off + 8, off + 8 + len) });
    off += 12 + len;
  }
  return out;
}

/** An RGB image with `distinct` colours or more (a gradient). */
function gradient(width: number, height: number): DecodedPng {
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      pixels[i] = (x * 4) & 0xff;
      pixels[i + 1] = (y * 4) & 0xff;
      pixels[i + 2] = 128;
    }
  }
  return { width, height, channels: 3, pixels };
}

/** An RGB image with exactly `colours` distinct colours (colours <= 256). */
function fewColours(width: number, height: number, colours: number): DecodedPng {
  const pixels = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    const k = (p * 7) % colours;
    pixels[p * 3] = k;
    pixels[p * 3 + 1] = (k * 3) & 0xff;
    pixels[p * 3 + 2] = 255 - k;
  }
  return { width, height, channels: 3, pixels };
}

function distinctColours(img: DecodedPng): number {
  const set = new Set<number>();
  for (let p = 0; p < img.width * img.height; p++) {
    const i = p * img.channels;
    set.add((img.pixels[i]! << 16) | (img.pixels[i + 1]! << 8) | img.pixels[i + 2]!);
  }
  return set.size;
}

describe("MAX_SHOT_BYTES", () => {
  it("is 400000 bytes", () => {
    expect(MAX_SHOT_BYTES).toBe(400000);
  });
});

describe("readPngSize", () => {
  it("gives the width and the height of the IHDR chunk", () => {
    const png = buildPng({ width: 7, height: 3, colourType: 2, bpp: 3, data: bytes(7 * 3 * 3, 1) });
    expect(readPngSize(png)).toEqual({ width: 7, height: 3 });
  });

  it("throws 'not a PNG' for a wrong signature", () => {
    const png = buildPng({ width: 2, height: 2, colourType: 2, bpp: 3, data: bytes(12, 2) });
    png[1] = 0x51;
    expect(() => readPngSize(png)).toThrow(/not a PNG/);
  });

  it("throws 'not a PNG' if the first chunk is not IHDR", () => {
    const png = Buffer.concat([Buffer.from(SIGNATURE), chunk("IEND", new Uint8Array(0))]);
    expect(() => readPngSize(png)).toThrow(/not a PNG/);
  });
});

describe("decodePng", () => {
  it("decodes an RGB PNG whose rows use each filter type 0, 1, 2, 3 and 4", () => {
    const width = 9;
    const height = 10;
    const data = bytes(width * height * 3, 3);
    const png = buildPng({ width, height, colourType: 2, bpp: 3, data, filters: (y) => y % 5 });
    const img = decodePng(png);
    expect(img.width).toBe(width);
    expect(img.height).toBe(height);
    expect(img.channels).toBe(3);
    expect(sameBytes(img.pixels, data)).toBe(true);
  });

  it("decodes colour type 6 (RGBA) to 4 channels, with each filter type", () => {
    const width = 6;
    const height = 5;
    const data = bytes(width * height * 4, 4);
    const png = buildPng({ width, height, colourType: 6, bpp: 4, data, filters: (y) => (y + 2) % 5 });
    const img = decodePng(png);
    expect(img.channels).toBe(4);
    expect(img.width).toBe(width);
    expect(img.height).toBe(height);
    expect(sameBytes(img.pixels, data)).toBe(true);
  });

  it("decodes colour type 3 (palette) and expands it to RGB", () => {
    const width = 5;
    const height = 4;
    const plte = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 200, 210, 220]);
    const idx = Uint8Array.from(Array.from({ length: width * height }, (_, i) => (i * 3) % 4));
    const png = buildPng({ width, height, colourType: 3, bpp: 1, data: idx, plte, filters: (y) => y % 5 });
    const img = decodePng(png);
    expect(img.channels).toBe(3);
    expect(img.width).toBe(width);
    expect(img.height).toBe(height);
    const expected = new Uint8Array(width * height * 3);
    idx.forEach((k, p) => expected.set(plte.subarray(k * 3, k * 3 + 3), p * 3));
    expect(sameBytes(img.pixels, expected)).toBe(true);
  });

  it("concatenates all IDAT chunks", () => {
    const width = 8;
    const height = 8;
    const data = bytes(width * height * 3, 5);
    const png = buildPng({ width, height, colourType: 2, bpp: 3, data, filters: (y) => y % 5, idatParts: 3 });
    expect(chunksOf(png).filter((c) => c.type === "IDAT")).toHaveLength(3);
    expect(sameBytes(decodePng(png).pixels, data)).toBe(true);
  });

  it("throws for a CRC mismatch", () => {
    const png = buildPng({ width: 4, height: 4, colourType: 2, bpp: 3, data: bytes(48, 6) });
    // The last 4 bytes of the IHDR chunk (offset 8 + 4 + 4 + 13) are its CRC.
    png[8 + 4 + 4 + 13] = png[8 + 4 + 4 + 13]! ^ 0xff;
    expect(() => decodePng(png)).toThrow();
  });

  it("throws for a CRC mismatch in an IDAT chunk", () => {
    const png = buildPng({ width: 4, height: 4, colourType: 2, bpp: 3, data: bytes(48, 7) });
    const iendStart = png.length - 12;
    png[iendStart - 1] = png[iendStart - 1]! ^ 0x01; // last CRC byte of the IDAT chunk
    expect(() => decodePng(png)).toThrow();
  });

  it("throws for bit depth 16", () => {
    const png = buildPng({ width: 3, height: 2, colourType: 2, bpp: 6, data: bytes(3 * 2 * 6, 8), bitDepth: 16 });
    expect(() => decodePng(png)).toThrow();
  });

  it("throws for interlace 1", () => {
    const png = buildPng({ width: 3, height: 2, colourType: 2, bpp: 3, data: bytes(18, 9), interlace: 1 });
    expect(() => decodePng(png)).toThrow();
  });

  it("throws for a wrong signature", () => {
    const png = buildPng({ width: 3, height: 2, colourType: 2, bpp: 3, data: bytes(18, 10) });
    png[0] = 0;
    expect(() => decodePng(png)).toThrow();
  });

  it("throws for an unknown colour type", () => {
    const png = buildPng({ width: 3, height: 2, colourType: 5, bpp: 3, data: bytes(18, 11) });
    expect(() => decodePng(png)).toThrow();
  });

  it("throws for an unknown filter type", () => {
    const png = buildPng({ width: 3, height: 2, colourType: 2, bpp: 3, data: bytes(18, 12), filters: () => 5 });
    expect(() => decodePng(png)).toThrow();
  });
});

describe("encodePalettePng", () => {
  it("writes colour type 3, bit depth 8, interlace 0, chunks IHDR PLTE IDAT IEND and filter 0 on each row", () => {
    const img = fewColours(20, 10, 50);
    const png = encodePalettePng(img);
    const chunks = chunksOf(png);
    expect(chunks.map((c) => c.type)).toEqual(["IHDR", "PLTE", "IDAT", "IEND"]);
    const h = chunks[0]!.data;
    expect(h.readUInt32BE(0)).toBe(20);
    expect(h.readUInt32BE(4)).toBe(10);
    expect(h[8]).toBe(8);
    expect(h[9]).toBe(3);
    expect(h[12]).toBe(0);
    const raw = zlib.inflateSync(chunks[2]!.data);
    expect(raw.length).toBe(10 * (1 + 20));
    for (let y = 0; y < 10; y++) expect(raw[y * 21]).toBe(0);
  });

  it("is lossless when the image has 256 colours or fewer", () => {
    const img = fewColours(32, 16, 256);
    expect(distinctColours(img)).toBe(256);
    const out = decodePng(encodePalettePng(img));
    expect(out.width).toBe(32);
    expect(out.height).toBe(16);
    expect(out.channels).toBe(3);
    expect(sameBytes(out.pixels, img.pixels)).toBe(true);
  });

  it("is lossless for an RGBA image with alpha 255 and few colours, and returns RGB", () => {
    const rgb = fewColours(8, 8, 12);
    const rgba = new Uint8Array(8 * 8 * 4);
    for (let p = 0; p < 64; p++) {
      rgba.set(rgb.pixels.subarray(p * 3, p * 3 + 3), p * 4);
      rgba[p * 4 + 3] = 255;
    }
    const out = decodePng(encodePalettePng({ width: 8, height: 8, channels: 4, pixels: rgba }));
    expect(out.channels).toBe(3);
    expect(sameBytes(out.pixels, rgb.pixels)).toBe(true);
  });

  it("throws for an RGBA pixel with alpha other than 255", () => {
    const rgba = new Uint8Array(2 * 2 * 4).fill(255);
    rgba[7] = 128;
    expect(() => encodePalettePng({ width: 2, height: 2, channels: 4, pixels: rgba })).toThrow();
  });

  it("gives a PLTE of at most 256 entries for more than 256 colours, with the same width and height", () => {
    const img = gradient(64, 64);
    expect(distinctColours(img)).toBeGreaterThan(256);
    const png = encodePalettePng(img);
    const plte = chunksOf(png).find((c) => c.type === "PLTE")!;
    expect(plte.data.length % 3).toBe(0);
    expect(plte.data.length).toBeLessThanOrEqual(768);
    const out = decodePng(png);
    expect(out.width).toBe(64);
    expect(out.height).toBe(64);
    // Median cut keeps each colour near its source colour.
    let maxErr = 0;
    for (let p = 0; p < 64 * 64; p++) {
      for (let c = 0; c < 3; c++) maxErr = Math.max(maxErr, Math.abs(out.pixels[p * 3 + c]! - img.pixels[p * 3 + c]!));
    }
    expect(maxErr).toBeLessThanOrEqual(32);
  });

  it("obeys maxColours", () => {
    const png = encodePalettePng(gradient(64, 64), 16);
    const plte = chunksOf(png).find((c) => c.type === "PLTE")!;
    expect(plte.data.length).toBeLessThanOrEqual(16 * 3);
    expect(distinctColours(decodePng(png))).toBeLessThanOrEqual(16);
  });

  it("throws for maxColours outside 2 to 256", () => {
    expect(() => encodePalettePng(gradient(4, 4), 1)).toThrow();
    expect(() => encodePalettePng(gradient(4, 4), 257)).toThrow();
  });

  it("is deterministic: 2 calls give equal bytes", () => {
    const img = gradient(48, 40);
    expect(sameBytes(encodePalettePng(img), encodePalettePng(img))).toBe(true);
  });
});

describe("shrinkPng", () => {
  const noisy = (): Buffer =>
    buildPng({ width: 40, height: 30, colourType: 2, bpp: 3, data: bytes(40 * 30 * 3, 13) });

  it("returns the input bytes and method 'original' when the input is maxBytes or smaller", () => {
    const png = noisy();
    const same = shrinkPng(png, png.length);
    expect(same.method).toBe("original");
    expect(sameBytes(same.png, png)).toBe(true);
    const larger = shrinkPng(png, png.length + 1);
    expect(larger.method).toBe("original");
    expect(sameBytes(larger.png, png)).toBe(true);
  });

  it("uses MAX_SHOT_BYTES as the default limit", () => {
    const png = noisy();
    expect(png.length).toBeLessThan(MAX_SHOT_BYTES);
    const r = shrinkPng(png);
    expect(r.method).toBe("original");
    expect(sameBytes(r.png, png)).toBe(true);
  });

  it("returns a palette PNG and method 'palette' when the input is larger than maxBytes", () => {
    const png = noisy();
    const r = shrinkPng(png, png.length - 1);
    expect(r.method).toBe("palette");
    const chunks = chunksOf(r.png);
    expect(chunks[0]!.data[9]).toBe(3);
    const out = decodePng(r.png);
    expect(out.width).toBe(40);
    expect(out.height).toBe(30);
  });
});
