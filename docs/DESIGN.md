# Voice Agent MVP — M1 Design & Contracts

> **Status:** Approved for Phase 1 (M1), 2026-11-28. [PROPOSED] items are approved defaults, revisable with measurements.  
> **Tag legend:** **`[DECIDED]`** = backed by Phase 0 measurements, a Phase 0 handoff note (not in the repo), spike READMEs, or explicit rulings. **`[PROPOSED]`** = M1 design proposal awaiting final sign-off.

---

## 1. Scope & Traceability

This design covers all requirements in `Technical Assignment.pdf` (§5–§9), incorporating the measured Phase 0 findings from `spikes/`.

### 1.1 Acceptance Criteria (§7 of Spec)

| # | Spec Acceptance Criterion | Satisfied By (Design Section) | Verification / Evidence |
| --- | --- | --- | --- |
| 1 | User completes a 5+ turn conversation and agent remembers earlier turns | §3 (Reducer), §8 (Persistence `turns`), §9 (`START_CALL` warm lifecycle) | Multi-turn E2E call; server passes `≤ 1,500` estimated history tokens (oldest dropped first; system prompt & tools always kept, with honest barge-in `spoken_text` from §7) to `LlmAdapter.stream()` |
| 2 | Median time from end of user speech to first agent audio ≤ 1.5 s (20 test turns) | §5 (Latency definitions), §9 (`api.in.deepgram.com` + Groq H2 + 2-Flush TTS) | Phase 0 measured India median sum ≈ 1,000 ms (`qwen/qwen3.8-27b`) / ≈ 1,258 ms (`gpt-oss-120b`); Phase 2 `pnpm bench` (`20` fixture turns: 16 non-tool + 4 tool) emits `docs/latency-report.md` reporting non-tool, tool, and overall median/p90 |
| 3 | Live captions show partial and final transcripts | §2 (`transcript_partial`, `transcript_final`), §4 (`SttAdapter` `partials: true`) | Deepgram Nova-3 (`interim_results=true`, pre-roll burst at confirm: `403 ms` median first caption); UI renders `transcript_partial` → `transcript_final` |
| 4 | Barge-in works: agent audio stops within ~300 ms of user speaking | §2 (`interrupt`, `turn_id` header), §3 (`SPEAKING` client-authoritative barge-in), §5.3 (`onset_to_stop_ms`), §7 (Heard-text history), §9 (`Clear`) | Client `@ricky0123/vad-web` stops playback locally, drops stale `turn_id` frames, server sends `Clear` (`42.5 ms` med `Clear→Cleared`). Acceptance: Chrome fake-mic integration test median `onset_to_stop_ms ≤ 300 ms` over `n ≥ 10` (`detect_to_stop_ms` logged as diagnostic only) |
| 5 | Sample tool is invoked correctly when asked a relevant question | §4 (`Tool`, `LlmAdapter`), §5 (`ack_audio_ms`, `tool_ms`), §8 (`tool_calls`) | `[DECIDED G19, G20, G21]` `tools-v4` has `get_order_status` (`{ order_id }`) only under `voice-v3.3` (`[DECIDED G23]`; `get_current_time` was removed); `tool_choice: "required"` is set on the first request of an order-intent turn only when an order ID is in `turnUserText` or `knownOrderIds` has `1` entry |
| 6 | All failure cases in §6 behave as described | §6 (Error Matrix & Timeouts), §9 (Pre-rendered fallback/goodbye clips) | Unit tests per error row + timeout test suite (zero API keys) |
| 7 | Each session's transcript and per-stage latencies are persisted and retrievable by `session_id` | §5 (`turn_metrics`), §8 (`sessions`, `turns`, `tool_calls`, `turn_metrics`, `errors`, `GET /sessions/:id`) | Drizzle/SQLite integration test asserts per-turn flushed rows, live `GET /sessions/:id` during an active call, `turns.kind`, nullable `t0_seq` and stage metrics, and turn `outcome` |
| 8 | Swapping one provider needs only config + a new adapter, no pipeline changes | §4 (Adapter interfaces + Groq Whisper & REST TTS swap proofs), §11 (ESLint boundary) | ESLint `no-restricted-imports` blocks vendor SDKs outside `adapters/<kind>/<vendor>.ts`; swap proofs in §4.5 |
| 9 | Unit tests for state transitions & adapters (mocked); 1 integration test with recorded audio & zero API keys | §3 (Pure reducer), §4 (Fakes for STT/LLM/TTS + real Silero ONNX), §6 (Test column) | Vitest table-driven reducer tests, mock WS/fetch adapter tests, keyless `pnpm test` with fixture WAV + real Silero v6.3 |
| 10 | `README.md` with setup, env vars, architecture diagram, and local run instructions | §11 (Monorepo layout) | Delivered in Phase 1/2 once monorepo + `pnpm dev` / `pnpm test` / `pnpm bench` are wired |

### 1.2 Error Rows (§6 of Spec)

| # | Spec Failure Row | Satisfied By | Verification / Evidence |
| --- | --- | --- | --- |
| 1 | Mic permission denied | §6 Row 1 (Client requests `getUserMedia` *before* `POST /sessions`) | Client unit/UI test: denied mic shows banner and never calls `POST /sessions` |
| 2 | STT / LLM / TTS timeout or error | §6 Rows 2, 7–13 (Timeouts, failover, pre-rendered fallback clip, logged error) | Mock WS/fetch failure + timeout unit tests assert fallback clip, error log, and return to `LISTENING` |
| 3 | WebSocket drops | §3 (`WS_CLOSE`), §6 Row 3 (Client `"Disconnected"`, server aborts turn & persists) | WS drop integration test asserts `end_reason = "ws_drop"`, `ended_at` set, transcript saved |
| 4 | Empty / noise-only utterance | §3 (`STT_FINAL_EMPTY`), §6 Row 4 (Dropped, back to `LISTENING`, no LLM call) | Reducer unit test + VAD `noise-only` test assert `0` LLM calls |
| 5 | Tool call fails | §4 (`Tool`), §6 Row 5 (3 s timeout / error `{ error }` returned to LLM) | Tool-executor unit test asserts `{ error }` passed to follow-up LLM turn and graceful spoken apology |
| 6 | Max duration / silence timeout | §3 (`TIMEOUT_SILENCE`, `TIMEOUT_MAX_CALL`), §6 Row 6 (Pre-rendered goodbye clip + `call_ended`) | Reducer timer tests assert goodbye clip, `call_ended`, DB persist, and `ENDED` |

### 1.3 Deliverables (§9 of Spec)

| # | Spec Deliverable | Satisfied By |
| --- | --- | --- |
| 1 | PR(s) with backend, frontend, tests, and `README.md` | §11 (`apps/server`, `apps/web`, `packages/protocol`, `packages/audio`), §3–§8 |
| 2 | 2–3 min demo recording of a multi-turn call including a barge-in and a tool call | Phase 2 deliverable exercising §3 (multi-turn + barge-in), §4 (tool call), §7 (heard-text history) |
| 3 | Latency report (median + p90 per stage) from 20 test turns | §5 (`turn_metrics` stage definitions), §8 (`GET /sessions/:id`), Phase 2 `scripts/bench.ts` → `docs/latency-report.md` (turn mix: 16 non-tool + 4 tool turns; reports non-tool and tool turns separately alongside the overall median and p90) |

---

## 2. Wire Protocol (`packages/protocol`, Zod, Versioned)

`[DECIDED]` Transport is Fastify + `@fastify/websocket` at `/ws/voice?session_id=<uuid>`. Messages are validated at runtime with Zod schemas exported from `packages/protocol` and shared by `apps/server` and `apps/web`.

### 2.1 Binary Audio Frames

- **Client → Server (`mic_audio`):** `[DECIDED]`
  - **Raw `PCM16LE`, mono, `16,000 Hz`, NO header, exactly `640` bytes per frame (`320` samples = `20 ms`).**
  - **Pre-session sequence rule (`[PROPOSED]`):** The client **must** wait for `session_ready` before sending its first binary audio frame. Any binary frame received before `session_ready` (in `IDLE`) causes the server to emit `error { code: "bad_sequence", stage: "protocol", message: "...", recoverable: false }`, persist the error, and close the WebSocket immediately (`1002` / `1008`). It must not be ignored, because doing so would desync the implicit `seq` counter.
  - **Implicit `seq`:** `0`-based frame counter incremented by `1` per `640 B` frame after `session_ready`, counted identically on client and server (`audioTimeMs = seq * 20`).
  - **Frame size enforcement (`[PROPOSED]`):** Any binary frame after `session_ready` whose `byteLength !== 640` causes the server to emit `error { code: "bad_frame_size", stage: "protocol", message: "...", recoverable: false }`, persist the error, and close the WebSocket immediately (`1002` / `1008`).
  - **Mic gap detection (`[PROPOSED]`):** If `receiveAt - prevMicReceiveAt > 500 ms` while `state === "LISTENING"`, server logs a `mic_stall` metric/warning event (no state change, no fallback clip).

