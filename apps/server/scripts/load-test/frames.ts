/**
 * The fixture frames and the frame schedule of the load test.
 * Pure code: no I/O, no timer and no clock. Each time value is in milliseconds.
 */
import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";

/** The period of the mic frames. */
export const FRAME_MS = 20;

const FIXTURE_SAMPLE_RATE = 16000;
const FIXTURE_CHANNELS = 1;
const SAMPLES_PER_FRAME = MIC_FRAME_BYTES / 2;

/** A fixture WAV that the load test cannot send. */
export class FixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureError";
  }
}

/** The mic frames of one fixture WAV. */
export interface FixtureFrames {
  readonly frames: readonly Uint8Array[];
  readonly durationMs: number;
}

/**
 * Cuts a WAV (pcm16, 16000 Hz, 1 channel) into 640 B frames of PCM16LE.
 * A last part of less than 640 B is dropped.
 * @throws FixtureError if the WAV does not parse, has a different format or has no full frame.
 */
export function wavToFrames(wavBytes: Uint8Array): FixtureFrames {
  let parsed: ReturnType<typeof parseWav>;
  try {
    parsed = parseWav(wavBytes);
  } catch (error) {
    throw new FixtureError(`fixture WAV does not parse: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    parsed.format !== "pcm16" ||
    parsed.sampleRate !== FIXTURE_SAMPLE_RATE ||
    parsed.channels !== FIXTURE_CHANNELS
  ) {
    throw new FixtureError(
      `fixture WAV must be pcm16, ${FIXTURE_SAMPLE_RATE} Hz, ${FIXTURE_CHANNELS} channel; found ${parsed.format}, ${parsed.sampleRate} Hz, ${parsed.channels} channels`,
    );
  }

  const samples = parsed.samples;
  const frameCount = Math.floor(samples.length / SAMPLES_PER_FRAME);
  if (frameCount === 0) {
    throw new FixtureError(
      `fixture WAV has no full frame: ${samples.length} samples, a frame needs ${SAMPLES_PER_FRAME}`,
    );
  }

  const frames: Uint8Array[] = [];
  for (let f = 0; f < frameCount; f += 1) {
    const frame = new Uint8Array(MIC_FRAME_BYTES);
    const view = new DataView(frame.buffer);
    const start = f * SAMPLES_PER_FRAME;
    for (let i = 0; i < SAMPLES_PER_FRAME; i += 1) {
      view.setInt16(i * 2, samples[start + i] ?? 0, true);
    }
    frames.push(frame);
  }
  return { frames, durationMs: frames.length * FRAME_MS };
}

/** The phase of the 20 ms grid of a call, so that the calls do not send at the same time. */
export function framePhaseMs(callIndex: number, calls: number): number {
  return (callIndex * FRAME_MS) / calls;
}

/** The first fixture frame of a call, so that the calls do not speak at the same time. */
export function fixtureOffset(callIndex: number, calls: number, frameCount: number): number {
  return Math.floor((callIndex * frameCount) / calls);
}

/** The start delay of a call in the ramp. */
export function rampDelayMs(callIndex: number, calls: number, rampMs: number): number {
  return (callIndex * rampMs) / calls;
}

/** The first point of the grid of the call (epochMs + phaseMs + k * 20) at or after readyAtMs. */
export function firstFrameDueMs(readyAtMs: number, epochMs: number, phaseMs: number): number {
  return epochMs + phaseMs + Math.ceil((readyAtMs - epochMs - phaseMs) / FRAME_MS) * FRAME_MS;
}
