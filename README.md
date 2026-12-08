# Amadeus Voice Agent MVP

Amadeus is a real-time voice agent that connects a browser microphone to Silero VAD, Deepgram Nova-3 STT, Groq LLM, and Deepgram Aura-2 TTS. It supports client-side barge-in, tool calls, model failover, and SQLite persistence for transcripts and latency metrics.

Demo video: added after recording

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (Chrome target)"]
    Mic["Microphone"] --> Capture["Capture worklet (16 kHz, 640 B)"]
    Mic --> ClientVad["@ricky0123/vad-web (barge-in)"]
    Playback["Playback worklet (24 kHz)"]
    UI["Call UI and transcript view"]
  end

  subgraph Server["Fastify + WebSocket server"]
    WS["WS gateway (/ws/voice)"]
    Reducer["Session reducer + runtime"]
    Silero["Silero VAD v6.3"]
    STT["Deepgram STT (Nova-3)"]
    LLM["Groq LLM"]
    Tool["get_order_status tool"]
    TTS["Deepgram TTS (Aura-2)"]
    Sink["Paced audio sink"]
    DB["SQLite (Drizzle)"]
    API["GET /sessions/:id"]
  end

  Capture -->|"640 B PCM16LE frames"| WS
  ClientVad -->|"1. Local playback stop"| Playback
  ClientVad -->|"2. interrupt (played_ms)"| WS
  WS --> Silero --> STT --> Reducer
  Reducer --> LLM
  LLM <-->|"3 s timeout"| Tool
  LLM -->|"Sentences"| TTS --> Sink -->|"10 B hdr + 24 kHz PCM"| WS
  WS -->|"Binary frames"| Playback
  WS -->|"JSON events"| UI
  Reducer --> DB --> API --> UI
```

The browser captures microphone audio in `apps/web/src/audio/capture.worklet.ts`, resamples it to `16 kHz`, and sends `640 B` `PCM16LE` frames after `session_ready`. `@ricky0123/vad-web` monitors the same microphone stream for barge-in, stops `apps/web/src/audio/playback.worklet.ts` locally, and sends `interrupt` with `played_ms` to the server. On the server, `SileroVadSegmenterAdapter` runs Silero VAD v6.3 on `32 ms` windows and forwards speech with a `500 ms` pre-roll buffer to `DeepgramSttAdapter`. The pure `SessionReducer` and `SessionRuntime` coordinate turns, call `GroqLlmAdapter` with `get_order_status`, and split replies in `SentenceSplitter`. `DeepgramTtsAdapter` synthesizes each sentence, and `PacedAudioSink` frames `24 kHz` `PCM16LE` audio into `960 B` chunks with a `10 B` header and a `500 ms` lead budget. `DbTurnStore` and `TurnRepository` write sessions, turns, tool calls, metrics, and errors to SQLite for `GET /sessions/:id`.

## Quick start

### Prerequisites

- Node.js `>=22.9` (`.nvmrc` pins `v24.15.0`)
- pnpm `12.23.0` (from `.github/workflows/ci.yml`)
- Chrome

### Setup

1. Install workspace dependencies:

```powershell
pnpm install
```

2. Copy `.env.example` to `.env` for real-provider mode, and add your free-tier `DEEPGRAM_API_KEY` and `GROQ_API_KEY`.

3. Run the server and web client in fake-adapter mode (no API keys needed):

PowerShell:

```powershell
$env:VOICE_ADAPTERS="fake"; $env:VOICE_MODE="agent"; pnpm dev
```

Bash:

```bash
VOICE_ADAPTERS=fake VOICE_MODE=agent pnpm dev
```

4. Run the server and web client in real-adapter mode (uses keys from `.env`):

PowerShell:

```powershell
$env:VOICE_ADAPTERS="real"; $env:VOICE_MODE="agent"; pnpm dev
```

Bash:

```bash
VOICE_ADAPTERS=real VOICE_MODE=agent pnpm dev
```

5. Open `http://127.0.0.1:5173` in Chrome and click **Start Call**.

## Environment variables

