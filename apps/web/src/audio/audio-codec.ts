import {
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  decodeAgentAudioFrame,
  pcm16LeToFloat32,
  type AgentAudioHeader,
} from "@amadeus/protocol";

export interface DecodedServerAudioFrame {
  readonly header: AgentAudioHeader;
  readonly samples: Float32Array;
}

/**
 * Ensures an outbound mic frame matches the pinned 640 B PCM16LE 16 kHz contract.
 */
export function assertValidMicFrameBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength !== MIC_FRAME_BYTES) {
    throw new RangeError(
      `Expected ${MIC_FRAME_BYTES}-byte mic frame, got ${bytes.byteLength}`,
    );
  }
  return bytes;
}

/**
 * Packs Int16 samples into little-endian bytes using DataView only.
 */
export function packInt16ToPcm16LeBytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return out;
}

/**
 * Decodes a server agent_audio binary frame (10 B LE header + 24 kHz PCM16LE)
 * using DataView only and verifies protocol version.
 */
export function decodeServerAudioFrame(
  frame: ArrayBuffer | Uint8Array,
): DecodedServerAudioFrame {
  const { header, pcm24k } = decodeAgentAudioFrame(frame);
  if (header.version !== PROTOCOL_VERSION) {
    throw new Error(
      `Unsupported agent_audio protocol version: expected ${PROTOCOL_VERSION}, got ${header.version}`,
    );
  }
  return {
    header,
    samples: pcm16LeToFloat32(pcm24k),
  };
}
