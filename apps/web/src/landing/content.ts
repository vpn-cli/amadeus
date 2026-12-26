/**
 * Landing page content. Every number comes from README.md ("Results"),
 * with its sample size. Do not add a number that is not in README.md.
 */

export interface StageMetric {
  readonly label: string;
  readonly median: string;
  readonly p90: string;
  readonly n: number;
}

export interface PipelineStage {
  readonly id: string;
  readonly index: string;
  readonly name: string;
  readonly provider: string;
  readonly summary: string;
  readonly metric: StageMetric;
}

export const PIPELINE_STAGES: readonly PipelineStage[] = [
  {
    id: "vad",
    index: "01",
    name: "VAD",
    provider: "Silero VAD v6.3",
    summary:
      "The server reads your microphone frames and decides when you start and stop speaking.",
    metric: { label: "vad_end_ms", median: "590 ms", p90: "591 ms", n: 60 },
  },
  {
    id: "stt",
    index: "02",
    name: "STT",
    provider: "Deepgram Nova-3",
    summary:
      "Streaming speech to text gives live captions while you talk, and a final transcript when you stop.",
    metric: { label: "stt_final_ms", median: "107 ms", p90: "147 ms", n: 60 },
  },
  {
    id: "llm",
    index: "03",
    name: "LLM",
    provider: "Groq, qwen/qwen3.8-27b",
    summary:
      "The model streams its reply and can call a tool. If a model fails, the next model takes over.",
    metric: { label: "llm_first_token_ms", median: "394 ms", p90: "737 ms", n: 60 },
  },
  {
    id: "tts",
    index: "04",
    name: "TTS",
    provider: "Deepgram Aura-2",
    summary:
      "Each complete sentence goes to speech at once, so the first words play before the reply is finished.",
    metric: { label: "tts_first_audio_ms", median: "102 ms", p90: "107 ms", n: 60 },
  },
];

export interface SummaryMetric {
  readonly label: string;
  readonly detail: string;
  readonly median: string;
  readonly p90: string;
  readonly n: number;
}

export const END_TO_END: readonly SummaryMetric[] = [
  {
    label: "End of speech to first agent audio (server)",
    detail: "total_ms",
    median: "1227 ms",
    p90: "2019 ms",
    n: 60,
  },
  {
    label: "Same, measured in the browser",
    detail: "total_client_ms",
    median: "1302 ms",
    p90: "2047 ms",
    n: 60,
  },
  {
    label: "You speak, the agent stops",
    detail: "barge-in onset_to_stop_ms, 0 misfires",
    median: "104.3 ms",
    p90: "123.8 ms",
    n: 40,
  },
];

export const BENCH_NOTE =
  "Pooled bench: 3 runs of 20 turns (n = 60) in headless Chrome. The bench used prompt voice-v3.1. Barge-in: 4 runs of 10 trials (n = 40).";

export interface TechGroup {
  readonly title: string;
  readonly items: readonly string[];
}

export const TECH_GROUPS: readonly TechGroup[] = [
  {
    title: "In the browser",
    items: [
      "Capture worklet: 16 kHz, 640 B PCM16LE frames",
      "@ricky0123/vad-web for local barge-in",
      "Playback worklet: 24 kHz",
      "Call UI and transcript view",
    ],
  },
  {
    title: "On the server",
    items: [
      "Fastify and WebSocket gateway (/ws/voice)",
      "Session reducer and runtime",
      "Paced audio sink",
      "SQLite with Drizzle, GET /sessions/:id",
    ],
  },
  {
    title: "Providers",
    items: [
      "Silero VAD v6.3",
      "Deepgram Nova-3 STT",
      "Groq LLM with model failover",
      "Deepgram Aura-2 TTS",
    ],
  },
];
