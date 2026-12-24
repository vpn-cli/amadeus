import { readFileSync } from "node:fs";
import { DEFAULT_TTS_MODEL } from "@amadeus/server/src/adapters/tts/deepgram.js";
import { describe, expect, it } from "vitest";
import { SttClipTranscriber, TtsTextSynthesizer } from "./adapter-clients.js";
import { createLiveSpeechClients, SPEECH_LIVE_KEY_ENV, SPEECH_LIVE_TARGET, SpeechLiveConfigError } from "./providers.js";

/** An env object that records the name of each variable that the code reads. */
function recordingEnv(values: Record<string, string>): { env: Record<string, string | undefined>; reads: string[] } {
  const reads: string[] = [];
  const env = new Proxy(values, {
    get(target, property) {
      if (typeof property === "string") {
        reads.push(property);
      }
      return Reflect.get(target, property);
    },
  }) as Record<string, string | undefined>;
  return { env, reads };
}

function openSockets(): number {
  return process.getActiveResourcesInfo().filter((name) => /TCP|TLS|GetAddrInfo/i.test(name)).length;
}

describe("createLiveSpeechClients", () => {
  it("needs DEEPGRAM_API_KEY", async () => {
    expect(SPEECH_LIVE_KEY_ENV).toBe("DEEPGRAM_API_KEY");
    for (const values of [{}, { DEEPGRAM_API_KEY: "" }, { DEEPGRAM_API_KEY: " \t " }, { GROQ_API_KEY: "other-key" }]) {
      const { env, reads } = recordingEnv(values);
      const error: unknown = await createLiveSpeechClients(env).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(SpeechLiveConfigError);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Missing required environment variable: DEEPGRAM_API_KEY");
      expect(new Set(reads)).toEqual(new Set(["DEEPGRAM_API_KEY"]));
    }
  });

  it("makes the Deepgram clients and opens no socket", async () => {
    const before = openSockets();
    const { env, reads } = recordingEnv({ DEEPGRAM_API_KEY: "test-key", GROQ_API_KEY: "not-read" });
    const clients = await createLiveSpeechClients(env, { pace: 2 });
    expect(clients.transcriber).toBeInstanceOf(SttClipTranscriber);
    expect(clients.synthesizer).toBeInstanceOf(TtsTextSynthesizer);
    expect(clients.transcriber.name).toBe("deepgram-nova-3");
    expect(clients.synthesizer.name).toBe("deepgram-aura-2");
    expect(new Set(reads)).toEqual(new Set(["DEEPGRAM_API_KEY"]));
    expect(openSockets()).toBeLessThanOrEqual(before);
    await expect(clients.close()).resolves.toBeUndefined();
    await expect(clients.close()).resolves.toBeUndefined();
    expect(openSockets()).toBeLessThanOrEqual(before);

    // The file has no provider URL and loads the vendor adapters only with a dynamic import.
    const source = readFileSync(new URL("./providers.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/deepgram[.]com|groq[.]com/);
    expect(source).not.toMatch(/^import .*adapters\/(stt|tts)\//m);
    expect(source).toMatch(/import\("@amadeus\/server\/src\/adapters\/stt\/deepgram\.js"\)/);
  });

  it("uses the agent voice for the round trip", () => {
    expect(SPEECH_LIVE_TARGET).toEqual({
      stt: { provider: "deepgram", model: "nova-3" },
      tts: { provider: "deepgram", model: "aura-2-phoebe-en" },
    });
    expect(SPEECH_LIVE_TARGET.tts.model).toBe(DEFAULT_TTS_MODEL);
  });
});
