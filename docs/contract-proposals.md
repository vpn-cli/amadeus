# Proposals for the human-owned contracts

Date: 2026-12-24. Status: each proposal waits for the decision of Vipin. This doc changes no contract file.

This doc gives the exact text of each proposed change to a human-owned contract. The human-owned contracts are `packages/protocol/**` and `apps/server/src/adapters/types.ts`. The list of the changes is in [ROADMAP.md](ROADMAP.md), section 11.

Each proposal has one section. Each section has the same 7 parts.

`Present names` lists the names of the contract file on `main` that the section names. `New names` lists the declarations that the block adds. No new name is in the contract file on `main`.

A change is not in the code until Vipin approves it. Then a separate task changes the contract file and adds the code and the tests.

To decide, Vipin replaces the text of the part `Decision` with `Approved` or `Rejected` and the date.

## Proposals

| # | Proposal | Contract file | Roadmap phase | Source of the text | Decision |
| --- | --- | --- | --- | --- | --- |
| 1 | [Usage fields on the STT and TTS results](#1-usage-fields-on-the-stt-and-tts-results) | `apps/server/src/adapters/types.ts` | 2 | New in this doc | Waits for Vipin |
| 2 | [TurnDetector interface](#2-turndetector-interface) | `apps/server/src/adapters/types.ts` | 3 | `docs/turn-policy.md`, from pull request #35, not merged | Waits for Vipin |

## 1. Usage fields on the STT and TTS results

Roadmap row: section 11, row 1, Phase 2: "Usage fields on STT and TTS results, for cost. The LLM `done` event already has `usage`."

Source: `docs/ROADMAP.md` (section 11) and `docs/call-cost.md`, on `main`. These docs give no TypeScript text. The text of this section is new in this doc.

### Contract file

`apps/server/src/adapters/types.ts`

### Exact change

```ts
// apps/server/src/adapters/types.ts (proposal, not applied)

// --- STT ---
export interface SttUsage {
  /** The audio of the turn that the adapter counts for the cost, in ms. It is a total of the turn to this event. */
  readonly audioMs: number;
}

export type SttEvent =
  | { readonly type: "partial"; readonly turnId: number; readonly text: string }
  | {
      readonly type: "final";
      readonly turnId: number;
      readonly text: string;
      readonly fromFinalize: boolean;
      readonly usage?: SttUsage;
    }
  | { readonly type: "error"; readonly error: AdapterError };

// --- TTS ---
export interface TtsUsage {
  /** The characters of the TtsTurn that the adapter counts for the cost. It is a total of the TtsTurn to this chunk. */
  readonly chars: number;
}

export interface TtsAudioChunk {
  readonly type: "audio" | "flushed";
  readonly pcm24k?: Uint8Array;
  readonly flushedChars?: number;
  readonly usage?: TtsUsage;
}
```

Present names: `SttEvent`, `TtsAudioChunk`, `AdapterError`, `LlmStreamEvent`, `TtsTurn`.

New names: `SttUsage`, `TtsUsage`.

Rules of the fields:

- `usage` is optional in `SttEvent` and in `TtsAudioChunk`. An adapter that does not set it stays valid.
- An STT adapter sets `usage` on a `final` event. `audioMs` is the audio of the turn that the adapter counts for the cost, in ms.
- A TTS adapter sets `usage` on a chunk of the type `flushed`. `chars` is the count of characters of the `TtsTurn` that the adapter counts for the cost.
- Each value is a total to that event or chunk, not a difference. The runtime uses the last value.
- If a turn has no `usage`, the runtime uses its own count, as it does today.
- `flushedChars` does not change. The runtime does not read it today.
- The field name `usage` is also the name of the usage field of the `done` event in `LlmStreamEvent`. This is intended: the 3 results get the same form.

### Reason

- Today the runtime counts the usage on the pipeline side. It counts the mic frames to STT and the characters to TTS. See [call-cost.md](call-cost.md).
- This count is not the quantity on the bill of the provider. `docs/call-cost.md` gives an example: Groq Whisper bills a minimum of 10 s for each request.
- The cost calculation does not apply this minimum.
- An adapter knows the requests and the rules of its provider. With `usage`, the adapter gives the quantity for the cost.
- The `done` event of the LLM already has `usage`. This change gives the same form to the STT and TTS results (roadmap section 11).

Repo rules:

- Vendor code: an adapter fills `usage` in its file `apps/server/src/adapters/<kind>/<vendor>.ts`. The runtime reads only the fields of the interface.
- Pure modules: the change does not touch `session/reducer.ts`, `vad/segmenter.ts` or `pipeline/chunker.ts`. The usage does not go through the reducer.
- AbortSignal: the change adds no async operation.
- Turn timer: the change adds no pipeline stage.

### Tasks that it opens

- The cost of a call from the usage that each adapter reports. This is a follow-up of the cost work of roadmap Phase 2 (section 6, "Cost").
- The 2 STT adapters, the TTS adapter and the fake adapters set `usage`.
- The runtime stores the reported values in the table `turn_usage`.
- The Groq Whisper adapter can then report the billed audio with the minimum of 10 s for each request.

### Compatibility

- Old client with a new server: no change. The contract file is server code. It is not part of the wire protocol, so the client gets the same events and audio frames.
- New client with an old server: no change. This proposal needs no client change.
- Adapters: the 2 new fields are optional, so each present adapter and fake adapter compiles with no change.

### Tests to add

Add these tests after the approval. They are not in this task.

- `apps/server/src/adapters/stt/deepgram.test.ts` and `apps/server/src/adapters/stt/groq-whisper.test.ts`: a `final` event has `usage.audioMs` for the audio of the turn.
- `apps/server/src/adapters/tts/deepgram.test.ts`: a `flushed` chunk has `usage.chars` for the text of the `TtsTurn`.
- `apps/server/src/adapters/fakes/fakes.test.ts`: the fake STT and the fake TTS set `usage`.
- `apps/server/src/usage/runtime-usage.test.ts`: the runtime stores the reported value. A turn with no `usage` keeps the pipeline count.
- No test uses an API key. The adapter tests use a local mock `ws` server or a mocked `fetch`.

### Decision

Waits for Vipin.

## 2. TurnDetector interface

Roadmap row: section 11, row 2, Phase 3: "A new `TurnDetector` interface."

Source: `docs/turn-policy.md`, from pull request #35, not merged. State on 2026-12-24: branch `feat/turn-policy`, commit `8d65351`. The file is not on `main`.

### Contract file

`apps/server/src/adapters/types.ts`

### Exact change

```ts
// apps/server/src/adapters/types.ts (proposal, not applied)

export const STAGE_ERROR_CODES = {
  // VAD
  VAD_INVALID_WINDOW: "vad_invalid_window",
  VAD_INFERENCE_ERROR: "vad_inference_error",
  VAD_UNEXPECTED_OUTPUT: "vad_unexpected_output",
  VAD_OPEN_FAILED: "vad_open_failed",
  BAD_FRAME_SIZE: "bad_frame_size",
  VAD_ERROR: "vad_error",
  TURN_DETECTOR_ERROR: "turn_detector_error",
  // STT
  STT_DROP: "stt_drop",
  STT_WS_ERROR: "stt_ws_error",
  STT_NOT_OPEN: "stt_not_open",
  STT_CONNECT_FAILED: "stt_connect_failed",
  STT_AUTH_ERROR: "stt_auth_error",
  STT_TIMEOUT: "stt_timeout",
  STT_ERROR: "stt_error",
  // LLM
  LLM_AUTH_ERROR: "llm_auth_error",
  LLM_TOOL_USE_FAILED: "llm_tool_use_failed",
  LLM_BAD_REQUEST: "llm_bad_request",
  LLM_RATE_LIMIT: "llm_rate_limit",
  LLM_NETWORK_ERROR: "llm_network_error",
  LLM_EMPTY_BODY: "llm_empty_body",
  LLM_STREAM_ERROR: "llm_stream_error",
  LLM_MALFORMED_SSE: "llm_malformed_sse",
  LENGTH_NO_OUTPUT: "length_no_output",
  LLM_TIMEOUT: "llm_timeout",
  LLM_ERROR: "llm_error",
  // TTS
  TTS_DROP: "tts_drop",
  TTS_WS_ERROR: "tts_ws_error",
  TTS_NOT_OPEN: "tts_not_open",
  TTS_CONNECT_FAILED: "tts_connect_failed",
  TTS_AUTH_ERROR: "tts_auth_error",
  TTS_TIMEOUT: "tts_timeout",
  TTS_STALL: "tts_stall",
  TTS_ERROR: "tts_error",
  // Tool
  INVALID_TOOL_ARGS: "invalid_tool_args",
  UNKNOWN_TOOL: "unknown_tool",
  ABORTED: "aborted",
  TOOL_ERROR: "tool_error",
  // Protocol / WS / Session fallbacks
  PROTOCOL_ERROR: "protocol_error",
  WS_ERROR: "ws_error",
  SESSION_ERROR: "session_error",
} as const;

// --- Turn detector ---
export interface TurnDetectorCapabilities {
  /** True if the detector reads the mic audio. False if it reads only the transcript. */
  readonly audio: boolean;
}

export interface TurnDetectorInput {
  readonly turnId: number;
  /** The newest partial transcript of the turn. An empty string if the STT gave no text. */
  readonly transcript: string;
  /** The time in ms from the end of the last voiced VAD window to this request. */
  readonly silenceMs: number;
}

export interface TurnDetectorSession {
  startTurn(turnId: number): void;
  /** One mic frame of the turn: 640 B PCM16LE mono 16 kHz. The runtime calls it only if capabilities.audio is true. */
  push?(pcm16Frame640B: Uint8Array): void;
  /**
   * Gives the probability, from 0 to 1, that the user turn is complete.
   * null means no score. The policy then uses the fixed wait.
   * The call stops promptly when signal aborts.
   */
  score(input: TurnDetectorInput, signal: AbortSignal): Promise<number | null>;
  close(): Promise<void>;
}

export interface TurnDetectorAdapter {
  readonly name: string;
  readonly capabilities: TurnDetectorCapabilities;
  open(): Promise<TurnDetectorSession>;
}
```

Present names: `STAGE_ERROR_CODES`, `StageErrorCode`, `AdapterStage`, `VadAdapter`, `VadSession`.

New names: `TURN_DETECTOR_ERROR`, `TurnDetectorCapabilities`, `TurnDetectorInput`, `TurnDetectorSession`, `TurnDetectorAdapter`.

Difference from the source: The source gives the new error code as a comment. This doc gives the full new text of `STAGE_ERROR_CODES`: the text on `main` and one new line. The 4 interfaces are a copy of the source.

The roadmap calls the change a new TurnDetector interface. The block has no declaration with that exact name.

Async methods:

- `score`: an operation of a turn. It takes the `AbortSignal` of the turn and stops promptly on abort.
- `open`: call-scoped. It has the form of `VadAdapter.open()` on `main`, with no `AbortSignal` parameter.
- `close`: call-scoped. It has the form of `VadSession.close()` on `main`, with no `AbortSignal` parameter.

Open point for the decision: Vipin can ask for a `signal` parameter on `open` and `close`.

The proposal does not change `AdapterStage`. A detector error has the stage `vad` and the code `turn_detector_error`. The runtime then uses the fixed wait. `StageErrorCode` gets one more value.

### Reason

- The wait for the end of speech is the largest stage of a turn: `vad_end_ms` has a median of 590 ms (n = 60 turns). Source: roadmap section 1.
- Roadmap section 7, item 2: the winner of the detector spike goes behind a new adapter interface, and the fixed wait stays as the fallback.
- Pull request #35 (not merged) adds the pure policy function `decideEndOfTurn`. No runtime module calls it. A detector in the runtime needs this interface first.
- The interface keeps the vendor code of a detector behind the adapter boundary.

Repo rules:

- Vendor code: it stays in `apps/server/src/adapters/<kind>/<vendor>.ts`. Code outside the adapters imports only the interface.
- Pure modules: `vad/segmenter.ts` stays pure. The policy is a pure function. The change does not touch `session/reducer.ts` or `pipeline/chunker.ts`.
- AbortSignal: each `score` call takes the `AbortSignal` of the turn.
- Turn timer: a detector in the runtime is a new pipeline stage. It records a mark in `apps/server/src/metrics/turn-timer.ts`.

### Tasks that it opens

- A detector in the runtime (roadmap Phase 3, section 7, item 2). The runtime gives the result of `score` to the policy.
- The spikes for Pipecat Smart Turn and Deepgram Flux (section 7, item 1). The winner goes behind the interface.
- A fake detector for the tests.

### Compatibility

- Old client with a new server: no change. The proposal does not change `packages/protocol`.
- New client with an old server: no change. This proposal needs no client change.
- Server code: the change adds 4 interfaces and one error code. Each present adapter compiles with no change.
- With no detector, the runtime uses the fixed wait, as it does today.

### Tests to add

Add these tests after the approval. They are not in this task.

- A fake detector below `apps/server/src/adapters/fakes/`, with tests: `score` gives the scripted value, and `score` stops promptly when the signal aborts.
- Runtime tests: a `null` score gives the fixed wait. A detector error gives the stage `vad` and the code `turn_detector_error`, and the runtime uses the fixed wait.
- A test in `apps/server/src/metrics/turn-timer.test.ts` for the mark of the new stage.
- A real detector adapter gets tests against a local mock. No test uses an API key.

### Decision

Waits for Vipin.
