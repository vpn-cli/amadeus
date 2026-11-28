import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  AGENT_AUDIO_HEADER_BYTES,
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  decodeAgentAudioFrame,
  encodeAgentAudioFrame,
  pcm16LeToFloat32,
} from "./index.js";

describe("protocol binary codec", () => {
  it("exports expected protocol constants", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MIC_FRAME_BYTES).toBe(640);
    expect(AGENT_AUDIO_HEADER_BYTES).toBe(10);
    expect(AGENT_AUDIO_KIND).toBe(1);
  });

  it("encodes and decodes a golden 10-byte little-endian header", () => {
    const pcm = new Uint8Array([0x00, 0x80, 0xff, 0x7f]); // -32768, 32767
    const encoded = encodeAgentAudioFrame(
      {
        kind: AGENT_AUDIO_KIND,
        version: PROTOCOL_VERSION,
        turn_id: 0x01020304,
        seq: 0x05060708,
      },
      pcm,
    );

    expect(Array.from(encoded)).toEqual([
      0x01, // kind = 1
      0x01, // version = 1
      0x04, 0x03, 0x02, 0x01, // turn_id = 0x01020304 LE
      0x08, 0x07, 0x06, 0x05, // seq = 0x05060708 LE
      0x00, 0x80, 0xff, 0x7f, // pcm24k
    ]);

    const decoded = decodeAgentAudioFrame(encoded);
    expect(decoded.header).toEqual({
      kind: 1,
      version: 1,
      turn_id: 0x01020304,
      seq: 0x05060708,
    });
    expect(Array.from(decoded.pcm24k)).toEqual(Array.from(pcm));

    // Also accept raw ArrayBuffer
    const copyAb = Uint8Array.from(encoded).buffer;
    expect(decodeAgentAudioFrame(copyAb).header).toEqual(decoded.header);
  });

  it("decodes a frame sitting at an odd byteOffset inside a larger Node Buffer without throwing", () => {
    const pcm = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0xff, 0x7f, 0x00, 0x80]);
    const encoded = encodeAgentAudioFrame(
      {
        kind: AGENT_AUDIO_KIND,
        version: PROTOCOL_VERSION,
        turn_id: 42,
        seq: 7,
      },
      pcm,
    );

    const slab = Buffer.alloc(encoded.byteLength + 1, 0xaa);
    const oddSlice = slab.subarray(1);
    expect(oddSlice.byteOffset % 2).toBe(1);
    oddSlice.set(encoded, 0);

    const decoded = decodeAgentAudioFrame(oddSlice);
    expect(decoded.header).toEqual({
      kind: 1,
      version: 1,
      turn_id: 42,
      seq: 7,
    });
    expect(Array.from(decoded.pcm24k)).toEqual(Array.from(pcm));

    const floatSamples = pcm16LeToFloat32(decoded.pcm24k);
    expect(floatSamples.length).toBe(4);
    expect(floatSamples[0]).toBe(0);
    expect(floatSamples[1]).toBe(-1 / 32768);
    expect(floatSamples[2]).toBe(32767 / 32768);
    expect(floatSamples[3]).toBe(-1);
  });

  it("converts PCM16LE boundary values -32768, -1, 0, 32767 accurately", () => {
    const bytes = new Uint8Array(8);
    const view = new DataView(bytes.buffer);
    view.setInt16(0, -32768, true);
    view.setInt16(2, -1, true);
    view.setInt16(4, 0, true);
    view.setInt16(6, 32767, true);

    const out = pcm16LeToFloat32(bytes);
    expect(out.length).toBe(4);
    expect(out[0]).toBe(-1);
    expect(out[1]).toBe(-1 / 32768);
    expect(out[2]).toBe(0);
    expect(out[3]).toBe(32767 / 32768);

    expect(() => pcm16LeToFloat32(new Uint8Array(3))).toThrow();
  });

  it("validates encodeAgentAudioFrame inputs (non-int/out-of-u32 turn_id/seq and odd PCM)", () => {
    const validPcm = new Uint8Array(4);
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: -1, seq: 0 },
        validPcm,
      ),
    ).toThrow();
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: 1.5, seq: 0 },
        validPcm,
      ),
    ).toThrow();
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: 0x1_0000_0000, seq: 0 },
        validPcm,
      ),
    ).toThrow();
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: 1, seq: -1 },
        validPcm,
      ),
    ).toThrow();
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: 1, seq: 2.25 },
        validPcm,
      ),
    ).toThrow();
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: 1, seq: 0x1_0000_0000 },
        validPcm,
      ),
    ).toThrow();
    expect(() =>
      encodeAgentAudioFrame(
        { kind: 1, version: 1, turn_id: 1, seq: 0 },
        new Uint8Array(3),
      ),
    ).toThrow();
  });

  it("rejects frames shorter than 10 B or with kind !== 1, while returning version for client inspection", () => {
    expect(() => decodeAgentAudioFrame(new Uint8Array(0))).toThrow();
    expect(() => decodeAgentAudioFrame(new Uint8Array(9))).toThrow();

    const wrongKind = new Uint8Array(12);
    wrongKind[0] = 2;
    wrongKind[1] = 1;
    expect(() => decodeAgentAudioFrame(wrongKind)).toThrow();

    const zeroKind = new Uint8Array(12);
    zeroKind[0] = 0;
    zeroKind[1] = 1;
    expect(() => decodeAgentAudioFrame(zeroKind)).toThrow();

    // Unsupported version (e.g. 2) is returned rather than rejected
    const futureVersion = encodeAgentAudioFrame(
      { kind: 1, version: 2, turn_id: 9, seq: 3 },
      new Uint8Array([0x01, 0x00]),
    );
    const decoded = decodeAgentAudioFrame(futureVersion);
    expect(decoded.header).toEqual({
      kind: 1,
      version: 2,
      turn_id: 9,
      seq: 3,
    });
    expect(Array.from(decoded.pcm24k)).toEqual([0x01, 0x00]);
  });
});
