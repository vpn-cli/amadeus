export const PROTOCOL_VERSION = 1 as const;
export const MIC_FRAME_BYTES = 640; // 320 samples * 2 bytes (20 ms @ 16 kHz mono)
export const AGENT_AUDIO_HEADER_BYTES = 10;
export const AGENT_AUDIO_KIND = 1 as const;

const U8_MAX = 0xff;
const U32_MAX = 0xffff_ffff;

export interface AgentAudioHeader {
  kind: typeof AGENT_AUDIO_KIND;
  version: number;
  turn_id: number;
  seq: number;
}

function assertUintRange(value: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(
      `Invalid ${label}: expected integer in [0, ${max}], got ${String(value)}`,
    );
  }
}

export function encodeAgentAudioFrame(
  header: AgentAudioHeader,
  pcm24k: Uint8Array,
): Uint8Array {
  if (header.kind !== AGENT_AUDIO_KIND) {
    throw new RangeError(
      `Invalid agent_audio kind: expected ${AGENT_AUDIO_KIND}, got ${String(header.kind)}`,
    );
  }
  assertUintRange(header.version, U8_MAX, "version");
  assertUintRange(header.turn_id, U32_MAX, "turn_id");
  assertUintRange(header.seq, U32_MAX, "seq");

  if (pcm24k.byteLength % 2 !== 0) {
    throw new RangeError(
      `Invalid PCM16LE payload byteLength: expected even length, got ${pcm24k.byteLength}`,
    );
  }

  const frame = new Uint8Array(AGENT_AUDIO_HEADER_BYTES + pcm24k.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint8(0, header.kind);
  view.setUint8(1, header.version);
  view.setUint32(2, header.turn_id, true);
  view.setUint32(6, header.seq, true);
  frame.set(pcm24k, AGENT_AUDIO_HEADER_BYTES);
  return frame;
}

export function decodeAgentAudioFrame(frame: ArrayBuffer | Uint8Array): {
  header: AgentAudioHeader;
  pcm24k: Uint8Array;
} {
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (bytes.byteLength < AGENT_AUDIO_HEADER_BYTES) {
    throw new RangeError(
      `Invalid agent_audio frame length: expected >= ${AGENT_AUDIO_HEADER_BYTES}, got ${bytes.byteLength}`,
    );
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    AGENT_AUDIO_HEADER_BYTES,
  );
  const kind = view.getUint8(0);
  if (kind !== AGENT_AUDIO_KIND) {
    throw new Error(
      `Invalid agent_audio kind: expected ${AGENT_AUDIO_KIND}, got ${kind}`,
    );
  }

  const version = view.getUint8(1);
  const turn_id = view.getUint32(2, true);
  const seq = view.getUint32(6, true);

  return {
    header: {
      kind: AGENT_AUDIO_KIND,
      version,
      turn_id,
      seq,
    },
    pcm24k: bytes.subarray(AGENT_AUDIO_HEADER_BYTES),
  };
}

export function pcm16LeToFloat32(buf: Uint8Array): Float32Array {
  if (buf.byteLength % 2 !== 0) {
    throw new RangeError(
      `Invalid PCM16LE buffer byteLength: expected even length, got ${buf.byteLength}`,
    );
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const samples = new Float32Array(buf.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}