- **Server → Client (`agent_audio`):** `[DECIDED]`
  - **`10`-byte little-endian header** followed by `PCM16LE`, mono, `24,000 Hz` payload starting at byte offset `10` (chosen over 9 bytes because offset `9` puts `Int16Array` at an odd `byteOffset` and throws). No 1-byte ack flag may be added to the binary header (it would break the 10 B aligned layout).
  - **Frame payload size (P3) and server send pacing (`[DECIDED G18]` — G18 amends §2.1 and §12: server send pacing):** Full server frames carry `960 B` (`480` samples, `20 ms` at `24 kHz`). Carry partial frames and odd bytes across chunks in a turn; at the end of a turn, send the final short even frame, and drop a trailing odd byte with a `warn` log. Because the client ring is `2,000 ms` and drops the oldest samples, and TTS RTF is about `4.7×`, the server sink keeps `playEndAt` (estimated time when the client finishes the audio that was sent). Ack, clips, and reply share one queue. The sink pump ticks every `20 ms` or less on the injected scheduler and runs at once when frames enter the queue. Before each frame, if `max(playEndAt, now) - now >= 500 ms`, the sink stops until the next tick; after each frame is sent, `playEndAt = max(playEndAt, now) + frameMs` (`frameMs = 20` for `960 B`, or `bytes / 48` for a short frame).
  - `seq` restarts at `0` for each `turn_id` (`1..N`). Every turn and every pre-rendered clip (`ack`, `fallback`, `goodbye`) is sent with a positive `turn_id` (`ack` uses the current `activeTurnId`; `fallback` and `goodbye` allocate a fresh `turn_id` via `nextTurnId++` and set `activeTurnId` to it). Turn IDs are monotonic and may have gaps (e.g., a discarded echo capture).
  - **Server-announced audio segments (`[PROPOSED]`):** Immediately before the first `agent_audio` binary frame of **every** audio segment (`"ack"`, `"reply"`, or `"clip"`), the server sends JSON `audio_start { turn_id, kind, seq }` (e.g., `kind: "ack", seq: 0` before `"One moment"` frames `0..K-1`, then `kind: "reply", seq: K` before the real-reply frames under the same `turn_id`; `kind: "reply", seq: 0` for a non-tool reply; `kind: "clip", seq: 0` for fallback/goodbye clips). **`[DECIDED R8]`** The reducer's `audio_start` effect omits `seq`; the outbound audio sink populates `audio_start.seq` from its per-turn frame counter immediately before sending.
  - **End-of-audio marker (`[PROPOSED]`):** After the last `agent_audio` frame of a turn or clip, the server sends JSON `agent_audio_end { turn_id, total_bytes }`. The client sends `playback_done` only after playing `total_bytes` for that `turn_id`. **`[DECIDED N1]`** Reducer `agent_audio_end` effects carry no `total_bytes`; the outbound audio sink fills `total_bytes` from its per-turn byte counter (the same rule as `[DECIDED R8]`'s `seq`), so a tool turn's `agent_audio_end` covers ack + reply automatically.
  - **Client frame acceptance rule (`[DECIDED]`):** The client plays only `agent_audio` frames (`version === 1`, `kind === 1`) for the active `turn_id` and drops any `turn_id` that is older or interrupted. A new non-interrupted `turn_id` flushes buffered audio whether it arrives in `audio_start` or in a binary frame header first. The client does not reorder frames on the main thread: duplicate `seq < nextSeq` frames are dropped, and gaps `seq > nextSeq` count the gap, advance `nextSeq = seq + 1`, and play immediately.

```text
Offset  Size  Type    Field     Value / Meaning
0       1     u8      kind      1 = agent_audio
1       1     u8      version   1 (protocol version)
2       4     u32 LE  turn_id   1..N per turn or clip (assigned via nextTurnId)
6       4     u32 LE  seq       0..K per turn_id
10      N     PCM16LE payload   24 kHz mono little-endian signed 16-bit PCM (N even)
```

- **Server Binary Parsing Rule (`[DECIDED]`):**
  - Never construct `new Int16Array(buf.buffer, buf.byteOffset, ...)` directly on a Node `Buffer` received from `ws`, because `ws` / Node slab allocation can produce an odd `buf.byteOffset`.
  - Always convert incoming `640 B` `mic_audio` frames using `buf.readInt16LE(i * 2)` or `new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getInt16(i * 2, true)` (or copy into a fresh aligned `ArrayBuffer` first).

```ts
// packages/protocol/src/binary.ts (sketch only — do not create .ts in M1 design)
export const PROTOCOL_VERSION = 1 as const;
export const MIC_FRAME_BYTES = 640; // 320 samples * 2 bytes (20 ms @ 16 kHz mono)
export const AGENT_AUDIO_HEADER_BYTES = 10;
export const AGENT_AUDIO_KIND = 1 as const;

export interface AgentAudioHeader {
  kind: typeof AGENT_AUDIO_KIND;
  version: number;
  turn_id: number;
  seq: number;
}

export function encodeAgentAudioFrame(header: AgentAudioHeader, pcm24k: Uint8Array): Uint8Array;
export function decodeAgentAudioFrame(frame: ArrayBuffer | Uint8Array): {
  header: AgentAudioHeader;
  pcm24k: Uint8Array;
};

// Server-side safe PCM16LE -> Float32 normalization (zero byteOffset assumptions)
export function pcm16LeBufferToFloat32(buf: Uint8Array): Float32Array {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const samples = new Float32Array(buf.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}
```

### 2.2 JSON Control & Event Schemas (`packages/protocol`)

```ts
import { z } from "zod";

export const ProtocolVersionSchema = z.literal(1);

export const SessionStateSchema = z.enum([
  "IDLE",
  "LISTENING",
  "THINKING",
  "SPEAKING",
  "ENDED",
]);

export const PipelineStageSchema = z.enum([
  "protocol",
  "vad",
  "stt",
  "llm",
  "tool",
  "tts",
  "ws",
  "session",
]);

export const EndReasonSchema = z.enum([
  "user_end_call",
  "silence_timeout",
  "max_duration",
  "ws_drop",
  "protocol_error",
  "internal_error",
]);

// --- Client -> Server ---
export const SessionStartEventSchema = z.object({
  type: z.literal("session_start"),
  timezone: z.string().min(1).refine((tz) => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "Invalid IANA timezone"),
  protocol_version: z.number().int().positive(),
});

export const InterruptEventSchema = z.object({
  type: z.literal("interrupt"),
  turn_id: z.number().int().positive(),
  played_ms: z.number().nonnegative(),
  detect_to_stop_ms: z.number().nonnegative(), // diagnostic only; acceptance uses onset_to_stop_ms
});

export const ClientLatencySourceSchema = z.enum([
  "outputLatency",
  "baseLatency",
  "none",
]);

export const PlaybackDoneEventSchema = z.object({
  type: z.literal("playback_done"),
  turn_id: z.number().int().positive(),
  played_ms: z.number().nonnegative(),
});

export const ClientTurnMetricsEventSchema = z.object({
  type: z.literal("client_turn_metrics"),
  turn_id: z.number().int().positive(),
  total_client_ms: z.number().nonnegative(),
  client_latency_source: ClientLatencySourceSchema,
});

export const EndCallEventSchema = z.object({
  type: z.literal("end_call"),
});

export const ClientJsonEventSchema = z.discriminatedUnion("type", [
  SessionStartEventSchema,
  InterruptEventSchema,
  PlaybackDoneEventSchema,
  ClientTurnMetricsEventSchema,
  EndCallEventSchema,
]);

// --- Server -> Client ---
export const SessionReadyEventSchema = z.object({
  type: z.literal("session_ready"),
  session_id: z.string().min(1),
  protocol_version: ProtocolVersionSchema,
  timezone: z.string().min(1),
});

export const StateEventSchema = z.object({
  type: z.literal("state"),
  state: SessionStateSchema,
});

export const TranscriptPartialEventSchema = z.object({
  type: z.literal("transcript_partial"),
  text: z.string(),
  turn_id: z.number().int().positive(),
});

export const TranscriptFinalEventSchema = z.object({
  type: z.literal("transcript_final"),
  text: z.string(),
  turn_id: z.number().int().positive(),
});

export const AgentTextEventSchema = z.object({
  type: z.literal("agent_text"),
  text: z.string(),
  turn_id: z.number().int().positive(),
  sentence_idx: z.number().int().nonnegative(),
});

export const ToolStatusEventSchema = z.object({
  type: z.literal("tool_status"),
  turn_id: z.number().int().positive(),
  name: z.string().min(1),
  phase: z.enum(["started", "succeeded", "failed"]),
});

export const AudioStartKindSchema = z.enum(["ack", "reply", "clip"]);

export const AudioStartEventSchema = z.object({
  type: z.literal("audio_start"),
  turn_id: z.number().int().positive(),
  kind: AudioStartKindSchema,
  seq: z.number().int().nonnegative(),
});

export const AgentAudioEndEventSchema = z.object({
  type: z.literal("agent_audio_end"),
  turn_id: z.number().int().positive(),
  total_bytes: z.number().int().nonnegative(),
});

// [DECIDED R15] Added "aborted" (packages/protocol and DB changes land in the reducer task)
export const TurnOutcomeSchema = z.enum(["ok", "interrupted", "fallback", "failed", "aborted"]);

export const TurnMetricsEventSchema = z.object({
  type: z.literal("turn_metrics"),
  turn_id: z.number().int().positive(),
  t0_seq: z.number().int().nonnegative().nullable(),
  vad_end_ms: z.number().nonnegative().nullable(),
  stt_final_ms: z.number().nonnegative().nullable(),
  llm_first_token_ms: z.number().nonnegative().nullable(),
  first_sentence_ms: z.number().nonnegative().nullable(),
  tool_ms: z.number().nonnegative().nullable(),
  ack_audio_ms: z.number().nonnegative().nullable(),
  tts_first_audio_ms: z.number().nonnegative().nullable(),
  total_ms: z.number().nonnegative().nullable(),
  total_client_ms: z.number().nonnegative().nullable(),
  client_latency_source: ClientLatencySourceSchema.nullable(),
  detect_to_stop_ms: z.number().nonnegative().nullable(), // client render stop - vad-web detect on INTERRUPT; null otherwise
  llm_provider: z.string().min(1).nullable(), // [DECIDED D2] model producing first token or tool call of phase 1
  outcome: TurnOutcomeSchema,
  interrupted: z.boolean(),
});

export const ErrorEventSchema = z.object({
  type: z.literal("error"),
  code: z.string().min(1),
  stage: PipelineStageSchema,
  message: z.string().min(1),
  recoverable: z.boolean(),
});

export const CallEndedEventSchema = z.object({
  type: z.literal("call_ended"),
  reason: EndReasonSchema,
});

export const ServerJsonEventSchema = z.discriminatedUnion("type", [
  SessionReadyEventSchema,
  StateEventSchema,
  TranscriptPartialEventSchema,
  TranscriptFinalEventSchema,
  AgentTextEventSchema,
  ToolStatusEventSchema,
  AudioStartEventSchema,
  AgentAudioEndEventSchema,
  TurnMetricsEventSchema,
  ErrorEventSchema,
  CallEndedEventSchema,
]);
```

- **Protocol version mismatch (`[DECIDED]`):** If `session_start.protocol_version !== 1`, server responds with `error { code: "protocol_mismatch", stage: "protocol", message: "Unsupported protocol_version", recoverable: false }` and closes the WS (`1002`).
- **Client latency feedback (`client_turn_metrics`, `client -> server`):** Fields: `type` (`"client_turn_metrics"`), `turn_id`, `total_client_ms`, and `client_latency_source` (`"outputLatency" | "baseLatency" | "none"`). After the client receives `turn_metrics` and computes a non-null `total_client_ms` from `t0_seq` and `t1_client`, the client sends `client_turn_metrics`. The server updates `total_client_ms` and `client_latency_source` on the existing `turn_metrics` row for `(session_id, turn_id)` and does not insert a second row.

### 2.3 Strict-Superset Mapping to Spec §4 Event Table

| Spec §4 Endpoint / Event | Spec Direction & Key Fields | `DESIGN.md` Equivalent | Superset Delta |
| --- | --- | --- | --- |
| `POST /sessions` | `client -> server` `{ } -> { session_id }` | `POST /sessions` `{ } -> { session_id }` | Identical |
| `WS /ws/voice` | `both` binary audio + JSON events | `WS /ws/voice?session_id=...` | Identical |
| `audio (binary)` | `client -> server` PCM 16 kHz mono frames | Raw `640 B` PCM16LE 16 kHz mono (implicit `seq`) | Pinned exact `640 B` (`20 ms`) frame contract |
| `transcript_partial` | `server -> client` `{ text }` | `{ type: "transcript_partial", text, turn_id }` | Added `type` + `turn_id` |
| `transcript_final` | `server -> client` `{ text, turn_id }` | `{ type: "transcript_final", text, turn_id }` | Added `type` |
| `agent_text` | `server -> client` `{ text, turn_id }` | `{ type: "agent_text", text, turn_id, sentence_idx }` | Added `type` + `sentence_idx` (`[PROPOSED]`) |
| `agent_audio` | `server -> client` binary audio chunk | 10-byte LE header + 24 kHz PCM16LE | Added `10 B` header (`kind, version, turn_id, seq`) |
| `state` | `server -> client` `{ state }` (`listening / thinking / speaking`) | `{ type: "state", state }` (`IDLE \| LISTENING \| THINKING \| SPEAKING \| ENDED`) | Added `type` + explicit `IDLE`/`ENDED` states |
| `interrupt` | `client -> server` `{ turn_id }` | `{ type: "interrupt", turn_id, played_ms, detect_to_stop_ms }` | Added `type`, `played_ms`, `detect_to_stop_ms` |
| `error` | `server -> client` `{ code, message }` | `{ type: "error", code, stage, message, recoverable }` | Added `type`, `stage`, `recoverable` |
| `call_ended` | `server -> client` `{ reason }` | `{ type: "call_ended", reason }` | Added `type` + typed `EndReason` enum |
| `GET /sessions/:id` | `client -> server` `-> { transcript, metrics }` | `GET /sessions/:id` `-> { session, turns, metrics, errors }` | Strict superset (see §8.2) |
| *(Extension)* `session_start` | — | `{ type: "session_start", timezone, protocol_version }` | `[DECIDED, G19]` IANA timezone (for the system prompt time line in §9.3) + version negotiation |
| *(Extension)* `session_ready` | — | `{ type: "session_ready", session_id, protocol_version, timezone }` | `[DECIDED]` Warm-provider & version handshake ack |
| *(Extension)* `playback_done` | — | `{ type: "playback_done", turn_id, played_ms }` | `[DECIDED]` Exact `SPEAKING -> LISTENING` boundary |
| *(Extension)* `client_turn_metrics` | — | `{ type: "client_turn_metrics", turn_id, total_client_ms, client_latency_source }` | `client -> server` after `turn_metrics` when `total_client_ms` is known; server updates the existing `turn_metrics` row |
| *(Extension)* `end_call` | — | `{ type: "end_call" }` | `[DECIDED]` Clean client hang-up signal |
| *(Extension)* `tool_status` | — | `{ type: "tool_status", turn_id, name, phase }` | `[PROPOSED]` Live tool execution indicator |
| *(Extension)* `audio_start` | — | `{ type: "audio_start", turn_id, kind, seq }` | `[PROPOSED]` Sent immediately before first frame of every audio segment (`"ack" \| "reply" \| "clip"`); `kind = "reply"` anchors `t1_server` / `t1_client` |
| *(Extension)* `agent_audio_end` | — | `{ type: "agent_audio_end", turn_id, total_bytes }` | `[PROPOSED]` Sent after last `agent_audio` frame of a turn or clip; client gates `playback_done` on `total_bytes` |
| *(Extension)* `turn_metrics` | — | `{ type: "turn_metrics", ... }` | `[PROPOSED]` Live client latency panel + `t0_seq` + `outcome` |

---

## 3. Session Reducer (`apps/server/src/session/reducer.ts`)

`[DECIDED]` Pure function `(state: SessionContext, event: ReducerEvent) => { state: SessionContext; effects: readonly Effect[] }`.
*(H1 amends §3, §9, §11: runtime lives in `src/runtime/`.)*
- Every `ReducerEvent` carries `at: number` (monotonic `performance.now()` ms supplied by `src/runtime/`).
- The reducer **never** reads `Date.now()`, `performance.now()`, or an injectable `Clock`.
- All timers are represented as pure effects (`schedule_timeout` / `cancel_timeout`) executed by `src/runtime/`.
- One `AbortController` per active turn (`create_turn_abort` / `abort_turn` effects).
- Outbound clip/turn audio effects end with `send_agent_audio_end { turn_id }` (sink populates `total_bytes` `[DECIDED N1]`) after the last `agent_audio` frame (`[DECIDED R6, N2]`: emitted on `TTS_DONE` for reply turns, and in the same effect batch for standalone clip turns; the ack clip never gets its own `agent_audio_end`).

**Reducer Invariants (`[DECIDED R14, G7, G8, G9, G16, G11, A15]`):**
1. `captureTurnId` allocations strictly increase (`THINKING` reuse is not an allocation).
2. A `(turnId, reqGen)` request pair never repeats.
3. No effect references a turn ID `>= nextTurnId`.
4. Stale events (ID or `reqGen` or `timerGen` mismatch) leave `SessionContext` unchanged and emit at most one debug `log(stale_event)`.
5. *(Silence timer invariant `[DECIDED G8, G9]`):* After every step, a live `silence` timer of the current `timerGen.silence` exists **if and only if** `state.state !== "ENDED" && isListeningIdle(state)`.
6. *(Speech-in-progress invariant `[DECIDED G7, G9]`):* After every transition into `THINKING` from a different state, `speechInProgress` is `false`.
7. *(Timer scope invariant `[DECIDED G13]`):* After every step, each live timer belongs to a scope that is open.
8. *(Single ack invariant `[DECIDED G16]`):* At most one ack plays per turn (the clip or a model ack, never both).
9. *(Listening fallback invariant `[DECIDED G11, A15]`):* In `LISTENING`, the fallback clip never starts while `speechInProgress` is `true`.
10. *(Pending fallback invariant `[DECIDED G11, A15]`):* `fallbackPending` is `true` only in `LISTENING`.
11. *(Thinking playback-capture invariant `[DECIDED A15]`):* In `THINKING`, `speechInProgress` implies `captureOrigin === "playback"`.

### 3.1 Core Types

```ts
export type SessionState = "IDLE" | "LISTENING" | "THINKING" | "SPEAKING" | "ENDED";

export type TimeoutKey =
  | "stt_final"
  | "llm_first_token"
  | "llm_budget"
  | "tool"
  | "tts_first_audio"
  | "tts_stall"
  | "ack_end" // [DECIDED N4]
  | "goodbye_close"
  | "close_grace" // [PROPOSED G32]
  | "continue_reply" // [PROPOSED G37]
  | "silence"
  | "max_call";

export interface LlmModelEntry {
  readonly provider: "groq" | "gemini";
  readonly model: string;
  readonly reasoningEffort: string;     // required; validated by Zod
  readonly reasoningFormat?: "parsed" | "hidden";
}

// [DECIDED R17] All durations, LLM model chain, clip byte sizes, msPerChar, and wsRttCapMs
// come from SessionConfig (defaults match §6.1 / §7.2 / §9; zero time literals in reducer).
export interface SessionConfig {
  readonly sttFinalMs: number;          // default 1000
  readonly llmFirstTokenMs: number;     // default 2000
  readonly llmBudgetMs: number;         // default 3500
  readonly toolMs: number;              // default 3000
  readonly ttsFirstAudioMs: number;     // default 1500
  readonly ttsStallMs: number;          // default 2000
  readonly ackEndGraceMs: number;       // default 200 ([DECIDED N4])
  readonly goodbyeCloseGraceMs: number; // default 1000 (added to clips.goodbye.bytes / 48)
  readonly closeGraceMs: number;        // [PROPOSED G32] default 1500: onsetConfirmMs (256 ms) plus margin
  readonly continueReplyMs: number;     // [PROPOSED G37] default 2000 (CONTINUE_REPLY_MS): echo window (1500 ms) plus onsetConfirmMs (256 ms) plus margin
  readonly silenceMs: number;           // default 120_000
  readonly maxCallMs: number;           // default 600_000
  readonly micStallMs: number;          // default 500
  readonly llmModels: readonly LlmModelEntry[]; // default: qwen3.8-27b -> gpt-oss-120b -> gpt-oss-20b -> gemini-3.5-flash-lite
  readonly clips: {                     // [DECIDED N2] from pre-rendered RAM buffers; ms = bytes / 48
    readonly ack: { readonly bytes: number };
    readonly fallback: { readonly bytes: number };
    readonly goodbye: { readonly bytes: number };
  };
  readonly msPerChar: number;           // default 65 ([DECIDED R10])
  readonly wsRttCapMs: number;          // default 300 ([DECIDED R11])
}

export interface SentenceRecord {
  readonly idx: number;
  readonly text: string;
}

export interface SessionContext {
  readonly state: SessionState;
  readonly sessionId: string;
  readonly timezone: string;
  readonly prewarming: boolean;                       // true in IDLE between SESSION_START and PREWARM_DONE/FAILED
  readonly activeTurnId: number | null;               // turn currently thinking or playing
  readonly activeTurnKind: "reply" | "clip" | null;
  readonly captureTurnId: number | null;              // open STT capture; allocated at VAD_SPEECH_CONFIRM
  readonly captureOrigin: "listening" | "playback" | null; // [DECIDED R4, R7]
  readonly captureStartedAt: number | null;           // [PROPOSED G36] start of the speech of a "listening" capture
  readonly lastAgentAudio: AgentAudioText | null;     // [PROPOSED G36, G37] text, end time and unheard rest of the last agent audio
  readonly continues: ContinuedReply | null;          // [PROPOSED G37] the interrupted reply that the active turn continues
  readonly finalizeAt: number | null;                 // [DECIDED R4, R7] timestamp of VAD_END stt_finalize
  readonly nextTurnId: number;                        // monotonic 1..N (may have gaps, e.g. discarded echo)
  readonly turnUserText: string;                      // [DECIDED R5, R7] active turn's committed text (or N5 carry-over)
  readonly turnMayBeEcho: boolean;                    // [PROPOSED G38] the text can have words of the agent; it confirms no action
  readonly hasEchoText: boolean;                      // [PROPOSED G38] the text guard found an echo in this call
  readonly hasStopWithNoWords: boolean;               // [PROPOSED G38] a sound with no words stopped a reply in this call (G37)
  readonly captureFinalText: string;                  // [DECIDED G7] segment finals accumulated in current capture
  readonly heldFinalText: string;                     // [DECIDED R5, R7] finalize STT_FINAL captured during playback awaiting INTERRUPT
  readonly lastInterimText: string;
  readonly bufferedPartials: readonly string[];       // held while SPEAKING / ack playback / echoSuspect
  readonly lastMicAt: number | null;
  readonly micSeq: number;
  readonly speechInProgress: boolean;                 // server VAD confirmed speech currently active
  readonly sttTurnOpen: boolean;
  readonly echoSuspect: boolean;                      // provisional echo carry-over after playback end
  readonly timerGen: Readonly<Record<TimeoutKey, number>>; // [DECIDED R7] per-key timer generation
  readonly reqGen: number;                            // [DECIDED R3, R7] per-turn request generation
  readonly llmModelIndex: number;                     // [DECIDED R7] index into config.llmModels
  readonly llmPhaseStartedAt: number | null;          // [DECIDED R7] start of current LLM phase budget
  readonly llmFirstTokenLive: boolean;                // [DECIDED G13] true while llm_first_token is live
  readonly ttsFirstFlushAt: number | null;            // [DECIDED G12] timestamp of first TTS_FIRST_FLUSH in current request
  readonly toolUseRetried: boolean;                   // [DECIDED R7] true after 1 same-model tool_use_failed retry
  readonly pendingToolCallIds: readonly string[];     // [DECIDED R7, R16] in-flight tool call IDs
  readonly ackSentForTurn: boolean;
  readonly ackPlaying: boolean;                       // [DECIDED N4] true during ack playback window
  readonly ackPausedMs: number;                       // row 45: pause time from RESUME while the ack plays, in ms; row 44 uses it
  readonly ackSource: "clip" | "model" | null;        // [DECIDED G16]
  readonly modelAckText: string | null;               // [DECIDED G16] preToolText spoken as ack
  readonly ackAudioMs: number | null;                 // [DECIDED G16] exact ack duration from TTS_FLUSHED("ack")
  readonly firstAckByteAt: number | null;             // [DECIDED G16] timestamp of first "ack" TTS_AUDIO_CHUNK
  readonly fallbackPending: boolean;                  // [DECIDED G11] LISTENING fallback deferred until VAD_END
  readonly fallbackDeferredSource: "stage_error" | "stt_drop" | null; // [DECIDED G11]
  readonly speakableChars: number;                    // cumulative speakable chars across tool turn requests
  readonly sentences: readonly SentenceRecord[];      // [DECIDED R7, R10] agent sentences emitted this turn
  readonly sentence1AudioMs: number | null;           // [DECIDED R7, R10] exact Sentence 1 audio ms from TTS_FLUSHED
  readonly replyAudioMsTotal: number | null;          // [DECIDED N3] TTS_DONE.totalBytes / 48 (reply-only)
  readonly goodbyeTurnId: number | null;              // === activeTurnId while draining goodbye clip before ENDED
  readonly goodbyeEndReason: EndReason | null;
  readonly closeAfterPlayback: boolean;               // [PROPOSED G32] only a row 13 turn of a listening capture: goodbye-only clip, or reply of a text that ends with a goodbye and has no tool call
  readonly closeRequested: boolean;                   // [PROPOSED G32] the goodbye of the agent played; a new active turn clears it
  readonly closeGracePending: boolean;                // [PROPOSED G32] close_grace runs in LISTENING after the goodbye of the agent
  readonly continueReplyPending: boolean;             // [PROPOSED G37] continue_reply runs in LISTENING after an INTERRUPT, with no capture
}

export type ReducerEvent =
  | { type: "SESSION_START"; at: number; timezone: string; protocolVersion: number }
  | { type: "PREWARM_DONE"; at: number }
  | { type: "PREWARM_FAILED"; at: number; stage: Stage; code: string; message: string }
  | { type: "MIC_FRAME"; at: number; byteLength: number }
  | { type: "VAD_SPEECH_CONFIRM"; at: number; turnId?: number }
  | { type: "VOICED_AFTER_REF"; at: number; captureTurnId: number; voicedAfterMs: number }
  | { type: "VAD_END"; at: number; turnId: number; t0Seq: number; vadEndMs: number; voicedAfterMs?: number }
  | { type: "STT_PARTIAL"; at: number; turnId: number; text: string }
  | { type: "STT_FINAL"; at: number; turnId: number; text: string; fromFinalize: boolean } // [DECIDED G7]
  | { type: "LLM_FIRST_TOKEN"; at: number; turnId: number; reqGen: number } // [DECIDED R3]
  | { type: "AGENT_SENTENCE"; at: number; turnId: number; reqGen: number; idx: number; text: string } // [DECIDED R10]
  | { type: "LLM_TOOL_CALL"; at: number; turnId: number; reqGen: number; calls: readonly { callId: string; name: string }[]; preToolText: string } // [DECIDED R3, G16]
  | { type: "TOOL_RESULT"; at: number; turnId: number; reqGen: number; callId: string; name: string; ok: boolean; durationMs: number } // [DECIDED R3, R16]
  | { type: "TTS_FIRST_FLUSH"; at: number; turnId: number; reqGen: number } // [DECIDED R3] reply-only [G16]
  | { type: "TTS_FLUSHED"; at: number; turnId: number; reqGen: number; segment: "ack" | "reply"; sentenceIdx: 0; audioMs: number } // [DECIDED R10, G16]
  | { type: "LLM_DONE"; at: number; turnId: number; reqGen: number; speakableChars: number; hasToolCall: boolean } // [DECIDED R3]
  | { type: "FIRST_AUDIO"; at: number; turnId: number; reqGen: number } // [DECIDED R3] reply-only [G16]
  | { type: "TTS_AUDIO_CHUNK"; at: number; turnId: number; reqGen: number; segment: "ack" | "reply" } // [DECIDED R3, G16]
  | { type: "TTS_DONE"; at: number; turnId: number; reqGen: number; totalBytes: number } // [DECIDED R6, N1, N3] reply-only bytes [G16]
  | { type: "PLAYBACK_DONE"; at: number; turnId: number; playedMs: number; wsRttMs: number }
  | { type: "INTERRUPT"; at: number; turnId: number; playedMs: number; detectToStopMs: number }
  | { type: "RESUME"; at: number; turnId: number; playedMs: number; pausedMs: number } // row 45: false interrupt, the playback continues
  | { type: "TIMEOUT"; at: number; key: TimeoutKey; turnId?: number; gen: number }
  | { type: "STAGE_ERROR"; at: number; turnId?: number; reqGen?: number; stage: Stage; code: string; message: string; recoverable: boolean; preFirstToken?: boolean } // [DECIDED R3]
  | { type: "STT_DROP"; at: number; code: string; message: string }
  | { type: "TTS_DROP"; at: number; code: string; message: string }
  | { type: "TTS_FLUSH_WARNING"; at: number }
  | { type: "END_CALL"; at: number }
  | { type: "WS_CLOSE"; at: number };
```

### 3.2 Key Behavioral Rules

- **`[PROPOSED]` Two turn IDs (`captureTurnId` & `activeTurnId`), `captureOrigin`, & monotonic gaps:**
  - `captureTurnId` is allocated (`nextTurnId++`) at `VAD_SPEECH_CONFIRM` when no capture is open (`captureTurnId === null`), in any state (`LISTENING`, `THINKING`, `SPEAKING`). **`[PROPOSED]`** A VAD onset that never confirms allocates **no** turn ID.
  - **`[DECIDED R4, N4]`** Opening a capture records `captureOrigin: "listening" | "playback"`: `"listening"` when opened in `LISTENING` (or via `THINKING` abort-and-merge `[DECIDED N5]`), `"playback"` when opened in `SPEAKING` or in `THINKING` while `ackPlaying` is true.
  - A `THINKING` continuation (`VAD_SPEECH_CONFIRM` while `THINKING` and `!ackPlaying` and `!ackSentForTurn`, `[DECIDED R3, N5]`) reuses `activeTurnId` as `captureTurnId` (no allocation).
  - **`[DECIDED R12, N3, N4, G7, G12, G13, G16]`** `STT_FINAL` promotion and `INTERRUPT` promotion share one `startTurn(text)` helper (`activeTurnId = captureTurnId`, `activeTurnKind = "reply"`, `captureTurnId = null`, `captureOrigin = null`, `captureFinalText = ""`, `turnUserText = text`, `heldFinalText = ""`, `sentences = []`, `sentence1AudioMs = null`, `replyAudioMsTotal = null`, `ackSentForTurn = false`, `ackPlaying = false`, `ackSource = null`, `modelAckText = null`, `ackAudioMs = null`, `firstAckByteAt = null`, `fallbackPending = false`, `fallbackDeferredSource = null`, `speakableChars = 0`, `llmModelIndex = 0`, `llmFirstTokenLive = true`, `ttsFirstFlushAt = null`, `toolUseRetried = false`, `pendingToolCallIds = []`, `llmPhaseStartedAt = at`, `reqGen++`), so their effects match. There is **no** `nextTurnId++` at `STT_FINAL` or `INTERRUPT` promotion.
  - `activeTurnId` tracks the turn currently thinking or playing. Fallback and goodbye clips allocate `nextTurnId++` **and** set `activeTurnId` to that ID (`activeTurnKind = "clip"`; `goodbyeTurnId === activeTurnId`).
  - Turn IDs are monotonic and **may have gaps** (e.g., a discarded echo or playback-origin capture allocates `captureTurnId` at `VAD_SPEECH_CONFIRM` and drops it without ever becoming an `activeTurnId`).
- **`[DECIDED R1, R2, G8, G11]` Warm-up handshake & derived silence timer:**
  - `SESSION_START` (`v=1`) keeps `state = "IDLE"` and starts parallel provider warm-up. **`[DECIDED R1]`** Retry-once on warm-up failure lives in `src/runtime/`; the reducer only sees the final `PREWARM_FAILED`.
  - `PREWARM_DONE` transitions `IDLE → LISTENING`, emits `session_ready`, and schedules `max_call(config.maxCallMs)`. The derived silence rule schedules `silence(config.silenceMs)` (`[DECIDED G8]`). The client sends no binary audio until `session_ready`; any binary frame before `session_ready` fails with `bad_sequence` (fatal).
  - **`[DECIDED R2, G8, G11]`** Rows do not schedule or cancel `silence`. At the end of `reduce()`, for every next state except `ENDED` (which keeps its cancel-all rule), the reducer compares `isListeningIdle(prev)` with `isListeningIdle(next)`, where `isListeningIdle(s)` is `s.state === "LISTENING" && s.captureTurnId === null && !s.speechInProgress && !s.fallbackPending && s.goodbyeTurnId === null`:
    - If `!isListeningIdle(prev)` and `isListeningIdle(next)`, schedule `silence(config.silenceMs)` with a new `timerGen.silence`.
    - If `isListeningIdle(prev)` and `!isListeningIdle(next)`, cancel `silence`, unless the current event is `TIMEOUT(silence)` with the current gen.
    - In all other cases, emit no `silence` effect.
    - Effect order (`[DECIDED G8]`): row effects first, then the derived `silence` effect, then the wrapper's `send_state`.
    - `MIC_FRAME` never changes `silence`. STT-reconnect buffering lives in the STT adapter/runtime, not in reducer state. A `MIC_FRAME` with gap `> config.micStallMs` runs as a normal frame (and sends `feed_stt` when STT is open), plus `log(mic_stall)`.
- **`[DECIDED R3, N4, N5, N6]` Speech confirmed during `THINKING`, `ackPlaying`, & `reqGen`:**
  - **a. If `ackPlaying` is true (`[DECIDED N4]`):** Do **not** abort; the `"One moment"` ack clip may be echoing. Open a held capture (`captureOrigin = "playback"`) with a fresh `captureTurnId` (`nextTurnId++`) waiting for client `INTERRUPT`.
  - **b. Otherwise (abort-and-merge, `[DECIDED N4, N5]`):** Triggered by `VAD_SPEECH_CONFIRM` in `THINKING` when `!ackPlaying`, or by `VOICED_AFTER_REF` in `THINKING` while `echoSuspect` (after flushing `bufferedPartials` as `transcript_partial`):
    - Abort the active request (`abort_turn`, `reqGen++`), cancel turn timers (`[DECIDED N8]`), clear `activeTurnId`, `activeTurnKind`, `ackPlaying = false`, `pendingToolCallIds`, `sentences`, `sentence1AudioMs`, `replyAudioMsTotal`, and move `→ LISTENING` with `captureOrigin = "listening"`.
    - **If `!ackSentForTurn` (`[DECIDED R3, N5]`):** Reuse `activeTurnId` as `captureTurnId` (no allocation), carry `turnUserText` as prefix, and set `ackSentForTurn = false`. On the subsequent `STT_FINAL`, merge `combined`, re-emit `transcript_final` with the same `turn_id`, and update the existing DB user turn row in place (§8.1).
    - **If `ackSentForTurn` (`[DECIDED N5]`):** Keep the capture's own fresh ID (allocate `nextTurnId++` if `captureTurnId === null`), flush the old turn with `outcome = "aborted"` (its DB user row stays with no new column; a turn flushed `"aborted"` whose text was carried forward is never appended to the in-memory LLM history `[DECIDED G4]`), and carry its `turnUserText` into the capture as a prefix. Clear `ackSentForTurn = false`. The client needs no signal: the next `audio_start` `turn_id` supersedes the old one.
  - **Combined text (`[DECIDED N6, G2]`):** Define `combined = (turnUserText + " " + text).trim()`. `combined` applies only to `listening`-origin captures (Rows 12, 13, and 28). For `captureOrigin === "playback"`, empty and non-empty finals (Rows 12–13 in `THINKING` and `SPEAKING`) are judged on `text.trim()`, not on `combined`, because `turnUserText` belongs to the active turn (`[DECIDED G2]`). A reused or carried capture that never reaches its second final is covered by the generic `ENDED` abort rule (`[DECIDED N8]`).
  - **Request generation (`reqGen`):** Every LLM, tool, and TTS request effect, and every event those requests produce, carries `{ turnId, reqGen }`. Abort, failover, and the `tool_use_failed` retry each increment `reqGen`; an event whose `reqGen !== state.reqGen` is stale and handled like a stale timer.
- **`[DECIDED R4, R5, R9, N4, G7]` Captures that start during playback, `ack_end`, segment finals, & split text fields:**
  - **`[DECIDED R5, G7]`** `pendingUserText` is replaced by `turnUserText` (the active turn's committed text, cleared whenever the active turn ends), `captureFinalText` (segment finals accumulated in the current capture), and `heldFinalText` (a finalize final captured during playback awaiting `INTERRUPT`).
  - **`[DECIDED G7]`** `STT_FINAL` carries `fromFinalize: boolean` (`true` only for the transcript that answers the finalize request).
    - **Segment final (`fromFinalize: false`):** Appends `text` to `captureFinalText`, keeps the current state, and starts no turn. In `LISTENING` with `!echoSuspect`, it emits `transcript_partial(captureTurnId, captureFinalText)`; during playback (`SPEAKING`, `THINKING` with `captureOrigin === "playback"`) or `echoSuspect`, it appends `captureFinalText` to `bufferedPartials`. It never sets `heldFinalText`. `transcript_final` is sent only once, when the turn starts.
    - **Finalize final (`fromFinalize: true`):** If `speechInProgress` is `true`, treat it as a segment final with at most one debug log (`finalize_during_speech`), and start no turn. Otherwise: in `LISTENING`, compute `combined` from `(turnUserText [if captureOrigin === "listening"] + captureFinalText + text).trim()`; if empty, apply the noise rule (Row 12); if non-empty, call `startTurn(combined)`. In `THINKING` (`captureOrigin === "playback"`) or `SPEAKING`, compute `(captureFinalText + text).trim()` (`[DECIDED G2]` excludes `turnUserText`); if empty, discard capture (Row 12); if non-empty, set `heldFinalText` to that string and clear `captureFinalText = ""` and `sttTurnOpen = false`.
    - **`TIMEOUT(stt_final)` (`[DECIDED G7]`):** If `captureFinalText` is non-empty, log `stt_timeout` (Row 28 format) and call `startTurn((turnUserText [if listening] + " " + captureFinalText).trim())` without `lastInterimText`. If `captureFinalText` is empty, keep existing behavior (`lastInterimText`, else `turnUserText`, else fallback clip).
  - `@ricky0123/vad-web` has sole barge-in authority and sends `interrupt`. While `SPEAKING` (or `THINKING` while `ackPlaying`), `VAD_SPEECH_CONFIRM` opens a held capture (`captureOrigin = "playback"`) without aborting playback.
  - **`[DECIDED N4]`** Row 16 sets `ackSentForTurn = true` and `ackPlaying = true`, and schedules turn-scoped `ack_end(config.clips.ack.bytes / 48 + config.ackEndGraceMs)`. On `TIMEOUT(ack_end)` in `THINKING`, set `ackPlaying = false` (echo reference = `TIMEOUT(ack_end).at`); if a `playback`-origin capture has `speechInProgress`, set `echoSuspect = true` and `set_echo_reference(at)`; if its speech already ended, discard the capture (logging `held_final_discarded` if `heldFinalText` was non-empty). `ackPlaying` is also cleared to `false` whenever the active turn ends or the state leaves `THINKING`. `ackSentForTurn` keeps two jobs only: no second ack (Row 16) and `ack_ms` subtraction (§7.2).
  - **Row 45 (`RESUME`):** After a false interrupt, the client continues the playback and sends `resume`. The reducer does not abort the turn. It applies the maximum `RESUME_PAUSED_MS_MAX` (5000 ms) to `pausedMs`. While `ackPlaying`, it adds the result to `ackPausedMs`, to a maximum of `RESUME_PAUSED_MS_MAX`. Then `TIMEOUT(ack_end)` schedules `ack_end(ackPausedMs)` again and sets `ackPausedMs = 0`, and `ackPlaying` stays `true`. `ackPausedMs` is 0 when `ackPlaying` is `false`.
  - **`[DECIDED R4]`** `VAD_END` in `SPEAKING` (or `THINKING` with `captureOrigin === "playback"`) emits `stt_finalize` and records `finalizeAt = at`, scheduling **no** `stt_final` timer (except if `echoSuspect` is true in `THINKING`, where it discards the capture and logs `echo_discarded` `[DECIDED N4]`). Any capture discard clears `captureTurnId`, `captureOrigin`, `sttTurnOpen`, `captureFinalText`, `heldFinalText`, `finalizeAt`, and `bufferedPartials`; late STT events for that ID become stale by ID.
  - **`record_mic_end` (call record, 2026-12-27):** These `VAD_END` cases emit `record_mic_end(captureTurnId, t0Seq)` and no `record_vad_end`: an echo in `LISTENING`, a `playback` capture in `THINKING`, and each capture in `SPEAKING`. The runtime gives this effect only to the call record, as the end of the mic range of the turn. The turn timer does not get it, so it adds no `turn_metrics` row. A duplicate `VAD_END` (`duplicate_trigger`) emits neither effect.
  - **`[DECIDED R4, R9]`** At **every** playback end except goodbye (`PLAYBACK_DONE` for both `"reply"` and `"clip"`), if a `captureOrigin === "playback"` capture exists:
    - if `speechInProgress`: take the `echoSuspect` path (`→ LISTENING`, `echoSuspect = true`, emit `set_echo_reference(ref)`);
    - otherwise (speech ended during playback with no `INTERRUPT`): discard it, even if its `STT_FINAL` has not arrived yet (if `heldFinalText` was non-empty, log `held_final_discarded`).
  - **`[DECIDED R4, G7]`** On `INTERRUPT` with a `captureOrigin === "playback"` capture:
    - `heldFinalText` already held and `!speechInProgress`: promote it via `startTurn(heldFinalText)` (`R12`);
    - `heldFinalText` already held and `speechInProgress`: do **not** call `startTurn`; set `captureFinalText = (heldFinalText + " " + captureFinalText).trim()`, clear `heldFinalText`, flush `bufferedPartials`, and move `→ LISTENING` (turn starts at next finalize final or `TIMEOUT(stt_final)`);
    - `VAD_END` done (`!speechInProgress && finalizeAt !== null`) with no final yet: go to `LISTENING` and schedule `stt_final` with `max(0, config.sttFinalMs - (at - finalizeAt))`;
    - `speechInProgress` (with `heldFinalText === ""`): go to `LISTENING` and continue the capture normally, with `echoSuspect = false` (flushing `bufferedPartials`).
- **`[DECIDED R11, N4]` Provisional echo carry-over:**
  - `PLAYBACK_DONE` carries `wsRttMs` (`src/runtime/`: WS `ping` every `5 s`, median of last `5`).
  - Echo reference on `PLAYBACK_DONE`: `ref = max(0, PLAYBACK_DONE.at - min(wsRttMs, config.wsRttCapMs) / 2)` (`config.wsRttCapMs = 300`). On `TIMEOUT(ack_end)` in `THINKING`, echo reference is `TIMEOUT(ack_end).at` (`[DECIDED N4]`).
  - `VOICED_AFTER_REF` firing immediately is acceptable; in `LISTENING`, it clears `echoSuspect`, emits buffered `transcript_partial`s, and continues as a normal user turn; in `THINKING` while `echoSuspect`, it flushes `bufferedPartials` as `transcript_partial` and takes the N5 abort-and-merge path (`[DECIDED N4]`).
  - If `VAD_END` arrives while `echoSuspect` is still true (`LISTENING` or `THINKING`), finalize and drop the capture (clearing `captureTurnId`, `captureOrigin`, `sttTurnOpen`, `captureFinalText`, `heldFinalText`, `finalizeAt`, `bufferedPartials`, `echoSuspect`) and log `echo_discarded { voicedAfterMs }`. The derived silence rule handles `silence` in `LISTENING` (`[DECIDED G8]`).
- **`[DECIDED R13, R16, G16]` Ack clip, Model ack, Tools, & LLM phase budget:**
  - Multiple tool calls in one LLM response run in parallel under one `tool(config.toolMs)` timer and one ack (`activeTurnId`, `audio_start { turn_id, kind: "ack" }`), tracking `pendingToolCallIds`. It does **not** emit `FIRST_AUDIO` or change state.
  - **Pre-tool text as ack (`[DECIDED G16, A1–A4, A10, A13, A16, A17]`):**
    - *G16a:* Pre-tool text is the content of one LLM request that arrives before the first `tool_calls` delta of that request.
    - *G16b (Task 5 pipeline lookahead):* The pipeline holds a completed sentence until the next delta of the same request arrives. If the next delta is content or end-of-stream, the held sentence goes to the reply path. If the next delta is `tool_calls`, the held text plus any text without a sentence end is `preToolText` and never goes to the reply path. This adds one inter-token gap to sentence 1 of normal replies.
    - **`[PROPOSED G29 amends G16b]` (lead-in hold):** This rule applies when the held text is one sentence of 1 to 4 words, for example "No worries!". At the next content delta, the pipeline reads the start of the later text with `classifyLeadInStart` (`pipeline/pretool-lead-in.ts`). If that text starts with a lead-in phrase (for example `let me`), or can still become one, the pipeline continues to hold the reaction. The hold continues until the lead-in sentence is complete. Then rule G16b applies to both sentences: content or end-of-stream sends them to the reply path, and `tool_calls` makes them `preToolText`. In all other cases, the reaction goes to the reply path at the same delta as before. Rules A1 and A14 do not change.
    - *Task 5 adapter rule:* The LLM adapter never sends `delta.reasoning` or `delta.reasoning_content` to the sentence splitter.
    - **`[PROPOSED G26]` (stray close tag):** The Groq adapter removes a `</think>` tag that has no open tag before it. The adapter holds the visible text after that tag. If the held text repeats the text before the tag, the adapter drops it. If the held text is different, the adapter sends it. The adapter logs `think_leak` with `strippedChars`.
    - *G16c–d (`LLM_TOOL_CALL`):* `LLM_TOOL_CALL` carries `preToolText: string` (`""` when empty). At `LLM_TOOL_CALL` in `THINKING`: if `ttsFirstFlushAt !== null` (reply text already released for this request), do not start a tool phase and do not play an ack; log warn `tool_call_after_reply_text` with tool names, persist a recoverable `llm` error (`code: "tool_call_after_reply_text"`), and continue with the released reply text only (`[DECIDED A1]`). The same A1 rule applies to a matching `LLM_TOOL_CALL` (`turnId` and `reqGen` match `activeTurnId` and `reqGen`) in `SPEAKING` with `activeTurnKind === "reply"` (`[DECIDED A14]`).
    - Otherwise, when `!ackSentForTurn`: if `preToolText.trim() !== ""`, set `ackSentForTurn = true`, `ackSource = "model"`, `ackPlaying = true`, `modelAckText = preToolText`, emit `send_agent_text(turnId, idx: 0, text: preToolText)`, `send_audio_start(turnId, "ack")`, `speak_ack_text(turnId, reqGen, preToolText)`, and schedule a provisional `ack_end` watchdog at `config.ttsFirstAudioMs + preToolText.length * config.msPerChar + config.ackEndGraceMs`. If `preToolText.trim() === ""`, play the `"One moment"` clip (`ackSource = "clip"`) and schedule `ack_end(config.clips.ack.bytes / 48 + config.ackEndGraceMs)`. If `ackSentForTurn` is already `true` on a later tool call in the turn, suppress the second ack and log debug `ack_suppressed` with `textLength` (`[DECIDED A4]`).
    - **`[DECIDED G24]` (bad pre-tool ack):** When a tool call follows pre-tool text and `isBadPreToolAck(preToolText)` is `true`, the pre-tool text is treated as empty. Then the clip ack plays (the G16 path for empty text). `isBadPreToolAck` is a pure function in `pipeline/pretool-ack.ts`. It is `true` when the text contains "can't", "cannot", "unable", "not able", "without", "tool" or "function" (word boundaries, case-insensitive, straight or curly apostrophes). This is the same rule as the spike rule (`spikes/groq-llm/pretool-ack.ts`). When the check drops a text, the reducer logs `pretool_ack_dropped` with `turnId`, `reqGen` and the text. The filter changes only the ack choice. The follow-up request of the same turn keeps the pre-tool text as generated (G16f). The G25 history stores `content: null` on the `tool_calls` message.
    - *G16e / A2 (Segment rule & exact `ack_end`):* `TTS_FIRST_FLUSH`, `FIRST_AUDIO`, and `TTS_DONE` are reply-only and never emitted for the ack segment; ack Flush never sets `ttsFirstFlushAt` and never arms `tts_first_audio`. Only `TTS_AUDIO_CHUNK` and `TTS_FLUSHED` carry `segment: "ack" | "reply"`. The first `"ack"` `TTS_AUDIO_CHUNK` in `THINKING` records `firstAckByteAt = at`. On `"ack"` `TTS_FLUSHED` in `THINKING` while `ackPlaying && ackSource === "model"`, record `ackAudioMs = audioMs`, cancel the provisional `ack_end`, and schedule the exact `ack_end` watchdog (`max(0, firstAckByteAt + ackAudioMs + config.ackEndGraceMs - at)`, or `config.ackEndGraceMs` if `firstAckByteAt === null`).
    - *G16f / A3 / A10 / A13 / A16 (Text, wire order, & LLM history):* Model ack follows clip ack wire rules (`activeTurnId`, `audio_start { kind: "ack", seq: 0 }`, continuous `seq` across `ack` then `reply`, and one `agent_audio_end` at `TTS_DONE` with `total_bytes = ack + reply` bytes; `replyAudioMsTotal` and `TTS_DONE` count reply bytes only). On a model-ack turn, `AGENT_SENTENCE` emits `send_agent_text` starting at `idx = 1` (`sentences.length + 1`). `commit_agent_turn` carries `text`, `ackText`, and `replyText` (`text = (ackText + " " + replyText).trim()`). Future LLM history stores one assistant message for the turn with content `text` (`heardCaptionText`, §7.2), after the turn's tool exchange when the turn has tool calls (`[DECIDED G25]`); within a tool turn's follow-up request, the assistant `tool_calls` message has `content: preToolText` as generated.
  - `TOOL_RESULT` removes `event.callId` from `pendingToolCallIds`; the follow-up LLM call starts when `pendingToolCallIds` is empty. `TIMEOUT(tool)` fills each missing call with `{ error: "tool_timeout" }` and starts the follow-up.
  - A tool error or timeout reaches the LLM as a tool result (spec §6 Row 5); the fallback clip plays only if that follow-up LLM call itself fails. Groq `tool_use_failed` is an LLM-call error: retried once (`toolUseRetried = true`) on the same model (`reqGen++`, fresh `llm_first_token`).
  - `llm_budget(config.llmBudgetMs)` covers one LLM phase (from request to first token or tool call, across failover and the `tool_use_failed` retry). Every attempt gets a fresh `llm_first_token(config.llmFirstTokenMs)`. The post-tool follow-up starts a new phase with a fresh `llm_budget` (`llmPhaseStartedAt = at`). `speakableChars` accumulates across both LLM requests.
- **`[DECIDED G12]` Timer types and first-trigger rule:**
  - **Deadline** (`llm_first_token`, `llm_budget`, `tool`, `tts_first_audio`, `stt_final`, `ack_end`, `goodbye_close`, `close_grace`, `max_call`): The time starts at the first trigger. A repeat trigger of the same request does not change the start time or schedule a new timer, and emits at most one debug `log(duplicate_trigger)`.
  - **Watchdog** (`tts_stall`): Each new activity starts the time again. The reducer cancels the old timer before it schedules the new timer.
  - **Derived** (`silence`): The derived silence rule (`[DECIDED R2, G8]`) controls `silence`.
  - **First `TTS_FIRST_FLUSH` (`ttsFirstFlushAt`):** In `THINKING`, the first `TTS_FIRST_FLUSH` of a `(turnId, reqGen)` request records `ttsFirstFlushAt = at` and schedules `tts_first_audio(config.ttsFirstAudioMs)`. Each later `TTS_FIRST_FLUSH` of the same request is ignored with debug `log(duplicate_trigger)`. Clear `ttsFirstFlushAt = null` when `reqGen` changes or the turn ends, and cancel any live `tts_first_audio` timer (`ttsFirstFlushAt !== null`) when `reqGen` changes (abort, failover, retry, or post-tool follow-up).
- **`[DECIDED G13, G14]` Timer scopes & multi-tool calls:**
  - Every timer key belongs to one scope. When a scope ends on any path, one scope helper cancels each live timer of that scope (`cancelCaptureTimers`, `cancelRequestTimers`, `cancelToolTimers`, `cancelThinkingTimers`, `cancelReplyPlaybackTimers`, `cancelGoodbyeTimers`, `cancelSessionTimers`).
  - `buildEndedCleanup` cancels `max_call` whenever `state !== "IDLE" && goodbyeEndReason !== "max_duration"` (so `silence_timeout` goodbye interrupted by `END_CALL`/`WS_CLOSE`/fatal error cancels `max_call`).
  - One `LLM_TOOL_CALL` event carries all parallel tool calls (`calls: readonly ToolCallRef[]`) of the LLM reply (`[DECIDED G14]`); a repeat `LLM_TOOL_CALL` in the same `(turnId, reqGen)` is a duplicate trigger.

| Scope | Timer key(s) | State conditions when scope is open |
| --- | --- | --- |
| `capture` | `stt_final` | `state === "LISTENING" && captureTurnId !== null && !speechInProgress && finalizeAt !== null` |
| `request` (LLM phase) | `llm_first_token`, `llm_budget` | `state === "THINKING" && activeTurnKind === "reply" && pendingToolCallIds.length === 0` (`llm_first_token` while `llmFirstTokenLive`) |
| `tool phase` | `tool` | `state === "THINKING" && activeTurnKind === "reply" && pendingToolCallIds.length > 0` |
| `THINKING` | `tts_first_audio`, `ack_end` | `state === "THINKING" && activeTurnKind === "reply"` (`tts_first_audio` while `ttsFirstFlushAt !== null`; `ack_end` while `ackPlaying`) |
| `reply playback` | `tts_stall` | `state === "SPEAKING" && activeTurnKind === "reply" && replyAudioMsTotal === null` |
| `goodbye` | `goodbye_close` | `state === "SPEAKING" && goodbyeTurnId !== null` |
| `close grace` `[PROPOSED G32]` | `close_grace` | `state === "LISTENING" && closeRequested && activeTurnId === null && captureTurnId === null` |
| `session` | `max_call` | `state !== "IDLE" && state !== "ENDED" && goodbyeEndReason !== "max_duration"` |
| `derived` | `silence` | `state !== "ENDED" && isListeningIdle(state)` |
- **`[DECIDED G10]` Recoverable stage-error scopes & `[DECIDED G11, A5–A8, A15]` `LISTENING` fallback gate:**
  - A recoverable `STAGE_ERROR` (`recoverable: true`) in `LISTENING`, `THINKING`, or `SPEAKING` (when `goodbyeTurnId === null`) changes the state only if its stage scope is open:
    - `stt`: `captureTurnId !== null || sttTurnOpen`;
    - `llm`: request scope is open (`state === "THINKING" && activeTurnKind === "reply" && pendingToolCallIds.length === 0`);
    - `tool`: tool phase is open (`state === "THINKING" && activeTurnKind === "reply" && pendingToolCallIds.length > 0`);
    - `tts`: `(state === "THINKING" && activeTurnKind === "reply" && ttsFirstFlushAt !== null) || isReplyPlaybackOpen(state)`.
  - If the stage scope is closed, treat the error as late: emit one warn `log(late_stage_error, { stage, code, turnId, reqGen })`, emit `persist_error`, and keep state unchanged (no failover, retry, `send_error`, or fallback clip).
  - Non-recoverable errors (`recoverable: false`) keep their Row 38 behavior in all scopes. Keep Row 37 `IDLE` log-only behavior unchanged.
  - **`[DECIDED G11, A5–A8, A15]` Fallback gate in `LISTENING` only & `maxSpeech`:**
    - In `THINKING` (`speechInProgress` can be `true` only during playback capture with `captureOrigin === "playback"` per Row 8) and `SPEAKING`, playback capture is not user speech until `INTERRUPT`, so `THINKING` and `SPEAKING` fallback sites play the clip at once.
    - In `LISTENING` (all capture origins), every fallback site (`Row 37`, `Row 39`, `Row 28`) calls one gate helper: if `speechInProgress` is `true`, run the row's immediate effects (`log`, `send_error`, `persist_error`, `cancelCaptureTimers`), set `fallbackPending = true` and `fallbackDeferredSource`, and defer the clip and that row's `flush_turn_metrics` to `VAD_END`. A later `STAGE_ERROR` or `STT_DROP` during the same utterance runs its immediate effects without changing `fallbackPending` or queuing a second clip.
    - While `fallbackPending` is `true`, `STT_FINAL` for the capture adds no text, starts no turn, and emits one debug `log(fallback_pending_stt_final)`.
    - At `VAD_END` in `LISTENING` when `fallbackPending` is `true` (checked before `echoSuspect` so `echo_discarded` never drops a pending fallback clip): run `record_vad_end`, omit `stt_finalize` and `stt_final`, clear capture fields and `fallbackPending`, and run the deferred `flush_turn_metrics` (`outcome: "failed"`, `t0_seq` known from `record_vad_end`) and fallback clip.
    - Goodbye (`silence`, `max_call`), `ENDED`, and `WS_CLOSE` clear `fallbackPending` with no clip. `maxSpeech` (`30 s`) belongs to the Task 5 VAD wrapper, which emits `VAD_END` when it fires (no separate reducer event).
- **`[DECIDED R6, R8, R10, R12, R13, R15, N1, N2, N3, N7, N8]` State wrapper, Clips, `TTS_DONE`, Generic Rules, & `ENDED` classification:**
  - **State emission wrapper (`[DECIDED R12, N7]`):** The reducer returns `{ state, effects, silentEnd?: true }`, where `silentEnd` is set **only** on protocol-violation ends (Rows 2, 5, 6, 7) and on `WS_CLOSE`. Table cells do not list `emit(state)`. An outer wrapper emits `state(next.state)` **exactly once** when `next.state !== prev.state`, as follows:
    - `ENDED` (not silent): insert `state(ENDED)` immediately before the first `call_ended` or `close` effect, so any `error` effect comes first (e.g., `PREWARM_FAILED`: `error → state(ENDED) → call_ended → close 1011`);
    - every other state: append `state(next.state)` after the transition's other send effects;
    - `silentEnd`: emit no `state` at all.
  - **Graceful ends (`[DECIDED R12, R13, N7]`):** `END_CALL`, goodbye `PLAYBACK_DONE`, `TIMEOUT(goodbye_close)`, `PREWARM_FAILED`, and fatal `STAGE_ERROR` (`recoverable: false`) emit in order: (for error-caused ends, `error` first, then) `state(ENDED)`, then `call_ended { reason }`, then `close` (`1000`, or `1011` for `PREWARM_FAILED` / fatal `STAGE_ERROR`). `[PROPOSED G32]`: `TIMEOUT(close_grace)` is also a graceful end, with the reason `user_end_call`.
  - **Goodbye (`silence`, `max_call`) (`[DECIDED R12, N2]`):** Starting goodbye emits only the goodbye clip (`audio_start` + clip + `agent_audio_end`) and schedules `goodbye_close(config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs)`. `call_ended` is deferred to the `ENDED` transition (spec §6 Row 6). While `goodbyeTurnId !== null`, `TIMEOUT(max_call)`, `TIMEOUT(silence)`, `STAGE_ERROR` (`recoverable: true`), `STT_DROP`, `TTS_DROP`, `VAD_SPEECH_CONFIRM`, and `INTERRUPT` are ignored. `[PROPOSED G32]`: the goodbye clip of a goodbye-only turn (G30) does not use this path. Thus the server accepts an `INTERRUPT` of that clip. Only a client that sends `INTERRUPT` for a clip can interrupt it. The web client does not send it (see the client barge-in rule `[DECIDED I1, I5, I6, I7]` in §12).
  - **Protocol violations (`[DECIDED R12, N7]`):** `protocol_mismatch`, `bad_sequence`, `bad_frame_size`, `bad_message` set `silentEnd: true` and emit `error` then `close(1002)` with **no** `state(ENDED)` and **no** `call_ended`.
  - **No emits (`[DECIDED R12, N7]`):** `WS_CLOSE` (sets `silentEnd: true`; socket already gone; abort/persist only) and `payload_too_large` (`1009`; closed by `ws` itself).
  - **Generic turn-timer cancellation rule (`[DECIDED N8]`):** Whenever the active turn ends (first audio / leaving `THINKING` for `ack_end`, interrupt, abort, fallback, session end), all its turn-scoped timers are cancelled, including `ack_end`. The stale guard remains as a backstop.
  - **Generic `ENDED` abort rule (`[DECIDED R15, N8]`):** Every transition into `ENDED` (Rows 5, 38, 42, 43, and any other) flushes `outcome = "aborted"` for: (i) an in-flight reply turn, and (ii) an unpromoted capture whose `turnUserText` is non-empty (this includes Row 5 in `LISTENING`).
  - **Completion & `audio_start` (`[DECIDED R6, R8, N1, N2, N3]`):** `LLM_DONE` with nothing speakable while `pendingToolCallIds.length > 0` is ignored. `TTS_DONE { turnId, reqGen, totalBytes }` sets `replyAudioMsTotal = totalBytes / 48` (`totalBytes` = reply-only bytes) and emits `agent_audio_end` (carrying no `total_bytes`; outbound audio sink fills it from its per-turn byte counter). Standalone clip turns (fallback, goodbye) emit `agent_audio_end` in the same effect batch; the ack clip never gets its own `agent_audio_end`. Reducer `audio_start` effects omit `seq` (filled by the outbound audio sink).
  - **Heard text (`[DECIDED R10, N3]`):** `AGENT_SENTENCE` records `(idx, text)` and emits `agent_text`; `TTS_FLUSHED` records `sentence1AudioMs`; `TTS_DONE` records `replyAudioMsTotal`. On `INTERRUPT`, the reducer calls the pure `session/heard.ts` helper (§7.2).
- **`[DECIDED]` Noise-only / empty `STT_FINAL` (`[PROPOSED]` Spec §6 Row 4):** For `fromFinalize: true` with `!speechInProgress`: in `LISTENING`, if `combined === ""` (`(turnUserText [if listening] + captureFinalText + text).trim() === ""`) — or in `THINKING`/`SPEAKING` (`captureOrigin === "playback"`), if `(captureFinalText + text).trim() === ""` (`[DECIDED G2]`) — trigger no LLM request, add nothing to history, clear capture state (`turnUserText` for `listening` origin, `captureTurnId`, `captureOrigin`, `sttTurnOpen`, `captureFinalText`, `heldFinalText`, `lastInterimText`, `bufferedPartials`, `finalizeAt`), and return to `LISTENING`-idle (derived silence rule arms `silence` `[DECIDED G8]`).

### 3.3 Guard Rule & Full Transition Table (`State × Event`)

**Event & Timer Scope Guard Rule (`[DECIDED R3, R7, R14, N4, G15]`):**
- **One owner ID per event type (`[DECIDED G15]`):** Each guarded event type has one owner (`capture`, `request`, `playback`, or `session`). If an event agrees only with an ID that is not its owner, it is stale: keep the state unchanged and emit at most one debug `log(stale_event)`.
- **Capture-scoped (`captureTurnId`):** `VAD_SPEECH_CONFIRM` (when `captureTurnId === null`, allocates `nextTurnId++` or reuses `activeTurnId` per `[DECIDED R3, N5]`; if `turnId` supplied, checks `event.turnId === captureTurnId`), `VAD_END`, `VOICED_AFTER_REF` (`event.captureTurnId === captureTurnId`), `STT_PARTIAL`, `STT_FINAL`, and `STAGE_ERROR` with `stage === "stt"` (when `turnId` supplied, `event.turnId === captureTurnId`; when `turnId` omitted, valid and G10 decides its scope).
- **Playback-scoped (`activeTurnId`):** `PLAYBACK_DONE`, `INTERRUPT`, and `RESUME`.
- **Request-scoped (`activeTurnId` + `reqGen`):** `LLM_FIRST_TOKEN`, `AGENT_SENTENCE`, `LLM_TOOL_CALL`, `TOOL_RESULT`, `TTS_FIRST_FLUSH`, `TTS_FLUSHED`, `LLM_DONE`, `FIRST_AUDIO`, `TTS_AUDIO_CHUNK`, `TTS_DONE`, and `STAGE_ERROR` with `stage` in `"llm" | "tool" | "tts"` (when `turnId` supplied, `event.turnId === activeTurnId`; when `reqGen` supplied, `event.reqGen === reqGen`; when both omitted, session-scoped for Row 38 fatal errors).
- **Timers:** Turn-scoped timers carry `{ turnId, gen }` (`stt_final` has owner `capture`: `turnId === captureTurnId && timerGen.stt_final === gen`; `llm_first_token`, `llm_budget`, `tool`, `tts_first_audio`, `ack_end` have owner `request` and `tts_stall` has owner `playback`: `turnId === activeTurnId && timerGen[key] === gen`). Session-scoped timers (`silence`, `max_call`, `goodbye_close`, `close_grace`, `continue_reply`) check `timerGen[key] === gen`. The reducer increments `timerGen[key]` on every schedule.
- **Session-scoped (no `turnId`):** `SESSION_START`, `PREWARM_DONE`, `PREWARM_FAILED`, `MIC_FRAME`, `TTS_FLUSH_WARNING`, `STT_DROP`, `TTS_DROP`, `END_CALL`, `WS_CLOSE`, and `STAGE_ERROR` with `stage` in `"vad" | "protocol" | "ws" | "session"` (if `turnId` or `reqGen` supplied, stale).
- **Stale events (`[DECIDED R14, G15]`):** Any ID, `reqGen`, `timerGen`, or owner mismatch leaves state unchanged and emits at most one debug `log(stale_event)`.

| Event | Owner | Required ID / Generation Fields |
| --- | --- | --- |
| `VAD_SPEECH_CONFIRM` | `capture` | If `turnId` set: `event.turnId === captureTurnId` (`null` allocates/reuses when `turnId` omitted) |
| `VOICED_AFTER_REF` | `capture` | `captureTurnId !== null && event.captureTurnId === captureTurnId` |
| `VAD_END`, `STT_PARTIAL`, `STT_FINAL` | `capture` | `captureTurnId !== null && event.turnId === captureTurnId` |
| `STAGE_ERROR` (`stage === "stt"`) | `capture` | If `turnId` set: `captureTurnId !== null && event.turnId === captureTurnId` (no `turnId`: G10 scope) |
| `PLAYBACK_DONE`, `INTERRUPT`, `RESUME` | `playback` | `activeTurnId !== null && event.turnId === activeTurnId` |
| `LLM_FIRST_TOKEN`, `AGENT_SENTENCE`, `LLM_TOOL_CALL`, `TOOL_RESULT`, `TTS_FIRST_FLUSH`, `TTS_FLUSHED`, `LLM_DONE`, `FIRST_AUDIO`, `TTS_AUDIO_CHUNK`, `TTS_DONE` | `request` | `activeTurnId !== null && event.turnId === activeTurnId && event.reqGen === state.reqGen` `[DECIDED R3]` |
| `STAGE_ERROR` (`stage` in `"llm" \| "tool" \| "tts"`) | `request` | If `turnId` set: `activeTurnId !== null && event.turnId === activeTurnId`; if `reqGen` set: `event.reqGen === state.reqGen` |
| `TIMEOUT(stt_final)` | `capture` | `captureTurnId !== null && event.turnId === captureTurnId && event.gen === timerGen.stt_final` `[DECIDED R7]` |
| `TIMEOUT(llm_first_token)`, `TIMEOUT(llm_budget)`, `TIMEOUT(tool)`, `TIMEOUT(tts_first_audio)`, `TIMEOUT(ack_end)` | `request` | `activeTurnId !== null && event.turnId === activeTurnId && event.gen === timerGen[key]` `[DECIDED R7, N4]` |
| `TIMEOUT(tts_stall)` | `playback` | `activeTurnId !== null && event.turnId === activeTurnId && event.gen === timerGen.tts_stall` `[DECIDED R7]` |
| `TIMEOUT(silence)`, `TIMEOUT(max_call)`, `TIMEOUT(goodbye_close)`, `TIMEOUT(close_grace)`, `TIMEOUT(continue_reply)` | `session` | `event.gen === timerGen[key]` `[DECIDED R7]` |
| `SESSION_START`, `PREWARM_DONE`, `PREWARM_FAILED`, `MIC_FRAME`, `TTS_FLUSH_WARNING`, `STT_DROP`, `TTS_DROP`, `END_CALL`, `WS_CLOSE` | `session` | No `turnId` or `reqGen` |
| `STAGE_ERROR` (`stage` in `"vad" \| "protocol" \| "ws" \| "session"`) | `session` | No `turnId` or `reqGen` |

Every cell below either transitions (`→ STATE` + effects) or is explicitly `ignored (reason)`. Per `[DECIDED R12, N7]`, table cells omit `emit(state)`; the outer wrapper emits `state` once on state-name change (suppressed on `silentEnd` protocol violations and `WS_CLOSE`), inserting `state(ENDED)` before `call_ended`/`close` on graceful ends and appending `state(next)` after other send effects otherwise. Per `[DECIDED G8]`, rows omit explicit `silence` schedule/cancel effects; the derived silence rule appends `schedule_timeout(silence)` or `cancel_timeout(silence)` after row effects and before `send_state` (`ENDED` keeps its cancel-all cleanup, and `TIMEOUT(silence)` does not cancel itself). Per `[DECIDED N8]`, transitions ending the active turn cancel all its turn-scoped timers (including `ack_end`), and every transition into `ENDED` flushes `outcome="aborted"` for an in-flight reply turn or an unpromoted capture with non-empty `turnUserText`.

| # | Event | Spec Ref | `IDLE` | `LISTENING` | `THINKING` | `SPEAKING` | `ENDED` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `SESSION_START` (`v=1`) | §3 step 1 | `IDLE`: if `!prewarming`, `prewarming=true`, start parallel provider warm-up (retry-once in `runtime.ts` `[DECIDED R1]`); no timers | `ignored (already started)` | `ignored (already started)` | `ignored (already started)` | `ignored (session ended)` |
| 2 | `SESSION_START` (`v≠1`) | — | `→ ENDED`: `silentEnd=true`, `error(protocol_mismatch, fatal)`, persist, `close_ws(1002)` `[DECIDED R12, N7]` | `ignored (already started)` | `ignored (already started)` | `ignored (already started)` | `ignored (session ended)` |
| 3 | `PREWARM_DONE` | §3 step 1 | `→ LISTENING`: `prewarming=false`, `session_ready`, schedule `max_call(config.maxCallMs)`; derived silence rule schedules `silence(config.silenceMs)` `[DECIDED R2, R17, G8]` | `ignored (already warmed)` | `ignored (already warmed)` | `ignored (already warmed)` | `ignored (session ended)` |
| 4 | `PREWARM_FAILED` | §6 row 2 | `→ ENDED`: `prewarming=false`, log & `error(internal_error, fatal)`, persist session end (`internal_error`), no audio, `call_ended(internal_error)`, `close_ws(1011)` (`error → state(ENDED) → call_ended → close_ws(1011)` `[DECIDED R1, R12, C3, N7]`) | `ignored (already warmed)` | `ignored (already warmed)` | `ignored (already warmed)` | `ignored (session ended)` |
| 5 | `MIC_FRAME` (`len≠640`) | — | `→ ENDED`: `silentEnd=true`, `error(bad_sequence, fatal)`, persist, `close_ws(1002)` `[DECIDED R12, N7]` | `→ ENDED`: `silentEnd=true`, cancel capture/timers, `error(bad_frame_size, fatal)`, persist, `close_ws(1002)` (generic `ENDED` abort rule applies `[DECIDED R12, N7, N8]`) | `→ ENDED`: `silentEnd=true`, `abort_turn(reqGen++)`, `error(bad_frame_size, fatal)`, persist, `close_ws(1002)` (generic `ENDED` abort & timer-cancel rules apply `[DECIDED R12, R15, N7, N8]`) | `→ ENDED`: `silentEnd=true`, `abort_turn(reqGen++)`, `error(bad_frame_size, fatal)`, persist, `close_ws(1002)` (generic `ENDED` abort & timer-cancel rules apply `[DECIDED R12, R15, N7, N8]`) | `ignored (session ended)` |
| 6 | `MIC_FRAME` (`len=640`, gap `> config.micStallMs`) | — | `→ ENDED`: `silentEnd=true`, `error(bad_sequence, fatal)`, persist, `close_ws(1002)` `[DECIDED R12, N7]` | `LISTENING`: `log(mic_stall)`, `micSeq++`, `lastMicAt=at`, feed VAD (+ `feed_stt` if `sttTurnOpen`); never touches `silence` `[DECIDED R2]` | `THINKING`: `log(mic_stall)`, `micSeq++`, `lastMicAt=at`, feed VAD (+ `feed_stt` if `sttTurnOpen`) `[DECIDED R2]` | `SPEAKING`: `log(mic_stall)`, `micSeq++`, `lastMicAt=at`, feed VAD (+ `feed_stt` if `sttTurnOpen`) `[DECIDED R2]` | `ignored (session ended)` |
| 7 | `MIC_FRAME` (`len=640`, normal) | §3 step 2 | `→ ENDED`: `silentEnd=true`, `error(bad_sequence, fatal)`, persist, `close_ws(1002)` `[DECIDED R12, N7]` | `LISTENING`: `micSeq++`, `lastMicAt=at`, feed VAD (+ `feed_stt` if `sttTurnOpen`; reconnect buffering in adapter/runtime); never touches `silence` `[DECIDED R2]` | `THINKING`: `micSeq++`, `lastMicAt=at`, feed VAD (+ `feed_stt` if `sttTurnOpen`) `[DECIDED R2]` | `SPEAKING`: `micSeq++`, `lastMicAt=at`, feed VAD (+ `feed_stt` if `sttTurnOpen` for barge-in pre-roll) `[DECIDED R2]` | `ignored (session ended)` |
| 8 | `VAD_SPEECH_CONFIRM` | §3 step 3, §7 #4 | `ignored (no active session)` | `LISTENING`: if `captureTurnId===null` allocate `captureTurnId=nextTurnId++`, `captureOrigin="listening"` `[DECIDED R4]`; `speechInProgress=true`, `sttTurnOpen=true`, burst STT pre-roll; derived silence rule cancels `silence` `[DECIDED R2, G8]` | **`[DECIDED R3, N4, N5]`** If `ackPlaying`: `THINKING`: do **not** abort; if `captureTurnId===null` allocate `captureTurnId=nextTurnId++`, `captureOrigin="playback"`; `speechInProgress=true`, `sttTurnOpen=true`, burst STT pre-roll. Else (abort-and-merge `→ LISTENING`, `captureOrigin="listening"`): `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`); if `!ackSentForTurn` reuse `captureTurnId=activeTurnId` (no alloc) & keep `turnUserText` as prefix, else keep fresh id (`captureTurnId ??= nextTurnId++`), flush old turn `outcome="aborted"` (user row stays, excluded from LLM history) & carry `turnUserText` as prefix; clear `activeTurnId`/`activeTurnKind`/`ackSentForTurn`/`ackPlaying=false`/`pendingToolCallIds`/`sentences`/`sentence1AudioMs`/`replyAudioMsTotal`; `speechInProgress=true`, `sttTurnOpen=true`, burst STT pre-roll | `SPEAKING`: if `goodbyeTurnId!==null` ignore; else if `captureTurnId===null` allocate `captureTurnId=nextTurnId++`, `captureOrigin="playback"` `[DECIDED R4]`; `speechInProgress=true`, `sttTurnOpen=true`, burst STT pre-roll (no abort; wait for `INTERRUPT`) | `ignored (session ended)` |
| 9 | `VOICED_AFTER_REF` | §7 #4 | `ignored (no active session)` | `LISTENING`: if `echoSuspect`, `echoSuspect=false`, flush buffered `transcript_partial`s (`captureTurnId`) `[DECIDED R11]` | If `echoSuspect`: `→ LISTENING`: `echoSuspect=false`, flush `bufferedPartials` as `transcript_partial(captureTurnId)`, then abort-and-merge (keep fresh `captureTurnId`, `abort_turn(reqGen++)`, cancel turn timers, flush old turn `outcome="aborted"`, carry `turnUserText`, `captureOrigin="listening"`, clear active turn fields & `ackPlaying=false`) `[DECIDED N4, N5, N8]`. Else: `ignored (not in echo carry-over)` | `ignored (still SPEAKING)` | `ignored (session ended)` |
| 10 | `VAD_END` | §3 step 3–4 | `ignored (no active session)` | `LISTENING`: `speechInProgress=false`; if `fallbackPending` (checked before `echoSuspect` `[DECIDED G11, A7, A15]`): `record_vad_end` (no `stt_finalize`, no `stt_final`), clear capture & `fallbackPending`, run deferred `flush_turn_metrics(outcome="failed")` & fallback clip `→ SPEAKING` (**`[PROPOSED G32]`** `closeAfterPlayback=false`, so the clip clears a close request). Else if `echoSuspect`: `stt_finalize`, `record_mic_end(captureTurnId, t0Seq)` & discard capture (`captureTurnId=null`, `captureOrigin=null`, `sttTurnOpen=false`, `captureFinalText=""`, `heldFinalText=""`, `bufferedPartials=[]`, `finalizeAt=null`, `echoSuspect=false`), `log(echo_discarded)`, derived silence rule schedules `silence(config.silenceMs)` `[DECIDED R2, R4, G8]`. Else if `!speechInProgress && finalizeAt!==null`: ignore (`log(debug, duplicate_trigger)`) `[DECIDED G12]`. Else: `stt_finalize(captureTurnId)`, record `t0_seq`/`vad_end_ms`/`finalizeAt=at`, schedule `stt_final(config.sttFinalMs, captureTurnId)` `[DECIDED R4, R17]` | If `captureOrigin==="playback"`: `THINKING`: `speechInProgress=false`; if `echoSuspect`: `stt_finalize`, `record_mic_end(captureTurnId, t0Seq)` & discard capture (`echoSuspect=false`, `captureFinalText=""`), `log(echo_discarded)` `[DECIDED N4]`; else `stt_finalize(captureTurnId)`, `record_mic_end(captureTurnId, t0Seq)`, `finalizeAt=at` (no `stt_final` timer) `[DECIDED R3, R4, N4]`. Else: `ignored (not in capture)` | `SPEAKING`: `speechInProgress=false`; if `sttTurnOpen`, `stt_finalize(captureTurnId)` & `finalizeAt=at` (no `stt_final` timer) `[DECIDED R4]`; always `record_mic_end(captureTurnId, t0Seq)` | `ignored (session ended)` |
| 11 | `STT_PARTIAL` | §3 step 4, §7 #3 | `ignored (no active session)` | `LISTENING`: `lastInterimText=text`; if `echoSuspect` buffer in `bufferedPartials`, else emit `transcript_partial(captureTurnId)` | If `captureOrigin==="playback"`: `THINKING`: `lastInterimText=text` & buffer in `bufferedPartials` `[DECIDED R3, N4]`. Else: `ignored (not capturing)` | `SPEAKING`: `lastInterimText=text` & buffer in `bufferedPartials` | `ignored (session ended)` |
| 12 | `STT_FINAL` (`fromFinalize: true`, `!speechInProgress`, combined empty `[DECIDED G2, G7]`) | §6 row 4 | `ignored (no active session)` | `LISTENING`: if `fallbackPending`: ignore & `log(debug, fallback_pending_stt_final)` (`[DECIDED A7]`). Else cancel `stt_final`, clear `turnUserText`/`captureFinalText`/`heldFinalText`/`lastInterimText`/`bufferedPartials`/`finalizeAt`/`captureOrigin`, `sttTurnOpen=false`, `captureTurnId=null`; derived silence rule schedules `silence(config.silenceMs)` (no LLM call, nothing added to history) `[DECIDED R2, R4, R5, N6, G7, G8]` | If `captureOrigin==="playback"`: `THINKING`: (judged on `(captureFinalText+text).trim()` `[DECIDED G2, G7]`) clear `sttTurnOpen`, `captureTurnId=null`, `captureOrigin=null`, `finalizeAt=null`, `captureFinalText=""`, `lastInterimText=""`, `bufferedPartials=[]`, `heldFinalText=""` `[DECIDED R3, R4, N4]`. Else: `ignored (stale STT_FINAL)` | `SPEAKING`: (judged on `(captureFinalText+text).trim()` `[DECIDED G2, G7]`) clear `sttTurnOpen`, `captureTurnId=null`, `captureOrigin=null`, `finalizeAt=null`, `captureFinalText=""`, `lastInterimText=""`, `bufferedPartials=[]`, `heldFinalText=""` `[DECIDED R4, R5]` | `ignored (session ended)` |
| 13 | `STT_FINAL` (`fromFinalize: false`, or `fromFinalize: true` non-empty `[DECIDED G2, G7]`) | §3 step 4–5, §7 #1 | `ignored (no active session)` | `LISTENING`: if `fallbackPending`: ignore & `log(debug, fallback_pending_stt_final)` (`[DECIDED A7]`). Else if `!fromFinalize` or `speechInProgress`: append `text` to `captureFinalText` (if `fromFinalize && speechInProgress`, log debug `finalize_during_speech`), keep state and start no turn; if `captureFinalText` non-empty, emit `transcript_partial(captureTurnId, captureFinalText)` (or buffer in `bufferedPartials` if `echoSuspect`) `[DECIDED G7]`. Else (`fromFinalize && !speechInProgress`): `→ THINKING`: cancel `stt_final`, `sttTurnOpen=false`, `finalizeAt=null`, `startTurn(combined)` (`combined=(turnUserText [if listening] + captureFinalText + text).trim()`, `captureFinalText=""`, `heldFinalText=""`, emit `transcript_final` once, `create_turn_abort`, start LLM, schedule `llm_first_token` & `llm_budget`) `[DECIDED R3, R5, R12, R17, N6, G7]`. **`[PROPOSED G32]`** `startTurn` gets `closeEligible=(captureOrigin==="listening" && turnUserText==="")`. Only this path can end the call | If `captureOrigin==="playback"`: `THINKING`: if `!fromFinalize` or `speechInProgress`, append `text` to `captureFinalText` (if `fromFinalize && speechInProgress`, log debug `finalize_during_speech`) and buffer non-empty `captureFinalText` in `bufferedPartials` (do not set `heldFinalText`); else (`fromFinalize && !speechInProgress`, judged on `(captureFinalText+text).trim()` `[DECIDED G2, G7]`) `heldFinalText=(captureFinalText+text).trim()`, `captureFinalText=""`, `sttTurnOpen=false` `[DECIDED R3, R4, R5, N4, G7]`. Else: `ignored (already THINKING)` | `SPEAKING`: if `!fromFinalize` or `speechInProgress`, append `text` to `captureFinalText` (if `fromFinalize && speechInProgress`, log debug `finalize_during_speech`) and buffer non-empty `captureFinalText` in `bufferedPartials` (do not set `heldFinalText`); else (`fromFinalize && !speechInProgress`, judged on `(captureFinalText+text).trim()` `[DECIDED G2, G7]`) `heldFinalText=(captureFinalText+text).trim()`, `captureFinalText=""`, `sttTurnOpen=false` `[DECIDED R4, R5, G7]` | `ignored (session ended)` |
| 14 | `LLM_FIRST_TOKEN` | §3 step 5 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: cancel `llm_first_token` & `llm_budget`, stream content tokens into sentence chunker | `ignored (already past first token)` | `ignored (session ended)` |
| 15 | `AGENT_SENTENCE` | §3 step 6, §7 #1 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: append `{ idx, text }` to `sentences`, emit `agent_text(activeTurnId, ackSource==="model" ? sentences.length + 1 : idx, text)` `[DECIDED R10, A3]` | `SPEAKING`: append `{ idx, text }` to `sentences`, emit `agent_text(activeTurnId, ackSource==="model" ? sentences.length + 1 : idx, text)` `[DECIDED R10, A3]` | `ignored (session ended)` |
| 16 | `LLM_TOOL_CALL` | §3 step 5, §7 #5 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: if `pendingToolCallIds.length>0`: ignore (`log(debug, duplicate_trigger)`) `[DECIDED G12]`. Else if `ttsFirstFlushAt!==null` (`[DECIDED A1]`): log warn `tool_call_after_reply_text`, `persist_error(llm, tool_call_after_reply_text, recoverable)`, stay `THINKING`. Else: cancel `llm_first_token` & `llm_budget`, set `pendingToolCallIds=calls.map(c=>c.callId)`, run `calls` in parallel `{ turnId, reqGen }` under one `tool(config.toolMs)` timer `[DECIDED R16, R17]`, emit `tool_status(started)` per call; if `!ackSentForTurn`: `ackSentForTurn=true`, `ackPlaying=true`; if `preToolText.trim()!==""`, `ackSource="model"`, `modelAckText=preToolText`, emit `agent_text(activeTurnId, 0, preToolText)`, `audio_start(activeTurnId, "ack")`, `speak_ack_text(activeTurnId, reqGen, preToolText)`, schedule provisional `ack_end(ttsFirstAudioMs + preToolText.length * msPerChar + ackEndGraceMs)` `[DECIDED G16, A2, A3]`; else `ackSource="clip"`, emit `audio_start(activeTurnId, "ack")` + ack clip (`config.clips.ack.bytes`), schedule `ack_end(config.clips.ack.bytes / 48 + config.ackEndGraceMs)` `[DECIDED R8, N2, N4]`. Else (`ackSentForTurn` already `true`) if `preToolText.trim()!==""`, `log(debug, ack_suppressed)` `[DECIDED A4]` | If `activeTurnKind==="reply"` (`[DECIDED A1, A14]`): log warn `tool_call_after_reply_text`, `persist_error(llm, tool_call_after_reply_text, recoverable)`, stay `SPEAKING` (no tool phase, no ack). Else `ignored (not reply)` | `ignored (session ended)` |
| 17 | `TOOL_RESULT` | §3 step 5, §6 row 5, §7 #5 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: remove `callId` from `pendingToolCallIds`, emit `tool_status(succeeded/failed)`, enqueue `tool_calls` row (and if `!ok`, `persist_error(tool, tool_error, recoverable=true)` `[DECIDED G22]`); if `pendingToolCallIds.length===0`: cancel `tool` (and `tts_first_audio` if `ttsFirstFlushAt!==null`), `ttsFirstFlushAt=null`, `reqGen++`, `llmModelIndex=0`, `toolUseRetried=false`, `llmPhaseStartedAt=at`, start follow-up LLM `{ turnId, reqGen }`, schedule `llm_first_token(config.llmFirstTokenMs)` & fresh `llm_budget(config.llmBudgetMs)` `[DECIDED R3, R13, R16, R17, G12]` | `ignored (not in THINKING)` | `ignored (session ended)` |
| 18 | `TTS_FIRST_FLUSH` | §3 step 6 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: if `ttsFirstFlushAt===null`: `ttsFirstFlushAt=at`, schedule `tts_first_audio(config.ttsFirstAudioMs)` `[DECIDED R17, G12]`; else ignore (`log(debug, duplicate_trigger)`) `[DECIDED G12]` | `ignored (already receiving TTS audio)` | `ignored (session ended)` |
| 19 | `TTS_FLUSHED` | §7 #4 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: if `segment==="ack"` (`[DECIDED G16, A2]`): record `ackAudioMs=audioMs`; if `ackPlaying && ackSource==="model"`, cancel provisional `ack_end` and schedule exact `ack_end(firstAckByteAt!==null ? max(0, firstAckByteAt + audioMs + ackEndGraceMs - at) : ackEndGraceMs)`. Else (`segment==="reply"`): record `sentence1AudioMs=audioMs` `[DECIDED R10]` | `SPEAKING`: if `segment==="reply"`, record `sentence1AudioMs=audioMs` `[DECIDED R10]`; if `segment==="ack"`, ignore `[DECIDED A2]` | `ignored (session ended)` |
| 20 | `LLM_DONE` (`speakableChars > 0`) | §3 step 6 | `ignored (no active turn)` | `ignored (no active turn)` | `THINKING`: flush chunker tail to TTS (`end()`) | `SPEAKING`: flush chunker tail to TTS (`end()`) (`agent_audio_end` deferred to `TTS_DONE` `[DECIDED R6]`) | `ignored (session ended)` |
| 21 | `LLM_DONE` (`speakableChars = 0`, `pendingToolCallIds.length > 0`) | §3 step 5 | `ignored (no active turn)` | `ignored (no active turn)` | `ignored (tool calls pending)` `[DECIDED R6]` | `ignored (already speaking)` | `ignored (session ended)` |
| 22 | `LLM_DONE` (`speakableChars = 0`, `pendingToolCallIds.length === 0`) | §6 row 2 | `ignored (no active turn)` | `ignored (no active turn)` | `→ SPEAKING`: `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), clear `turnUserText`/`ackPlaying=false` `[DECIDED R5, N4]`, log `llm_empty`, flush turn metrics once (`outcome="fallback"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED R6, R8, N1, N2]` | `ignored (already speaking)` | `ignored (session ended)` |
| 23 | `FIRST_AUDIO` | §3 step 6, §7 #2 | `ignored (no active session)` | `ignored (stale turn audio)` | `→ SPEAKING`: cancel `THINKING`, `request`, and `tool` timers via `cancelThinkingTimers` (`[DECIDED N4, N8, G13]`); if `llmFirstTokenLive`, emit warn `log(out_of_order_event, { eventType: "FIRST_AUDIO", turnId, reqGen })` (`[DECIDED G13]`); `llmFirstTokenLive=false`, `ttsFirstFlushAt=null`, `ackPlaying=false`, `echoSuspect=false` (`[DECIDED G1]`), clear `turnUserText` `[DECIDED R5]`, emit `audio_start(activeTurnId, "reply")` before first real-reply frame `[DECIDED R8]`, schedule `tts_stall(config.ttsStallMs)` `[DECIDED R17]` | `ignored (already SPEAKING)` | `ignored (session ended)` |
| 24 | `TTS_AUDIO_CHUNK` | §3 step 6 | `ignored (no active session)` | `ignored (stale turn audio)` | If `segment==="ack"` (`[DECIDED A2]`): `THINKING`: if `ackPlaying && ackSource==="model" && firstAckByteAt===null`, record `firstAckByteAt=at`; else ignore. If `segment==="reply"`: `ignored (FIRST_AUDIO transitions first)` | `SPEAKING`: if `segment==="ack"`, ignore `[DECIDED A2]`; else if `activeTurnKind!=="reply"`, ignore; else if `replyAudioMsTotal!==null` (after `TTS_DONE`), do not send audio and do not schedule `tts_stall`, emit warn `log(out_of_order_event, { eventType: "TTS_AUDIO_CHUNK", turnId, reqGen })` `[DECIDED L1]`; else reset `tts_stall(config.ttsStallMs)` `[DECIDED R17]` | `ignored (session ended)` |
| 25 | `TTS_DONE` | §3 step 6 | `ignored (no active session)` | `ignored (stale turn audio)` | `ignored (FIRST_AUDIO transitions first)` | `SPEAKING`: cancel `tts_stall` `[DECIDED C1]`, set `replyAudioMsTotal = totalBytes / 48` `[DECIDED N3]`, emit `agent_audio_end(activeTurnId)` (sink fills `total_bytes` `[DECIDED R6, N1]`) | `ignored (session ended)` |
| 26 | `PLAYBACK_DONE` | §3 step 6, §6 row 6, §7 #1–2, #7 | `ignored (no active session)` | `ignored (duplicate or post-barge-in)` | `ignored (not playing)` | If `goodbyeTurnId===activeTurnId`: `→ ENDED` (cancel `goodbye_close`, persist end, close providers, `call_ended(goodbyeEndReason)`, `close_ws(1000)` `[DECIDED R12, N7]`). Else: cancel `tts_stall`; if `activeTurnKind==="reply"`, commit agent turn (`kind="reply"`, `ackText=modelAckText??""`, `replyText=sentences`, `text=(ackText+" "+replyText).trim()` `[DECIDED A10]`) + `turn_metrics`, flush DB turn, emit `turn_metrics` (if `"clip"`, no `turn_metrics`); clear `activeTurnId`/`activeTurnKind`/`sentences`/`sentence1AudioMs`/`replyAudioMsTotal`; if `captureOrigin==="playback"` `[DECIDED R4, R9]`: if `speechInProgress` `→ LISTENING` (`echoSuspect=true`, `set_echo_reference(max(0, at - min(wsRttMs, config.wsRttCapMs)/2))` `[DECIDED R11]`), else discard capture (clear `captureFinalText`, if `heldFinalText` `log(held_final_discarded)`), `→ LISTENING`; else `→ LISTENING`; derived silence rule schedules `silence(config.silenceMs)` when idle `[DECIDED R2, G8]`. **`[PROPOSED G32]`** G32 condition 4: no capture is there (`captureTurnId===null`, `heldFinalText===""`, `finalizeAt===null`, `captureFinalText===""`, `!sttTurnOpen`). If `closeAfterPlayback` is `true` (for a reply, also no `?` in the committed `text`) and condition 4 is true: set `closeRequested=true` and `log(close_requested)`. The derived close-grace rule then starts `close_grace(config.closeGraceMs)`. A held final here has no proof of user speech, so the echo rules above apply to it. Only row 27 keeps it. Any capture, also a held goodbye, is no clear proof: do not set `closeRequested`, and `log(close_kept_open)`. The call stays open, and the `silence` timeout applies | `ignored (session ended)` |
| 27 | `INTERRUPT` | §3 step 7, §7 #4 | `ignored (no active session)` | `ignored (already LISTENING)` | **`[DECIDED C2, G16, A10]`** If `!ackSentForTurn`: `ignored (stale_event; log stale_event)`. Else: `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), if `ackSource==="model"` compute `{ text, ackText, replyText, replyPlayedMs, heardEstimated }` via `session/heard.ts` else `{ text: "", ackText: "", replyText: "", replyPlayedMs: 0, heardEstimated: false }`, commit reply turn (`kind="reply"`, `outcome="interrupted"`, `interrupted=true`), flush metrics (`t1=null`) & emit `turn_metrics`, set `ackPlaying=false`, clear `activeTurnId`/`activeTurnKind`/`turnUserText`/`ackSentForTurn`/`ackSource`/`modelAckText`/`ackAudioMs`/`firstAckByteAt`/`pendingToolCallIds`/`sentences`/`sentence1AudioMs`/`replyAudioMsTotal`; if `captureOrigin==="playback"` `[DECIDED R3, R4, G7]`: if `heldFinalText` && `!speechInProgress` → `startTurn(heldFinalText)` `→ THINKING`; else if `heldFinalText` && `speechInProgress` → set `captureFinalText=(heldFinalText+" "+captureFinalText).trim()`, clear `heldFinalText`, flush `bufferedPartials`, `→ LISTENING`; else if `!speechInProgress && finalizeAt!==null` → `→ LISTENING` + schedule `stt_final(max(0, config.sttFinalMs - (at - finalizeAt)), captureTurnId)`; else (`speechInProgress`) → `→ LISTENING` (`echoSuspect=false`, flush `bufferedPartials`); else `→ LISTENING` (derived silence rule schedules `silence` `[DECIDED R2, R12, G8]`). **`[PROPOSED G32]`** `startTurn(heldFinalText)` gets no `closeEligible`, so this turn cannot end the call | If `goodbyeTurnId!==null` ignore; else `abort_turn(reqGen++, TTS Clear only when activeTurnKind==="reply" [DECIDED G3])`, cancel `tts_stall`; if `activeTurnKind==="reply"`, compute heard prefix (`ackText`, `replyText`, `text`, `replyPlayedMs`, `heardEstimated` `[DECIDED R10, N2, N3, G16]`) via `session/heard.ts` (subtracts clip only when `ackSource==="clip"`), commit agent turn (`kind="reply"`, `interrupted=true`, `outcome="interrupted"`), flush DB turn, emit `turn_metrics` (if `"clip"`, no `turn_metrics`); clear `activeTurnId`/`activeTurnKind`/`turnUserText`/`ackSentForTurn`/`ackSource`/`modelAckText`/`ackAudioMs`/`firstAckByteAt`/`pendingToolCallIds`/`sentences`/`sentence1AudioMs`/`replyAudioMsTotal`; if `captureOrigin==="playback"` `[DECIDED R4, G7]`: if `heldFinalText` && `!speechInProgress` → `startTurn(heldFinalText)` `→ THINKING` `[DECIDED R12]`; else if `heldFinalText` && `speechInProgress` → set `captureFinalText=(heldFinalText+" "+captureFinalText).trim()`, clear `heldFinalText`, flush `bufferedPartials`, `→ LISTENING`; else if `!speechInProgress && finalizeAt!==null` → `→ LISTENING` + schedule `stt_final(max(0, config.sttFinalMs - (at - finalizeAt)), captureTurnId)`; else (`speechInProgress`) → `→ LISTENING` (`echoSuspect=false`, flush `bufferedPartials`); else `→ LISTENING` (derived silence rule schedules `silence` `[DECIDED R2, G8]`). **`[PROPOSED G32]`** `startTurn(heldFinalText)` gets no `closeEligible`, so this turn cannot end the call | `ignored (session ended)` |
| 28 | `TIMEOUT(stt_final)` | §6 row 2 | `ignored (stale timer)` | **`[DECIDED C4, N6, G7, G22]`** If `captureFinalText` non-empty: log `stt_timeout` (Row 28 format), `persist_error(stt, stt_timeout, recoverable=true)`, `startTurn((turnUserText [if listening] + " " + captureFinalText).trim())` `→ THINKING` (ignore `lastInterimText`) `[DECIDED G7]`; else if `lastInterimText` non-empty: `startTurn(combined)` `→ THINKING` `[DECIDED R5, R12]`; else if `turnUserText` non-empty: `startTurn(turnUserText)` `→ THINKING`; else discard capture (clear `captureFinalText`), `persist_error(stt, stt_timeout, recoverable=true)`, log `stt_timeout`, flush turn metrics (`outcome="fallback"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)`, `→ SPEAKING` `[DECIDED R6, R8, N1, N2]`. **`[PROPOSED G32]`** Only a confirmed capture that is not an echo suspect gets this timer, so this capture is user speech, also in a close request. The fallback clip turn sets `closeAfterPlayback=false` and clears `closeRequested`. Each `startTurn` of this row gets no `closeEligible`, so its turn cannot end the call, for example an interim "Bye for now" | `ignored (stale timer)` | `ignored (stale timer)` | `ignored (session ended)` |
| 29 | `TIMEOUT(llm_first_token)` | §6 row 2 | `ignored (stale timer)` | `ignored (stale timer)` | If `llmModelIndex + 1 < config.llmModels.length`: `THINKING`: `persist_error(llm, llm_timeout, "[failover model=<model>] llm_first_token", recoverable=true)` `[DECIDED D1, G22]`, cancel `tts_first_audio` if `ttsFirstFlushAt!==null`, `ttsFirstFlushAt=null`, `llmModelIndex++`, `reqGen++`, fail over within `llm_budget`, schedule fresh `llm_first_token(config.llmFirstTokenMs)` `[DECIDED R13, R17, G12]`. Else: `→ SPEAKING`: `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), `persist_error(llm, llm_timeout, "[fallback model=<model>] llm_first_token", recoverable=true)` `[DECIDED G22]`, clear `turnUserText`/`ackPlaying=false`, log `llm_timeout`, flush turn metrics (`outcome="fallback"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED N1, N2]` | `ignored (stale timer)` | `ignored (session ended)` |
| 30 | `TIMEOUT(llm_budget)` | §6 row 2 | `ignored (stale timer)` | `ignored (stale timer)` | `→ SPEAKING`: `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), `persist_error(llm, llm_timeout, "[fallback model=<model>] llm_budget", recoverable=true)` `[DECIDED G22]`, clear `turnUserText`/`ackPlaying=false` `[DECIDED R5, N4]`, log `llm_timeout`, flush turn metrics (`outcome="fallback"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED R6, R8, R13, N1, N2]` | `ignored (stale timer)` | `ignored (session ended)` |
| 31 | `TIMEOUT(tool)` | §6 row 5 | `ignored (stale timer)` | `ignored (stale timer)` | `THINKING`: emit `tool_status(failed)` for each ID in `pendingToolCallIds`, fill missing results with `{ error: "tool_timeout" }`, clear `pendingToolCallIds`, log `tool_timeout`, cancel `tts_first_audio` if `ttsFirstFlushAt!==null`, `ttsFirstFlushAt=null`, `reqGen++`, `llmModelIndex=0`, `toolUseRetried=false`, `llmPhaseStartedAt=at`, start follow-up LLM `{ turnId, reqGen }`, schedule `llm_first_token(config.llmFirstTokenMs)` & fresh `llm_budget(config.llmBudgetMs)` `[DECIDED R13, R16, R17, G12]` | `ignored (stale timer)` | `ignored (session ended)` |
| 32 | `TIMEOUT(tts_first_audio)` | §6 row 2 | `ignored (stale timer)` | `ignored (stale timer)` | `→ SPEAKING`: `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), `persist_error(tts, tts_timeout, recoverable=true)` `[DECIDED G22]`, clear `turnUserText`/`ackPlaying=false` `[DECIDED R5, N4]`, log `tts_timeout`, flush turn metrics (`outcome="fallback"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED R6, R8, N1, N2]` | `ignored (stale timer)` | `ignored (session ended)` |
| 33 | `TIMEOUT(tts_stall)` | §6 row 2 | `ignored (stale timer)` | `ignored (stale timer)` | `ignored (stale timer)` | `SPEAKING`: `abort_turn(reqGen++)`, `persist_error(tts, tts_stall, recoverable=true)` `[DECIDED G22]`, clear `turnUserText`/`replyAudioMsTotal=null` `[DECIDED R5]`, log `tts_stall`, flush turn metrics (`outcome="fallback"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED R6, R8, N1, N2]` | `ignored (session ended)` |
| 34 | `TIMEOUT(goodbye_close)` | §6 row 6 | `ignored (stale timer)` | `ignored (stale timer)` | `ignored (stale timer)` | `→ ENDED` (if `goodbyeTurnId!==null`): persist session end, close providers, `call_ended(goodbyeEndReason)`, `close_ws(1000)` `[DECIDED R12, N7]` | `ignored (session ended)` |
| 35 | `TIMEOUT(silence)` | §6 row 6 | `ignored (stale timer)` | `→ SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else clear `fallbackPending`/`fallbackDeferredSource` (`[DECIDED A5]`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`, `goodbyeTurnId=activeTurnId`, `goodbyeEndReason="silence_timeout"`), store clip `turns` row (`kind="clip"`, no `turn_metrics`), emit `audio_start(activeTurnId, "clip")` + goodbye clip + `agent_audio_end(activeTurnId)`, schedule `goodbye_close(config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs)`; derived silence rule emits no `cancel_timeout(silence)` for this fired timer (`call_ended` deferred to `ENDED` `[DECIDED R12, R17, N1, N2, G8]`) | `ignored (timer cancelled on THINKING)` | `ignored (timer cancelled on SPEAKING)` | `ignored (session ended)` |
| 36 | `TIMEOUT(max_call)` | §6 row 6 | `ignored (stale timer)` | `→ SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else clear `fallbackPending`/`fallbackDeferredSource` (`[DECIDED A5]`), abort active capture if any (flush `outcome="aborted"` if unpromoted capture has non-empty `turnUserText` `[DECIDED G6]`), clear `turnUserText`/capture (including `captureFinalText`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`, `goodbyeTurnId=activeTurnId`, `goodbyeEndReason="max_duration"`), store clip `turns` row (`kind="clip"`, no `turn_metrics`), emit `audio_start(activeTurnId, "clip")` + goodbye clip + `agent_audio_end(activeTurnId)`, schedule `goodbye_close(config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs)`; derived silence rule cancels `silence` if idle (`call_ended` deferred to `ENDED` `[DECIDED R12, R17, N1, N2, G8]`) | `→ SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), flush `outcome="aborted"` if reply `[DECIDED R15]`, clear `turnUserText`/capture/`ackPlaying=false`/`replyAudioMsTotal=null`, allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`, `goodbyeTurnId=activeTurnId`, `goodbyeEndReason="max_duration"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + goodbye clip + `agent_audio_end(activeTurnId)`, schedule `goodbye_close(config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs)` `[DECIDED R12, N1, N2]` | `→ SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else `abort_turn(reqGen++)`, cancel `tts_stall`, flush `outcome="aborted"` if reply `[DECIDED R15]`, clear `turnUserText`/capture/`replyAudioMsTotal=null`, allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`, `goodbyeTurnId=activeTurnId`, `goodbyeEndReason="max_duration"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + goodbye clip + `agent_audio_end(activeTurnId)`, schedule `goodbye_close(config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs)` `[DECIDED R12, N1, N2]` | `ignored (session ended)` |
| 37 | `STAGE_ERROR` (`recoverable: true`) | §6 row 2 | `IDLE`: log only | If stage scope closed (`[DECIDED G10]`): `log(warn, late_stage_error, { stage, code, turnId, reqGen })` + `persist_error` only, stay `LISTENING`. Else (`stt` open: `captureTurnId!==null \|\| sttTurnOpen`): log, `error`, `persist_error`, cancel capture timers; if `speechInProgress` (`[DECIDED G11, A5, A6]`): stay `LISTENING` with `fallbackPending=true`, `fallbackDeferredSource="stage_error"` (do not change if already set, no second clip); else (`!speechInProgress`): discard capture, flush turn metrics (`outcome="failed"`, `t0_seq=null` if pre-`VAD_END`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)`, `→ SPEAKING` `[DECIDED N1, N2]`. **`[PROPOSED G32]`** The fallback clip sets `closeAfterPlayback=false`, so it clears a close request (rows 10, 37 and 39) | If stage scope closed (`[DECIDED G10]`): `log(warn, late_stage_error, { stage, code, turnId, reqGen })` + `persist_error` only, stay `THINKING`. Else if `stage==="llm" && preFirstToken && llmModelIndex + 1 < config.llmModels.length`: `log(warn, stage_error)` + `persist_error` (`recoverable=true`, message includes `"failover"` and model `[DECIDED D1]`), cancel `tts_first_audio` if `ttsFirstFlushAt!==null`, `ttsFirstFlushAt=null`, `llmModelIndex++`, `reqGen++`, fail over within `llm_budget` (fresh `llm_first_token`) `[DECIDED G12]`; else if `stage==="llm" && code==="llm_tool_use_failed" && !toolUseRetried`: `log(warn, stage_error)` + `persist_error` (`recoverable=true`, message includes `"retry"` and model `[DECIDED D1]`), cancel `tts_first_audio` if `ttsFirstFlushAt!==null`, `ttsFirstFlushAt=null`, `toolUseRetried=true`, `reqGen++`, retry once on same model (fresh `llm_first_token` within `llm_budget`) `[DECIDED R13, R16, R17, G12]`; else `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), clear `turnUserText`/`ackPlaying=false`, log & `error`, flush turn metrics (`outcome="failed"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)`, `→ SPEAKING` `[DECIDED N1, N2]` | If `goodbyeTurnId!==null` ignore (log); else if stage scope closed (`[DECIDED G10]`): `log(warn, late_stage_error, { stage, code, turnId, reqGen })` + `persist_error` only, stay `SPEAKING`; else if `activeTurnKind==="clip"` log & `error` only; else `abort_turn(reqGen++)`, cancel `tts_stall`, clear `turnUserText`/`replyAudioMsTotal=null`, log & `error`, flush turn metrics (`outcome="failed"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED N1, N2]` | `ignored (session ended)` |
| 38 | `STAGE_ERROR` (`recoverable: false`) | §6 row 2 | `→ ENDED`: cancel timers, log & `error(recoverable=false)`, persist `internal_error`, close providers, `call_ended(internal_error)`, `close_ws(1011)` `[DECIDED R13, N7]` | `→ ENDED`: cancel capture/timers, clear `fallbackPending`, log & `error(recoverable=false)`, persist `internal_error`, close providers, `call_ended(internal_error)`, `close_ws(1011)` (generic `ENDED` abort rule applies `[DECIDED R13, N7, N8]`) | `→ ENDED`: `abort_turn(reqGen++)`, cancel timers, log & `error(recoverable=false)`, persist `internal_error`, close providers, `call_ended(internal_error)`, `close_ws(1011)` (generic `ENDED` abort & timer-cancel rules apply `[DECIDED R13, R15, N7, N8]`) | `→ ENDED`: `abort_turn(reqGen++)`, cancel timers, log & `error(recoverable=false)`, persist `internal_error`, close providers, `call_ended(internal_error)`, `close_ws(1011)` (generic `ENDED` abort & timer-cancel rules apply `[DECIDED R13, R15, N7, N8]`) | `ignored (session ended)` |
| 39 | `STT_DROP` | §6 row 2 | `ignored (no active session)` | `LISTENING` / `→ SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else `log(stt_drop)`, `error(recoverable=true)` (reconnect/buffering in STT adapter/runtime `[DECIDED R2]`); if `sttTurnOpen \|\| speechInProgress`: cancel capture timers; if `speechInProgress` (`[DECIDED G11, A5, A6]`): stay `LISTENING` with `fallbackPending=true`, `fallbackDeferredSource="stt_drop"` (do not change if already set, no second clip); else discard capture, flush turn metrics (`outcome="failed"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)`, `→ SPEAKING` `[DECIDED N1, N2]`. **`[PROPOSED G32]`** The fallback clip sets `closeAfterPlayback=false`, so it clears a close request | `THINKING`: if `goodbyeTurnId!==null` ignore (log); else `log(stt_drop)` (reconnect in STT adapter/runtime `[DECIDED R2]`) | `SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else `log(stt_drop)` (reconnect in STT adapter/runtime `[DECIDED R2]`) | `ignored (session ended)` |
| 40 | `TTS_DROP` | §6 row 2 | `ignored (no active session)` | `LISTENING`: if `goodbyeTurnId!==null` ignore (log); else `log(tts_drop)` + `persist_error(tts, event.code, recoverable=true)` `[DECIDED G22]` | `→ SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else `abort_turn(reqGen++)`, cancel turn timers (`[DECIDED N8]`), `persist_error(tts, event.code, recoverable=true)` `[DECIDED G22]`, clear `turnUserText`/`ackPlaying=false`, `log(tts_drop)`, flush turn metrics (`outcome="failed"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED N1, N2]` | `SPEAKING`: if `goodbyeTurnId!==null` ignore (log); else if `activeTurnKind==="clip"` `log(tts_drop)` + `persist_error(tts, event.code, recoverable=true)` `[DECIDED G22]`; else `abort_turn(reqGen++)`, cancel `tts_stall`, `persist_error(tts, event.code, recoverable=true)` `[DECIDED G22]`, clear `turnUserText`/`replyAudioMsTotal=null`, `log(tts_drop)`, flush turn metrics (`outcome="failed"`), allocate `activeTurnId=nextTurnId++` (`activeTurnKind="clip"`), store clip `turns` row, emit `audio_start(activeTurnId, "clip")` + fallback clip + `agent_audio_end(activeTurnId)` `[DECIDED N1, N2]` | `ignored (session ended)` |
| 41 | `TTS_FLUSH_WARNING` | — | `ignored (no active session)` | `LISTENING`: `log(tts_flush_limited)` | `THINKING`: `log(tts_flush_limited)` | `SPEAKING`: `log(tts_flush_limited)` | `ignored (session ended)` |
| 42 | `END_CALL` | §3 step 8 | `→ ENDED`: cancel timers, persist `user_end_call`, close providers, `call_ended(user_end_call)`, `close_ws(1000)` `[DECIDED R12, N7]` | `→ ENDED`: cancel capture/timers, persist `user_end_call`, close providers, `call_ended(user_end_call)`, `close_ws(1000)` (generic `ENDED` abort rule applies `[DECIDED R12, N7, N8]`) | `→ ENDED`: `abort_turn(reqGen++)`, cancel timers, persist `user_end_call`, close providers, `call_ended(user_end_call)`, `close_ws(1000)` (generic `ENDED` abort & timer-cancel rules apply `[DECIDED R12, R15, N7, N8]`) | `→ ENDED`: `abort_turn(reqGen++)`, cancel timers, persist `user_end_call`, close providers, `call_ended(user_end_call)`, `close_ws(1000)` (generic `ENDED` abort & timer-cancel rules apply `[DECIDED R12, R15, N7, N8]`) | `ignored (session ended)` |
| 43 | `WS_CLOSE` | §6 row 3 | `→ ENDED`: `silentEnd=true`, cancel timers, close providers, persist `ws_drop` only (zero emits `[DECIDED R12, N7]`) | `→ ENDED`: `silentEnd=true`, cancel capture/timers, close providers, persist `ws_drop` only (zero emits; generic `ENDED` abort rule applies `[DECIDED R12, N7, N8]`) | `→ ENDED`: `silentEnd=true`, `abort_turn(reqGen++)`, cancel timers, close providers, persist `ws_drop` only (zero emits; generic `ENDED` abort & timer-cancel rules apply `[DECIDED R12, R15, N7, N8]`) | `→ ENDED`: `silentEnd=true`, `abort_turn(reqGen++)`, cancel timers, close providers, persist `ws_drop` only (zero emits; generic `ENDED` abort & timer-cancel rules apply `[DECIDED R12, R15, N7, N8]`) | `ignored (no-op; session ended)` |
| 44 | `TIMEOUT(ack_end)` | §7 #4 | `ignored (stale timer)` | `ignored (stale timer)` | **`[DECIDED N4]`** `THINKING`: if `ackPausedMs>0`, schedule `ack_end(ackPausedMs)` again, set `ackPausedMs=0` and keep `ackPlaying=true` (row 45). Else: `ackPlaying=false`; echo reference = `at`; if `captureOrigin==="playback"`: if `speechInProgress`, `echoSuspect=true`, `set_echo_reference(at)`; else discard capture (if `heldFinalText`, `log(held_final_discarded)`); else nothing | `ignored (stale timer)` | `ignored (session ended)` |
| 45 | `RESUME` | — | `ignored (no active session)` | `ignored (stale_event; log stale_event)` | If `!ackSentForTurn`: `ignored (stale_event; log stale_event)`. Else: `THINKING`: the turn continues, with no `abort_turn`. `pausedMs=min(event.pausedMs, RESUME_PAUSED_MS_MAX)`. Emit info `log(false_interrupt, { playedMs, pausedMs, pausedMsCapped })`. If `ackPlaying`, `ackPausedMs=min(ackPausedMs+pausedMs, RESUME_PAUSED_MS_MAX)`, and row 44 moves `ack_end` later. If `captureOrigin==="playback"` and `!speechInProgress`, discard capture (if `heldFinalText`, `log(held_final_discarded)`). | If `activeTurnKind!=="reply"`: `ignored (clip turn)`. Else: `SPEAKING`: the turn continues, with no `abort_turn`. `pausedMs=min(event.pausedMs, RESUME_PAUSED_MS_MAX)`. Emit info `log(false_interrupt, { playedMs, pausedMs, pausedMsCapped })`. If `captureOrigin==="playback"` and `!speechInProgress`, discard capture (if `heldFinalText`, `log(held_final_discarded)`). | `ignored (session ended)` |
| 46 | `TIMEOUT(close_grace)` `[PROPOSED G32]` | — | `ignored (stale timer)` | If `closeGracePending`: `log(closing_turn_end)`, clear `closeRequested`, `→ ENDED` through the `END_CALL` path (row 42). This path cancels the capture and session timers. It flushes an open capture turn with user text as `"aborted"`. It persists `user_end_call`, closes the providers, and emits `call_ended(user_end_call)` and `close_ws(1000)`. Else `ignored (stale timer)` | `ignored (stale timer)` | `ignored (stale timer)` | `ignored (session ended)` |
| 47 | `TIMEOUT(continue_reply)` `[PROPOSED G37]` | — | `ignored (stale timer)` | If `continueReplyPending`: `log(reply_continued)`, clear `continueReplyPending`, `→ THINKING` with a new reply turn that says the rest of the interrupted reply (§7, item 6). No LLM request and no user turn. Else `ignored (stale timer)` | `ignored (stale timer)` | `ignored (stale timer)` | `ignored (session ended)` |

**Derived continue-reply rule (`[PROPOSED G37]`, `applyContinueReply` in `reduce()`).** The rule runs after each transition:

| Transition | Condition | Effect |
| --- | --- | --- |
| Row 27 (`INTERRUPT`), `SPEAKING → LISTENING` | The reply has a rest, and no capture is open | `continueReplyPending=true`, `schedule_timeout(continue_reply, config.continueReplyMs)` |
| Row 8 (`VAD_SPEECH_CONFIRM`) in `LISTENING` | `continueReplyPending` | `continueReplyPending=false`, `cancel_timeout(continue_reply)` |
| A capture ends with no turn, and the reply does not continue at once (its speech started more than `1500 ms` after the `INTERRUPT`) | The reply still has a rest | The same start as at row 27, with a new gen |
| Each other transition to a new active turn or to `ENDED` | `continueReplyPending` | The same cancel. `startTurn` of a user turn also removes the rest of the reply |

---

## 4. Adapter Interfaces (`apps/server/src/adapters/types.ts`)

`[DECIDED]` Vendor SDKs, endpoints, and API keys live **only** under `apps/server/src/adapters/<kind>/<vendor>.ts`. `pipeline/`, `session/`, and `vad/` import only `adapters/types.ts`.

### 4.1 Typed Errors & Capabilities

```ts
export type AdapterStage = "vad" | "stt" | "llm" | "tts" | "tool";

export class AdapterError extends Error {
  readonly stage: AdapterStage;
  readonly code: string;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(params: {
    stage: AdapterStage;
    code: string;
    message: string;
    retryable: boolean;
    statusCode?: number;
    cause?: unknown;
  }) {
    super(params.message, { cause: params.cause });
    this.stage = params.stage;
    this.code = params.code;
    this.retryable = params.retryable;
    this.statusCode = params.statusCode;
  }
}
```

### 4.2 Core Interfaces (Call-Scoped Sessions Containing Turns)

*(H5 amends §4.2: the runtime depends only on `VadSegmenter`; `SttEvent` `final` includes `fromFinalize`; `ToolExecutor` runs tool calls. I8 adds `startSeq` on `VadSegmentEvent` `"speech_confirm"` and `startTurn(turnId)` on `SttSession`. I12 sets one error rule: adapters throw or emit `AdapterError(stage, retryable)`, and the runtime maps it to `STAGE_ERROR(stage, recoverable)`.)*

```ts
import type { z } from "zod";

// --- VAD ---
export interface VadSession {
  probability(window512: Float32Array): Promise<number>; // [-1, 1], 16 kHz
  reset(): void;
  close(): Promise<void>;
}

export interface VadAdapter {
  readonly name: string;
  open(): Promise<VadSession>;
}

export type VadSegmentEvent =
  | {
      readonly type: "speech_confirm";
      readonly seq: number;
      readonly startSeq: number;
    }
  | {
      readonly type: "speech_end";
      readonly seq: number;
      readonly t0Seq: number;
      readonly vadEndMs: number;
    };

export interface VadSegmenter {
  feedFrame(
    pcm16Frame640B: Uint8Array,
    seq: number,
  ): Promise<readonly VadSegmentEvent[]> | readonly VadSegmentEvent[];
  reset(): void;
  close(): Promise<void>;
}

export interface VadSegmenterAdapter {
  readonly name: string;
  open(): Promise<VadSegmenter>;
}

// --- STT ---
export type SttEvent =
  | { type: "partial"; turnId: number; text: string }
  | { type: "final"; turnId: number; text: string; fromFinalize: boolean }
  | { type: "error"; error: AdapterError };

export interface SttCapabilities {
  readonly streaming: boolean;
  readonly partials: boolean;
}

export interface SttSessionConfig {
  readonly sampleRate: 16000;
  readonly channels: 1;
  readonly encoding: "linear16";
}

export interface SttSession {
  startTurn(turnId: number): void;
  push(pcm16Frame640B: Uint8Array): void;
  finalize(turnId: number): Promise<void>;
  readonly events: AsyncIterable<SttEvent>;
  keepAlive?(): void;
  close(): Promise<void>;
}

export interface SttAdapter {
  readonly name: string;
  readonly capabilities: SttCapabilities;
  open(cfg: SttSessionConfig): Promise<SttSession>;
}

// --- LLM ---
export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: readonly { id: string; name: string; argumentsJson: string }[];
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
}

export type LlmStreamEvent =
  | { type: "token"; text: string } // speakable content delta only (reasoning filtered)
  | { type: "tool_call"; id: string; name: string; argumentsJson: string }
  | {
      type: "done";
      finishReason: "stop" | "tool_calls" | "length" | "abort";
      usage?: { promptTokens: number; completionTokens: number; queueTimeMs?: number };
    };

export interface LlmAdapter {
  readonly name: string;
  readonly model: string;
  stream(
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamEvent>;
}

// --- TTS (call-scoped session -> turn-scoped synthesis) ---
export interface TtsCapabilities {
  readonly streamingInput: boolean;
  readonly supportsClear: boolean;
}

export interface TtsSessionConfig {
  readonly sampleRate: 24000;
  readonly channels: 1;
  readonly encoding: "linear16";
}

export interface TtsAudioChunk {
  readonly type: "audio" | "flushed";
  readonly pcm24k?: Uint8Array;
  readonly flushedChars?: number; // present on "flushed" to mark Flush boundary
}

export interface TtsTurn {
  push(text: string): void;
  end(): void;
  readonly audio: AsyncIterable<TtsAudioChunk>;
}

export interface TtsSession {
  startTurn(turnId: number, signal: AbortSignal): TtsTurn; // signal abort sends Clear on WS
  ping?(): void;
  close(): Promise<void>;
}

export interface TtsAdapter {
  readonly name: string;
  readonly capabilities: TtsCapabilities;
  open(cfg: TtsSessionConfig): Promise<TtsSession>;
}

// --- Tool ---
export interface ToolContext {
  readonly sessionId: string;
  readonly timezone: string;
  readonly signal: AbortSignal;
}

export interface Tool<TArgs> {
  readonly name: string;
  readonly description: string;
  readonly argsSchema: z.ZodType<TArgs>;
  run(args: TArgs, ctx: ToolContext): Promise<unknown>;
}

export interface ToolExecutor {
  readonly definitions: readonly ToolDefinition[];
  execute(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
  ): Promise<unknown>;
}
```

### 4.3 Fake Adapters for Keyless CI (`[DECIDED]`)

- **`FakeVad` (`VadSegmenter`):** In 5a, `FakeVad` implements `VadSegmenter` from Audacity label files (using capture frame `seq` for time). In 5b, the Silero wrapper implements `VadSegmenter` internally from `VadSession.probability` and the segmenter (`VadSession` stays the vendor adapter).
- **`FakeStt`:** `capabilities = { streaming: true, partials: true }`; reads expected transcript sidecars or scripted chunks, emits timed `partial` events, and emits `final` on `finalize(turnId)`.
- **`FakeLlm`:** Scripted `AsyncIterable<LlmStreamEvent>` supporting multi-token streaming, scripted `tool_call` turns, simulated `tool_use_failed` / `429` errors, and instant `AbortSignal` cancellation.
- **`FakeTts`:** `capabilities = { streamingInput: true, supportsClear: true }`; returns deterministic `24 kHz` PCM16LE silence/tone chunks with `flushed` markers, handles `AbortSignal` (`Clear`), and supports simulated `tts_stall` / `Warning` injection.

### 4.4 Provider Swap Proof (`[DECIDED]`)

1. **Batch STT swap (`GroqWhisperSttAdapter`):**
   - `capabilities = { streaming: false, partials: false }`.
   - `open(cfg)` initializes a session state holding an `undici` HTTP/2 `Agent` (no persistent WS), or reuses the shared Groq `Agent` from `adapters/factory.ts` and prewarms it with `GET https://api.groq.com/openai/v1/models` when `prewarm: true`.
   - `startTurn(turnId)` resets the active turn's PCM buffer. `push(frame640B)` appends frames to the in-memory PCM buffer for the active turn; emits no `partial` events (UI gracefully skips live partials when `!stt.capabilities.partials`).
   - `finalize(turnId)` emits `{ type: "final", turnId, text: "", fromFinalize: true }` with no HTTP request when zero bytes were buffered; otherwise wraps the buffered PCM in a 44-byte WAV header, `POST`s multipart audio (`model: "whisper-large-v3-turbo"`, `language: "en"`, `response_format: "json"`) to `https://api.groq.com/openai/v1/audio/transcriptions`, and pushes `{ type: "final", turnId, text, fromFinalize: true }` onto `events`.
   - The batch STT adapter cancels its request internally, because `SttSession` has no signal parameter (it aborts the in-flight `fetch` on `close()` and on `startTurn()` of a new turn). `adapters/factory.ts` sets `sttFinalMs` to `2500` when `STT_PROVIDER="groq-whisper"`.
   - `close()` destroys a session-owned `Agent` (or leaves an externally shared `Agent` open). **Zero pipeline changes** in `session/` or `pipeline/`.
2. **REST TTS swap (`DeepgramRestTtsAdapter`, not built):**
   - `capabilities = { streamingInput: false, supportsClear: false }`.
   - `open(cfg)` creates a warm `undici` `Agent` pool.
   - `startTurn(turnId, signal)` returns a `TtsTurn` that issues **one `POST` per sentence** (`/v1/speak?container=none&encoding=linear16&sample_rate=24000`, passing `signal` to `fetch`), issued in order, streaming audio chunks through as each response body arrives.
   - The next sentence's `POST` starts as soon as the previous sentence's TTFB (response headers / first byte) arrives, pipelining sentence latency without racing playback order.
   - On barge-in `signal.abort()`, any in-flight `POST` / response body stream is cancelled immediately (`session` remains usable for the next turn). **Zero pipeline changes** in `pipeline/` or `session/`.

---

## 5. Latency Definitions

### 5.1 Boundaries (`t0` & `t1`)

- **`t0` Quantization (`[PROPOSED]`):** Silero runs on `32 ms` (`512`-sample) windows while the client sends `20 ms` (`320`-sample) frames (`seq`, starting at `0` for the first frame after `session_ready`). The last voiced `32 ms` Silero window (end sample `endSample`) maps to the mic frame containing its end: `t0_seq = Math.floor((endSample - 1) / 320)`. Quantization error between true speech-end sample and `t0_seq` is **≤ 32 ms**. `turn_metrics` reports `t0_seq` (`null` if the turn failed before `VAD_END`).
- **`t0` on Server Clock (`[DECIDED]`):** `t0_server = serverRecvMs.get(t0_seq)` (recorded with `performance.now()` when frame `t0_seq` arrives on the WS).
- **`t0` on Client Clock (`[PROPOSED]`):** Client maintains a ring/map `sentAtMs.set(seq, performance.now())` when sending each `640 B` mic frame after `session_ready`; `t0_client = sentAtMs.get(t0_seq)`.
- **`t1` on Server Clock (`[DECIDED]`):** `t1_server = performance.now()` immediately before `ws.send()` of the **first real-reply** `agent_audio` binary frame (anchored on `audio_start { turn_id, kind: "reply", seq }`, after any `"One moment"` ack clip) for that `turn_id`.
- **`t1` on Client Clock (`[PROPOSED]`):** `t1_client = performance.now() + audioCtxLatencyMs` when the first real-reply `agent_audio` sample (the frame matching `audio_start.seq` where `kind === "reply"`) is scheduled onto the AudioWorklet playback ring buffer (`total_client_ms = t1_client - t0_client`). `audioCtxLatencyMs` adds `AudioContext.outputLatency` (or `AudioContext.baseLatency` if `outputLatency` is unavailable), and `turn_metrics.client_latency_source` records which property was used (`"outputLatency" | "baseLatency" | "none"`).
- **Same-clock subtraction (`[DECIDED]`):** Server subtracts `t1_server - t0_server`; client subtracts `t1_client - t0_client`. No client/server clock synchronization is required.

### 5.2 Per-Turn Stage Metrics (`turn_metrics`)

| Field | Formula (Named Boundaries) | Phase 0 India Baseline |
| --- | --- | --- |
| `vad_end_ms` | `t_vad_end - t0_server` (nullable on failed/aborted turns) | `576 ms` (`18 × 32 ms` windows) |
| `stt_final_ms` | `t_stt_final - t_vad_end` (nullable) | `80 ms` med / `119 ms` p90 (`api.in.deepgram.com`) |
| `llm_first_token_ms` | `t_llm_first_content_or_tool - t_stt_final` (nullable) | `182–193 ms` med (`qwen/qwen3.8-27b` `reasoning=low`); `447 ms` med (`gpt-oss-120b` H2) |
| `first_sentence_ms` | `t_first_sentence_to_tts - t_llm_first_content` (nullable) | `18–48 ms` (`gpt-oss`), `≤ 48 ms` budget |
| `tool_ms` | `t_followup_llm_ready - t_tool_call_complete` (includes local `t_exec` + round-2 LLM TTFT; `null` on non-tool turns) | `~184–193 ms` follow-up (`qwen`); `~450 ms` (`gpt-oss`) |
| `ack_audio_ms` | `[PROPOSED]` `t_ack_clip_sent - t0_server` when `"One moment"` pre-rendered clip plays on tool start (`null` if no tool) | `~t_tool_call + <1 ms` (local RAM clip) |
| `tts_first_audio_ms` | `t1_server - t_first_flush_sent` (first **real reply** `agent_audio` anchored on `audio_start { kind: "reply" }`, excluding `"One moment"` ack clip; nullable) | `107.0 ms` med / `111.1 ms` p90 (`api.in.deepgram.com` warm WS) |
| `total_ms` | `t1_server - t0_server` (excluding `"One moment"` ack clip; nullable) | `≈ 1,000 ms` med (`qwen/qwen3.8-27b`); `≈ 1,258 ms` med (`gpt-oss-120b`) |
| `total_client_ms` | `t1_client - t0_client` (client same-clock subtraction via `t0_seq` + `outputLatency`/`baseLatency`; nullable) | Measured on client in Phase 1/2 |
| `llm_provider` | `[DECIDED D2]` `"<provider>:<model>"` of the model that produced the first token or tool call of the first LLM phase (same model measured by `llm_first_token_ms`; follow-up requests do not change it; nullable) | — |

### 5.3 Barge-In Metric (`onset_to_stop_ms`) (`[PROPOSED]`)

- **`onset_to_stop_ms`:** Time from the user's speech onset sample to the client render stop:
  - **`t_onset` (start, `[DECIDED I4]`):** Exact capture time of the onset sample (not the frame end time): `t_onset = frameEndAt(seq_onset) - (frameEndSample - onsetSample) / 16` ms, where `frameEndAt` is the client `performance.now()` when `capture.worklet.ts` produced frame `seq_onset`, `frameEndSample` is `(seq_onset + 1) * 320`, and `onsetSample` is the aligned onset sample index in the `16 kHz` capture stream.
  - **`t_stop` (end, `[DECIDED I1]`):** Client `performance.now()` at client render stop (when `playbackGain.gain` starts its `5 ms` linear ramp to `0` and the `interrupt` message is posted to `playback.worklet.ts`). `audioCtxLatencyMs` (`outputLatency` / `baseLatency`) is logged alongside as a diagnostic (`onset_to_stop_acoustic_ms`).
- **Measurement harness:** Measured in a Chrome fake-mic E2E test (`apps/web/e2e/bargein.e2e.ts`) with non-looping `--use-file-for-fake-audio-capture` while a `4,000 ms` Turn 1 reply plays and Turn 2 speech starts at least `1,000 ms` after the first Turn 1 reply frame and at least `1,000 ms` before Turn 1 audio ends.
- **Diagnostic vs acceptance:** `detect_to_stop_ms` (`t_stop - t_detect` at `vad-web` `onSpeechRealStart`, reported in `interrupt` and persisted nullable in `turn_metrics`) is kept as a diagnostic metric only. **Acceptance:** median `onset_to_stop_ms ≤ 300 ms` over `n ≥ 10` runs.

---

## 6. Error Matrix & Timeouts

### 6.1 Timeouts (`[PROPOSED]`, ~10× Measured p90)

| Timeout Key | Value | Basis / Replacement |
| --- | --- | --- |
| `stt_final` | `1000 ms` after `Finalize` | ~8.4× measured p90 (`119 ms` on `api.in`); **replaces** the `300 ms` settle timer in `ARCHITECTURE.md` §6 |
| `llm_first_token` | `2000 ms` | ~4× measured p90 (`~507 ms` on `gpt-oss-120b` H2; ~2.5× Gemini `~887 ms`) |
| `llm_budget` | `3500 ms` from `THINKING` entry | Total pre-first-token failover chain budget across `qwen3.8-27b → 120b → 20b → gemini`; when exceeded, play fallback clip |
| `tool` | `3000 ms` | Bounded external/mock tool budget |
| `tts_first_audio` | `1500 ms` after first `Flush` | >10× measured p90 (`111.1 ms` on `api.in`) |
| `tts_stall` | `2000 ms` mid-utterance with no audio chunk | Catches `13–23 s` / `30 s` stalls seen on US host |
| `goodbye_close` | `clip_ms + 1000 ms` | Drains goodbye clip if client `playback_done` does not arrive before closing WS |
| `close_grace` | `1500 ms` (`closeGraceMs`) after `PLAYBACK_DONE` of the goodbye of the agent, again after a capture with no turn | `[PROPOSED G32]` A capture opens only `256 ms` (`onsetConfirmMs`) after the onset, plus the network delay. Thus speech that starts about `1 s` after the goodbye still cancels the close. The grace also keeps the socket open for `client_turn_metrics` of the last turn |
| `continue_reply` | `2000 ms` (`CONTINUE_REPLY_MS`) after an `INTERRUPT` of a reply that has a rest, if no capture is open. Again after a capture with no turn | `[PROPOSED G37]` Speech belongs to the `INTERRUPT` if it starts a maximum of `1500 ms` after it, and the VAD confirms it `256 ms` later. Thus `1756 ms` is the minimum. The margin of `244 ms` is for slow frames |
| `silence` | `120_000 ms` (`120 s`) | Spec §3 / §6 (`2 min` silence) |
| `max_call` | `600_000 ms` (`600 s`, env-configurable) | Default 10-minute session cap |

### 6.2 Failure Matrix

| Failure | Detection (Timeout / Signal) | Behavior | Error Code Logged | Test |
| --- | --- | --- | --- | --- |
| **1. Mic permission denied** *(Spec §6)* | Browser `getUserMedia` rejects (`NotAllowedError` / `NotFoundError`) before `POST /sessions` | Show clear permission banner in UI; create **no** server session | *(client-side UI state; 0 server rows)* | Client component test with mocked `navigator.mediaDevices` |
| **2. STT error / `1000 ms` Finalize timeout** *(Spec §6)* | Deepgram `Error` frame OR `TIMEOUT(stt_final)` `1000 ms` after `Finalize` | On `1000 ms` timeout (`TIMEOUT(stt_final)`): if `captureFinalText` non-empty, log `stt_timeout`, emit `persist_error(stt, "stt_timeout", recoverable: true)` (`[DECIDED G22]`), and promote `(turnUserText + captureFinalText).trim()` as `transcript_final` (`[DECIDED G7]`); else if `lastInterimText` non-empty, promote it as `transcript_final` and proceed; else emit `persist_error(stt, "stt_timeout", recoverable: true)`, play pre-rendered fallback clip (`"Sorry, I didn't catch that, could you repeat?"`), return to `LISTENING` | `stt_timeout` (emitted by `TIMEOUT(stt_final)`) / `stt_error` (emitted by `STAGE_ERROR(stt)`) | Unit test: reducer `TIMEOUT(stt_final)` with `captureFinalText`, with & without interim; runtime B1 test |
| **3. WebSocket drop** *(Spec §6)* | Server `ws` `close` / missed heartbeat; client `ws.onclose` | Client shows `"Disconnected"`; server emits `WS_CLOSE`, aborts active turn, sets `end_reason = "ws_drop"`, persists transcript/metrics | `ws_drop` | Integration test: drop WS mid-turn, assert DB `ended_at` + partial history saved |
| **4. Empty / noise-only utterance** *(Spec §6)* | Silero `< 250 ms` min speech OR `STT_FINAL` trims to `""` | Drop silently; return to `LISTENING`; zero LLM calls | *(none — normal drop)* | Reducer unit test + VAD `noise-only` test asserting `0` LLM invocations |
| **5. Tool call fails / `3000 ms` timeout** *(Spec §6)* | `Tool.run()` throws / rejects OR `TIMEOUT(tool)` `3000 ms` | `[DECIDED R16, G22]` Emit `tool_status(failed)`; when tool executor rejects (`TOOL_RESULT(ok: false)`), emit `persist_error(tool, "tool_error", recoverable: true)` and return `{ error: message }` (or `{ error: "tool_timeout" }` on `TIMEOUT(tool)`) as `role: "tool"` message to LLM so it apologizes gracefully. Fallback clip plays **only** if that follow-up LLM call itself fails | `tool_error` / `tool_timeout` | Tool-executor, reducer Row 17, and runtime Row E tests (`3 s` timer + thrown error + follow-up LLM failure) |
| **6. Max duration (`600 s`) / silence (`120 s`)** *(Spec §6)* | `TIMEOUT(silence)` `120_000 ms` OR `TIMEOUT(max_call)` `600_000 ms` | `[DECIDED R12, N2]` Abort active turn if any (`outcome="aborted"` on `max_call` if reply in flight), stream pre-rendered goodbye clip (fresh `nextTurnId`) + `agent_audio_end`, schedule `goodbye_close(config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs)`. On `playback_done` or `TIMEOUT(goodbye_close)`, persist DB, emit `state(ENDED)`, `call_ended`, and `close_ws(1000)` | *(none — normal `end_reason`)* | Reducer unit test with synthetic `at` timestamps asserting goodbye clip before `call_ended` & `ENDED` |
| **7. `tool_use_failed`** | Groq SSE `event: error` (`400`, `code: "tool_use_failed"`) | `[DECIDED R13, R16]` LLM-call error: retry **once** on the **same** LLM model (`reqGen++`, fresh `llm_first_token` within `llm_budget`); if retry fails, play fallback clip, log error, return to `LISTENING` after `playback_done` | `llm_tool_use_failed` | Mock Groq SSE `tool_use_failed` unit test verifying 1 retry then fallback |
| **8. Pre-first-token LLM error / `2000 ms` timeout / `3500 ms` budget / daily `429`** | `TIMEOUT(llm_first_token)` `2000 ms`, `TIMEOUT(llm_budget)` `3500 ms`, HTTP `429` (daily TPD/RPD or RPM), or `5xx` before first content/tool delta | `[DECIDED R13, R17, G16, G22]` **No same-model retry.** Fail over across `config.llmModels` within `config.llmBudgetMs` (`3500 ms`) for that phase (`reqGen++` & fresh `llm_first_token` per attempt); `TIMEOUT(llm_first_token)` and `TIMEOUT(llm_budget)` emit `persist_error(llm, "llm_timeout", "[failover\|fallback model=<model>] llm_first_token\|llm_budget", recoverable: true)`. Post-tool follow-up starts a fresh budget. If chain exhausted or budget exceeded, play fallback clip | `llm_rate_limit` / `llm_timeout` (emitted by `TIMEOUT(llm_first_token)` and `TIMEOUT(llm_budget)`) / `llm_error` | Mock `fetch` returning `429` + `2000 ms` / `3500 ms` timeout tests + runtime B2 test |
| **9. Post-first-token LLM error** | Stream error / premature EOF after content tokens already sent to TTS | `GroqLlmAdapter` throws `AdapterError(code: "llm_stream_error" \| "llm_malformed_sse", retryable: true)` (`apps/server/src/adapters/llm/groq.ts:1002,1009,1034,1169`), emitted by `executors/llm.ts:409` as `STAGE_ERROR(llm, preFirstToken: false)`; `reducer.ts:2416,2497` aborts turn (`Clear` TTS), persists `llm_stream_error` / `llm_malformed_sse`, plays fallback clip, and returns to `LISTENING` after `playback_done` (no failover mid-sentence) | `llm_stream_error` / `llm_malformed_sse` | Mock LLM stream failing mid-sentence; verify `Clear` + fallback clip |
| **10. STT socket drop mid-turn** | Deepgram WS unexpected `close` / `error` | **No reconnect (deliberate)** (`apps/server/src/adapters/stt/deepgram.ts:74,104-111`): unexpected socket close fails `events` with `AdapterError(code: "stt_drop")`; `executors/audio.ts:32-37` enqueues `STT_DROP`; `reducer.ts:2535-2566` logs `stt_drop`, sends `error(recoverable: true)`, emits `persist_error(stt, "stt_drop")`, and plays fallback clip if capture open (deferred until `VAD_END` if `speechInProgress`) | `stt_drop` | Mock WS closing mid-stream; assert `STT_DROP` + `persist_error` + fallback clip |
| **11. TTS socket drop** | Deepgram `/v1/speak` WS unexpected `close` (e.g., `1008`) | Abort turn, play pre-rendered fallback clip (zero TTS dependency), log error + `persist_error(tts, event.code, recoverable: true)` (`[DECIDED G22]`), return to `LISTENING` after `playback_done` | `tts_drop` | Reducer Row 40 + adapter tests |
| **12. `tts_stall` / `1500 ms` TTS first audio** | `TIMEOUT(tts_first_audio)` `1500 ms` OR `TIMEOUT(tts_stall)` `2000 ms` with no chunk mid-utterance | `[DECIDED G22]` Abort stalled turn (`Clear`/close-reopen if desynced), `TIMEOUT(tts_first_audio)` emits `persist_error(tts, "tts_timeout", recoverable: true)` (`reducer.ts:1890-1920`) and `TIMEOUT(tts_stall)` emits `persist_error(tts, "tts_stall", recoverable: true)` (`reducer.ts:1922-1951`), play pre-rendered fallback clip, return to `LISTENING` after `playback_done` | `tts_timeout` (emitted by `TIMEOUT(tts_first_audio)`) / `tts_stall` (emitted by `TIMEOUT(tts_stall)`) | Reducer Rows 32–33 + runtime B3 test |
| **13. TTS `Flush`-limit `Warning`** | Deepgram `/v1/speak` JSON `Warning` mentioning `Flush` rate limit | `[PROPOSED]` Handled inside the Deepgram TTS adapter (disables early sentence-1 `Flush` for `60 s` inside the adapter and emits a log-only event); reducer logs `tts_flush_limited` with no state change | `tts_flush_limited` | Mock TTS WS emitting `Warning` JSON; adapter test verifies single end-of-turn `Flush` for `60 s` + reducer logs only |
| **14. Mic frame gap** | `MIC_FRAME` arrival gap `> 500 ms` | `[DECIDED R2]` Handled like a normal frame (including `feed_stt` when STT is open), plus `log(mic_stall)`; no state change, no fallback clip | `mic_stall` | Reducer/runtime unit test with `at` gap `> 500 ms` |
| **15. Bad frame size / `bad_sequence` / protocol mismatch** | Client binary frame before `session_ready` (`bad_sequence`), binary frame `!== 640 B`, OR `session_start.protocol_version !== 1` | Emit `error(recoverable: false)`, persist error, close WS immediately (`1002`); `[DECIDED R12, N7]` no `state(ENDED)` and no `call_ended` | `bad_sequence` / `bad_frame_size` / `protocol_mismatch` | Protocol/WS integration test sending audio before `session_ready`, `639 B` frame, and `protocol_version: 2` |
| **16. Provider pre-warm failure at `session_start`** | STT / TTS / VAD / LLM pre-warm throws or times out after `session_start` (`IDLE`) | `[DECIDED R1, R12, C3, N7]` Retry pre-warm **once** in `runtime.ts`; if it succeeds, `PREWARM_DONE` emits `session_ready` and enters `LISTENING`; if it still fails, `PREWARM_FAILED` persists session end (`internal_error`), emits `error`, plays **no** audio, sends `state(ENDED)`, `call_ended(internal_error)`, `close_ws(1011)`. UI displays `"Couldn't connect"` | `internal_error` | Integration test failing pre-warm twice; assert retry, `0` audio frames, `call_ended(internal_error)`, UI `"Couldn't connect"` |
| **17. Empty LLM completion (`llm_empty`)** | `LLM_DONE` with `speakableChars = 0` and no tool call | `[PROPOSED]` Abort turn, log `llm_empty`, play fallback clip (fresh `nextTurnId`), return to `LISTENING` after `playback_done` | `llm_empty` | Reducer + mock LLM unit test returning empty stream with `finish_reason="stop"` |
| **18. Mic frames after STT close** | `MIC_FRAME` arrives while STT WS is closed / not `OPEN` | **No reconnect (deliberate)** (`apps/server/src/adapters/stt/deepgram.ts:74,146-148,152,169,175`): `DeepgramSttSession` does not reconnect or buffer `500 ms` of mic frames; `push()`/`finalize()` return early once closed (`deepgram.ts:146,169`) and throw `stt_not_open` if not `OPEN` (`deepgram.ts:152,175`). `stt_gap` is not emitted | *(none when closed; `stt_not_open` if not `OPEN`)* | `deepgram.test.ts` closed-socket test |
| **19. Missing, unknown, or expired `session_id`** | `WS /ws/voice` connects without `session_id`, with an unknown `session_id`, or after `SESSION_CONNECT_TTL_MS` (`60_000 ms` default) expires without connecting | `[DECIDED]` Emit `error(code: "unknown_session", recoverable: false)` and close WS (`1008`) | `unknown_session` | WS integration test with missing, unknown, and TTL-expired `session_id` asserting error code and `1008` |
| **20. Duplicate WS connection to active session** | Second `WS /ws/voice` connects to a `session_id` that already has an active connection | `[DECIDED]` Emit `error(code: "session_in_use", recoverable: false)` to the second connection and close it (`1008`); keep the first connection intact | `session_in_use` | WS integration test connecting two clients to one `session_id` asserting `session_in_use` and `1008` on the second while the first stays functional |
| **21. Malformed JSON or schema-invalid WS message** | Client text WS frame fails `JSON.parse` or `ClientJsonEventSchema.safeParse` | `[DECIDED R12]` Emit `error(code: "bad_message", recoverable: false)` and close WS (`1002`); no `state(ENDED)` and no `call_ended` | `bad_message` | WS integration test sending invalid JSON and schema-invalid JSON asserting `bad_message` and `1002` |
| **22. WebSocket frame exceeds 64 KiB (`payload_too_large`)** | Client WS frame exceeds `maxPayload` (`64 KiB` / `65,536 B`) | `[DECIDED R12]` `ws` closes WS immediately (`1009`) before the `640 B` check runs; no `error` JSON event, no `state(ENDED)`, no `call_ended` | `payload_too_large` | WS integration test sending a `70 KiB` binary frame asserting close `1009` and no `error` JSON event |
| **23. Fatal stage error (`recoverable: false`)** | Unrecoverable `STAGE_ERROR` in any active state (`IDLE`..`SPEAKING`) | `[DECIDED R13, R15, N7]` Abort active turn if reply in flight (`outcome="aborted"`), emit in order: `error(recoverable=false)` → `state(ENDED)` → `call_ended(internal_error)` → `close_ws(1011)` | `internal_error` / stage code | Reducer unit test asserting `error` → `state(ENDED)` → `call_ended(internal_error)` → `close_ws(1011)` and `outcome="aborted"` |
| **24. Cut LLM reply (`llm_cut_reply`)** | The stream ends, and the reply has text but no tool call and no sentence end (`isCutReply`). No text of it went to the TTS | `[PROPOSED G34]` Send the same request again one time (same model, same `reqGen`, same `AbortSignal`, no new timer). If the second reply is also cut, do the steps of row 17 | `llm_cut_reply` (warn log), then `llm_empty` if the second reply is also cut | `cut-reply.test.ts` (detector) and `cut-reply.turn.test.ts` (cut then good, cut 2 times, abort and timeout in the retry, short reply) |

> **Protocol/WS codes:** `protocol_error` is used only as an `end_reason` on `sessions` (`apps/server/src/agent/handler.ts:247`, `apps/server/src/session/reducer.ts:252,391,427`) and is never emitted into `errors`. `ws_error` is **deliberately absent** from emitted errors: `WS_ERROR` remains in `StageErrorCode` (`apps/server/src/adapters/types.ts:49`) because `toStageErrorDetails` (`apps/server/src/runtime/executors/context.ts:229`) builds `` `${defaultStage}_error` `` from `PipelineStage`, but no caller passes `"ws"`, so no code emits it.

> **Open item for Task 5 (`[DECIDED G16h]`):** The reducer does not record an ack timestamp; `metrics/turn-timer.ts` in Task 5 must record the model ack time in the same `ack_audio_ms` field used for the clip ack.

#### Spec §4 Field-Mapping Table (`[PROPOSED]`)

| Spec §4 Field | Spec Location / Type | `DESIGN.md` Name | Notes |
| --- | --- | --- | --- |
| `vad_end_ms` | `metrics` | `turn_metrics.vad_end_ms` | Exact match (§2.2, §5.2, §8.1, §8.2) |
| `stt_final_ms` | `metrics` | `turn_metrics.stt_final_ms` | Exact match (§2.2, §5.2, §8.1, §8.2) |
| `llm_first_token_ms` | `metrics` | `turn_metrics.llm_first_token_ms` | Exact match (§2.2, §5.2, §8.1, §8.2) |
| `tts_first_audio_ms` | `metrics` | `turn_metrics.tts_first_audio_ms` | Exact match (§2.2, §5.2, §8.1, §8.2) |
| `total_ms` | `metrics` | `turn_metrics.total_ms` | Exact match (§2.2, §5.2, §8.1, §8.2) |
| `role` | `turns` (`"user" \| "agent"`) | `turns.role` (`"user" \| "agent"`) | Exact match (§8.1, §8.2) |
| `interrupted` | `turns` (`boolean`) | `turns.interrupted` | SQLite `INTEGER` 0/1 in §8.1; `boolean` in `GetSessionResponse.transcript[]` (§8.2) and `TurnMetricsEventSchema` (§2.2) |
| *(Extension)* | `turns` (`boolean`) | `turns.heard_estimated` | `[DECIDED R10, N3]` True only when `config.msPerChar` was used on `INTERRUPT` |

#### Spec §6 Traceability Table (`[PROPOSED]`)

| Spec §6 Row | §3.3 Rows Implementing It | Planned Test Names |
| --- | --- | --- |
| **1. Mic permission denied** | *(none — task 4, client)* | `CallControls.test.tsx`: `shows permission banner and creates no session when getUserMedia rejects` |
| **2. STT / LLM / TTS timeout or error** | Rows `4, 22, 28, 29, 30, 32, 33, 37, 38, 39, 40` | `reducer.test.ts`: `plays fallback clip on stt_final, llm_first_token, llm_budget, tts_first_audio, tts_stall timeouts and recoverable stage errors; ends with internal_error (1011) on PREWARM_FAILED and fatal STAGE_ERROR` |
| **3. WebSocket drops** | Row `43` (`WS_CLOSE`) | `reducer.test.ts`: `WS_CLOSE transitions all active states to ENDED with outcome="aborted" when reply in flight and zero emits; ENDED is a no-op` |
| **4. Empty or noise-only utterance** | Row `12` (`STT_FINAL` empty/whitespace) | `reducer.test.ts`: `empty or whitespace STT_FINAL emits zero LLM requests, adds nothing to history, and re-arms silence in LISTENING-idle` |
| **5. Tool call fails** | Rows `17, 31` (`TOOL_RESULT`, `TIMEOUT(tool)`) | `reducer.test.ts`: `tool error and TIMEOUT(tool) pass { error } to follow-up LLM; fallback clip plays only if follow-up LLM fails` |
| **6. Max duration or silence timeout** | Rows `26, 34, 35, 36` (`PLAYBACK_DONE`, `TIMEOUT(goodbye_close)`, `TIMEOUT(silence)`, `TIMEOUT(max_call)`) | `reducer.test.ts`: `silence and max_call play goodbye clip first and defer state(ENDED) + call_ended + close(1000) to playback_done or goodbye_close` |

---

## 7. Barge-In History & Spoken-Form Normalization

1. **Spoken-form normalizer (`[DECIDED, G17]`):**
   - Captions (`agent_text`), `commit_agent_turn`, DB `turns.text`, and LLM history preserve the natural display text (e.g., `"Your order 1042 has shipped."`).
   - Before sending text to `TtsSession` (for both reply text and `G16` model-ack text), a pure deterministic spoken-form normalizer in `pipeline/` (never in a vendor adapter) rewrites whole-token known IDs (tool-returned IDs such as `order_id` and `'order' / '#' + digits`; it does not change other numbers such as times, years, or amounts) into space-separated characters (`"1042"` → `"1 0 4 2"`). For an ID of more than `4` characters, insert `", "` after each group of `3` characters from the left (`"451289"` → `"4 5 1, 2 8 9"`). Chosen by listening test in `e277aca` over `"one zero four two"` and `"ten forty-two"`, and confirmed on 2026-11-29 on the India host: `"1 0 4 2"` plays as `"one-oh-four-two"`, whereas raw `"1042"` plays as `"one thousand forty-two"` and garbles the next word.
   - Maintain a per-sentence spoken text and reversible span/offset map (`captionSegment <-> spokenSegment`) so any heard spoken prefix maps back cleanly to display caption text (`G17`).

2. **Heard-text truncation on barge-in (`[DECIDED R10, N2, N3, G16, G17, A10, A16]`):**
   - Computed by a pure function in `apps/server/src/session/heard.ts` called by the reducer on `INTERRUPT`, using `modelAckText`, `ackAudioMs` (`TTS_FLUSHED { segment: "ack" }`), `AGENT_SENTENCE` records (`idx`, `text`), `TTS_FLUSHED { segment: "reply", sentenceIdx: 0, audioMs }`, `replyAudioMsTotal` (`TTS_DONE.totalBytes / 48`, reply-only), `played_ms`, `ackSource`, `config.clips.ack.bytes`, and `config.msPerChar` (default `65`). Returns `{ text, ackText, replyText, replyPlayedMs, heardEstimated }` where `text = (ackText + " " + replyText).trim()`.
   - Client sends `interrupt { turn_id, played_ms, detect_to_stop_ms }` where `played_ms` is the exact sample-counted audio duration rendered by the playback AudioWorklet (`playedSamples / 24`) for that `turn_id` (including any ack audio).
   - **Ack-duration subtraction & model ack segment:** `heard.ts` subtracts the clip duration (`ack_ms = config.clips.ack.bytes / 48`) **only** when `ackSource === "clip"` (`reply_played_ms = Math.max(0, played_ms - ack_ms)`). When `ackSource === "model"` with non-empty `modelAckText`, `heard.ts` does not subtract the clip; it evaluates `modelAckText` as a separate exact segment (using `ackAudioMs` when known, or `spokenAckText.length * config.msPerChar` with `heardEstimated = true` when `ackAudioMs === null`), keeps `modelAckText` in full if all its bytes played or cuts proportionally at a word boundary on the spoken text (mapping back via the span map and excluding any ID whose span contains the cut), and evaluates reply sentences over the remaining `played_ms` (`replyPlayedMs = Math.max(0, played_ms - ackDurationMs)`).
   - **Three timing cases (`[DECIDED N3, G17]`):**
     - **Case a (`sentence1AudioMs !== null` and `TTS_DONE` arrived):** Sentence 1 (`idx === 0`) is exact (`dur[0] = sentence1AudioMs`); Sentences `2..N` (`idx >= 1`) are distributed proportionally by **spoken** character count over `tailMs = Math.max(0, replyAudioMsTotal - sentence1AudioMs)`; `heard_estimated = false`.
     - **Case b (`sentence1AudioMs === null` and `TTS_DONE` arrived, e.g., early `Flush` disabled by the `Flush`-limit `Warning`):** Distribute `replyAudioMsTotal` proportionally by **spoken** character count across **all** sentences `0..N`; `heard_estimated = false`.
     - **Case c (`TTS_DONE` not yet arrived):** Sentence 1 (`idx === 0`) is exact if `sentence1AudioMs !== null` — when `reply_played_ms <= sentence1AudioMs`, only Sentence 1 is needed, so `config.msPerChar` is not used and `heard_estimated = false` (`[DECIDED G5]`). Everything else (`sentences[0]` if `sentence1AudioMs === null`, plus Sentences `2..N` when `reply_played_ms > sentence1AudioMs`) uses `spokenText.length * config.msPerChar`, setting `heard_estimated = true` (`heard_estimated` is `true` only when `config.msPerChar` is actually used `[DECIDED G5]`). (`heard.ts` gets this `G17` spoken-text update in Task 5.)
   - **Heard prefix & word-boundary rule (`[DECIDED G17]`):**
     - Any sentence `i` with `estimatedEndMs[i] <= reply_played_ms` is kept in full.
     - For the partially played sentence `k` (`estimatedStartMs[k] < reply_played_ms < estimatedEndMs[k]`), keep the leading character prefix of the **spoken text** matching `(reply_played_ms - estimatedStartMs[k]) / dur_k_ms`, **cut down to a word boundary on the spoken text**, and map the cut back through the span map to caption text. If the cut lands inside an ID span, move the cut to the start of that ID (so the ID is not heard) and trim to a word boundary before it. Append `...`.
     - Sentences `> k` are discarded.
   - **Persistence:** Store `turns.kind = "reply"`, `turns.text = heardCaptionText` (`commit_agent_turn.text`), `turns.spoken_text = heardSpokenText`, `turns.played_ms = reply_played_ms`, `turns.interrupted = true`, and `turns.heard_estimated = heardEstimated`. Only one assistant text message with `heardCaptionText` enters future LLM conversation history (`ackText` and `replyText` stay on `commit_agent_turn` for heard-text tests and persistence only). For a turn with tool calls, the tool exchange comes before that message (`[DECIDED G25]`, below). Pre-rendered fallback/goodbye clips store `turns.kind = "clip"` with the clip's display text and never emit `turn_metrics`.
   - **Change of 2026-12-24:** `turns.played_ms` holds `played_ms`, the value that the client gave. It does not hold `reply_played_ms`. See [call-record.md](call-record.md), section `Barge-in`.
   - **Change of 2026-12-29 (`[PROPOSED G35]`):** For an interrupted reply, the LLM history gets only the complete sentences of `heardCaptionText`. The stored values do not change. See rule G35 in section 9.
   - **Worked examples (`[DECIDED R10, N3, G17]`):**
     - *Case a (`sentence1AudioMs` known + `TTS_DONE` arrived):* Ack clip `config.clips.ack.bytes = 28_800` (`ack_ms = 600 ms`), `played_ms = 2350 ms` → `reply_played_ms = 1750 ms`. `AGENT_SENTENCE` recorded `idx: 0` `"Your order 1042 has shipped."` (spoken `"Your order 1 0 4 2 has shipped."`, `31` chars), `idx: 1` `"It arrives tomorrow."` (`20` chars), `idx: 2` `"Need anything else?"` (`19` chars). `TTS_FLUSHED` gave `sentence1AudioMs = 1200 ms`; `TTS_DONE.totalBytes = 169_920` (`replyAudioMsTotal = 3540 ms`, so `tailMs = 3540 - 1200 = 2340 ms` across `20 + 19 = 39` spoken chars: `dur[1] = 2340 * 20 / 39 = 1200 ms`, `dur[2] = 1140 ms`). Since `1750 > 1200`, Sentence `0` is kept in full; remaining `550 ms` lands in Sentence `1` (`550 / 1200 = 0.458` → `floor(20 * 0.458) = 9` chars `"It arrive"` → cut down to word boundary `"It"` + `"..."`). Result: `heard = "Your order 1042 has shipped. It..."`, `heard_estimated = false`.
     - *Case b (`sentence1AudioMs === null` + `TTS_DONE` arrived):* No ack (`ack_ms = 0`), `played_ms = 1800 ms`, same 3 sentences (`31 + 20 + 19 = 70` spoken chars), `TTS_DONE.totalBytes = 168_000` (`replyAudioMsTotal = 3500 ms`, `50 ms/char`). Proportional durations across `0..2`: `dur[0] = 3500 * 31 / 70 = 1550 ms`, `dur[1] = 1000 ms`, `dur[2] = 950 ms`. Since `1800 > 1550`, Sentence `0` is kept in full; remaining `250 ms` lands in Sentence `1` (`250 / 1000 = 0.25` → `floor(20 * 0.25) = 5` chars `"It ar"` → word boundary `"It"` + `"..."`). Result: `heard = "Your order 1042 has shipped. It..."`, `heard_estimated = false`.
     - *Case c (`TTS_DONE` not yet arrived):* No ack (`ack_ms = 0`), `played_ms = 500 ms`, `sentence1AudioMs = null`, `sentences[0]` spoken text = `"Your order 1 0 4 2 has shipped."` (`31` chars). Estimated `dur[0] = 31 * 65 = 2015 ms`; fraction `500 / 2015 = 0.248` → `floor(31 * 0.248) = 7` chars `"Your or"` → word boundary `"Your"`, mapped to original `"Your..."`, `heard_estimated = true`. (If `played_ms = 900 ms`, `floor(31 * 900 / 2015) = 13` chars `"Your order 1 "` lands inside the `"1 0 4 2"` ID span, so the cut moves to the start of the ID: `"Your order..."`. If `sentence1AudioMs = 1200 ms` and `played_ms = 1500 ms` with `TTS_DONE` not yet arrived, Sentence `0` uses exact `1200 ms` and Sentence `1` uses `20 * 65 = 1300 ms`: remaining `300 ms` → `floor(20 * 300 / 1300) = 4` chars `"It a"` → `"It..."`, `heard_estimated = true`.)
     - *Ack-only interruption:* `ack_ms = 600 ms`, `played_ms = 420 ms` → `played_ms <= ack_ms` → `heard = ""`, `heard_estimated = false`.

3. **LLM conversation history budget (`[PROPOSED]`):**
   - Cap conversation history by estimated prompt tokens: keep **`≤ 1,500` history tokens**, dropping the oldest whole turns first; the system prompt and tool definitions are **always** kept.

4. **Tool calls and tool results in the LLM history (`[DECIDED G25]` — G25 amends §7.2):**
   - For each committed turn with tool calls, the history keeps one assistant message with `tool_calls` and the tool result messages, before the turn's assistant text message (`heardCaptionText`). The order for one turn is: `user`, `assistant` (`content: null`, `tool_calls`), one `tool` message for each call (`tool_call_id`, result JSON), then `assistant` (`heardCaptionText`). The order and the shape are the same as in the reverted commit `464305e`, except for two items: the `tool_calls` message has `content: null`, and the last message is `heardCaptionText` (the same shape as spike candidate E).
   - The `tool_calls` message uses the real tool call IDs from the LLM. It lists only the calls that have a stored tool result (`ok: true`, a tool error, or `tool_timeout`). An error result stays in the history as its `{ "error": ... }` JSON.
   - A turn that is excluded from the history (for example an aborted turn) adds no tool messages. A turn with tool results and an empty `heardCaptionText` keeps its tool exchange and has no assistant text message.
   - Reason: spike candidate E. Probe T11 ("Can you check it again to be sure?") went from 2/10 to 10/10 tries with `get_order_status(1042)`. Cost: about 48 estimated tokens for each tool turn.
   - The `1,500`-token history cap still applies. The token estimate of a `tool_calls` message adds the length of each tool name and arguments JSON. When the cap trims the history, it removes a whole turn (user message, tool exchange and assistant text). A `tool` message never stays without its `tool_calls` message, because the API rejects such a request.
   - Tests: `turn-store.test.ts` (tool turns, 2 tool calls in one turn, a tool error result, trimming at the cap with no orphan `tool` message) and `session-runtime.test.ts` (turn-2 request is `[system, user, assistant(tool_calls), tool, assistant(heardCaptionText), user]`).

5. **Text guard against the echo of the agent (`[PROPOSED G36]`):**
   - A loudspeaker can give the voice of the agent back to the microphone. The STT then makes a user final of the words of the agent.
   - In the live call of 2026-12-29, the agent said "I don't have that information." and the STT gave "I have no information.". The agent answered it.
   - `isEchoText` in `pipeline/echo-text.ts` is a pure function. It compares the user final with each run of consecutive sentences of the last agent text.
   - The final is an echo when all of these are true:
     - It shares 3 words or more with the agent text, in the same sequence.
     - The shared words are at least `0.75` of the user final.
     - The shared words are at least `0.6` of the agent text. If the final has a number of the agent in digits, this limit is `0.8`.
     - Each number of the final is in the agent text. A number in groups of digits ("451 289") is one number. The words "zero" to "ten" are numbers, because the STT writes "1 moment" for "One moment".
     - The final has no sign of an answer of the caller, and no new words before or after the words of the agent.
   - A final of 1 or 2 words is an echo when it is a full sentence of the agent, for example "Understood.". A word of a yes ("Correct."), a number, or a question of the agent is never such an echo.
   - These are the signs of an answer:
     - The final starts with an answer word ("yes", "no", "okay"), and the agent text does not start with it.
     - The final has a person word ("I", "my", "you") that the agent text does not have.
     - Only one of the two texts has a negation.
     - The final is a question, and the agent text has no question.
   - *Wrong answer word (`[PROPOSED G38]`):* The STT can write a wrong answer word at the start of an echo. In the live call of 2026-12-29, it wrote "No order sheets from the warehouse within 1". The agent said "Your order ships from the warehouse within one working day.".
     - In a call with a known echo, the guard examines such a final again with no answer word. Then the rest must share 6 words or more with the agent text.
     - The echo is known after an echo text in the call, or after a sound with no words stopped a reply (item 6).
     - The rule never applies to an answer word with a comma or a stop after it, for example "No, 1042". A call with no known echo keeps the strict rule.
     - The rule is off if the agent text has a question, a "yes" or a "no". Then the caller can answer with the words of the agent, and a lost answer is worse than an echo.
   - A plain "Bye", "Goodbye" or "Good bye" is an echo only when the agent text is only a goodbye. If that goodbye did not ask for the end of the call, a second goodbye after it is a user turn. Thus "Yes." after "Say yes to confirm." is a user turn.
   - The guard applies only to speech that starts during the agent audio, or a maximum of `1500 ms` after its end.
   - For an interrupted reply, the agent text is `heardCaptionText`. The guard does not know the words of the fallback clip.
   - An echo final starts no turn. The reducer ends the capture, sends an empty `transcript_partial`, and logs `echo_text_discarded`. A close request (G32) stays open.
   - *Echo and caller in one final (`[PROPOSED G38]`):* "Say yes to the Yes." after "Say yes to confirm." gives the user text "Yes.". `callerWords` removes the sentences at the start of the final that are an echo.
     - The words of the caller must start at a new sentence: after ".", "!" or "?", or at a capital letter that the agent text does not have. The log is `echo_text_removed`.
     - If the full final agrees with the agent, only a rest that starts with an answer word ("Say yes to confirm. Yes.") is the caller.
     - A text with a removed echo cannot end the call (G32).
   - *No echo can confirm an action (`[PROPOSED G38]`):* `startTurn` sets `turnMayBeEcho` in 3 cases. Then the guard of [action-tool.md](action-tool.md) refuses the yes, and the agent asks again.
     1. The text guard removed an echo from the text.
     2. The speech started during the agent audio.
     3. The speech started at a time at which the echo of its first word can come (`canBeEchoOfWord`). The rule accepts an echo delay of a maximum of `1000 ms`, and `280 ms` more for the wait in the echo mask (§12). After an echo came to the server in the call, the maximum is `1500 ms` in place of `1000 ms`. The rule subtracts `50 ms` for each character from the start of the word to the end of the text.
     - For "Say yes to confirm.", case 3 is a start of the speech until `530 ms` after the end of the agent audio. In a call with an echo, it is `1030 ms`.
     - The rule also applies in a call with no echo. Thus a caller who says "Yes" during the question, or directly after it, must say it again.
     - The second question is "Say yes if you want to cancel order 451289.". Its echo of "yes" is over before the caller can answer, so a quick answer confirms.
   - Limits:
     - A speaker with a delay of more than `1000 ms` can still give a wrong yes. This needs a call with no earlier echo text, and an echo of only the word "yes". The longest delay in the live calls was `730 ms`.
     - The guard cannot find a short echo that the STT writes with a different word. An example is "Thursdays" for "the next working day". Only the echo mask of the client (§12) can stop it.
     - If the caller says "Understood." directly after the agent said "Understood.", the guard drops it.
     - If the caller speaks before the echo, or if the STT writes no new sentence for the caller, the guard keeps the full final.

6. **Continuation after a false interruption (`[PROPOSED G37]`):**
   - An `INTERRUPT` can come from a sound that is not speech, or from an echo. Then the agent stopped, and no user text comes.
   - At an `INTERRUPT` of a reply in `SPEAKING`, the reducer keeps the rest of the reply in `lastAgentAudio.unfinished`. The rest starts at the first sentence that the caller did not hear in full.
   - The reducer keeps no rest if the LLM text is not complete (`speakableChars === 0`), or if the caller heard each sentence.
   - The rest is said in 2 cases:
     1. The capture ends with an empty final, or the text guard (G36) drops its text. The speech of the capture started before the `INTERRUPT`, or a maximum of `1500 ms` after it.
     2. The server VAD finds no speech in `2000 ms` after the `INTERRUPT`, and no capture is open (`continue_reply`, row 47).
   - A confirmed speech cancels `continue_reply`. If its capture gives no turn, the timer starts again. A new user turn removes the rest, so the agent never says the old reply after it.
   - The reducer starts a new reply turn with a new turn ID (`startReplyContinuation` in `reducer-helpers.ts`). It sends no LLM request and stores no user turn. The log is `reply_continued`.
   - The effect `queue_reply_sentences` gives the sentences to the runtime. Then `stream_llm_tokens` and `flush_chunker` send them to the TTS.
   - A reply continues a maximum of 1 time. If the continuation is interrupted, no rest is kept.
   - If the caller speaks before the audio of the rest starts, row 8 stops the turn and listens to the caller.
   - The LLM history has one assistant message for the two parts. It is the heard text before the rest, and then the text of the continuation.
   - The latency values from `t0` are null for this turn, because it has no user speech.
   - Limits:
     - If the speech of the caller is too short or too quiet for the server VAD, the server cannot know of it. Then the agent says the rest after `2000 ms`.
     - If the STT final has a timeout and no text came, the fallback clip plays, as before. An echo text at the timeout ends the capture as above.
     - A continued reply does not end the call (G32).

---

## 8. Persistence (SQLite + Drizzle) & `GET /sessions/:id`

### 8.1 Drizzle Schema (`apps/server/src/db/schema.ts`)

Covers all fields in `Technical Assignment.pdf` §3 (*"Data saved per session"*) plus Phase 0 latency/barge-in fields. Uses Node's built-in `node:sqlite` (`DatabaseSync`) with `drizzle-orm/node-sqlite` (zero install scripts); SQL migrations live in `apps/server/src/db/migrations/` and run at server startup. Database location comes from `DATABASE_PATH` (default `apps/server/data/amadeus.db`, resolved from repo root; `:memory:` in tests).

```ts
// Drizzle/SQLite tables (sketch)
// sessions:
//   id TEXT PK, started_at INTEGER NOT NULL, ended_at INTEGER,
//   end_reason TEXT, timezone TEXT NOT NULL,
//   config_json TEXT NOT NULL (mode, providers, prompt_version, tool_schema_version, vad/timeouts)
//
// turns:
//   id INTEGER PK AUTOINCREMENT,
//   session_id TEXT NOT NULL FK -> sessions.id,
//   turn_id INTEGER NOT NULL,
//   role TEXT NOT NULL ("user" | "agent"),
//   kind TEXT NOT NULL ("reply" | "clip"),
//   text TEXT NOT NULL,
//   spoken_text TEXT,
//   played_ms REAL,
//   interrupted INTEGER NOT NULL DEFAULT 0 (boolean),
//   heard_estimated INTEGER NOT NULL DEFAULT 0 (boolean), -- [DECIDED R10]
//   created_at INTEGER NOT NULL
//
// tool_calls:
//   id INTEGER PK AUTOINCREMENT,
//   session_id TEXT NOT NULL FK -> sessions.id,
//   turn_id INTEGER NOT NULL,
//   name TEXT NOT NULL,
//   args_json TEXT NOT NULL,
//   result_json TEXT,
//   ok INTEGER NOT NULL (boolean),
//   duration_ms REAL NOT NULL,
//   created_at INTEGER NOT NULL
//
// turn_metrics:
//   id INTEGER PK AUTOINCREMENT,
//   session_id TEXT NOT NULL FK -> sessions.id,
//   turn_id INTEGER NOT NULL,
//   t0_seq INTEGER, -- nullable when turn fails before VAD_END
//   vad_end_ms REAL,
//   stt_final_ms REAL,
//   llm_first_token_ms REAL,
//   first_sentence_ms REAL,
//   tool_ms REAL,
//   ack_audio_ms REAL,
//   tts_first_audio_ms REAL,
//   total_ms REAL,
//   total_client_ms REAL,
//   client_latency_source TEXT,
//   detect_to_stop_ms REAL,
//   llm_provider TEXT, -- [DECIDED D2] model of first LLM phase (first token or tool call); unchanged on follow-up
//   outcome TEXT NOT NULL -- "ok" | "interrupted" | "fallback" | "failed" | "aborted" ([DECIDED R15])
//
// errors:
//   id INTEGER PK AUTOINCREMENT,
//   session_id TEXT NOT NULL FK -> sessions.id,
//   turn_id INTEGER,
//   stage TEXT NOT NULL,
//   code TEXT NOT NULL,
//   message TEXT NOT NULL,
//   recoverable INTEGER NOT NULL,
//   at INTEGER NOT NULL
```

- **Timestamp clock rule (`[DECIDED]`):** Use **wall-clock epoch ms** (`Date.now()`) for `started_at`, `ended_at`, `created_at` (and `errors.at`), and **monotonic ms** (`performance.now()`) **only** for latency/duration deltas (`vad_end_ms`, `stt_final_ms`, ..., `duration_ms`).
- **`sessions` row & `config_json` (`[DECIDED, G19]`):** Insert the `sessions` row at `session_start` (when `timezone` is known), not at `POST /sessions`, with `started_at` set to wall-clock ms (`Date.now()`). Sessions that never send `session_start` are not persisted. `config_json` stores `mode`, `providers` (including the effective LLM chain after the Gemini filter and the TTS provider with its voice), `prompt_version` (`"voice-v3.1"`), `tool_schema_version` (`"tools-v4"`), VAD settings, and timeouts.
- **Write & flush rule (`[PROPOSED]`):** Enqueue DB writes per event off the audio frame path via a per-session write queue and **flush per turn** (on `PLAYBACK_DONE`, `INTERRUPT`, or once at turn failure with `outcome = "fallback" | "failed"` and `null`s for unreached stages) as well as on `call_ended` / `WS_CLOSE` (and any `silentEnd`), so `GET /sessions/:id` returns up-to-date turns, tool calls, metrics, and errors during a live call. At call end, write `ended_at` and `end_reason`, and flush every open turn as `outcome = "aborted"`. Measure each turn flush duration and log it at `debug` level; a database error logs an `error` entry and does not end the call. Clip turns (`kind = "clip"`) write their `turns` display text row and produce **no** `turn_metrics` row or event. A turn flushed `"aborted"` whose text was carried forward keeps its DB row as is (no new column) and is never appended to the in-memory LLM history (`[DECIDED G4]`).
- **THINKING continuation update (`[PROPOSED]`):** When a `THINKING` interruption merges additional speech under the same `turn_id`, update the existing user row in `turns` (`text`, `created_at`) rather than inserting a duplicate user turn row.
- **Recovered LLM errors (`[DECIDED D1]` — D1 amends §8 and row 37):** When a recoverable LLM stage error triggers `retry` or `failover`, persist a row in `errors` with `recoverable = true` (`1`) using the existing columns, and include the action (`"retry"` or `"failover"`) and the model name in `errors.message`.
- **Timeouts, `TTS_DROP`, and `tool_error` persistence (`[DECIDED G22]` — G22 amends §8.1 and §3.3 rows 17, 28, 29, 30, 32, 33, 40):** In addition to `STAGE_ERROR` and `STT_DROP`, emit `persist_error` (`recoverable = true`) on `TIMEOUT(stt_final)` (`stt_timeout` when `stt_timeout` is logged), `TIMEOUT(llm_first_token)` (`llm_timeout`, with `[failover model=<model>] llm_first_token` or `[fallback model=<model>] llm_first_token`), `TIMEOUT(llm_budget)` (`llm_timeout`, with `[fallback model=<model>] llm_budget`), `TIMEOUT(tts_first_audio)` (`tts_timeout`), `TIMEOUT(tts_stall)` (`tts_stall`), `TTS_DROP` (`event.code`), and failed `TOOL_RESULT` (`tool_error`).

### 8.2 `GET /sessions/:id` Response Shape (`[PROPOSED]`)

Reads from SQLite and works both during an active live call and after call end (including ended sessions). Returns `400` for malformed session IDs (invalid UUID) and `404` for unknown or unstarted session IDs. Strict superset of spec §4 (`-> { transcript, metrics }`):

```ts
export interface GetSessionResponse {
  session: {
    id: string;
    started_at: number;
    ended_at: number | null;
    end_reason: string | null;
    timezone: string;
    config: Record<string, unknown>;
  };
  transcript: Array<{
    turn_id: number;
    role: "user" | "agent";
    kind: "reply" | "clip";
    text: string;
    spoken_text: string | null;
    played_ms: number | null;
    interrupted: boolean;
    heard_estimated: boolean; // [DECIDED R10]
    tool_calls: Array<{
      name: string;
      args: unknown;
      result: unknown;
      ok: boolean;
      duration_ms: number;
    }>;
    created_at: number;
  }>;
  metrics: Array<{
    turn_id: number;
    t0_seq: number | null;
    vad_end_ms: number | null;
    stt_final_ms: number | null;
    llm_first_token_ms: number | null;
    first_sentence_ms: number | null;
    tool_ms: number | null;
    ack_audio_ms: number | null;
    tts_first_audio_ms: number | null;
    total_ms: number | null;
    total_client_ms: number | null;
    client_latency_source: "outputLatency" | "baseLatency" | "none" | null;
    detect_to_stop_ms: number | null;
    llm_provider: string | null;
    outcome: "ok" | "interrupted" | "fallback" | "failed" | "aborted"; // [DECIDED R15]
  }>;
  errors: Array<{
    turn_id: number | null;
    stage: string;
    code: string;
    message: string;
    recoverable: boolean;
    at: number;
  }>;
}
```

---

## 9. Provider Connection Lifecycle (`[DECIDED]`)

On `session_start`, `src/runtime/` pre-warms all providers in parallel while staying in `IDLE` (retrying once on failure before `PREWARM_FAILED` emits `error` + `call_ended(internal_error)` with zero audio played); on completion, `PREWARM_DONE` transitions `IDLE → LISTENING` and emits `session_ready`. The runtime also sends a client WS `ping` every `5 s` (maintaining the median of the last `5` RTTs as `wsRttMs` for provisional echo carry-over).

1. **STT (`wss://api.in.deepgram.com/v1/listen`):**
   - Query: `model=nova-3&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&smart_format=true&numerals=true&endpointing=false`.
   - Keepalive: send Deepgram JSON `{"type":"KeepAlive"}` every `~5 s` between speech turns to prevent 10 s idle timeout; send `{"type":"Finalize"}` on `VAD_END`; send `{"type":"CloseStream"}` on session end. On an unexpected socket close, emit `STT_DROP` and let the runtime decide the next step.
2. **TTS (`wss://api.in.deepgram.com/v1/speak`):**
   - Query: `model=aura-2-phoebe-en&encoding=linear16&sample_rate=24000`.
   - **One pre-warmed socket per call:** kept alive between turns with **WebSocket protocol `ping` frames every ~20 s** (verified `300.00 s` idle survival). **NEVER send `{"type":"KeepAlive"}` on `/v1/speak`** — Deepgram closes `/v1/speak` immediately with `1008 DATA-0000`.
   - **Flush policy:** Flush **Sentence 1 immediately** (for `~107 ms` `tts_first_audio`) + **one final `Flush`** at end of LLM turn (intermediate sentences `2..N` stream via `Speak` without extra `Flush`es). If a `Flush`-limit `Warning` occurs, the Deepgram TTS adapter internally disables early sentence-1 `Flush` for `60 s` and emits a log-only event (§6.2 Row 13).
   - **Barge-in:** Send `{"type":"Clear"}`, discard incoming audio until `Cleared` (`~42.5 ms`), keep socket open (`100%` survival in Phase 0).
   - **Spoken-form normalization (`[DECIDED G17]`):** Before `Speak` (for reply text and `G16` model-ack text), `pipeline/` converts known IDs to spoken form per [§7.1](#7-barge-in-history--spoken-form-normalization) (never inside the TTS adapter).
3. **LLM (`api.groq.com` + Gemini failover):**
   - Shared `undici` `Agent({ allowH2: true })` (HTTP/2 multiplexing; do **not** cap `connections: 1` in production) pre-warmed at server/session start so `AbortSignal` (`RST_STREAM`) incurs zero TCP+TLS reconnect penalty.
   - **`[DECIDED G19, G20, G23]`** Prompt `voice-v3.3` (`prompt_version = "voice-v3.3"`). `voice-v3.1` added the `Personality:` paragraph after `Speaking style:`. `voice-v3.3` (`[DECIDED G23]`) changes only the `Orders:` paragraph from `voice-v3.1`. The source of truth for the text is `SYSTEM_PROMPT_V3_3T` in `spikes/groq-llm/config.ts`. The `Orders:` paragraph is: "Orders: When the user asks about an order for the first time, or asks you to check it again or for an update, call get_order_status. If an earlier reply in this call already gave the answer, you may answer from it. Do not say that you need to check, will check, or are checking an order. Either call get_order_status, answer, or ask which order the user means." Tools `tools-v4` (`tool_schema_version = "tools-v4"`, `get_order_status { order_id }` only; `get_current_time` removed).
   - **`[DECIDED G19]`** History is capped at `≤ 1,500` estimated prompt tokens (oldest whole turns dropped first; system prompt and tools stay). **`[DECIDED G25]`** The LLM history keeps the tool exchange of each committed tool turn before its `heardCaptionText` message (§7.4).
   - **`[DECIDED G19]`** At each LLM request (and follow-up requests), end the system prompt with one line from the `session_start` timezone and server clock: `Current local time: <Weekday>, <d Month yyyy>, <h:mm AM/PM> (<IANA timezone>).`
   - **`[PROPOSED G31 amends G19, G23]`** Prompt `voice-v4` is a new version next to `voice-v3.3`. It has a shorter system prompt and the shorter tool descriptions of `tools-v5`, with the same argument schemas. It permits a short reaction only for good news, a done action or an apology, never before a question, a refusal or "I do not know". With the context placement `before_user`, the time line and the order IDs line go in a system message after the history. The start of each request then stays the same during a call, for a prompt cache. The history cap of `voice-v4` is 600 estimated tokens, and `voice-v3.3` keeps 1500. The source of truth is `resolvePromptProfile` in `apps/server/src/agent/prompt-profile.ts`. With no version, each function gives the `voice-v3.3` result.
   - **`[DECIDED G20]`** A pure function `detectOrderIntent(userText)` returns `true` when `userText` has an order word (`order`, `package`, `parcel`, `delivery`, `shipment`) and a check word (`check`, `status`, `where`, `track`, `update`, `again`, `arrive`, `when`, `eta`). It uses word boundaries and case-insensitive match. It also returns `true` when `userText` has `"order"` followed by digits. Rule G33 adds a text that is only an order number.
   - **`[DECIDED G21 amends G20]`** Set `tool_choice: "required"` only on the first LLM request of a turn when `detectOrderIntent(userText)` is `true` and an order ID is resolvable. An order ID is resolvable when `userText` contains an order ID (`extractOrderIdsFromUserText`), or when `knownOrderIds` has `1` entry. In all other cases (including follow-up requests after a tool result), set `tool_choice: "auto"`.
   - **`[PROPOSED G33 amends G20, G21]`** (bare order number): A user text that is only an order number is an order intent, also with no word `order`. Examples are `451289.` and `Yes, it's 451 289.`. `extractOrderIdsFromUserText` returns its ID. Thus rule G21 gives `tool_choice: "required"`, and the hint line of the same request has the ID.
     - The text can have lead words before the number, in any sequence. The list is closed (`BARE_NUMBER_LEAD_WORDS`): `yes`, `yeah`, `yep`, `no`, `ok`, `okay`, `it`, `it's`, `its`, `that`, `that's`, `is`, `the`, `my`, `order` and `number`.
     - One `#` can come before the number. Rule G27 joins digit groups. If G27 does not join all groups, for example `4512 89.`, there is no ID. A part of a number is a wrong ID. Only `.`, `,`, `!`, `?` and white space can come after the number.
     - The ID must have a minimum of 4 digits. Thus a quantity or an age, for example `Yes, 35.`, does not match.
     - A number with other words, for example `I was born in 1985.`, does not match.
     - `Sorry, I meant 1042.` and `Oh, sorry. It's 1089.` also do not match. Two eval recordings hold these texts, and a match changes their requests.
     - The value `"required"` names no tool. Thus the LLM can call `cancel_order` when the number answers the question which order to cancel. The confirmation guard does not change.
     - Known limit: a year or a phone number with no separator, for example `1985.`, also matches when it is the full text. A time with a space, for example `12 30.`, also matches. The rule permits such groups, because a caller can say "ten forty-two" for order 1042.
   - **`[PROPOSED G34]`** (cut reply): A reply is cut when it has text, but no tool call and no sentence end. An example is `That's not an order number from`. The pure function `isCutReply` in `pipeline/cut-reply.ts` examines the text at the end of the stream. Thus a normal reply gets no more delay.
     - If no text of the cut reply went to the TTS, `runStartLlm` sends the same request again one time. The runtime does not use the text of the cut reply.
     - The second request has the same model, the same `reqGen` and the same `AbortSignal`. The timers `llm_first_token` and `llm_budget` do not start again. Thus an abort or a timeout also stops the second request.
     - If the second reply is also cut, `LLM_DONE` has `speakableChars = 0`, and row 22 plays the fallback clip. There is no third request.
     - The limit of one retry is for each request. A follow-up request after a tool result and a failover request each have their own retry.
     - If text of the reply is already at the TTS, there is no retry. The agent then says the cut text, as before this rule.
     - An ellipsis is not a sentence end. A complete short reply with no punctuation, for example `Sure`, is not cut. These replies are in the closed list `COMPLETE_SHORT_REPLIES`.
     - Known limit: a complete reply with no punctuation that is not in the list, for example `Have a great day`, also starts the retry. On 2026-12-28, the detector marked 0 of 77 text replies in the eval recordings.
     - The warn log `llm_cut_reply` has the action (`retry` or `fallback`), the finish reason, the completion tokens and the last 80 characters of the cut text. The log `llm_request_summary` now also has `finish_reason` and `completion_tokens`.
     - The cause of the cut replies in the live call of 2026-12-28 is not known. The two new log fields will show the finish reason of a subsequent cut reply.
     - **Change of 2026-12-29:** The cause is known. See rule G35.
     - **Change of 2026-12-29 (log field):** `llm_cut_reply` has one more field, `afterInterruptedReply`. It is `true` if the caller interrupted a reply of this call before the request. If not, it is `false`.
     - The field is for the full call. It stays `true` when the token cap removes the interrupted turn from the LLM history. An interrupted reply of which the caller heard no word also counts.
     - The field adds no text of the caller to the log. With it, the logs of live calls can show if G35 stops the cut replies after an interruption.
   - **`[PROPOSED G35 amends §7.2]`** (interrupted reply in the LLM history): For an interrupted reply, the LLM history keeps only the complete sentences of `heardCaptionText`. It does not keep the cut words and the `...` at the end.
     - Example: `Your order 1042 has shipped. It...` gives the assistant message `Your order 1042 has shipped.`. The text `It should arrive...` gives no assistant text message.
     - The pure function `completeHeardSentences` in `pipeline/heard-history.ts` makes this text. It uses the sentence boundaries of `SentenceSplitter`.
     - A heard text with no `...` at its end stays in the history. A reply that was not interrupted does not change.
     - Exception: the last reply of the history keeps its full heard text if it is a confirmation question. The test is `replyAsksToCancel` of the spoken-confirmation guard: a word that starts with `cancel`, and the word `yes`.
     - Reason for the exception: the prompt lets the model call `cancel_order` only after its last reply asked the question. The guard reads the same message. Thus this message is the same as before this rule.
     - After the next turn, that reply is not the last reply. Then it gives only its complete sentences.
     - The result of the guard does not change. If the heard text is not a confirmation question, the guard refuses with `no_question`, as before this rule.
     - The tool exchange of the turn stays in the history (G25). The token cap of the history counts the text that the LLM gets.
     - Only the LLM request of a turn changes. `turns.text`, the captions of the client and the transcript of the call summary keep the heard text with `...`.
     - Reason: an assistant message that stops in a sentence caused cut replies of the model (G34). In the live call of 2026-12-28 (session `43e31948`), the request of turn 7 had 3 such messages. The 2 replies of that turn were cut, and the caller heard the agent error clip.
     - Measurement of 2026-12-29: the request of turn 7 went to `qwen/qwen3.8-27b` again, with 3 forms of the history (n = 10 requests for each form). With the heard text and `...`, 6 of 10 replies were cut. With only the complete sentences, as in this rule, 0 of 10 replies were cut (n = 10 requests). Data: [data/interrupted-history-replay.json](data/interrupted-history-replay.json).
     - The third form had a system note with the heard words in place of the cut text. It also gave 0 cut replies of 10 (n = 10 requests). This rule does not use it. The note is a system message in the middle of the history, and the caller can influence its words.
     - In the stored calls, a cut reply occurred in 5 of 15 turns that had 2 or more interrupted replies before them. It occurred in 0 of 43 other turns (n = 58 turns). The same data file has these counts.
     - Known limit: the model does not see the cut words of an interrupted reply. It sees the question of the caller with no answer, or with a part of the answer.
     - Known limit: with the exception, one request can have one assistant message that stops in a sentence. In the stored calls, 0 of 17 turns with one such message had a cut reply (n = 17 turns).
     - Known limit: the measurement used one request of one call and one model. The other models of the chain were not measured.
     - Known limit: an interrupted reply with no complete heard sentence gives no assistant message. Then a request has 2 user messages in sequence, or a tool message before a user message. Before this rule, only a heard text with no word gave this form. The measured request had 2 user messages in sequence 2 times. The Gemini, Cloudflare and local endpoints were not measured with this form.
     - Known limit: if the model itself ends an interrupted reply with `...`, for example `Well...`, the history does not keep that last sentence.
     - Tests: `pipeline/heard-history.test.ts`, `runtime/turn-store.test.ts` and `runtime/interrupted-history.turn.test.ts`.
   - **`[PROPOSED G28 amends G21]`** (closing turn): A pure function `detectClosingTurn(userText)` in `pipeline/closing-turn.ts` returns `true` when `userText` has a goodbye phrase and no question mark. The goodbye phrases are `bye`, `bye now`, `goodbye`, `good bye`, `see you`, `take care`, `that's all`, `that is all`, `that will be all` and `have a <good|nice|great> <day|one|evening|night|weekend>`. It uses word boundaries and case-insensitive match, and a curly apostrophe counts as a straight apostrophe. On a closing turn, the first LLM request of the turn uses `tool_choice: "auto"`, also when rule G21 gives `"required"`.
   - **`[PROPOSED G30 amends G28]`** (goodbye-only turn): `isGoodbyeOnly(userText)` in `pipeline/closing-turn.ts` is a pure function. It returns `true` only when the normalized text is an entry of `GOODBYE_ONLY_PHRASES` and has no question mark. The list is closed and has 18 phrases, for example `bye`, `bye bye`, `goodbye` and `thanks bye`. The normalization makes the text lower case, changes punctuation to spaces, and collapses the white space. In the reducer, `startTurn` calls `startGoodbyeReply` first for such a text. The agent plays the pre-rendered goodbye clip (`goodbye.pcm`, text "Goodbye."), and no LLM request is sent. Rule G32 changes the end of the turn: the call ends one grace (1.5 s) after the clip, if no new user turn starts. A text with more words, for example a question or an order ID, starts an LLM request as before, and rule G28 applies.
   - **`[PROPOSED G32 amends G28, G30]`** (end after a goodbye): G32 ends a call only with clear proof of the end. If the proof is not clear, the reducer does not set `closeRequested`.
     - A wrong hang-up cannot be undone. A call that stays open ends later by the `silence` timeout or by the user.
     - Whitelist (round 8): the call ends after a goodbye only when all of these conditions are true. Each other case keeps the call open.
       1. The user text of the turn comes from a real STT final in row 13. A timeout or an error path, for example row 28, does not count.
       2. The capture of the turn has the origin `listening`, and no aborted turn carried text into it. A playback capture, a held final (row 27) and an abort-and-merge text do not count.
       3. `endsWithGoodbye(text)` is `true`. For the goodbye-only clip, `isGoodbyeOnly(text)` is `true`.
       4. At `PLAYBACK_DONE` of the turn, no capture is there. Thus the turn has no open capture, no held final, no late final, no `captureFinalText` and no open STT turn.
     - `startTurn` and `startGoodbyeReply` take the option `closeEligible`, and its default is `false`. Only row 13 sets it, so a new caller cannot end the call.
     - After the goodbyes of the user and the agent, the server ends the call after a grace. Vipin approved this rule on 2026-12-27.
     - In a live call test (n = 2 calls), the call stayed open after the goodbye of the agent.
     - Seven reviews of PR #107 changed this rule. The first 4 reviews gave the findings F1 to F5, G1 to G4, R1 and R2, and A and B.
     - The fifth review (round 6) gave the findings F1 to F3 and C1. The sixth review (round 7) gave the findings P1 and P2.
     - The seventh review (round 8) found 3 more paths. Round 8 replaced the list of paths with the whitelist above.
     - End condition: `endsWithGoodbye(userText)` in `pipeline/closing-turn.ts` is a pure function. It returns `false` when the text has a question mark.
     - Closing text is a goodbye phrase of G28, a lead word or a courtesy tail, in any sequence.
     - Else each clause must be only closing text, and the text must have a minimum of one goodbye phrase.
     - A clause starts at the start of the text, or after `.`, `,`, `!`, `;`, `:` or a dash. A clause with other words gives `false`, for example a request.
     - The lead words are `okay`, `ok`, `alright`, `all right`, `yeah`, `yes`, `so`, `well`, `great`, `perfect`, `cool`, `thanks` and `thank you`.
     - The courtesy tails are `thank you so much`, `thanks so much`, `thank you`, `thanks`, `then`, `for now` and `later`. A clause can have more than one tail.
     - Thus a word such as `not`, `don't`, `say`, `said`, `to`, `before`, `after`, `ready` or `want` gives `false`.
     - Before this rule, the text changes a curly apostrophe to a straight apostrophe and becomes lower case. A hyphen in a word, for example "bye-bye", is not a clause break.
     - Examples that give `true`: "Okay. Bye bye. Bye.", "Okay, bye bye, bye", "Thanks, that's all.", "That's all, thanks", "Thanks, bye", "Bye now" and "See you later".
     - Examples that give `false`: "Tell me about your return policy. That's all.", "Where is order 1042? Thanks, bye.", "Cancel order 1042. Bye." and "Okay, thanks.".
     - Also `false`: "please take care of my refund", "I see you shipped it", "Wait, I'm not ready to say goodbye" and "I don't want to say bye".
     - Each entry of `GOODBYE_ONLY_PHRASES` (G30) gives `true`. A test examines each entry, so that the 2 lists agree (C1).
     - `detectClosingTurn` (G28) does not change. It still controls `tool_choice`, and it finds a goodbye phrase at any position in the text.
     - Thus `detectClosingTurn` gives `true` for "Cancel order 1042. Bye.", but `endsWithGoodbye` gives `false`.
     - Goodbye-only turn (G30): `startGoodbyeReply` starts a normal clip turn with `closeAfterPlayback = closeEligible`. It sets no `goodbyeTurnId` and no `goodbye_close` timer, so the server accepts an `INTERRUPT` of the clip.
     - Only a client that sends `INTERRUPT` for a clip can interrupt the goodbye clip. The web client does not send it: it arms barge-in only for audio of the kind `ack` or `reply` (`[DECIDED I1, I5, I6, I7]`). The goodbye clip has the kind `clip`.
     - Reply turn: `startTurn` sets `closeAfterPlayback` to `closeEligible && endsWithGoodbye(userText)`. Each `LLM_TOOL_CALL` of the turn sets it to `false`, also a tool call after the reply text.
     - At `PLAYBACK_DONE` (row 26), the reducer does the normal steps: the turn commit, `turn_metrics`, the echo rules and `→ LISTENING`. A reply with a question mark keeps the call open.
     - Then, if `closeAfterPlayback` is `true` and no capture is there (condition 4), the reducer sets `closeRequested` and logs `close_requested`.
     - The row 26 echo rules come first. A capture with speech in the playback becomes an echo suspect, and a held final with no speech is discarded.
     - Held final (R2): at `PLAYBACK_DONE`, a held final has no proof of user speech. `VOICED_AFTER_REF` is ignored in `SPEAKING`, and an `INTERRUPT` ends the turn first.
     - Thus a held final starts no turn at `PLAYBACK_DONE`. For example, a speakerphone echo of the reply, "You are welcome.", gets no answer.
     - Capture at `PLAYBACK_DONE` (F3, P1, round 8): any capture or capture result is no clear proof of the end.
     - Then the reducer does not set `closeRequested`, and it logs `close_kept_open`. The call stays open, and the `silence` timeout applies.
     - Examples are an echo tail and a question as a held final. Other examples are a final that has not come after `VAD_END`, and a held "Bye." with more speech after it.
     - Row 26 handles the capture as before, so a late final is stale and gets no answer.
     - An `INTERRUPT` of the goodbye reply or clip keeps a held final through row 27, as before. For example, "Wait, where is my order" then starts a turn. The web client sends an `INTERRUPT` for the reply, but not for the clip.
     - That turn cannot end the call (condition 2), also when the held final is an echo such as "Have a great day".
     - Row 9 (`VOICED_AFTER_REF`) is the same as before G32 (P2). It proves speech after the echo reference, but not that the held final came from the user.
     - Thus row 9 never keeps a held final, and echo text of the reply cannot join the next user turn. The next final starts the turn with its own text.
     - The derived close-grace rule (`applyCloseGrace` in `reduce()`) runs after each transition. A new active turn or the end of the call clears `closeRequested`.
     - A fallback clip asks the user to repeat. Thus `enterFallbackClip` sets `closeAfterPlayback` to `false`, and the active clip turn clears `closeRequested`.
     - This applies also to slow STT in the grace (row 28, F1), and to a recoverable STT error (rows 10, 37 and 39).
     - Only rows 10 and 27 schedule `stt_final`, and only for a confirmed capture that is not an echo suspect. Thus slow STT is no proof of noise.
     - After the fallback clip, the normal `silence` timeout applies.
     - While `closeRequested` is `true`, the state is `LISTENING`, and there is no capture, `close_grace(config.closeGraceMs)` runs. The rule logs `close_grace_started`.
     - A capture, for example from `VAD_SPEECH_CONFIRM`, cancels `close_grace` and logs `close_grace_cancelled`.
     - `closeRequested` stays `true` until a new turn starts. Thus a capture that gives no turn (noise with an empty final) starts `close_grace` again, with a new gen.
     - `closeGraceMs` is 1500 ms. A capture opens only at `VAD_SPEECH_CONFIRM`, 256 ms (`onsetConfirmMs`) after the onset, plus the network delay.
     - Thus speech that starts about 1 s after the goodbye still cancels the close. `goodbyeCloseGraceMs` stays the drain margin of the goodbye clip of `silence` and `max_call`.
     - The VAD contract (`VadSegmentEvent` in `adapters/types.ts`) has no event for an onset before its confirmation. Thus the reducer cannot defer the close for such an onset.
     - `TIMEOUT(close_grace)` (row 46) logs `closing_turn_end` and ends the call through the `END_CALL` path (row 42). Thus it cancels the capture timers and flushes an open capture turn with user text as `"aborted"`.
     - An `INTERRUPT` of the goodbye clip or of the reply removes the turn before its `PLAYBACK_DONE`. Thus no close starts. For the clip, this needs a client that sends `INTERRUPT` for a clip.
     - The grace keeps the socket open, so the `client_turn_metrics` message of the last turn arrives and the server saves it.
     - The end reason is `user_end_call`. `EndReasonSchema` in `packages/protocol` does not change.
     - Known limits: on a speakerphone, user speech in the playback with no `INTERRUPT` is an echo suspect. If it stops before the echo reference, the reducer discards it.
     - A question that the user says only in the playback, with no `INTERRUPT`, gets no answer. Row 26 discards it, or row 9 does not keep it.
     - In that case, the call stays open until the user speaks again or the `silence` timeout (120 s) ends it.
     - In the web client, this limit applies to each goodbye clip, because the client sends no `INTERRUPT` for it. A question that starts and ends in the clip keeps the call open, but it gets no answer. Test F3 of `apps/server/src/runtime/goodbye-grace.test.ts` proves this.
     - An echo tail of the goodbye of the agent at `PLAYBACK_DONE` also keeps the call open. Then the `silence` timeout or the user ends the call.
     - A goodbye with a request in the same text, for example "Cancel order 1042. Bye.", does not end the call. The `silence` timeout or the user ends it.
     - Slow STT on room noise in the grace plays the fallback clip, and the call stays open.
     - A goodbye in the playback of the reply, with no `INTERRUPT`, does not end the call. This is true also for a held goodbye.
     - A goodbye after a pause, which abort-and-merge joins to the text before it, does not end the call.
     - A goodbye that row 28 takes from an interim text does not end the call, also when the user said only "Bye".
     - In each of these cases, the `silence` timeout or the user ends the call.
   - **`[DECIDED G20]`** When the runtime knows at least one ID, append `Order numbers mentioned in this call: <ids>.` after the time line. The IDs come from user finals with an order ID (rules G20 and G33) and from tool results. Omit this line when the runtime knows no ID.
   - **`[PROPOSED G27]`** (order ID in digit groups): `extractOrderIdsFromUserText` joins the digits after `"order"` into one ID when they are in 2 or more groups. Each group has a maximum of 3 digits, and one space or one hyphen is between 2 groups. Example: `order 451 289` gives `451289`. In all other cases, the ID is the first group of digits. The hint line of rule G20 uses the joined ID. If `get_order_status` finds no order for the ID that it got, it does a second lookup with `normalizeOrderId(order_id)`. This function removes the white space, one `#` at the start, and each hyphen or dash (U+002D and U+2010 to U+2015). A not-found result gives the normalized ID, or the received ID when the normalized ID is empty.
4. **Pre-rendered local audio clips (`apps/server/src/assets/clips/`):**
   - `24 kHz` mono `PCM16LE` clips loaded into memory at server boot (`fallback.pcm`, `goodbye.pcm`, `one-moment.pcm`) so error fallbacks, goodbyes, and tool acknowledgments require zero network/TTS calls.
5. **Adapter selection (`[DECIDED I9]`):**
   - `VOICE_ADAPTERS` (`"fake" | "real"`, default `"fake"`) selects fake or real adapters.
   - `VAD_PROVIDER` (`"fake" | "silero"`), `STT_PROVIDER` (`"fake" | "deepgram" | "groq-whisper"`), `LLM_PROVIDER` (`"fake" | "groq"`), and `TTS_PROVIDER` (`"fake" | "deepgram"`) override `VOICE_ADAPTERS` for their stage. When `STT_PROVIDER` is `"groq-whisper"`, `adapters/factory.ts` requires `GROQ_API_KEY` and sets `sessionConfig.sttFinalMs` to `2500`.
   - Only `adapters/factory.ts` reads `VOICE_ADAPTERS` and `*_PROVIDER` values.
   - In agent mode, a real stage with an empty API key stops the server at startup, names the missing env var, and never prints its value.
   - `adapters/factory.ts` filters out unimplemented entries (such as `gemini` in 5b) from `SessionConfig.llmModels` in one place and logs the skipped entries once at startup.

---

## 10. Risks & Open Items

1. **Deepgram `20 Flushes / 60 s` scope unknown:** Deepgram docs state `20 Flushes / 60 s` without specifying whether the quota is per WebSocket connection or per API key/project. At 2 Flushes/turn, one socket supports 10 turns/min (`20` turns/min if degraded to 1 Flush/turn). **Action:** Run a lightweight scope probe before Phase 1 streaming TTS; adapter guard in §6.2 Row 13 handles `Warning` safely either way.
2. **Primary LLM (`qwen/qwen3.8-27b`, `reasoning_effort: "low"`, `reasoning_format: "parsed"`):** Phase 0 measured `30/30` single-turn accuracy under `voice-v2` + `tools-v3` (`182–193 ms` median first content; `57 ms` median queue time). Multi-turn `task3e` failed on `get_current_time` (`0/10` H1, `5/10` H2). **`[DECIDED G19]`** `get_current_time` was removed in `voice-v3` + `tools-v4` in favor of local time injection in the system prompt (§9.3). `models/gemini-3.5-flash-lite` is the fourth failover entry and is not tested on `tools-v3` or `tools-v4`.
3. **Spoken-form coverage beyond order IDs:** `"1042"` → `"1 0 4 2"` is `[DECIDED]` for numeric/order IDs (`e277aca`); additional formats (e.g. alphanumeric tracking codes, dates, prices) will be verified during M3/M4 listening checks.
4. **Server VAD worker thread at concurrency:** Silero v6.3 ONNX inference takes `p50 0.29 ms` / `p95 0.50 ms` per `32 ms` window on the Node event loop; move ONNX inference to a worker thread pool around `~100` concurrent sessions.
5. **Groq free-tier TPM & RPM limits:** Groq free tier allows **`8,000` tokens/min** and **`30` requests/min** per model, and tool turns cost **2 requests** (`req1` tool call + `req2` follow-up). History capping (`≤ 1,500` tokens) plus multi-model failover (`qwen3.8-27b → 120b → 20b → gemini`) mitigates bursts, but rapid multi-turn calls can hit `429`.
6. **`@ricky0123/vad-web` onset latency (unmeasured):** Client-side barge-in onset latency has not yet been measured end-to-end in Chrome; will be measured and gated by the Phase 1/2 Chrome fake-mic integration test (`median onset_to_stop_ms ≤ 300 ms` over `n ≥ 10`, §5.3).
7. **Provisional echo carry-over overlap (`[PROPOSED]`):** Genuine overlap speech continuing past `PLAYBACK_DONE` may include a few echoed words at its start in the transcript. Accepted for MVP.

---

## 11. Monorepo Layout for Phase 1 (`[DECIDED]`)

Preserve existing repository conventions (`pnpm-workspace.yaml` at repo root with `apps/*` and `packages/*`), adding `packages/protocol` without introducing `packages/core` or `apps/client`:

```text
amadeus/
├─ pnpm-workspace.yaml            # apps/*, packages/*
├─ apps/
│  ├─ server/src/
│  │  ├─ main.ts                  # Fastify boot, POST /sessions, GET /sessions/:id, WS /ws/voice
│  │  ├─ config.ts                # Zod-validated env
│  │  ├─ session-store.ts         # Pre-claim session map and TTL cleanup
│  │  ├─ agent/handler.ts         # /ws/voice agent connection wiring
│  │  ├─ session/                 # reducer.ts (pure), emit-state.ts, heard.ts, config.ts
│  │  ├─ runtime/                 # session-runtime.ts, executors/, event-queue.ts, timers.ts, audio-sink.ts, turn-store.ts
│  │  ├─ pipeline/                # chunker.ts (pure), spoken-form.ts (pure), lookahead.ts (pure)
│  │  ├─ vad/                     # segmenter.ts (pure), preroll.ts (pure)
│  │  ├─ adapters/                # types.ts (human-owned), factory.ts, vad/, stt/, llm/, tts/, clips/, fakes/
│  │  ├─ tools/                   # registry.ts, order-status.ts
│  │  ├─ metrics/                 # turn-timer.ts
│  │  ├─ db/                      # schema.ts, repo.ts
│  │  └─ assets/clips/            # fallback.pcm, goodbye.pcm, one-moment.pcm (24 kHz)
│  └─ web/src/
│     ├─ audio/                   # capture.worklet.ts, playback.worklet.ts
│     ├─ call/                    # useVoiceCall.ts (seq -> performance.now() map, vad-web barge-in)
│     └─ components/              # CallControls, StatusPill, Captions, LatencyPanel
└─ packages/
   ├─ protocol/                   # Zod WS schemas + 10 B agent_audio frame codec (used by server & web)
   └─ audio/                      # Kaiser FIR + Catmull-Rom resampler, PCM16<->Float32, WAV read/write
```

- **ESLint boundary:** `no-restricted-imports` forbids `session/`, `pipeline/`, and `vad/` from importing vendor SDKs or `adapters/<kind>/<vendor>.ts`; only `adapters/types.ts` may be imported across the boundary, and only `adapters/factory.ts` reads `*_PROVIDER` config.

---

## 12. Web Client Capture and Playback Decisions (`[DECIDED]`)

- **Capture constraints and contexts:** Request `getUserMedia` with `{ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } }`. Downmix all input channels to mono in `capture.worklet.ts`, and resample from `captureCtx.sampleRate` to `16,000 Hz`. Create both `AudioContext` instances in the `Start Call` click handler before the first `await`, call `resume()` after `getUserMedia` resolves, and close both contexts if permission fails.
- **Playback graph and ring buffer:** Play `24,000 Hz` mono `PCM16LE` frames through a second `AudioContext({ sampleRate: 24000 })` and `playback.worklet.ts`. Pre-buffer `60 ms` (`1,440` samples) before playback starts for a turn, inside a `2,000 ms` (`48,000`-sample) circular `Float32Array` ring buffer. On ring overflow, drop the oldest buffered samples and increment the overflow count. Server send pacing (`[DECIDED G18]`) limits server lead time to `< 500 ms` via `playEndAt`.
- **No-reorder and turn flush:** One WebSocket delivers frames in order, so the client does not reorder frames on the main thread: drop `seq < nextSeq` as duplicates, and on `seq > nextSeq` count `seq - nextSeq` gaps, set `nextSeq = seq + 1`, and play the frame at once. Flush buffered audio when a new `turn_id` appears in `audio_start` or in a frame header, whichever comes first, and track `playedSamples` per `turn_id` in `playback.worklet.ts`.
- **Echo mute default:** Gate the echo mute default behind `echoMode`. When `echoMode` is true, start playback gain at `0` with an explicit unmute button to prevent speaker feedback; agent mode starts unmuted.
- **Capture timing and pre-ready frames:** Drop mic frames produced before `session_ready` and count them in `preReadyDropped` (never send binary frames before `session_ready`). Define `startDelayMs` as the time of the first capture-worklet frame minus the `Start Call` click time. Define `driftFrames = (highestWorkletSeq + 1) - (Math.floor((now - firstWorkletFrameAt) / 20) + 1)` from capture-worklet output, updated at the first frame and every `1,000 ms` alongside min and max drift.
- **Client barge-in (`@ricky0123/vad-web@0.0.31`, `[DECIDED I1, I5, I6, I7]`):** Run `MicVAD` (`model: "v5"`, `512` samples / `32 ms` frame) sharing the existing `MediaStream` and `captureCtx` (no second `getUserMedia`), serving model/worklet/WASM assets locally from `apps/web`. Configure `minSpeechMs: 96` (`3` frames), `positiveSpeechThreshold: 0.65`, `negativeSpeechThreshold: 0.40`, `redemptionMs: 256`, `preSpeechPadMs: 0`, and handle `onSpeechRealStart` to reject short speaker AEC spikes as `onVADMisfire`. Arm barge-in only while `audio_start.kind` is `"ack"` or `"reply"` for the active turn (never for `"clip"` turns such as fallback or goodbye). On confirmed barge-in, start a `5 ms` linear ramp on `playbackGain.gain` to `0`, call `streamGate.markInterrupted(turnId)`, post `{ type: "interrupt", turnId }` to `playback.worklet.ts`, await the `{ type: "interrupted", turnId, playedSamples }` reply (`20 ms` fallback), and send `{ type: "interrupt", turn_id, played_ms: playedSamples / 24, detect_to_stop_ms }`. Restore `playbackGain.gain` with a `5 ms` linear ramp to `outputMuted ? 0 : 1` when a non-interrupted turn starts, and count `clientVadTriggersDuringPlayback` and `clientVadMisfiresDuringPlayback` in client telemetry.
- **Echo guard (`[PROPOSED G36]`):** The client examines each speech start of `MicVAD` during the agent audio. If the speech is the echo of the agent, the client sends no `interrupt` and the agent speaks on.
  - *Fault:* A Bluetooth speaker adds a long delay, and the echo canceller of the browser did not remove the echo. In 2 recorded live calls, the echo came 605 ms to 696 ms after the playback (n = 8 echoes).
  - *Reference:* `playback.worklet.ts` posts `played_audio` for each 20 ms: the played samples at 4 kHz, also for silence. The controller keeps this audio and the mic audio in `SampleHistory` (`echo-reference.ts`).
  - *Test:* `detectEcho` in `echo-guard.ts` compares the last 240 ms of the mic with the played audio, for each delay from 0 ms to 1500 ms. It uses the normalized cross-correlation.
  - *Limits of the correlation:* The limit is `0.6`. It is `0.45` if the delay is that of the last echo of the call (`80 ms` more or less). The pre-emphasized audio must also correlate at the same delay, with `0.2` or more.
  - *Gaps in the echo:* The browser makes the mic silent for parts of an echo. The test does not use these parts, because they would make the correlation too low. If the mic audio has less than `120 ms` of sound, an echo at a new delay needs a correlation of `0.8`.
  - *Caller during an echo:* `EchoFollower` repeats the test each 40 ms until the speech ends. A test finds the caller if the mic level is -45 dBFS or more and the 2 correlations are low. The limits are `0.5`, and `0.2` for the pre-emphasized audio. The test accepts `80 ms` more or less than the known delay. After 4 such tests in sequence, the barge-in starts as for a speech start.
  - *Two-stage option:* An echo gives no pause and no `resume`. See [barge-in-two-stage.md](barge-in-two-stage.md).
  - *Telemetry:* The panel shows the count of the echoes and the delay of the last echo. It also shows the type of the default output device at the start of the call (`output-device.ts`). The client asks for no new permission, and it does not keep or show the device name.
  - *Hint:* After 2 echoes in one call, the call screen shows one line that recommends headphones or the built-in speaker (`EchoHint.tsx`). The caller can dismiss it.
  - *Limit:* If the caller speaks at the same time as an echo, the guard can find the caller late or not at all. The text guard of the server (§7, item 5) is the second protection.
- **Echo mask (`[PROPOSED G38]`):** In a call with a confirmed echo, the client sends zero samples for a mic frame that has only the echo. The sequence, the size and the number of the frames do not change.
  - *Fault:* The echo guard stops only the `interrupt`. The server VAD and the STT still heard the echo. In the live call of 2026-12-29, 3 user turns were only echo and the agent answered each one (n = 1 call).
  - *Start:* A speech start gives the possible delay (echo guard). After 4 tests with a clear echo at this delay, the echo is confirmed. The echo finder (next item) also confirms a delay. Before that, the mask changes no frame.
  - *Echo time:* The mask works only while an echo can come: one echo delay after the played sound, and `200 ms` more. In all other times, each frame goes out unchanged and at once.
  - *Decision:* `EchoMask` in `echo-mask.ts` tests the last `240 ms` each `40 ms`, as the echo guard. After 2 tests in sequence with no echo, the sound is the caller, and the frames of the caller go out unchanged.
  - *Barge-in:* When the caller stops the agent, all waiting frames and the next frames are the caller, also if the speech is quiet. A clear echo ends this.
  - *Standby:* After 40 tests in the echo time with no clear echo, the mask changes no frame and there is no wait. One clear echo at the same delay starts it again. A `devicechange` event of the browser removes the known delay.
  - *Wait:* In the echo time, each frame waits `280 ms` (14 frames), so that the first sounds of the caller are not lost. After the echo time, the waiting frames go out together.
  - *Cost:* If the caller stops speaking in the echo time, the server gets the end of the speech `280 ms` later. In a call with no confirmed echo, and after the echo time, the cost is `0 ms`. The latency values of the client include this wait.
  - *Replay:* `pnpm -C apps/web echo:replay` sends a recorded call through the real controller with no key and no network. It needs a folder with call records and a file with labels. CI uses synthetic audio (`controller.echo-mask.test.ts`).
  - *Result:* Each row is n = 8 runs of one record, with different VAD start times. The values are before → after the change.

    | Record | False stops | Real interruptions kept | Echo sent as speech |
    | --- | --- | --- | --- |
    | `683b4ba2` (echo, used to select the rules) | 10 → 0 | 40 of 40 → 40 of 40 | 9312 ms → 960 ms |
    | `bdd663ac` (echo, held out until the standby rule) | 0 → 0 | 32 of 32 → 32 of 32 | 992 ms → 288 ms |
    | `4e8fc895` (1 short echo, used to select the rules) | 0 → 0 | none in the record | 128 ms → 128 ms |
    | `6b18619d` (no echo) | 0 → 0 | 16 of 16 → 16 of 16 | 0 ms → 0 ms, 0 of 4107 frames masked |

    In 8 more records with no echo, the mask changed 0 frames (n = 8 runs for each record).
  - *Not solved:*
    - `bdd663ac` had no false stop before the change. Thus it confirms only the smaller echo, not the fewer false stops. The standby limit of 40 tests also uses this record, and its result did not change.
    - The start of the first echo of a call goes to the server, because the echo is not confirmed yet. See "Echo in the first reply".
    - Loud double talk stays hard. In a synthetic test, a caller spoke over an echo with 700 ms delay (n = 24 mixes for each level).

      | Level of the echo against the caller | Caller frames sent | Agent stopped | Median time to the stop |
      | --- | --- | --- | --- |
      | equal | 46% | 24 of 24 | 800 ms |
      | 6 dB lower | 63% | 23 of 24 | 600 ms |
      | 12 dB lower | 89% | 24 of 24 | 520 ms |
      | 18 dB lower | 97% | 24 of 24 | 320 ms |

    - In the record `683b4ba2`, one of the 5 real interruptions now stops the agent later: median 918 ms, before 416 ms (n = 8 runs). The mask also removes 11 loud frames (220 ms) of the caller in that record.
    - A very quiet caller (gain `0.05`) in the echo time stops the agent later, and the server gets at least 60% of the frames (n = 2 synthetic calls).
    - Headphones, or a speaker with no long delay, are the safe solution.
- **Echo in the first reply (`[PROPOSED G38]`):** While the call has no confirmed echo, `EchoFinder` (`echo-finder.ts`) examines the mic to find its delay.
  - *Fault 1:* In the live call `abbc6ae8`, the first echo stopped the first reply. One test of `240 ms` made the decision, and the first echo had a correlation of 0.38 to 0.68. The limit for an unknown delay is `0.6`.
  - *Fault 2:* The mask learned a delay only at a speech start of the client VAD. In turn 3 of that call, 13 tests showed a clear echo at 645 ms to 685 ms, but the VAD gave no speech start. Thus the mask stayed off.
  - *Search:* The finder needs no speech start. While the agent audio can sound in the mic, it tests the mic each `40 ms` and follows a maximum of 3 possible delays. An echo keeps its delay, and a chance match does not. 6 tests with a clear echo at one delay confirm it. The last test must have only new sound against the first test, because one loud vowel can agree by chance.
  - *Open speech start:* If a speech start has a weak match with the agent audio, the decision waits a maximum of `200 ms`. The agent stops when the match is gone. It speaks on if the match stays. In standby of the mask, no speech start waits.
  - *Delay of an earlier call:* The client keeps the confirmed delay in the local storage (`echo-memory.ts`). It stores only a number and a time.
    - The next call uses it as a hint: 4 tests in sequence confirm the echo, if the hint is also the best of all delays. The hint alone masks no frame and stops no `interrupt`.
    - The hint ends after 7 days and at a `devicechange` event. It also ends after a call with no echo and `5000 ms` or more of agent audio.
    - If the storage is not available, the call works as a first call.
  - *Cost:* A speech start with no match has no wait. In 9 records with no echo (n = 8 runs for each record), the stop times did not change and 0 frames were masked. In synthetic mixes of a caller over the agent (n = 1200), 25 speech starts waited. The median wait was `80 ms` and the maximum was `200 ms` (n = 23 waits that ended with a stop). The slowest mic frame of a record took `15 ms` (median, n = 7 records with a search). The maximum was `62 ms` while other programs used the laptop.
  - *Result, recorded calls:* Each row is n = 8 runs of one record. The values are before → after the change.

    | Record | False stops | Real interruptions kept | Echo sent as speech |
    | --- | --- | --- | --- |
    | `abbc6ae8` (this fault) | 14 → 0 | 8 of 16 → 8 of 16 | 576 ms → 512 ms |
    | `683b4ba2` | 0 → 0 | 40 of 40 → 40 of 40 | 960 ms → 928 ms |
    | `bdd663ac` | 0 → 0 | 32 of 32 → 32 of 32 | 288 ms → 0 ms |
    | `4e8fc895` | 0 → 0 | none in the record | 128 ms → 128 ms |

    The mic audio of `abbc6ae8` is already masked, so the replay cannot find one of its 2 interruptions, before and after the change.
  - *Result, first reply:* `pnpm -C apps/web echo:replay` has the option `--first-reply`. Then each reply is the first reply of a new call. The rows with 232 runs use `683b4ba2`, `bdd663ac` and `4e8fc895`. The rows with 224 runs use the first 2 records.

    | Case | Runs | False stops | Real interruptions kept | Echo sent as speech |
    | --- | --- | --- | --- | --- |
    | no hint | 232 | 52 → 6 | 60 of 72 → 70 of 72 | 13792 ms → 8032 ms |
    | true hint (700 ms) | 232 | 52 → 0 | 60 of 72 → 72 of 72 | 13792 ms → 5280 ms |
    | wrong hint (200 ms) | 232 | 52 → 6 | 60 of 72 → 70 of 72 | 13792 ms → 8032 ms |
    | echo 300 ms later | 224 | 39 → 11 | 63 of 72 → 72 of 72 | 10720 ms → 6624 ms |
    | echo 400 ms earlier | 224 | 45 → 0 | 63 of 72 → 72 of 72 | 12256 ms → 7232 ms |
    | noise of -50 dBFS in the mic | 224 | 52 → 12 | 64 of 72 → 67 of 72 | 14208 ms → 7584 ms |
    | noise of -40 dBFS in the mic | 224 | 78 → 62 | 58 of 72 → 59 of 72 | 15008 ms → 9696 ms |

  - *Not solved:*
    - In a loud room (noise of -40 dBFS), the first echo can still stop the first reply. The noise makes the correlation too low.
    - An echo with a very weak match at the speech start can also stop the first reply (6 of 232 runs).
    - The first part of the first echo goes to the server. The text guard of the server (§7, item 5) is the second protection.
    - In 2 of the 1200 synthetic mixes, the finder confirmed a caller as an echo. With a hint and no echo, it was 8 of 1200. Then the mask can remove quiet parts of the caller until the standby.
    - A speaker that connects after the last call removes the hint, because the browser sends `devicechange`.
    - The rules use each of these records. No clean held-out record remains, so only a new call on the speaker is an independent test.
- **Dev and preview proxy:** Proxy `/sessions` and `/ws` (`ws: true`) in `apps/web/vite.config.ts` (`server.proxy` and `preview.proxy`) to `http://127.0.0.1:8787` (or `VITE_API_TARGET`).
