import { rms } from "../orb/levels.js";

/**
 * A read-only level tap: an AnalyserNode connected in parallel to a source node.
 * The analyser has no output connection, so it is never in the output path.
 */
export interface LevelTap {
  /** RMS of the latest time-domain window, in [0, 1]. */
  readonly readRms: () => number;
  readonly disconnect: () => void;
}

const TAP_FFT_SIZE = 512;

/**
 * Creates a tap on `source`. Returns null if the context cannot create an analyser.
 * A tap failure must never stop a call, so all errors give null.
 */
export function createLevelTap(
  ctx: BaseAudioContext,
  source: AudioNode,
): LevelTap | null {
  try {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = TAP_FFT_SIZE;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    const buffer = new Float32Array(analyser.fftSize);
    let connected = true;
    return {
      readRms: () => {
        if (!connected) {
          return 0;
        }
        analyser.getFloatTimeDomainData(buffer);
        return rms(buffer);
      },
      disconnect: () => {
        if (!connected) {
          return;
        }
        connected = false;
        try {
          source.disconnect(analyser);
        } catch {
          // The source may already be disconnected.
        }
      },
    };
  } catch {
    return null;
  }
}
