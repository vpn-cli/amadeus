# Voice Agent MVP — Architecture & Roadmap

Real-time voice agent: browser mic → Silero VAD → streaming STT → LLM (+tools) → sentence-level TTS → speaker.

This document synthesizes [Technical Assignment.pdf](../Technical%20Assignment.pdf) with our self-paced, zero-cost-tier architecture and phased roadmap.

---

## 1. Goals & Acceptance Criteria

Must pass all 10 acceptance criteria from §7 of the spec:

1. User completes a 5+ turn conversation and the agent remembers earlier turns.
2. Median time from end of user speech to first agent audio ≤ 1.5 s (measured over 20 test turns).
3. Live captions show partial (`transcript_partial`) and final (`transcript_final`) transcripts.
4. Barge-in works: agent audio stops within ~300 ms of user speaking.
5. Sample tool (`get_order_status` / `get_current_time`) is invoked correctly when asked a relevant question.
6. All failure cases in §8 behave as described.
7. Each session's transcript and per-stage latencies are persisted and retrievable by `session_id` (`GET /sessions/:id`).
8. Swapping one provider (e.g., TTS or STT) needs only config + a new adapter, with zero pipeline changes.
9. Unit tests for state transitions and adapters (mocked); one integration test running a recorded audio file through the full pipeline with zero API keys.
10. `README.md` with setup, env vars, architecture diagram, and local run instructions.

### Latency & Quality Targets

| Metric | Spec | Target |
| :--- | :--- | :--- |
| Median end-of-speech → first audio (20 turns) | ≤ 1.5 s | ≤ 1.2 s |
| p90 end-of-speech → first audio | — | ≤ 1.6 s |
| Barge-in: user speaks → agent audio stops | ~300 ms | ≤ 250 ms |
| CI | — | Unit + integration tests, zero API keys |

---

## 2. Tech Stack & Zero-Cost Guardrails

