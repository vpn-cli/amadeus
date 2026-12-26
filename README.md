# Amadeus Voice Agent MVP

[![CI](https://github.com/vpn-cli/amadeus/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/vpn-cli/amadeus/actions/workflows/ci.yml)

Amadeus is a real-time voice agent that connects a browser microphone to Silero VAD, Deepgram Nova-3 STT, Groq LLM, and Deepgram Aura-2 TTS.

| Measured number | Median | p90 | Spec limit | Sample size | Source |
| --- | --- | --- | --- | --- | --- |
| `total_ms`: server time from the end of user speech to the first audio of the real reply | `1227.4 ms` | `2019.1 ms` | Median of 1500 ms or less | n = 60 turns | [Latency report](docs/latency-report.md#pooled-stage-summary-n60) |
| `total_client_ms`: the same time on the client clock, with the output latency of the audio device | `1301.8 ms` | `2046.6 ms` | Median of 1500 ms or less | n = 60 turns | [Latency report](docs/latency-report.md#pooled-stage-summary-n60) |
| `onset_to_stop_ms`: barge-in time from the onset of user speech to the stop of agent audio | `104.3 ms` | `123.8 ms` | Median of 300 ms or less | n = 40 trials | [Barge-in report](docs/bargein-report.md#complete-e2e-runs) |

The latency numbers come from 3 bench runs of 20 synthesized user turns in headless Chromium, with real providers. The barge-in numbers come from 4 runs of 10 trials in headless Chromium, with fake server adapters.

Proof: [Results](#results), [Tests](#tests) and [Acceptance criteria](#acceptance-criteria).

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

- Node.js `>=22.15` (`engines.node` in `package.json`; `.nvmrc` pins `v24.24.0`)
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
| `SHUTDOWN_DRAIN_MS` | `0` | Maximum wait in ms for open calls after `SIGTERM` or `SIGINT` (`0` to `600000`). Then the server closes each call with code `1001` |
| `VOICE_MODE` | `echo` | Default server session mode (`echo` or `agent`) when `POST /sessions` omits `mode` |
| `VOICE_ADAPTERS` | `fake` | Global adapter mode (`fake` or `real`) |
| `VAD_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `silero`) | Server VAD stage override (`fake` or `silero`) |
| `STT_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `deepgram`) | STT stage override (`fake`, `deepgram`, or `groq-whisper`) |
| `LLM_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `groq`) | LLM stage override (`fake` or `groq`) |
| `TTS_PROVIDER` | Follows `VOICE_ADAPTERS` (`fake` / `deepgram`) | TTS stage override (`fake` or `deepgram`) |
| `TTS_VOICE` | `aura-2-phoebe-en` | Deepgram Aura-2 voice model (`aura-2-*-en`) |
| `DATABASE_PATH` | `apps/server/data/amadeus.db` (`:memory:` under `VITEST`) | SQLite database file path resolved from the repo root |
| `CALL_RECORD` | `off` | Local audio record of each agent call (`on` or `off`). The files contain the voice of the caller |
| `CALL_RECORD_DIR` | `apps/server/data/call-records` | Folder of the call records, resolved from the repo root |
| `DEEPGRAM_API_KEY` | None | Deepgram API key, required when `STT_PROVIDER=deepgram` or `TTS_PROVIDER=deepgram` |
| `GROQ_API_KEY` | None | Groq API key, required when `LLM_PROVIDER=groq` or `STT_PROVIDER=groq-whisper` |
| `GROQ_API_KEY_2`, `GROQ_API_KEY_3` | None | Extra Groq API keys for `spikes/groq-llm`, the evals, and the fallback keys of `GROQ_API_KEY_FALLBACKS` |
| `GROQ_API_KEY_FALLBACKS` | None (off) | Comma-separated names (not values) of fallback Groq key variables, for example `GROQ_API_KEY_2,GROQ_API_KEY_3`. Read the terms warning in [docs/llm-failover.md](docs/llm-failover.md) section 4 |
| `GROQ_MODEL_FAST`, `GROQ_MODEL_RELIABLE`, `GROQ_MODEL_NOREASON` | None | Optional model overrides in `.env.example` for `spikes/groq-llm` only |
| `GROQ_FAST_REASONING_EFFORT`, `GROQ_RELIABLE_REASONING_EFFORT`, `GROQ_NOREASON_REASONING_EFFORT` | None | Optional effort overrides in `.env.example` for `spikes/groq-llm` only |
| `LLM_MODELS` | The 3 Groq models | JSON array that replaces the LLM failover chain when `LLM_PROVIDER=groq`. See [docs/llm-failover.md](docs/llm-failover.md) |
| `GEMINI_API_KEY` | None | Gemini API key of the `gemini` entries of `LLM_MODELS`, and of `spikes/groq-llm` |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | None | Cloudflare account and token of the `cloudflare` entries of `LLM_MODELS` |
| `LOCAL_LLM_BASE_URL` | None | OpenAI-compatible URL of a local server for the `local` entries of `LLM_MODELS` |
| `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3`, `GEMINI_API_KEY_4` | None | Extra Gemini API keys in `.env.example` for `spikes/groq-llm` only |
| `GEMINI_MODEL`, `GEMINI_REASONING_EFFORT` | None | Optional Gemini model and effort in `.env.example` for `spikes/groq-llm` only |
| `ALLOWED_ORIGINS` | Off | List of origins with commas that can send `POST /sessions` and open `/ws/voice` |
| `RATE_LIMIT_PER_MINUTE` | Off | Maximum number of requests from one client address in a window of 60 s (an integer of 1 or more) |
| `MAX_CONCURRENT_SESSIONS` | Off | Maximum number of sessions at the same time (an integer of 1 or more) |
| `DAILY_CALL_LIMIT` | Off | Maximum number of sessions that `POST /sessions` makes in one UTC day (an integer of 1 or more) |
| `TRUSTED_PROXY_HOPS` | `0` | Number of trusted proxies in front of the server. The rate limit uses it to find the client address. With `0`, the client address is the socket address |
| `CALL_SUMMARY` | `off` | After each agent call, one LLM request writes a summary to SQLite (`on` or `off`). A wrong value of a summary variable stops the server start |
| `CALL_SUMMARY_MODEL` | `openai/gpt-oss-20b` | Model of the summary request |
| `CALL_SUMMARY_TIMEOUT_MS` | `15000` | Timeout of the summary request in ms (`1000` to `120000`) |
| `WEB_CLIENT_DIR` | None | Folder of the built web client. With no value, the server gives no static file |
| `OTEL_TRACES_EXPORTER` | `none` | Trace export (`none`, `otlp`, or `console`). With `none`, the server loads no OpenTelemetry module |
| `OTEL_SERVICE_NAME` | `amadeus-server` | Service name of the exported traces |

Each limit of abuse protection is off when its variable has no value. If a value is wrong, the server does not start. See [Abuse protection](docs/abuse-protection.md).

## How a turn works

- **Session states:** A call moves across `IDLE`, `LISTENING`, `THINKING`, `SPEAKING`, and `ENDED` ([`DESIGN.md` §3.1](docs/DESIGN.md#31-core-types)). On `session_start`, the server opens providers in parallel and emits `session_ready` on `PREWARM_DONE` ([`DESIGN.md` §3.2](docs/DESIGN.md#32-key-behavioral-rules)).
- **End of speech by VAD:** Silero VAD v6.3 uses `0.5` onset and `0.35` offset hysteresis, confirms speech at `256 ms`, and emits `VAD_END` after `576 ms` of silence ([`DESIGN.md` §3.2](docs/DESIGN.md#32-key-behavioral-rules)). The runtime sends `Finalize` to Deepgram STT and enters `THINKING` on `STT_FINAL`.
- **Sentence-level TTS:** `SentenceSplitter` strips markdown and sends complete sentences to TTS, while `spoken-form.ts` rewrites known numeric order IDs into spaced digits ([`DESIGN.md` §7](docs/DESIGN.md#7-barge-in-history--spoken-form-normalization)). `DeepgramTtsAdapter` flushes sentence 1 at once and flushes once more at the end of the reply ([`DESIGN.md` §9](docs/DESIGN.md#9-provider-connection-lifecycle-decided)).
- **Tool call and ack:** When the LLM calls `get_order_status`, the runtime plays the pre-rendered `"One moment"` RAM clip (`35,816 B`) if no model ack played, runs the tool with a `3,000 ms` timeout, and runs a follow-up LLM request ([`DESIGN.md` §6.2](docs/DESIGN.md#62-failure-matrix)).
- **LLM failover chain:** The default `SessionConfig.llmModels` chain lists the Groq models `qwen/qwen3.8-27b`, `openai/gpt-oss-120b` and `openai/gpt-oss-20b`. `LLM_MODELS` can replace it with a chain that has Gemini, Cloudflare or local entries ([docs/llm-failover.md](docs/llm-failover.md)). The adapter skips a model at its rate limit with no request. Pre-first-token errors or `2,000 ms` timeouts switch to the next model within the `3,500 ms` `llm_budget`, and `llm_tool_use_failed` retries once on the same model ([`DESIGN.md` §6.2](docs/DESIGN.md#62-failure-matrix)).
- **Barge-in:** On the client, `@ricky0123/vad-web` (`onSpeechRealStart`) ramps playback gain to `0` over `5 ms` and sends `interrupt` with `played_ms` ([`DESIGN.md` §12](docs/DESIGN.md#12-web-client-capture-and-playback-decisions-decided)). The server sends `Clear` to Deepgram TTS, truncates the agent turn to the heard prefix in `heard.ts`, and promotes the new speech ([`DESIGN.md` §7](docs/DESIGN.md#7-barge-in-history--spoken-form-normalization)).

## Results

### Latency bench (pooled, n = 60 turns across 3 runs)

All `3` runs (`20` turns each, `60` turns total) passed with `60/60` `ok` outcomes in headless Chrome (`aura-2-apollo-en` user clips: `48` plain turns and `12` tool turns). Run times: `2026-12-07 20:15 IST` (`2026-12-07T14-45-51-384Z`), `2026-12-09 15:06 IST` (`2026-12-09T09-36-41-082Z`), and `2026-12-09 15:16 IST` (`2026-12-09T09-46-22-658Z`). The latency bench ran with prompt voice-v3.1, before G23 to G25.

| Stage (`n = 60`) | Spec budget | Median | p90 |
| --- | --- | --- | --- |
| `vad_end_ms` | `~600 ms` | `590 ms` | `591 ms` |
| `stt_final_ms` | `~200 ms` | `107 ms` | `147 ms` |
| `llm_first_token_ms` | `~400 ms` | `394 ms` | `737 ms` |
| `tts_first_audio_ms` | `~250 ms` | `102 ms` | `107 ms` |
| `total_ms` (server) | `median <= 1500 ms` | `1227 ms` | `2019 ms` |
| `total_client_ms` | `—` | `1302 ms` | `2047 ms` |

| Stage | Plain turns (`n = 48`, med / p90) | Tool turns (`n = 12`, med / p90) |
| --- | --- | --- |
| `total_ms` (server) | `1194 ms` / `1443 ms` | `1690 ms` / `2087 ms` |
| `total_client_ms` (client) | `1273 ms` / `1514 ms` | `1796 ms` / `2255 ms` |
| `ack_audio_ms` (tool ack clip) | `—` | `1083 ms` / `1591 ms` |

`4` of `60` turns failed over (`3` `llm_tool_use_failed`, `1` `llm_timeout`); all `60` turns have outcome `ok`. See [docs/latency-report.md](docs/latency-report.md) for per-run and per-turn data.

- **Tool turns:** Median `total_ms` (`1690 ms`) is above `1500 ms`; the user hears the ack clip first (`ack_audio_ms` median `1083 ms`).
- **Client output latency:** `total_client_ms` includes `AudioContext.outputLatency` of the output device, so it changes with the device. In run `2026-12-09T09-46-22-658Z`, `total_client_ms` minus `total_ms` is about `190 ms` on every turn; in most other turns it is `25–65 ms`.

### Barge-in (`onset_to_stop_ms`)

Measured in headless Chrome with fake-mic playback (`apps/web/e2e/bargein.e2e.ts`, target `<= 300 ms` median):

| Run | Sample size | `onset_to_stop_ms` median | `onset_to_stop_ms` p90 | `onset_to_stop_ms` max | Source |
| --- | --- | --- | --- | --- | --- |
| Run 1 | `n = 10` | `98.4 ms` | `124.2 ms` | `134.2 ms` | [docs/bargein-report.md](docs/bargein-report.md#complete-e2e-runs) |
| Run 2 | `n = 10` | `94.2 ms` | `123.1 ms` | `123.9 ms` | [docs/bargein-report.md](docs/bargein-report.md#complete-e2e-runs) |
| Run 3 | `n = 10` | `108.8 ms` | `124.3 ms` | `124.6 ms` | [docs/bargein-report.md](docs/bargein-report.md#complete-e2e-runs) |
| Run 4 | `n = 10` | `113.3 ms` | `123.8 ms` | `123.8 ms` | [docs/bargein-report.md](docs/bargein-report.md#complete-e2e-runs) |
| Combined | `n = 40` | `104.3 ms` | `123.8 ms` | `134.2 ms` | Range `92.4–134.2 ms`, `0` misfires ([pooled results](docs/bargein-report.md#pooled-results)) |

### Claimed-check defect and fix (G23, G24, G25)

In practice call `9e56d523` (2026-12-17), the agent said that it needed to check an order, or that it had checked it, but it did not call `get_order_status`. The spike replayed the call history against `qwen/qwen3.8-27b` (`n = 10` for each probe):

- `voice-v3.1` (old prompt): probe T8 gave `CLAIMED_CHECK` in `8/10` replies.
- Prompt `voice-v3.3` (G23, candidate D), with a text-only history: T8 gave `10/10` correct answers. T2 gave `10/10` correct answers, with `0` bad acks. T11 ("Can you check it again to be sure?") was correct in `2/10` replies.
- `voice-v3.3` with tool calls and tool results in the history (G25, candidate E): T8 gave `10/10` correct answers. T11 tried `get_order_status(1042)` in `10/10` replies: `6` calls were OK and `4` were `tool_use_failed`. There were `0` check promises and `0` stale answers.
- G24 drops a bad pre-tool ack (for example "I can't answer that without checking...") and plays the clip ack. In `6` spike result files, the rule marks `8` of `53` pre-tool texts. All `8` are bad, and it marks no good text.

Run B (regression with the full fix): pending.

The full table is in [spikes/groq-llm/README.md](spikes/groq-llm/README.md#claimed-check-defect-2026-12-17). The rulings are in [`DESIGN.md` §3.2 (G24), §7.4 (G25) and §9.3 (G23)](docs/DESIGN.md).

## Eval suite

The eval suite of [packages/evals](packages/evals/README.md) runs scripted scenarios through the real `SessionRuntime` at text level. It replays recorded LLM responses, so it needs no API key.

Main has these parts:

- **Conversation set:** `pnpm eval list` validates `40` scenarios, `77` turns and `221` checks. Deterministic graders grade each turn.
- **Faithfulness judge:** the grader, the judge prompt and the request plan, which `pnpm eval judge` prints. No live judge run is done.
- **Speech functions:** a label file and pure functions for the word error rate and the order-ID accuracy. No live STT run is done.
- **Turn-taking set:** `pnpm eval:turn-taking` prints the [turn-taking report](docs/turn-taking-report.md) of labeled fixture clips. The sample is small: 6 turns and 1 labeled pause.
- **Latency gate:** `pnpm bench:gate --snapshot=docs/latency-snapshot.json` compares the committed bench stats with a committed baseline. See [Latency gate](docs/latency-gate.md).

Open work:

- The live record run is not done. Thus main has no recording, no baseline and no eval report, and `pnpm eval run` gives exit code `4`: a recording is absent.
- The CI gate of the evals and the simulated caller are not done. See "Work that is not done" in [ADR 0005](docs/adr/0005-evals-record-replay.md).

## Traces

The server can export OpenTelemetry traces of each call. The code is in [apps/server/src/metrics](apps/server/src/metrics).

- `OTEL_TRACES_EXPORTER` sets the export: `none`, `otlp` or `console`. The default is `none`, and then the server loads no OpenTelemetry module.
- `OTEL_SERVICE_NAME` sets the service name of the traces. The default is `amadeus-server`.
- A call has a root `call` span. Each turn has a `turn` span below it, with one span for each stage and a `tool_call` span for each tool call.
- The OTLP exporter reads the endpoint from the standard variables `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`.
- Not done: the live waterfall and the call inspector in `apps/web`.

## Graceful shutdown and readiness

The code is in [apps/server/src/lifecycle](apps/server/src/lifecycle).

- `SIGTERM` or `SIGINT` starts a drain. The server waits for the open calls for a maximum of `SHUTDOWN_DRAIN_MS` ms.
- The default of `SHUTDOWN_DRAIN_MS` is `0`: the server closes the open calls at once.
- `GET /readyz` gives `200` when no drain runs, and `503` in a drain. The body has `ready`, `draining` and `open_calls`.
- In a drain, `POST /sessions` gives `503` with the error `server_draining` and the header `retry-after: 5`.
- At the drain limit, the server sends the error `server_shutdown` and closes each open call with WebSocket code `1001`.
- A second signal in the drain stops the wait at once. Then the server closes the app and exits.

## Abuse protection

The server has 4 limits against abuse of a public deployment. Each limit is off when its variable has no value. See [docs/abuse-protection.md](docs/abuse-protection.md).

- `ALLOWED_ORIGINS`: an origin check for `POST /sessions` and `/ws/voice`. A refusal gives `403`.
- `RATE_LIMIT_PER_MINUTE`: a rate limit for each client address, in a window of 60 s. A refusal gives `429`.
- `MAX_CONCURRENT_SESSIONS`: a maximum of sessions at the same time. A refusal gives `503`.
- `DAILY_CALL_LIMIT`: a maximum of new sessions in one UTC day. A refusal gives `503`.
- Not done: the signed session token. It needs a change to `packages/protocol`, a human-owned contract.

## Cost for each call

The server measures the usage of each call on the pipeline side: STT audio in ms, LLM tokens and TTS characters. See [docs/call-cost.md](docs/call-cost.md).

- The server stores the usage of each turn in the SQLite table `turn_usage`. It writes at the end of each turn and at the end of the session.
- The `cost` script of `apps/server` prints the usage and the cost of one call at list prices. `pnpm -C apps/server cost --help` prints its options.
- The list prices are in `apps/server/config/price-table.json`. The accounts of the project use free plans, so the real bill is 0.
- The real cost for each minute of a call is not measured. The measurement needs one live call by a person.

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
- **Effect:** Deepgram streams audio and only finalizes at VAD end; Groq Whisper sends the whole utterance after VAD end. Groq Whisper sends no `transcript_partial` (`capabilities.partials` is `false` at `apps/server/src/adapters/stt/groq-whisper.ts:424`), and `groq-whisper` uses `sttFinalMs` `2500` (`K4`, `apps/server/src/adapters/factory.ts:174-178`).

| Turn | Deepgram (smoke step 4, 2026-12-07) | Groq Whisper (smoke step 5, 2026-12-09) |
| --- | --- | --- |
| `1` | `210 ms` | `308 ms` |
| `2` | `101 ms` | `229 ms` |
| `3` | `89 ms` | `215 ms` |
| `4` | `95 ms` | `217 ms` |
| Median (`n = 4`) | `98 ms` | `223 ms` |

The smoke script does not load `.env`. Run step `5` with:

PowerShell:

```powershell
$env:VOICE_ADAPTERS="real"; $env:STT_PROVIDER="groq-whisper"; pnpm --filter @amadeus/server exec tsx --env-file-if-exists=../../.env scripts/smoke-live.ts --step=5
Remove-Item Env:VOICE_ADAPTERS; Remove-Item Env:STT_PROVIDER
```

The variables stay set in that PowerShell window until removed.

Bash:

```bash
VOICE_ADAPTERS=real STT_PROVIDER=groq-whisper pnpm --filter @amadeus/server exec tsx --env-file-if-exists=../../.env scripts/smoke-live.ts --step=5
```

## Tests

The counts are from a test run on 2026-12-24 with no API key and no live call. The run used the code of `main` at commit `bde1ee0`, plus changes to README.md only.

| Suite | Command | Current count | What it proves |
| --- | --- | --- | --- |
| Full workspace unit and integration | `pnpm -r test` | `3190` tests across `222` files (`packages/protocol`: `75`, `packages/audio`: `41`, `packages/evals`: `1207`, `apps/web`: `136`, `apps/server`: `1731`) | Pure reducer rows and `2,000`-run property invariants, chunker, spoken-form rules, protocol codecs, resampler, mocked adapters, SQLite persistence, and web hooks and UI. The `packages/evals` tests cover the scenario loader, graders, judge, LLM replay, reports, speech set, turn-taking eval and eval CLI. No test needs an API key. |
| Server coverage | `pnpm --filter @amadeus/server exec vitest run --coverage` | `1731` tests across `125` files | Fails if the V8 coverage of `session/`, `runtime/`, `runtime/executors/`, `db/`, `adapters/` or `lifecycle/` is below its threshold in `apps/server/vitest.config.ts`. |
| Recorded-audio integration (fake VAD) | `pnpm --filter @amadeus/server exec vitest run src/runtime/recorded-audio.int.test.ts` | `1` of `2` tests (`4` turns in `speech-normal.wav`) | Streams `speech-normal.wav` through `SessionRuntime` with `FakeVadAdapter`, `FakeSttAdapter`, `FakeLlmAdapter`, `FakeTtsAdapter`, and `FakeToolExecutor`, and asserts turn order, H4 margins, and DB rows |
| Recorded-audio integration (real Silero VAD) | `pnpm --filter @amadeus/server exec vitest run src/runtime/recorded-audio.int.test.ts` | `2` of `2` tests (`4` turns in `speech-normal.wav`) | Streams `speech-normal.wav` through `SessionRuntime` with `SileroVadSegmenterAdapter` and fake STT/LLM/TTS/tools, and asserts turn order, H4 margins, and DB rows with zero API keys |
| Orchestrate workflow script | `pnpm test:workflow` | `34` tests | Runs `.claude/workflows/orchestrate.js` with fake agents, so the tests make no model call and need no API key. |
| Web agent E2E | `pnpm --filter @amadeus/web test:e2e:agent` | `1` Playwright flow (`4` turns) | Streams `speech-normal.wav` in Chromium through real Silero server VAD (`VAD_PROVIDER=silero`) and fake STT/LLM/TTS, and asserts captions, `playback_done`, states, and `GET /sessions/:id` |
| Web barge-in E2E | `pnpm --filter @amadeus/web test:e2e:bargein` | `n = 10` Chromium trials | Proves `@ricky0123/vad-web` stops playback in Chromium with median `onset_to_stop_ms <= 300 ms` and persists interrupted metrics |
| Live 20-turn bench | `pnpm --filter @amadeus/server gen:bench` then `pnpm bench` (3 runs) then `pnpm bench:pool` | `20` turns per run (`16` plain, `4` tool) | Measures real end-to-end server and client latency in Chromium against Silero VAD, Deepgram STT/TTS, and Groq LLM and writes `docs/latency-report.md` |
| Latency gate | `pnpm bench:gate --snapshot=docs/latency-snapshot.json` | `13` checks on the committed snapshot of the pooled `3` bench runs | Compares `docs/latency-snapshot.json` with `docs/latency-baseline.json` and exits `1` on a regression. After a new bench, `pnpm bench:gate` compares the last `3` runs (see [docs/latency-gate.md](docs/latency-gate.md)). |

## Acceptance criteria

| # | Criterion | Status | Evidence |
| --- | --- | --- | --- |
| 1 | User completes a 5+ turn conversation and the agent remembers earlier turns. | Pass | [docs/latency-report.md](docs/latency-report.md#pooled-results-n60-turns-across-3-runs) (`20` turns per run, `60/60` `ok`; turns `5`, `9` and `18` ask about an earlier order (`fixtures/audio/bench-20turns/manifest.json`)); `apps/server/src/runtime/recorded-audio.int.test.ts:539-547` (turn-3 LLM request contains turn-1 user text and agent text) |
| 2 | Median time from end of user speech to first agent audio ≤ 1.5 s (from logs, 20 test turns). | Pass | [docs/latency-report.md](docs/latency-report.md#pooled-results-n60-turns-across-3-runs) (pooled `n = 60` across `3` `20`-turn runs: `1227 ms` server median, `1302 ms` client median) |
| 3 | Live captions show partial and final transcripts. | Pass | `apps/server/src/runtime/session-runtime.test.ts:809` (`handles model ack (preToolText), STT partials, tool error, and barge-in INTERRUPT`); `apps/web/src/call/controller.test.ts:265` (`handles server state transitions and builds user and agent captions by turn_id and sentence_idx`) |
| 4 | Barge-in works: agent audio stops within ~300 ms of user speaking. | Pass | `apps/web/e2e/bargein.e2e.ts:31`; [docs/bargein-report.md](docs/bargein-report.md#pooled-results) (`n = 40` across `4` runs: `104 ms` median, `124 ms` p90, `134 ms` max `onset_to_stop_ms`, `0` misfires) |
| 5 | Sample tool is invoked correctly when asked a relevant question. | Pass | `apps/server/src/runtime/session-runtime.test.ts:599` (`runs a tool turn with clip ack, updates TurnStore, and drops late callbacks after close`); [docs/latency-report.md](docs/latency-report.md#pooled-stage-summary-n60) (`12/12` tool turns invoked `get_order_status` with matching order IDs) |
| 6 | All failure cases in section 6 behave as described. | Pass | Section 6 failure table below |
| 7 | Each session's transcript and per-stage latencies are persisted and retrievable by session_id. | Pass | `apps/server/src/sessions.test.ts:65` (`returns 200 with persisted transcript and metrics for an ended session`); `apps/server/src/db/turn-store.test.ts:70` (`defers DB writes until turn flush, logs flush duration at debug, and flushes aborted turns on session end`) |
| 8 | Swapping one provider (e.g. TTS) needs only config + a new adapter, no pipeline changes. | Pass | `apps/server/src/adapters/stt/groq-whisper.test.ts:92` (`buffers audio, posts 16 kHz WAV to Groq transcriptions API, and emits final transcript`); `apps/server/src/adapters/factory.test.ts:349` (`selects GroqWhisperSttAdapter with GROQ_API_KEY and sets sttFinalMs to 2500 (K2, K4)`); the swap commit `72920d5` changes only `.env.example`, `apps/server/scripts/smoke-live.ts`, `apps/server/scripts/smoke-live.test.ts`, `apps/server/src/adapters/factory.ts`, `apps/server/src/adapters/factory.test.ts`, `apps/server/src/adapters/stt/groq-whisper.ts`, and `apps/server/src/adapters/stt/groq-whisper.test.ts` |
| 9 | Unit tests for state transitions and adapters (mocked); one integration test running a recorded audio file through the full pipeline. | Pass | `apps/server/src/session/reducer.rows-01-13.test.ts:1`, `apps/server/src/adapters/stt/deepgram.test.ts:1`, `apps/server/src/adapters/llm/groq.test.ts:1`, `apps/server/src/adapters/tts/deepgram.test.ts:1`, and `apps/server/src/runtime/recorded-audio.int.test.ts:650,661` |
| 10 | README with setup, env vars, architecture diagram and how to run locally. | Pass | [Architecture](#architecture), [Quick start](#quick-start), [Environment variables](#environment-variables) |

### Spec section 6 failure cases

| Spec failure | Behavior | Test name and file |
| --- | --- | --- |
| `A`: Mic permission denied | Shows permission banner and makes no `POST /sessions` call. | `sets error banner state and makes no POST /sessions call in agent mode (echoMode: false) when getUserMedia rejects` (`apps/web/src/call/controller.test.ts:1036`) |
| `B1`: STT timeout or error | Persists `stt_timeout` / STT error row, plays fallback clip, returns to `LISTENING`, and completes next turn. | `B1: persists stt_timeout, sends fallback clip, returns to LISTENING, and completes next turn` (`apps/server/src/runtime/session-runtime.test.ts:3718`) |
| `B2`: LLM timeout or error | Fails over across `llmModels` on pre-first-token error/timeout (`D1`); if all models fail, logs one error row per failure, plays fallback clip, and completes next turn. | `persists recoverable LLM failover and retry errors to SQLite errors table (D1)` (`apps/server/src/db/turn-store.test.ts:280`); `B2: exhausts multi-model LLM chain, logs one row per failure, sends fallback clip, and completes next turn` (`apps/server/src/runtime/session-runtime.test.ts:3802`) |
| `B3`: TTS timeout or error | Persists `tts_timeout` / `tts_stall` / TTS error row, plays fallback clip, returns to `LISTENING`, and completes next turn. | `B3: persists exactly one tts_timeout row even if abort rejects adapter stream, sends fallback clip, and completes next turn` (`apps/server/src/runtime/session-runtime.test.ts:3961`) |
| `C`: WebSocket drops | Client shows `"Disconnected"`, server ends session with `ws_drop`, and flushes open turn as `"aborted"`. | `marks session ended with ws_drop and flushes the open turn as aborted when socket drops mid-turn` (`apps/server/src/ws-drop.int.test.ts:36`); `starts unmuted when echoMode is false and sets Disconnected when socket drops (F1)` (`apps/web/src/call/useVoiceCall.test.ts:329`) |
| `D`: Empty or noise-only utterance | Drops `< 250 ms` bursts and empty `STT_FINAL` silently, returns to `LISTENING`, and makes zero LLM calls. | `starts zero LLM calls on an empty STT_FINAL` (`apps/server/src/runtime/session-runtime.test.ts:507`); `drops short bursts (< 250 ms) silently` (`apps/server/src/vad/segmenter.test.ts:63`) |
| `E`: Tool call fails | Persists `tool_error`, emits `tool_status` (`failed`), passes `{ error }` to follow-up LLM, and replies. | `handles model ack (preToolText), STT partials, tool error, and barge-in INTERRUPT` (`apps/server/src/runtime/session-runtime.test.ts:809`) |
| `F1`: Silence timeout (`120,000 ms`) | Plays goodbye clip, emits `state(ENDED)` and `call_ended("silence_timeout")`, and closes WebSocket `1000`. | `#35 TIMEOUT(silence) LISTENING -> SPEAKING plays goodbye clip and schedules goodbye_close` (`apps/server/src/session/reducer.rows-28-44.test.ts:437`); `defers state(ENDED) and call_ended until queued goodbye audio drains on PLAYBACK_DONE` (`apps/server/src/runtime/session-runtime.test.ts:1539`) |
| `F2`: Max call duration (`600,000 ms`) | Aborts active turn if any, plays goodbye clip, emits `state(ENDED)` and `call_ended("max_duration")`, and closes WebSocket `1000`. | `#36 TIMEOUT(max_call) LISTENING (carried turnUserText) flushes aborted (G6) and plays goodbye` (`apps/server/src/session/reducer.rows-28-44.test.ts:470`); `drains queued goodbye audio unpaced before state(ENDED)/call_ended/close on graceful goodbye_close (H13)` (`apps/server/src/runtime/session-runtime.test.ts:650`) |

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

This is the default chain. The variable `LLM_MODELS` replaces the whole chain with a JSON array of entries. An entry can use the provider `groq`, `gemini`, `cloudflare` or `local`. The server uses an entry only when the variables of its provider have values. The process skips a model at its rate limit with no request until its reset time. See [docs/llm-failover.md](docs/llm-failover.md) for `LLM_MODELS`, the other providers, their data use and their free limits.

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

## Transport: WebSocket and WebRTC

Each call uses one WebSocket at `/ws/voice` for binary audio and JSON events in the two directions ([ADR 0001](docs/adr/0001-websocket-pcm-transport.md)).

- The client sends raw `PCM16LE` mono 16 kHz frames of 640 B (20 ms), and only after `session_ready`.
- The server sends `PCM16LE` mono 24 kHz audio after a 10 B header with `turn_id` and `seq`.

Good consequences:

- One protocol package (`packages/protocol`) serves the server, the web client and the bench.
- TCP delivers the frames in sequence, so the client does not reorder frames.
- The `turn_id` of each frame lets the client drop stale audio at once after a barge-in.

Bad consequences:

- TCP has head-of-line blocking: if one packet is lost, all later audio waits for the retransmission. WebRTC over UDP does not have this problem (judgement, not measured).
- The transport has no jitter buffer and no echo cancellation. A playback ring buffer of 2,000 ms and the `getUserMedia` constraints of the browser do this work.
- The repo has no WebRTC spike and no WebRTC measurement. All bench and barge-in runs used a browser and a server on `127.0.0.1`, so no run measured loss or jitter on a real network.

## Decision records

The [index of the decision records](docs/adr/README.md) gives the context, the decision, the options not chosen and the consequences of each main design decision.

- [0001: WebSocket transport with raw PCM16 frames](docs/adr/0001-websocket-pcm-transport.md)
- [0002: Two VADs: Silero on the server for turns, vad-web in the browser for barge-in](docs/adr/0002-two-vads.md)
- [0003: Functional core and imperative shell for the session](docs/adr/0003-pure-session-reducer.md)
- [0004: Sentence chunks into a pre-warmed TTS socket, with provider hosts in India](docs/adr/0004-sentence-tts-prewarm.md)
- [0005: Text-level evals through the real runtime, with record and replay of LLM responses](docs/adr/0005-evals-record-replay.md)

## Repo rules

[AGENTS.md](AGENTS.md) gives the full list of rules for a change. The list below gives some of its rules:

- Vendor SDKs and vendor URLs are only in `apps/server/src/adapters/<kind>/<vendor>.ts`.
- `session/reducer.ts`, `vad/segmenter.ts` and `pipeline/chunker.ts` are pure: they have no I/O, no timers and no clock.
- Each async operation of a turn takes the `AbortSignal` of the turn and stops promptly on abort.
- Each pipeline stage records a mark in `metrics/turn-timer.ts`.

`eslint.config.mjs` blocks vendor SDK imports and provider URLs outside the adapter folders. It also blocks I/O, timers and clocks in the pure files of `apps/server/src/session/`.

## Why TypeScript

The spec names no language. One language from browser to server lets both sides share `packages/protocol` Zod schemas, so a schema change breaks the build on both sides. The server work is network I/O streams, which suits Node. Silero VAD runs from its ONNX model (`onnxruntime-node` on the server and `@ricky0123/vad-web` on the client), so no Python ML runtime is needed.

## Known limits

- **Free-tier Groq queue spikes:** Free-tier rate limits cause variable queue delays; `11.39 s` server `queue_time` (`11.7 s` dispatch-to-headers) appeared in a live smoke run, which triggers `2,000 ms` `llm_first_token` failover.
- **Forced tool calls fail occasionally:** Forced `get_order_status` calls (`G21`) failed with `llm_tool_use_failed` on `3` of `12` tool turns and failed over to `openai/gpt-oss-120b` (about `500 ms` added per failover): run `2026-12-07T14-45-51-384Z` turn `4` (order `1089`, `2468 ms`) and turn `8` (order `451289`, `2089 ms`), and run `2026-12-09T09-46-22-658Z` turn `8` (order `451289`, `1624 ms`).
- **Synthesized bench speech:** `pnpm bench` uses Deepgram `aura-2-apollo-en` clips in headless Chromium instead of live human microphones.
- **Ack clip precedes tool replies:** Tool turns play the `"One moment"` clip (`~746 ms`) before reply audio starts.
- **Chrome target only:** Client capture and `@ricky0123/vad-web` target Chrome and were tested on Chromium; other browsers are untested.
- **No authentication:** `POST /sessions`, `GET /sessions/:id`, and `WS /ws/voice` have no auth checks.
- **Single server process with SQLite:** Active WebSocket session claims live in `SessionStore` in memory and persist to a local `node:sqlite` database.
- **Groq free-tier daily limit:** On the free tier, `qwen/qwen3.8-27b` allows `100` requests per day for each organization (HTTP `429` body, 2026-12-17).
- **Broken qwen tool-call syntax:** Some `qwen/qwen3.8-27b` tool calls come back as `tool_use_failed`, because the tool-call syntax is broken (for example `<function(` in place of `<function=`). The server then fails over to `openai/gpt-oss-120b`, so the turn is slower.
- **Recovery after a claimed check is not measured:** Recovery after an earlier claimed check (spike probes T9 and T10) is not measured with G25 (tool calls and tool results in the LLM history).

## Documentation

- [Architecture](docs/ARCHITECTURE.md): the first architecture of the MVP and its phased roadmap.
- [Design and contracts](docs/DESIGN.md): the M1 design, the contracts and the state transitions of the session.
- [Roadmap v2](docs/ROADMAP.md): the tasks after the spec MVP and the status of each task.
- [Latency report](docs/latency-report.md): the method and the median and p90 of each stage of the latency bench with real providers.
- [Latency gate](docs/latency-gate.md): how `pnpm bench:gate` compares the stats of bench runs with a committed baseline.
- [Barge-in report](docs/bargein-report.md): the method and the results of the barge-in runs in headless Chrome with fake server adapters.
- [Turn-taking report](docs/turn-taking-report.md): a generated report of the end of turn of the server segmenter and the barge-in rule of the client, on labeled fixture clips.
- [Abuse protection](docs/abuse-protection.md): the 4 limits against abuse of a public deployment, their variables and their refusals.
- [Cost for each call](docs/call-cost.md): how the server measures the usage of each call, and how to get the cost of a call.
- [Call record](docs/call-record.md): the optional local audio record of each agent call, its variables and how to delete the records.
- [Call summary](docs/call-summary.md): how the server writes a summary of each call, how to enable it and what is not done.
- [End-of-turn policy](docs/turn-policy.md): the end-of-turn policy, the text rule and the eval that measures them.
- [Speech report](docs/speech-report.md): a generated report of the speech set. The speech set was not run.
- [Container](docs/container.md): the build, the run, the variables and the volume of the container image.
- [Capacity report](docs/capacity-report.md): a generated report of the measurement runs of the load test script `apps/server/scripts/load-test.ts`.
- [Contract proposals](docs/contract-proposals.md): the exact text of each proposed change to a human-owned contract. The doc changes no contract file.
- [Design system](docs/design-system.md): the design references and the design tokens of the web client.
- [Decision records](docs/adr/README.md): the index of the architecture decision records (ADRs).
- ADRs: [0001 WebSocket transport](docs/adr/0001-websocket-pcm-transport.md), [0002 two VADs](docs/adr/0002-two-vads.md), [0003 pure session reducer](docs/adr/0003-pure-session-reducer.md), [0004 sentence TTS and pre-warm](docs/adr/0004-sentence-tts-prewarm.md), [0005 evals with record and replay](docs/adr/0005-evals-record-replay.md).

## Project structure

- `.agents` — Agent rules and skills (`check`, `new-adapter`)
- `.claude` — The orchestrate workflow (`.claude/workflows/orchestrate.js`), its skill (`.claude/skills/orchestrate/SKILL.md`) and its tests (`pnpm test:workflow`)
- `.github` — GitHub Actions CI workflow (`ci.yml`)
- `apps` — `apps/server` (Fastify, WS runtime, adapters, SQLite) and `apps/web` (React, Vite, AudioWorklet client)
- `docs` — Reports, design documents and decision records. See [Documentation](#documentation).
- `fixtures` — `16 kHz` WAV fixtures and Audacity labels for unit, integration, and bench runs
- `packages` — `packages/protocol` (`@amadeus/protocol`: Zod events, `10 B` audio codec), `packages/audio` (`@amadeus/audio`: resampler, PCM/WAV helpers) and `packages/evals` (`@amadeus/evals`: the eval suite)
- `spikes` — Phase 0 standalone provider and browser audio spikes

## License

The code is under the MIT License. See [LICENSE](LICENSE).
