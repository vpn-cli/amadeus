// @vitest-environment node
import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  assertValidMicFrameBytes,
  decodeServerAudioFrame,
  packInt16ToPcm16LeBytes,
} from "./audio-codec.js";

describe("web audio codec (DataView only)", () => {
  it("packs Int16 samples into a valid 640 B little-endian mic frame", () => {
    const samples = new Int16Array(320);
    samples[0] = -32768;
    samples[1] = 32767;
    samples[319] = -1;

    const bytes = assertValidMicFrameBytes(packInt16ToPcm16LeBytes(samples));
    expect(bytes.byteLength).toBe(MIC_FRAME_BYTES);
    expect(bytes[0]).toBe(0x00);
    expect(bytes[1]).toBe(0x80);
    expect(bytes[2]).toBe(0xff);
    expect(bytes[3]).toBe(0x7f);
    expect(bytes[638]).toBe(0xff);
    expect(bytes[639]).toBe(0xff);

    expect(() => assertValidMicFrameBytes(new Uint8Array(639))).toThrow(RangeError);
  });

  it("decodes a 10 B LE agent_audio frame header + 24 kHz PCM16LE payload even at an odd byteOffset", () => {
    const pcm = new Uint8Array(960);
    const view = new DataView(pcm.buffer);
    view.setInt16(0, 16384, true);
    view.setInt16(2, -16384, true);

    const encoded = encodeAgentAudioFrame(
      {
        kind: AGENT_AUDIO_KIND,
        version: PROTOCOL_VERSION,
        turn_id: 7,
        seq: 42,
      },
      pcm,
    );

    const slab = new Uint8Array(encoded.byteLength + 1);
    slab.set(encoded, 1);
    const oddFrame = slab.subarray(1);
    expect(oddFrame.byteOffset % 2).toBe(1);

    const decoded = decodeServerAudioFrame(oddFrame);
    expect(decoded.header).toEqual({
      kind: 1,
      version: 1,
      turn_id: 7,
      seq: 42,
    });
    expect(decoded.samples).toHaveLength(480);
    expect(decoded.samples[0]).toBeCloseTo(0.5, 5);
    expect(decoded.samples[1]).toBeCloseTo(-0.5, 5);
  });

  it("rejects unsupported protocol version in agent_audio header", () => {
    const bad = encodeAgentAudioFrame(
      {
        kind: AGENT_AUDIO_KIND,
        version: 2,
        turn_id: 1,
        seq: 0,
      },
      new Uint8Array(4),
    );
    expect(() => decodeServerAudioFrame(bad)).toThrow(/Unsupported agent_audio protocol version/);
  });
});
