import { SttClipTranscriber, TtsTextSynthesizer } from "./adapter-clients.js";
import type { ClipTranscriber, TextSynthesizer } from "./round-trip.js";

/** The providers and models of a live speech run: the STT and the agent voice of the app. */
export const SPEECH_LIVE_TARGET = {
  stt: { provider: "deepgram", model: "nova-3" },
  tts: { provider: "deepgram", model: "aura-2-phoebe-en" },
} as const;

/** The only environment variable that a live speech run reads. */
export const SPEECH_LIVE_KEY_ENV = "DEEPGRAM_API_KEY";

/** The live run cannot start because its configuration is not complete. */
export class SpeechLiveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeechLiveConfigError";
  }
}

export interface SpeechLiveClients {
  readonly transcriber: ClipTranscriber;
  readonly synthesizer: TextSynthesizer;
  close(): Promise<void>;
}

/**
 * Makes the Deepgram clients of a live speech run. The function opens no socket: the first
 * `transcribe` or `synthesize` call opens the session. The vendor adapters stay in apps/server.
 */
export async function createLiveSpeechClients(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly pace?: number } = {},
): Promise<SpeechLiveClients> {
  const apiKey = env[SPEECH_LIVE_KEY_ENV]?.trim() ?? "";
  if (apiKey === "") {
    throw new SpeechLiveConfigError(`Missing required environment variable: ${SPEECH_LIVE_KEY_ENV}`);
  }

  const [{ DeepgramSttAdapter }, { DeepgramTtsAdapter }] = await Promise.all([
    import("@amadeus/server/src/adapters/stt/deepgram.js"),
    import("@amadeus/server/src/adapters/tts/deepgram.js"),
  ]);
  const sttAdapter = new DeepgramSttAdapter({ apiKey, model: SPEECH_LIVE_TARGET.stt.model });
  const ttsAdapter = new DeepgramTtsAdapter({ apiKey, model: SPEECH_LIVE_TARGET.tts.model });

  const transcriber = new SttClipTranscriber(sttAdapter, options.pace === undefined ? {} : { pace: options.pace });
  const synthesizer = new TtsTextSynthesizer(ttsAdapter);
  return {
    transcriber,
    synthesizer,
    async close(): Promise<void> {
      await Promise.all([transcriber.close(), synthesizer.close()]);
    },
  };
}