| Name | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | HTTP and WebSocket port (`0` to `65535`) |
| `HOST` | `127.0.0.1` | Server bind address |
| `LOG_LEVEL` | `info` | Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `SESSION_CONNECT_TTL_MS` | `60000` | TTL in ms before an unconnected `POST /sessions` ID expires |
| `VOICE_MODE` | `echo` | Default server session mode (`echo` or `agent`) when `POST /sessions` omits `mode` |
| `VOICE_ADAPTERS` | `fake` | Global adapter mode (`fake` or `real`) |
| `VAD_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `silero`) | Server VAD stage override (`fake` or `silero`) |
| `STT_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `deepgram`) | STT stage override (`fake`, `deepgram`, or `groq-whisper`) |
| `LLM_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `groq`) | LLM stage override (`fake` or `groq`) |
| `TTS_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `deepgram`) | TTS stage override (`fake` or `deepgram`) |
| `TTS_VOICE` | `aura-2-phoebe-en` | Deepgram Aura-2 voice model (`aura-2-*-en`) |
| `DATABASE_PATH` | `apps/server/data/amadeus.db` (`:memory:` under `VITEST`) | SQLite database file path resolved from the repo root |
| `DEEPGRAM_API_KEY` | None | Deepgram API key, required when `STT_PROVIDER=deepgram` or `TTS_PROVIDER=deepgram` |
| `GROQ_API_KEY` | None | Groq API key, required when `LLM_PROVIDER=groq` or `STT_PROVIDER=groq-whisper` |
| `GROQ_API_KEY_2`, `GROQ_API_KEY_3` | None | Extra Groq API keys in `.env.example` for `spikes/groq-llm` only |
| `GROQ_MODEL_FAST`, `GROQ_MODEL_RELIABLE`, `GROQ_MODEL_NOREASON` | None | Optional model overrides in `.env.example` for `spikes/groq-llm` only |
| `GROQ_FAST_REASONING_EFFORT`, `GROQ_RELIABLE_REASONING_EFFORT`, `GROQ_NOREASON_REASONING_EFFORT` | None | Optional effort overrides in `.env.example` for `spikes/groq-llm` only |
| `GEMINI_API_KEY`, `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3`, `GEMINI_API_KEY_4` | None | Gemini API keys in `.env.example` for `spikes/groq-llm` only |
| `GEMINI_MODEL`, `GEMINI_REASONING_EFFORT` | None | Optional Gemini model and effort in `.env.example` for `spikes/groq-llm` only |

## How a turn works

