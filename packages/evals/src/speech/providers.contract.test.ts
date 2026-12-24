// Locked contract test of run 20261224-0232-speech, subtask S1. The verifier wrote it before the code.
// Do not change this file. It tests the rules P-1 to P-4 of the plan. It never calls transcribe or synthesize.
import { DEFAULT_TTS_MODEL } from "@amadeus/server/src/adapters/tts/deepgram.js";
import { describe, expect, it } from "vitest";
import { createLiveSpeechClients, SPEECH_LIVE_KEY_ENV, SPEECH_LIVE_TARGET, SpeechLiveConfigError } from "./providers.js";

const MISSING_KEY_MESSAGE = "Missing required environment variable: DEEPGRAM_API_KEY";

/** The active handles of a network connection or of a DNS lookup. */
function networkResources(): number {
  return process.getActiveResourcesInfo().filter((name) => /TCP|TLS|GetAddrInfo/i.test(name)).length;
}

describe("createLiveSpeechClients (contract)", () => {
  it("contract: rejects with SpeechLiveConfigError when DEEPGRAM_API_KEY is absent or blank", async () => {
    expect(SPEECH_LIVE_KEY_ENV).toBe("DEEPGRAM_API_KEY");
    for (const env of [{}, { DEEPGRAM_API_KEY: "  " }, { DEEPGRAM_API_KEY: undefined }]) {
      const error = await createLiveSpeechClients(env).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(SpeechLiveConfigError);
      expect((error as Error).message).toBe(MISSING_KEY_MESSAGE);
    }
  });

  it("contract: makes the Deepgram clients with the target names and opens no socket", async () => {
    const before = networkResources();
    const clients = await createLiveSpeechClients({ DEEPGRAM_API_KEY: "test-key" }, { pace: 0 });
    expect(clients.transcriber.name).toBe("deepgram-nova-3");
    expect(clients.synthesizer.name).toBe("deepgram-aura-2");
    expect(networkResources()).toBeLessThanOrEqual(before);
    await expect(clients.close()).resolves.toBeUndefined();
    expect(networkResources()).toBeLessThanOrEqual(before);
  });

  it("contract: the live target is Deepgram Nova-3 and the agent voice of the app", () => {
    expect(SPEECH_LIVE_TARGET.stt).toEqual({ provider: "deepgram", model: "nova-3" });
    expect(SPEECH_LIVE_TARGET.tts.provider).toBe("deepgram");
    expect(SPEECH_LIVE_TARGET.tts.model).toBe(DEFAULT_TTS_MODEL);
    expect(SPEECH_LIVE_TARGET.tts.model).toBe("aura-2-phoebe-en");
  });
});