| Layer | Pick | Why (with Phase 0 measured facts) |
| :--- | :--- | :--- |
| Language | TypeScript (strict), Node 22+ (tested on Node 24), pnpm workspaces | Shared protocol schemas between client, server, and bench |
| Server | Fastify + `@fastify/websocket` (`ws`), `pino` logs | Typed routes and structured logs with `session_id` / `turn_id` |
| Client | Vite + React + Tailwind, AudioWorklets | Native-rate `AudioContext` (`44.1`/`48 kHz`); `?worker&url` (`worker.format: "es"`); zero-gain sink; downmix 2ch→mono in worklet; 63-tap Kaiser FIR (`β=6.5`, cutoff `6,720 Hz`) + Catmull-Rom (`85 dB`/`78 dB` 10 kHz rejection; worst spur `58.8 dB` at 44.1k); WebRTC processing on (`0.86` env NCC, ~10–13 ms shift) / off (`0.9994` waveform NCC). Capture drop test (`spikes/browser-capture`, Chrome, laptop mic, `sampleRate = 48000`, `2` worklet input channels, 2026-11-29): `?processing=on` (`echoCancellation`/`noiseSuppression`/`autoGainControl` true, `channelCount 1`, `voiceIsolation` false) had `0` seq gaps and drift `−1` over `86,840 ms` (`4342` frames, stayed on tab) and `0` seq gaps / drift `−3` over `70,100 ms` (`3505` frames, ~`20 s` in another tab); `?processing=off` (three settings false, `channelCount 2`) had `0` seq gaps and drift `−11` over `63,640 ms` (`3182` frames, stayed on tab). Result: `?processing=on` has no frame loss, even in a background tab; open item: cause of `−11` frames in Run B (start delay vs mid-run loss; spike UI shows drift only at Stop) |
| Server VAD | Silero VAD v6.3 (pinned SHA-256 `f6f4407b...`; ONNX I/O `[1,576]` + 64-sample context, `[2,1,128]` state, `int64` sr) via `onnxruntime-node` | `p50 0.29 ms` / `p95 0.50 ms` per 32 ms window (warm-up excluded); `+1..+46 ms` vs labels; move to worker thread around ~100 sessions. Recorded VAD fixtures (`5` clips via `spikes/browser-capture` at `?processing=on`, Audacity labels, `onsetConfirmMs 256`, `vadEndMs 576`, 2026-11-29): `speech-normal` `4/4` MATCH (start `−9..+13 ms`, end `−60..+114 ms`); `mid-pause` `3/3` MATCH, `0` splits (short hesitation stays in one segment, `1 s` pause splits line; start `+26..+35 ms`, end `+4..+406 ms` on `"My order number is"` likely from a breath); `cough` `0` segments; `noise-only` `1` segment (`6592–7008 ms`, throat clear, accepted false positive handled by STT empty-final path); `echo-speakers` `1` segment (`10592–11648 ms`) |
| Client VAD | `@ricky0123/vad-web` | Local barge-in detection avoids network RTT before stopping playback. Echo test (2026-11-29): `spikes/deepgram-tts/out/long-20w-in-ws.wav` played `2x` from a Chrome tab through laptop speakers at normal volume (`?processing=on`); playback heard in room, no audible playback in recording, yet Silero detected `1` segment (`10592–11648 ms`) near second playback start (nothing audible). Open item: possible AEC residual at playback start; `@ricky0123/vad-web` can hit the same false trigger; double-talk (user speech during playback) not tested |
| STT (streaming) | Deepgram Nova-3 live WebSocket (`wss://api.in.deepgram.com`) | India endpoint: TCP `40 ms`, fresh WS open `171 ms`, `stt_final` (`Finalize→from_finalize`) `80 ms` med / `119 ms` p90 (vs US `api.deepgram.com`: TCP `253 ms`, open `829 ms`, `stt_final` `275 ms`). `linear16` 16 kHz mono, `interim_results`, `smart_format` + numerals (`"one zero four two"` → `"1042"`), `endpointing=false`, `KeepAlive` between turns, pre-warmed per session; confirm burst gives `403 ms` first caption vs `777 ms` real time |
| STT (batch) | Groq `whisper-large-v3-turbo` (`api.groq.com`, `bom`) | `266 ms` request → transcript, 100% accuracy (swap/fallback adapter; cannot emit partial captions). Free quota: `7,200` audio-s/h, `28,800`/day, `20 RPM`, `2,000 RPD`, `10 s` min billed/req |
| LLM | Groq OpenAI-compatible API (HTTP/2 `undici` `Agent`) + Gemini failover | Inference in Mumbai (`x-groq-region: bom`, `-MAA` edge, ~90 ms network; `/models` ~300 ms is control-plane only; HTTP/2 avoids `+90–135 ms` H1 abort reconnect). Chain: `qwen/qwen3.8-27b` (`reasoning_effort=low`, `reasoning_format=parsed`; `n=30` on `voice-v2` + `tools-v3`, 2026-11-29: `30/30` C-time/C-order/Plain/Near-miss 1/2, 0 unwanted calls/claimed-check/think leaks, first content `182–193 ms` med / `192–218 ms` p90, ~57 ms queue med, ~28 completion tokens/req, 0 reasoning deltas in 210 requests; C-order emitted `"Let me check that for you.\n\n"` in 29/30 runs, C-time 0/30; with `reasoning_effort=none`, `n=10`: 2/10 C-time, 2/10 C-order, 3/10 `ClaimedCheckNoTool`) → `openai/gpt-oss-120b` (`reasoning=low`, `parsed`, `~447 ms` TTFT, `318 ms` queue med) → `openai/gpt-oss-20b` (`reasoning=low`, `parsed`) → `models/gemini-3.5-flash-lite` (`thinking=minimal`, `615–836 ms` TTFT, not tested on `tools-v3`). Free limits: `200k` TPD/model, `1,000` RPD, `8k` TPM, `30` RPM, `on_demand` only |
| TTS | Deepgram Aura-2 `aura-2-thalia-en` over `wss://api.in.deepgram.com/v1/speak` | `linear16` `24 kHz` mono, 1 pre-warmed socket/call (`184.5 ms` open vs `840.1 ms` US), `tts_first_audio` `107 ms` med (`111 ms` p90) vs `353 ms` US, `Clear→Cleared` `42.5 ms` (`100%` survival), WS `ping` every ~20 s survives `300 s` idle (`{"type":"KeepAlive"}` closes `1008 DATA-0000`), Flush cap `20/60 s` → Flush sentence 1 + end-of-turn; default host stalled `13–23 s` / `30 s` timeout. Listening check (`spikes/deepgram-tts/out`, India host, 2026-11-29): `"Your order 1042 has shipped."` → `"one thousand forty-two"` + garbled next word; `"Your order 1 0 4 2 has shipped."` → `"one-oh-four-two"`; `"Your order one zero four two has shipped."` → `"one-oh-four-two"` (different tone); `"Your order ten forty-two has shipped."` → `"ten forty-two"` (clear, sounds like a time); `"It's 3:45 PM right now."` → `"three forty-five PM"` (correct) |
| DB | SQLite (`better-sqlite3`) + Drizzle locally | Zero-setup local persistence (use Supabase Postgres if deployed to ephemeral Render) |
| Validation | Zod for WS events and env config | Shared runtime + static validation |
| Tests / CI | Vitest, GitHub Actions | Fast unit + keyless recorded-audio integration tests |

