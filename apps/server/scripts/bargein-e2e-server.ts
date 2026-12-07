import { FakeLlmAdapter } from "../src/adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../src/adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../src/adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../src/adapters/fakes/fake-tts.js";
import { ToneClipSource } from "../src/adapters/fakes/clip-source.js";
import { SileroVadSegmenterAdapter } from "../src/adapters/vad/silero.js";
import { buildApp } from "../src/app.js";
import { LogLevelSchema } from "../src/config.js";
import { DEFAULT_SESSION_CONFIG } from "../src/session/config.js";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "3000");
const logLevel = LogLevelSchema.parse(process.env.LOG_LEVEL ?? "warn");
const databasePath = process.env.DATABASE_PATH ?? ":memory:";
const turn1DurationMs = Number(process.env.BARGEIN_TURN1_DURATION_MS ?? "4000");

const app = await buildApp({
  config: {
    host,
    port,
    logLevel,
  },
  databasePath,
  voiceMode: "agent",
  agentOptions: {
    adapterSelection: {
      mode: "fake",
      vad: "silero",
      stt: "fake",
      llm: "fake",
      tts: "fake",
    },
    ttsVoice: "fake-tts",
    sessionConfig: DEFAULT_SESSION_CONFIG,
    createAdapters: ({ scheduler, config }) => ({
      vadAdapter: new SileroVadSegmenterAdapter(),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "Tell me about order 1042.", latencyMs: 10 },
          { text: "What time is it right now?", latencyMs: 10 },
        ],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [
            {
              kind: "reply",
              text: "Order 1042 is currently in transit and scheduled for standard delivery soon.",
              latencyMs: 10,
            },
            {
              kind: "reply",
              text: "It is 3 PM.",
              latencyMs: 10,
            },
          ],
        }),
      ],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          {
            durationMs: turn1DurationMs,
            firstAudioLatencyMs: 20,
            chunkBytes: 960,
          },
          {
            durationMs: 240,
            firstAudioLatencyMs: 20,
            chunkBytes: 960,
          },
        ],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
    }),
  },
});

const shutdown = async () => {
  await app.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await app.listen({ host, port });