- **Session states:** A call moves across `IDLE`, `LISTENING`, `THINKING`, `SPEAKING`, and `ENDED` ([`DESIGN.md` §3.1](docs/DESIGN.md#31-core-types)). On `session_start`, the server opens providers in parallel and emits `session_ready` on `PREWARM_DONE` ([`DESIGN.md` §3.2](docs/DESIGN.md#32-key-behavioral-rules)).
- **End of speech by VAD:** Silero VAD v6.3 uses `0.5` onset and `0.35` offset hysteresis, confirms speech at `256 ms`, and emits `VAD_END` after `576 ms` of silence ([`DESIGN.md` §3.2](docs/DESIGN.md#32-key-behavioral-rules)). The runtime sends `Finalize` to Deepgram STT and enters `THINKING` on `STT_FINAL`.
- **Sentence-level TTS:** `SentenceSplitter` strips markdown and sends complete sentences to TTS, while `spoken-form.ts` rewrites known numeric order IDs into spaced digits ([`DESIGN.md` §7](docs/DESIGN.md#7-barge-in-history--spoken-form-normalization)). `DeepgramTtsAdapter` flushes sentence 1 at once and flushes once more at the end of the reply ([`DESIGN.md` §9](docs/DESIGN.md#9-provider-connection-lifecycle-decided)).
- **Tool call and ack:** When the LLM calls `get_order_status`, the runtime plays the pre-rendered `"One moment"` RAM clip (`35,816 B`) if no model ack played, runs the tool with a `3,000 ms` timeout, and runs a follow-up LLM request ([`DESIGN.md` §6.2](docs/DESIGN.md#62-failure-matrix)).
- **LLM failover chain:** `SessionConfig.llmModels` lists `qwen/qwen3.8-27b`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, and `models/gemini-3.5-flash-lite` (`prepareAgentAdapters` skips non-Groq entries at startup). Pre-first-token errors or `2,000 ms` timeouts switch to the next model within the `3,500 ms` `llm_budget`, and `llm_tool_use_failed` retries once on the same model ([`DESIGN.md` §6.2](docs/DESIGN.md#62-failure-matrix)).
- **Barge-in:** On the client, `@ricky0123/vad-web` (`onSpeechRealStart`) ramps playback gain to `0` over `5 ms` and sends `interrupt` with `played_ms` ([`DESIGN.md` §12](docs/DESIGN.md#12-web-client-capture-and-playback-decisions-decided)). The server sends `Clear` to Deepgram TTS, truncates the agent turn to the heard prefix in `heard.ts`, and promotes the new speech ([`DESIGN.md` §7](docs/DESIGN.md#7-barge-in-history--spoken-form-normalization)).

## Results

### Latency bench (run 1 of 3, n = 20)

[docs/latency-report.md](docs/latency-report.md) does not have pooled 3-run numbers yet. The table below shows run 1 (`2026-12-07T14:45:51.384Z`) from [handoff/out/latency-bench-2026-12-07T14-45-51-384Z.md](handoff/out/latency-bench-2026-12-07T14-45-51-384Z.md), measured in headless Chrome with `aura-2-apollo-en` user clips (`16` plain turns, `4` tool turns, `20/20` ok, `2` `llm_tool_use_failed` failovers).

Headline `total_ms` median: server `1277.3 ms` (target `<= 1500 ms`, pass), client `1324.2 ms` (pass).

| Stage | All turns (med / p90) | Plain turns (med / p90) | Tool turns (med / p90) |
| --- | --- | --- | --- |
| `total_ms` (server) | `1277.3 ms` / `2055.0 ms` (`n = 20`) | `1243.3 ms` / `1374.9 ms` (`n = 16`) | `2070.0 ms` / `2354.1 ms` (`n = 4`) |
| `total_client_ms` (client) | `1324.2 ms` / `2096.5 ms` (`n = 20`) | `1294.9 ms` / `1438.2 ms` (`n = 16`) | `2111.7 ms` / `2396.3 ms` (`n = 4`) |
| `ack_audio_ms` (tool ack clip) | `1339.3 ms` / `1923.3 ms` (`n = 4`) | — | `1339.3 ms` / `1923.3 ms` (`n = 4`) |
| `vad_end_ms` | `572.6 ms` / `590.6 ms` (`n = 20`) | `571.7 ms` / `590.7 ms` (`n = 16`) | `589.8 ms` / `590.2 ms` (`n = 4`) |
| `stt_final_ms` | `110.4 ms` / `156.9 ms` (`n = 20`) | `113.5 ms` / `158.4 ms` (`n = 16`) | `99.6 ms` / `126.6 ms` (`n = 4`) |
| `llm_first_token_ms` | `447.0 ms` / `689.1 ms` (`n = 20`) | `443.1 ms` / `578.3 ms` (`n = 16`) | `634.8 ms` / `1241.6 ms` (`n = 4`) |
| `first_sentence_ms` | `0.0 ms` / `0.1 ms` (`n = 20`) | `0.0 ms` / `0.1 ms` (`n = 16`) | `0.1 ms` / `0.3 ms` (`n = 4`) |
| `tool_ms` | `368.0 ms` / `682.4 ms` (`n = 4`) | — | `368.0 ms` / `682.4 ms` (`n = 4`) |
| `tts_first_audio_ms` | `103.6 ms` / `107.6 ms` (`n = 20`) | `103.6 ms` / `107.4 ms` (`n = 16`) | `104.7 ms` / `107.8 ms` (`n = 4`) |
| `groq_queue_time_ms` | `60.4 ms` / `167.4 ms` (`n = 20`) | `58.5 ms` / `129.4 ms` (`n = 16`) | `148.8 ms` / `306.0 ms` (`n = 4`) |

### Barge-in (`onset_to_stop_ms`)

Measured in headless Chrome with fake-mic playback (`apps/web/e2e/bargein.e2e.ts`, target `<= 300 ms` median):

| Run | Sample size | `onset_to_stop_ms` median | `onset_to_stop_ms` p90 | `onset_to_stop_ms` max | Source |
| --- | --- | --- | --- | --- | --- |
| Run 1 | `n = 10` | `94.2 ms` | `123.1 ms` | `123.9 ms` | [bargein-e2e2.txt](handoff/out/bargein-e2e2.txt) |
| Run 2 | `n = 10` | `108.8 ms` | `124.3 ms` | `124.6 ms` | [livefix-bargein.txt](handoff/out/livefix-bargein.txt) |
| Combined | `n = 20` | `103.7 ms` | `123.9 ms` | `124.6 ms` | Range `92.4–124.6 ms`, `0` misfires |

## Swapping a provider

- **Interfaces:** `apps/server/src/adapters/types.ts` defines `VadSegmenterAdapter`, `SttAdapter`, `LlmAdapter`, `TtsAdapter`, `ToolExecutor`, and `ClipSource`.
- **Factory:** `apps/server/src/adapters/factory.ts` is the only module that reads `VOICE_ADAPTERS` and `*_PROVIDER` environment variables.
- **Boundary rule:** `eslint.config.mjs` blocks vendor SDK imports and concrete adapter imports inside `session/`, `pipeline/`, and `vad/`.

To add a provider adapter (from `.agents/skills/new-adapter/SKILL.md`):

1. Inspect `apps/server/src/adapters/types.ts` and `docs/ARCHITECTURE.md`. Leave `pipeline/`, `session/`, and `vad/` unchanged.
2. Add `apps/server/src/adapters/<kind>/<vendor>.ts`, observe the turn `AbortSignal`, and keep vendor SDKs and URLs inside that file.
3. Add keyless unit tests in `apps/server/src/adapters/<kind>/<vendor>.test.ts` with a local mock `ws` server or mocked `fetch`.
4. Register the provider in `apps/server/src/adapters/factory.ts`, and add any new environment variables to `apps/server/src/config.ts`, `.env.example`, and `README.md`.
5. Run `pnpm -r typecheck`, `pnpm lint`, and `pnpm -r test`.

### Worked example: Groq Whisper batch STT

- **Files:** `apps/server/src/adapters/stt/groq-whisper.ts` and `apps/server/src/adapters/stt/groq-whisper.test.ts` (`session/`, `pipeline/`, and `vad/` stay unchanged).
- **Factory line:** `apps/server/src/adapters/factory.ts` adds `"groq-whisper"` to `SttProviderSchema`, builds `GroqWhisperSttAdapter` with `GROQ_API_KEY` and `prewarm: true` on the shared `groqDispatcher`, and sets `sttFinalMs` to `2500`.
- **Env value:** Set `STT_PROVIDER=groq-whisper` with `GROQ_API_KEY` (for example, alongside `VOICE_ADAPTERS=real`).
- **Effect:** `GroqWhisperSttAdapter` emits zero partial captions (`capabilities.partials` is `false`), and final text arrives after the `POST` to `https://api.groq.com/openai/v1/audio/transcriptions` at `VAD_END`. `stt_final_ms` with `groq-whisper` against Deepgram (`110.4 ms` med / `156.9 ms` p90, `n = 20`) is measured after the live smoke run.

## Tests

| Suite | Command | Current count | What it proves |
| --- | --- | --- | --- |
| Full workspace unit and integration | `pnpm -r test` | `652` tests across `53` files (`packages/protocol`: `75`, `packages/audio`: `8`, `apps/web`: `55`, `apps/server`: `514`) | Pure reducer rows and `2,000`-run property invariants, chunker, spoken-form rules, protocol codecs, resampler, mocked adapters, SQLite persistence, and web hooks/UI with zero API keys |
| Server coverage | `pnpm --filter @amadeus/server exec vitest run --coverage` | `514` tests across `41` files | Enforces `apps/server/vitest.config.ts` V8 coverage gates on `session/`, `runtime/`, `runtime/executors/`, and `db/` |
| Recorded-audio integration (fake VAD) | `pnpm --filter @amadeus/server exec vitest run src/runtime/recorded-audio.int.test.ts` | `1` of `2` tests (`4` turns in `speech-normal.wav`) | Streams `speech-normal.wav` through `SessionRuntime` with `FakeVadAdapter`, `FakeSttAdapter`, `FakeLlmAdapter`, `FakeTtsAdapter`, and `FakeToolExecutor`, and asserts turn order, H4 margins, and DB rows |
| Recorded-audio integration (real Silero VAD) | `pnpm --filter @amadeus/server exec vitest run src/runtime/recorded-audio.int.test.ts` | `2` of `2` tests (`4` turns in `speech-normal.wav`) | Streams `speech-normal.wav` through `SessionRuntime` with `SileroVadSegmenterAdapter` and fake STT/LLM/TTS/tools, and asserts turn order, H4 margins, and DB rows with zero API keys |
| Web agent E2E | `pnpm --filter @amadeus/web test:e2e:agent` | `1` Playwright flow (`4` turns) | Streams `speech-normal.wav` in Chromium through real Silero server VAD (`VAD_PROVIDER=silero`) and fake STT/LLM/TTS, and asserts captions, `playback_done`, states, and `GET /sessions/:id` |
| Web barge-in E2E | `pnpm --filter @amadeus/web test:e2e:bargein` | `n = 10` Chromium trials | Proves `@ricky0123/vad-web` stops playback in Chromium with median `onset_to_stop_ms <= 300 ms` and persists interrupted metrics |
| Live 20-turn bench | `pnpm --filter @amadeus/server gen:bench` then `pnpm bench` (3 runs) then `pnpm bench:pool` | `20` turns per run (`16` plain, `4` tool) | Measures real end-to-end server and client latency in Chromium against Silero VAD, Deepgram STT/TTS, and Groq LLM and writes `docs/latency-report.md` |

## Error handling

Recoverable stage failures inside an active turn (STT/TTS timeouts or drops, `tts_stall`, `llm_empty`, or an exhausted LLM chain) flush `turn_metrics` once, play the pre-rendered fallback clip from RAM, and return to `LISTENING`. Tool errors and `3,000 ms` tool timeouts pass `{ error }` back to the LLM so it can apologize, `silence` (`120 s`) and `max_call` (`600 s`) play the goodbye clip before `ENDED`, and fatal protocol or pre-warm failures close the WebSocket cleanly. See the full 23-row matrix and timeout basis in [DESIGN.md §6](docs/DESIGN.md#6-error-matrix--timeouts).

## Design decisions

- **Primary model `qwen/qwen3.8-27b` (`reasoningEffort: "low"`):** Selected for `30/30` single-turn tool accuracy and low latency in Phase 0, because `"none"` dropped tool accuracy to `2/10` ([LLM choice](#llm-choice)).
- **Deepgram India endpoint (`wss://api.in.deepgram.com`):** Selected over the US host because Phase 0 measured `80 ms` vs `275 ms` `stt_final` median, `107 ms` vs `353 ms` `tts_first_audio` median, and `42.5 ms` vs `434.9 ms` `Clear` turnaround ([`ARCHITECTURE.md` §2](docs/ARCHITECTURE.md#2-tech-stack--zero-cost-guardrails)).
- **Client `@ricky0123/vad-web` for barge-in:** Stops the `24 kHz` playback worklet locally with no wait for a server round trip; this keeps `onset_to_stop_ms` around `92–125 ms` ([`DESIGN.md` §12](docs/DESIGN.md#12-web-client-capture-and-playback-decisions-decided)).
- **Spoken-form order IDs (G17):** `pipeline/spoken-form.ts` rewrites known order IDs into space-separated digits before TTS while captions and DB rows keep the original digits, because raw `"1042"` triggered `"one thousand forty-two"` and garbled audio in audio checks ([`DESIGN.md` §7](docs/DESIGN.md#7-barge-in-history--spoken-form-normalization)).
- **Conditional `tool_choice: "required"` (G20, G21):** `resolveTurnToolChoice` forces a tool call only on the first request of an order-intent turn when `turnUserText` contains an ID or `knownOrderIds` has `1` entry, to prevent invented status or wrong-ID retries ([`DESIGN.md` §9](docs/DESIGN.md#9-provider-connection-lifecycle-decided)).
- **Server send pacing (G18):** `PacedAudioSink` limits server send lead time to `< 500 ms` via `playEndAt`, because TTS runs near `4.7x` real time and would overflow the `2,000 ms` client playback ring ([`DESIGN.md` §2.1](docs/DESIGN.md#21-binary-audio-frames)).
- **Local time in system prompt (G19):** `buildSystemPromptWithTime` appends local time from `session_start.timezone` on each request, to replace `get_current_time` which failed multi-turn calls ([`DESIGN.md` §9](docs/DESIGN.md#9-provider-connection-lifecycle-decided), [§10](docs/DESIGN.md#10-risks--open-items)).

### LLM choice

The ordered failover chain is configured in `SessionConfig.llmModels` (`apps/server/src/session/config.ts`):

1. `groq` `qwen/qwen3.8-27b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
2. `groq` `openai/gpt-oss-120b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
3. `groq` `openai/gpt-oss-20b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
4. `gemini` `models/gemini-3.5-flash-lite` (`reasoningEffort: "minimal"`, not tested on `tools-v3` or `tools-v4`)

When `LLM_PROVIDER=groq`, `prepareAgentAdapters` in `apps/server/src/adapters/factory.ts` filters out the `gemini` entry at startup and logs `skipped_unsupported_llm_models` (`DESIGN.md` §9.5).

`qwen/qwen3.8-27b` is first because of its measured accuracy and low latency (`n = 30` per prompt under `voice-v2` and `tools-v3`, run 2026-11-29):

- Tool correctness was `30/30` on `C-time` and `30/30` on `C-order`.
- `Plain`, `Near-miss 1`, and `Near-miss 2` each scored `30/30` with zero tool calls, zero unwanted calls, zero claimed checks, and zero `<think>` leaks.
- Tool turns (first request, tool call, follow-up first token) took `434–553 ms` median end-to-end (`478–653 ms` p90).
- Median first content latency was `182–193 ms` (`192–218 ms` p90), compared to about `447 ms` TTFT on `openai/gpt-oss-120b` in an earlier spike run, where Groq queue time was about `318 ms` of that.
- Groq queue time for `qwen/qwen3.8-27b` was about `57 ms` median (`n = 10`). Queue time changes with Groq load.

Every entry in `llmModels` requires `reasoningEffort`. With `reasoning_effort: "none"` (`n = 10`), `qwen/qwen3.8-27b` dropped to `2/10` on `C-time` and `2/10` on `C-order`, and gave `3/10` `ClaimedCheckNoTool` errors with invented delivery status on `C-order`.

Run this spike command to check the chain again:

```powershell
pnpm --dir spikes/groq-llm task3d -- --models=qwen_low --n=30 --groq-key=1
```

Alias `1` reads `GROQ_API_KEY`. Alias `N` reads `GROQ_API_KEY_N`.

## Known limits

- **Free-tier Groq queue spikes:** Free-tier limits (`30 RPM`, `8,000 TPM` per model) cause variable queue delays; `11.39 s` server `queue_time` (`11.7 s` dispatch-to-headers) appeared in a live smoke run, which triggers `2,000 ms` `llm_first_token` failover.
- **Forced tool calls fail occasionally:** In bench run 1, `2` forced `get_order_status` requests failed with `llm_tool_use_failed` and switched to `openai/gpt-oss-120b`.
- **Synthesized bench speech:** `pnpm bench` uses Deepgram `aura-2-apollo-en` clips in headless Chromium instead of live human microphones.
- **Ack clip precedes tool replies:** Tool turns play the `"One moment"` clip (`~746 ms`) before reply audio starts.
- **Chrome target only:** Client capture and `@ricky0123/vad-web` target Chrome and were tested on Chromium; other browsers are untested.
- **No authentication:** `POST /sessions`, `GET /sessions/:id`, and `WS /ws/voice` have no auth checks.
- **Single server process with SQLite:** Active WebSocket session claims live in `SessionStore` in memory and persist to a local `node:sqlite` database.

## Project structure

- `.agents` — Agent rules and skills (`check`, `new-adapter`)
- `.github` — GitHub Actions CI workflow (`ci.yml`)
- `apps` — `apps/server` (Fastify, WS runtime, adapters, SQLite) and `apps/web` (React, Vite, AudioWorklet client)
- `docs` — `ARCHITECTURE.md`, `DESIGN.md`, and `latency-report.md`
- `fixtures` — `16 kHz` WAV fixtures and Audacity labels for unit, integration, and bench runs
- `handoff` — Session logs, task prompts, and verification outputs
- `handoffs` — Earlier Phase 0 handoff notes
- `packages` — `@amadeus/protocol` (Zod events, `10 B` audio codec) and `@amadeus/audio` (resampler, PCM/WAV helpers)
- `spikes` — Phase 0 standalone provider and browser audio spikes