**Zero-cost rule:** Never attach a payment card to any provider account.
- **Deepgram:** \$200 signup credit, no credit card, non-expiring.
- **Groq & Gemini:** Free tiers with rate limits (develop primarily against fake adapters and replay fixtures to stay well under daily limits).
- **Hosting (optional):** Render free tier (no card; sleeps after 15 min idle, ephemeral disk).

---

## 3. System Architecture & Core Principles

```mermaid
flowchart LR
  subgraph Client["Browser (Chrome target)"]
    Mic["Mic -> Capture Worklet\n48k -> 16k PCM16LE, 20ms"]
    ClientVad["@ricky0123/vad-web\nbarge-in only"]
    Play["Playback Worklet\n24 kHz ring buffer"]
    UI["Call UI\ncaptions · status · latency panel"]
  end

  subgraph Server["Node + Fastify + ws"]
    WS["WS Gateway\nZod-validated events"]
    Reducer["Session Reducer (pure)\nstate · timeouts"]
    Silero["Silero VAD v6.3 (same ONNX I/O as v5: [1,576] input with 64-sample context, [2,1,128] state, int64 sr)\nonnxruntime-node"]
    STT["STT Adapter\nDeepgram Nova-3 / Batch"]
    Turn["Turn Controller\nAbortController per turn"]
    LLM["LLM Adapter\nGroq -> Gemini failover"]
    Tools["Tool Executor\n3s timeout"]
    Chunker["Sentence Chunker (pure)"]
    TTS["TTS Adapter\nDeepgram Aura-2 WS"]
    Metrics["Turn Timer + pino\nSQLite · Drizzle"]
  end

  Mic -->|"binary 16kHz PCM"| WS
  Mic --> ClientVad
  ClientVad -->|"interrupt (played_ms)"| WS
  WS --> Silero --> STT --> Turn
  WS <--> Reducer
  Turn --> LLM
  LLM <--> Tools
  LLM -->|"tokens"| Chunker --> TTS -->|"agent_audio (10B hdr + 24kHz PCM)"| WS
  WS -->|"binary frames"| Play
  WS -->|"events & timings"| UI
  Turn --> Metrics
```

### Core Principles
1. **Functional core, imperative shell:** `session/reducer.ts` is pure: `(state, event) => { state, effects }`. `session/runtime.ts` executes side effects.
2. **Pipeline sees interfaces only:** Vendor SDKs and URLs live strictly in `apps/server/src/adapters/<kind>/<vendor>.ts`. `adapters/factory.ts` is the only module reading `*_PROVIDER` config. Enforced by ESLint `no-restricted-imports`.
3. **One `AbortController` per turn:** LLM fetch, tool calls, and TTS streaming all observe the same `AbortSignal`. Cancelling a turn is a single `abort()`.
4. **Turn-tagged outbound audio:** Every server→client `agent_audio` binary frame carries its `turn_id` and `seq`, announced by `audio_start`. Client drops frames from interrupted/stale turns immediately.
5. **Pre-warm at session start:** Open STT/TTS sockets and keep-alive connections on `session_start` (transitioning `IDLE → LISTENING` on `PREWARM_DONE` + `session_ready`) so turns avoid cold TLS handshakes.

