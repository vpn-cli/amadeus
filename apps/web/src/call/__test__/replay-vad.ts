/** The VAD of the browser client (vad-web, Silero v5, the same options) for a replay in Node. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DEFAULT_BARGE_IN_VAD_CONFIG } from "../../audio/vad-detector.js";
import type { ReplayVad, ReplayVadEvent } from "./call-replay.js";

const VAD_FRAME_MS = 32;

export interface ReplayVadModel {
  /** A client VAD with a new state. */
  createVad(): ReplayVad;
  /** The speech probability of each frame of 512 samples. */
  speechProbabilities(pcm: Int16Array): Promise<number[]>;
}

export async function loadReplayVadModel(): Promise<ReplayVadModel> {
  const require = createRequire(import.meta.url);
  const entry = require.resolve("@ricky0123/vad-web");
  const vadRequire = createRequire(entry);
  const ort = vadRequire("onnxruntime-web/wasm");
  ort.env.logLevel = "error";
  ort.env.wasm.numThreads = 1;
  const { Silero } = vadRequire("./models/silero.js");
  const { FrameProcessor } = vadRequire("./frame-processor.js");
  const { Message } = vadRequire("./messages.js");
  const file = readFileSync(path.join(path.dirname(entry), "silero_vad_v5.onnx"));
  const model = await Silero.new(ort, async () => file);

  const names = new Map<unknown, ReplayVadEvent>([
    [Message.SpeechStart, "speech_start"],
    [Message.SpeechRealStart, "speech_real_start"],
    [Message.VADMisfire, "misfire"],
    [Message.SpeechEnd, "speech_end"],
  ]);
  return {
    createVad() {
      const { positiveSpeechThreshold, negativeSpeechThreshold, redemptionMs, preSpeechPadMs, minSpeechMs } =
        DEFAULT_BARGE_IN_VAD_CONFIG;
      const processor = new FrameProcessor(
        model.process,
        model.reset_state,
        {
          positiveSpeechThreshold,
          negativeSpeechThreshold,
          redemptionMs,
          preSpeechPadMs,
          minSpeechMs,
          submitUserSpeechOnPause: false,
        },
        VAD_FRAME_MS,
      );
      processor.resume();
      model.reset_state();
      return async (frame) => {
        const events: ReplayVadEvent[] = [];
        await processor.process(frame, (event: { msg: unknown }) => {
          const name = names.get(event.msg);
          if (name !== undefined) {
            events.push(name);
          }
        });
        return events;
      };
    },
    async speechProbabilities(pcm) {
      model.reset_state();
      const out: number[] = [];
      for (let i = 0; i + 512 <= pcm.length; i += 512) {
        const frame = Float32Array.from(pcm.subarray(i, i + 512), (s) => s / 32768);
        out.push((await model.process(frame)).isSpeech);
      }
      return out;
    },
  };
}