---

## 4. Repo Layout

```text
amadeus/
├─ AGENTS.md
├─ .agents/
│  ├─ rules/                  # architecture.md, audio.md, testing.md
│  └─ skills/                 # /check, /new-adapter
├─ spikes/                    # Phase 0 standalone learning spikes
├─ apps/
│  ├─ server/src/
│  │  ├─ main.ts              # Fastify boot, REST routes, WS gateway
│  │  ├─ config.ts            # Zod-validated env
│  │  ├─ session/             # reducer.ts (pure), runtime.ts, manager.ts
│  │  ├─ pipeline/            # turn-controller.ts, chunker.ts (pure), history.ts, prompt.ts
│  │  ├─ vad/                 # silero.ts (ONNX), segmenter.ts (pure)
│  │  ├─ adapters/            # types.ts, factory.ts, stt/, llm/, tts/
│  │  ├─ tools/               # registry.ts, order-status.ts, current-time.ts
│  │  ├─ metrics/             # turn-timer.ts
│  │  ├─ db/                  # schema.ts, repo.ts
│  │  └─ assets/clips/        # pre-rendered fallback & goodbye WAVs
│  └─ web/src/
│     ├─ audio/               # capture.worklet.ts, playback.worklet.ts
│     ├─ call/                # useVoiceCall.ts
│     └─ components/          # CallControls, StatusPill, Captions, LatencyPanel
├─ packages/
│  ├─ protocol/               # Zod events + binary frame codec (client, server, bench)
│  └─ audio/                  # PCM16<->Float32, resampler, WAV read/write
├─ fixtures/audio/            # 20 recorded 16kHz WAVs + expected transcripts
├─ scripts/                   # bench.ts, ping-providers.ts, gen-clips.ts
└─ docs/                      # ARCHITECTURE.md, DESIGN_NOTE.md, latency-report.md
```

---

## 5. Contracts

`docs/DESIGN.md` is the single source of truth for M1 contracts (`packages/protocol/**` and `apps/server/src/adapters/types.ts` are human-owned):

- **Wire protocol ([`DESIGN.md` §2](DESIGN.md#2-wire-protocol-packagesprotocol-zod-versioned)):** Client sends raw `640 B` `PCM16LE` 16 kHz mono frames (`seq 0` = first frame after `session_ready`). Server sends `10 B` LE header (`u8 kind=1`, `u8 version=1`, `u32 turn_id`, `u32 seq`) + `PCM16LE` 24 kHz mono frames, bracketed by `audio_start { turn_id, kind, seq }` and `agent_audio_end { turn_id, total_bytes }`, plus Zod-validated JSON events.
- **Adapter interfaces ([`DESIGN.md` §4](DESIGN.md#4-adapter-interfaces-appsserversrcadapterstypests)):** Call-scoped `VadSession`, `SttSession`, and `TtsSession` (`startTurn(turnId, signal)`), turn-scoped `LlmAdapter.stream(..., signal)`, and `Tool<TArgs>`, plus keyless `Fake*` adapters and batch/REST swap proofs.
- **Persistence & API ([`DESIGN.md` §8](DESIGN.md#8-persistence-sqlite--drizzle--get-sessionsid)):** SQLite + Drizzle tables (`sessions`, `turns` with `kind: "reply" | "clip"`, `tool_calls`, `turn_metrics` with nullable `t0_seq`, `errors`) flushed per turn so `GET /sessions/:id` works live and post-call.

---

## 6. Turn Lifecycle & Barge-In

See [`DESIGN.md` §3](DESIGN.md#3-session-reducer-appsserversrcsessionreducerts), [`§7`](DESIGN.md#7-barge-in-history--spoken-form-normalization), and [`§9`](DESIGN.md#9-provider-connection-lifecycle-decided) for the full state table, guard classes, and provider lifecycle:

- **Reducer & scopes:** Pure `(state, event) => { state, effects }` over `IDLE → LISTENING ↔ THINKING ↔ SPEAKING → ENDED` (`PREWARM_DONE` emits `session_ready`), with monotonic `captureTurnId` (open speech) and `activeTurnId` (thinking/playing), generation-guarded timers, and `goodbyeTurnId` drain guard.
- **VAD, STT & chunker:** Silero v6.3 (`0.5/0.35`, `256 ms` confirm, `576 ms` VAD end, `500 ms` pre-roll burst from `start − 100 ms`), Deepgram Nova-3 (`Finalize` on `VAD_END`, `KeepAlive` every `~5 s` between turns only on STT), and pure sentence chunker + deterministic spoken-form ID rewriting (`"1042"` → `"1 0 4 2"`).
- **Barge-in & echo:** Client `@ricky0123/vad-web` stops playback and sends `interrupt { turn_id, played_ms, detect_to_stop_ms }` for proportional heard-text truncation; server runs provisional echo carry-over (`echoSuspect` + `VOICED_AFTER_REF` at `250 ms`) and `Clear` + WS `ping` (`~20 s`, never `KeepAlive`) on Deepgram TTS `/v1/speak`.

---

## 7. Latency Budget (`performance.now()`)

Measured Phase 0 medians (server local in India, run 2026-11-29 on `qwen/qwen3.8-27b` with `reasoning_effort=low`, `reasoning_format=parsed`, `voice-v2`, `tools-v3`, `n = 30` per prompt): no-tool budget `576 + 80 + ~190 + ≤ 48 + 107 ≈ 1,000 ms` (`openai/gpt-oss-120b`: `576 + 80 + 447 + ≤ 48 + 107 ≈ 1,258 ms`). On `qwen/qwen3.8-27b` (`n = 30`), C-order first content was `182.6 ms` med and tool call `352.3 ms` med, C-time first tool-call delta was `245.7 / 274.8 ms` (med / p90), tool turn end-to-end was `434–553 / 478–653 ms` (med / p90), and follow-up TTFT was `184–193 ms` med.

| Stage | Measurement | Phase 0 Measured (India) | Spec / Target Budget |
| :--- | :--- | :--- | :--- |
| `vad_end_ms` | Last voiced frame arrival → VAD end decision | `576 ms` (18 × 32 ms windows) | `576 ms` (550 ms hang quantized) |
| `stt_final_ms` | `Finalize` → `from_finalize` (`api.in.deepgram.com`) | `80 ms` med / `119 ms` p90 | `≤ 200 ms` |
| `llm_first_token_ms` | Final transcript → first content token (H2) | `182–193 ms` med / `192–218 ms` p90 (`qwen/qwen3.8-27b`, ~57 ms queue); `447 ms` med (`gpt-oss-120b`, 318 ms queue); `615–836 ms` (Gemini) | `≤ 450 ms` (spec total ≤ 1.5 s) |
| `first_sentence_ms` | First content token → first chunk sent to TTS | `≤ 48 ms` budget (`18–48 ms` `gpt-oss`) | `≤ 80 ms` |
| `tts_first_audio_ms` | `Flush` → first `agent_audio` (`api.in.deepgram.com` warm WS) | `107 ms` med / `111 ms` p90 | `≤ 250 ms` |
| `total_ms` | Last voiced frame → first `agent_audio` sent | `≈ 1,000 ms` med (`qwen/qwen3.8-27b`); `≈ 1,258 ms` med (`gpt-oss-120b`) | `≤ 1,500 ms` (spec) |

---

## 8. Error Handling Matrix

See [`DESIGN.md` §6](DESIGN.md#6-error-matrix--timeouts) for the full 18-row failure matrix and `~10×` p90 timeouts:

- **Timeouts:** `stt_final` `1000 ms`, `llm_first_token` `2000 ms`, `llm_budget` `3500 ms`, `tool` `3000 ms`, `tts_first_audio` `1500 ms`, `tts_stall` `2000 ms`, `goodbye_close` `clip_ms + 1000 ms`, `silence` `120 s`, `max_call` `600 s`.
- **Failover & retries:** Pre-warm retries once (`PREWARM_FAILED` → `internal_error` with zero audio); `tool_use_failed` retries once on the same model; pre-first-token LLM errors/429s fail over `qwen/qwen3.8-27b → openai/gpt-oss-120b → openai/gpt-oss-20b → models/gemini-3.5-flash-lite` within `3500 ms` `llm_budget`.
- **Clips & protocol:** Recoverable active-turn failures flush metrics once (`outcome = "fallback" | "failed"`) and play a pre-rendered fallback clip (`kind = "clip"`); `silence`/`max_call` play the goodbye clip under `goodbyeTurnId`; bad sequence (`MIC_FRAME` before `session_ready`), `len !== 640`, or version mismatch close WS immediately.

---

## 9. Testing Strategy

- **Unit (`pnpm test`):** Pure reducer table tests, chunker, pure segmenter (synthetic probability arrays), `played_ms` truncation, tool timeouts/errors, Zod protocol round trips, adapters vs local mock WS/fetch. Zero API keys.
- **Integration (`pnpm test:int`):** Stream fixture WAVs through real Silero VAD + fake adapters (`FakeStt`, scripted `FakeLlm` with tool calls, `FakeTts` timed silence), asserting event order, state transitions, DB rows, and barge-in. Zero API keys.
- **Bench (`pnpm bench`):** Real keys, 20 fixture WAVs (`ffmpeg -i in.m4a -ac 1 -ar 16000 -sample_fmt s16 out.wav`), writes `docs/latency-report.md` with median and p90 per stage + end-to-end.

---

## 10. Phased Roadmap (Self-Paced)

- **Phase 0 — Spikes (`spikes/`):** Standalone scripts validating each API/runtime before Phase 1:
  1. `spikes/silero-vad` ✔: Silero VAD v6.3 ONNX in Node (`onnxruntime-node`, `512 + 64` context + `state`, pure segmenter).
  2. `spikes/browser-capture` ✔: Browser mic capture worklet (`48/44.1 kHz → 16 kHz` Kaiser FIR + Catmull-Rom) + fake-mic E2E capture-to-VAD smoke.
  3. `spikes/deepgram-stt` ✔: Deepgram Nova-3 live WS (`api.in.deepgram.com`) vs Groq Whisper batch benchmark.
  4. `spikes/groq-llm` ✔ (`qwen/qwen3.8-27b` `tools-v3` `n=30` verified 2026-11-29): Groq HTTP/2 streaming, `voice-v2` + `tools-v3`, `qwen/qwen3.8-27b`, `gpt-oss-120b`/`20b`, Gemini failover.
  5. `spikes/deepgram-tts` ✔: Deepgram Aura-2 `/v1/speak` WS (`api.in.deepgram.com`) vs REST, `Clear` survival, idle probe, spoken-form IDs.
- **Phase 1 — Spec MVP (M1–M4):**
  - M1: pnpm monorepo, TS strict, ESLint import boundary, Vitest, CI, `packages/protocol`, `config.ts`, `POST /sessions` + WS echo, `ping-providers.ts`.
  - M2: Capture/playback worklets, `packages/audio`, Silero + pure segmenter, pure reducer + manager, batch path (Whisper + Groq + Deepgram REST), turn timer, SQLite, `GET /sessions/:id`.
  - M3: Deepgram live STT + captions, LLM streaming + pure chunker + Aura-2 WS TTS, turn-tagged frames, multi-turn history.
  - M4: Barge-in + `played_ms`, streamed tool-call loop, error matrix + pre-rendered clips, Gemini failover, keyless CI integration test.
- **Phase 2 — Resume-Ready:** Live latency waterfall panel, 20-turn bench report (`docs/latency-report.md`), `README.md`, `DESIGN_NOTE.md`, 2:30 demo video (plus optional Render + Supabase deploy).
- **Phase 3 — Depth (pick 1–2):** Deepgram Flux vs Silero+Nova-3 comparison; concurrency load test; fully local mode (`whisper.cpp` + Ollama + Piper); adaptive endpointing.

**Update 2026-12-21:** Phase 2 and Phase 3 above are replaced by [ROADMAP.md](ROADMAP.md).
