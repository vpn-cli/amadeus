# Proposals for the human-owned contracts

Date: 2026-12-24. Status: Vipin approved the 4 proposals on 2026-12-24. The column `Decision` gives the pull request that changed each contract file. This doc changes no contract file.

This doc gives the exact text of each proposed change to a human-owned contract. The human-owned contracts are `packages/protocol/**` and `apps/server/src/adapters/types.ts`. The list of the changes is in [ROADMAP.md](ROADMAP.md), section 11.

Each proposal has one section. Each section has the same 7 parts.

`Present names` lists the names of the contract file on `main` that the section names. `New names` lists the declarations that the block adds. No new name is in the contract file on `main`.

A change is not in the code until Vipin approves it. Then a separate task changes the contract file and adds the code and the tests.

To decide, Vipin replaces the text of the part `Decision` with `Approved` or `Rejected` and the date.

## Proposals

| # | Proposal | Contract file | Roadmap phase | Source of the text | Decision |
| --- | --- | --- | --- | --- | --- |
| 1 | [Usage fields on the STT and TTS results](#1-usage-fields-on-the-stt-and-tts-results) | `apps/server/src/adapters/types.ts` | 2 | New in this doc | Approved on 2026-12-24. On `main` from pull request #47 (merge commit `77e1a29`) |
| 2 | [TurnDetector interface](#2-turndetector-interface) | `apps/server/src/adapters/types.ts` | 3 | `docs/turn-policy.md`, from pull request #35 (merge commit `92753c6`) | Approved on 2026-12-24, as written. On `main` from pull request #60 (merge commit `3dd243d`) |
| 3 | [Resume event for false interrupts](#3-resume-event-for-false-interrupts) | `packages/protocol/src/events.ts` | 3 | New in this doc | Approved on 2026-12-24. On `main` from pull request #64 (merge commit `cf906c1`) |
| 4 | [Session token in the WebSocket URL](#4-session-token-in-the-websocket-url) | `packages/protocol/src/events.ts` | 5 | `docs/abuse-protection.md`, on `main` | Approved on 2026-12-24. On `main` from pull request #46 (merge commit `2a5b343`) |

## Origin of each proposal

This section tells where the text of each proposal comes from. The facts come from the body of pull request #39.

| # | Proposal | Origin of the text |
| --- | --- | --- |
| 1 | Usage fields on the STT and TTS results | New draft. An agent wrote it. No person reviewed it. |
| 2 | TurnDetector interface | Copy of `docs/turn-policy.md` of pull request #35 (merged), commit `8d65351` |
| 3 | Resume event for false interrupts | New draft. An agent wrote it. No person reviewed it. |
| 4 | Session token in the WebSocket URL | Copy of `docs/abuse-protection.md`, part "Human steps", step 2, on `main` |

- Proposal 1: The plan agent of the workflow run `20261224-0733-contract` wrote the text from the contract file on `main`. Worker S1 put the text in this doc with no change to the code lines. No person reviewed the text.
- Proposal 2: The 4 interfaces are a copy of `docs/turn-policy.md` on branch `feat/turn-policy`, commit `8d65351`. Pull request #35 is merged (merge commit `92753c6`). On 2026-12-24, the file `docs/turn-policy.md` on `main` was equal to the file of commit `8d65351`. This doc has one change of form. The source gives `TURN_DETECTOR_ERROR` as a comment. This doc gives the full `STAGE_ERROR_CODES` of `main` with that one new line.
- Proposal 3: The plan agent of the same workflow run wrote the text from the contract file on `main`. Worker S2 put the text in this doc with no change to the code lines. No person reviewed the text.
- Proposal 4: The text is a copy of `docs/abuse-protection.md`, part "Human steps", step 2, on `main`. That doc came in commit `100d4b6` of pull request #33 (merge commit `78b3b43`).

A script compared the code lines of each block with the source. Before the comparison, it removed the spaces at the start and at the end of each line. Proposals 2 and 4 are equal to their sources. Proposals 1 and 3 are equal to the plan blocks of the workflow run. A search of `docs/` on `main` and on all remote branches found no earlier `SttUsage`, `ResumeEventSchema` or `paused_ms` text.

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

Approved by Vipin on 2026-12-24.

## 2. TurnDetector interface

Roadmap row: section 11, row 2, Phase 3: "A new `TurnDetector` interface."

Source: `docs/turn-policy.md`, from pull request #35 (merge commit `92753c6`). The text came from branch `feat/turn-policy`, commit `8d65351`. The file is on `main`.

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
- Pull request #35 (merge commit `92753c6`) added the pure policy function `decideEndOfTurn`. No runtime module calls it. A detector in the runtime needs this interface first.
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

Approved by Vipin on 2026-12-24, as written. `open()` and `close()` get no `AbortSignal` parameter.

## 3. Resume event for false interrupts

Roadmap row: section 11, row 3, Phase 3: "A resume event for false interrupts."

Source: `docs/ROADMAP.md` (sections 7 and 11), on `main`. These sections give no TypeScript text. The text of this section is new in this doc.

### Contract file

`packages/protocol/src/events.ts`

### Exact change

```ts
// packages/protocol/src/events.ts (proposal, not applied)

// --- Client -> Server ---
export const ResumeEventSchema = z.object({
  type: z.literal("resume"),
  turn_id: z.number().int().positive(),
  played_ms: z.number().nonnegative(),
  paused_ms: z.number().nonnegative(),
});

export const ClientJsonEventSchema = z.discriminatedUnion("type", [
  SessionStartEventSchema,
  InterruptEventSchema,
  ResumeEventSchema,
  PlaybackDoneEventSchema,
  ClientTurnMetricsEventSchema,
  EndCallEventSchema,
]);

// --- Inferred Types ---
export type ResumeEvent = z.infer<typeof ResumeEventSchema>;
```

Present names: `ClientJsonEventSchema`, `SessionStartEventSchema`, `InterruptEventSchema`, `PlaybackDoneEventSchema`, `ClientTurnMetricsEventSchema`, `EndCallEventSchema`, `TurnMetricsEventSchema`.

New names: `ResumeEventSchema`, `ResumeEvent`.

Rules of the event:

- Direction: from the client to the server. The client sends `resume` after a false interrupt, when it continues the playback of a turn.
- `turn_id` is the turn whose playback continues. `played_ms` is the played audio of the turn at the pause, in ms. The 2 fields have the form of the same fields in `interrupt`.
- `paused_ms` is the time from the pause to the continuation, in ms.
- The event has the form of the other client events. It is a `z.object` with a `type` literal and fields in snake case. It is a member of `ClientJsonEventSchema` and has an inferred type.
- `interrupt` keeps its fields. The client sends it only when the interrupt is committed.
- `PROTOCOL_VERSION` in `packages/protocol/src/binary.ts` stays 1. The other events and the binary frames do not change.
- The proposal does not change `TurnMetricsEventSchema`. The server logs each false interrupt. A count in the `turn_metrics` event is a different contract change, and this doc does not propose it.

Reducer rows and server steps:

1. The client pauses the playback at the speech onset and keeps the audio that it did not play. If the speech is long enough, the client sends `interrupt`. If not, the client continues the playback and sends `resume`.
2. `apps/server/src/agent/handler.ts` gives `resume` to the runtime, as it does for `interrupt`. The runtime makes a new reducer event `RESUME`.
3. `docs/DESIGN.md` section 3.3 gets a new row 45 for `RESUME`. Its owner is `playback`, as for row 26 (`PLAYBACK_DONE`) and row 27 (`INTERRUPT`). If the turn ID is not the ID of the active turn, the event is stale and the state does not change.
4. Row 45 in `SPEAKING` with a reply turn: the turn continues. The reducer makes no `abort_turn` effect. It logs the false interrupt with `played_ms` and `paused_ms`.
5. Row 45 in `SPEAKING`: if a capture from the playback is open and its speech ended, the reducer discards the capture. Row 26 does the same at the end of the playback.
6. Row 45 in `THINKING` while the ack plays: the turn continues. The reducer moves the `ack_end` timeout later by `paused_ms`.
7. Row 45 in `IDLE`, `LISTENING` and `ENDED`, and for a clip turn: the reducer ignores the event.
8. Row 27 (`INTERRUPT`), row 26 (`PLAYBACK_DONE`) and row 8 (`VAD_SPEECH_CONFIRM`) keep their effects. `apps/server/src/echo/handler.ts` ignores `resume`, as it ignores `interrupt`.

The reducer events are in `apps/server/src/session/types.ts`. That file is not a human-owned contract. The plan of the barge-in task gives the final rows. The limit for a committed interrupt is not selected.

### Reason

- Today the barge-in has one stage. At the speech onset, the client stops the playback and sends `interrupt` (`docs/adr/0002-two-vads.md`). The server then aborts the turn (`docs/DESIGN.md` section 3.3, row 27).
- Thus each interrupt ends the reply of the agent, also a false interrupt: a short acknowledgement, a cough or echo.
- Roadmap section 7, item 3, asks for a barge-in in 2 stages. First, the client pauses the playback at the speech onset. The interrupt is committed only when the speech is long enough. After a false interrupt, the playback continues.
- The server must know of a false interrupt for 2 reasons. First, the `ack_end` timeout assumes a playback with no pause. Second, the false-interrupt rate is a result of roadmap Phase 3.
- The client VAD keeps the barge-in authority (`docs/adr/0002-two-vads.md`). Thus the event goes from the client to the server.

Repo rules:

- Vendor code: the change has no vendor code.
- Pure modules: the new row of `session/reducer.ts` uses only the state and the fields of the event. It has no I/O, no timer call and no `Date.now()`.
- AbortSignal: the change adds no async operation. The turn continues with its present `AbortSignal`.
- Turn timer: the change adds no pipeline stage.

### Tasks that it opens

- Barge-in in 2 stages (roadmap Phase 3, section 7, item 3). The server part is on `main` (pull request #64, merge commit `cf906c1`). The client part is not done.
- The client change in `apps/web`: pause, commit and continue. It comes after pull request #5.
- The new reducer row and its tests.
- The measurement of the false-interrupt rate.

### Compatibility

- Old client with a new server: compatible. The old client does not send `resume`. It stops the playback at the speech onset and sends `interrupt`, and the new server handles `interrupt` as it does today.
- New client with an old server: not compatible when the client sends `resume`. The old server does not accept the event. It sends the error `bad_message` and closes the WebSocket with the code 1002 (`apps/server/src/agent/handler.ts`).
- Rule: deploy the server change before the client change.
- `PROTOCOL_VERSION` in `packages/protocol/src/binary.ts` stays 1. Thus a client cannot read from `session_ready` if the server accepts `resume`. A flag for this case is a different contract change, and this doc does not propose it.

### Tests to add

Add these tests after the approval. They are not in this task.

- `packages/protocol/src/events.test.ts`: a round trip of `ResumeEventSchema`, and `ClientJsonEventSchema` accepts `resume`. A negative `paused_ms` and a `turn_id` of 0 are refused.
- Table tests for row 45 of the reducer in each state, in the style of `apps/server/src/session/reducer.rows-28-44.test.ts`. `apps/server/src/session/reducer.property.test.ts` gets the event `RESUME`.
- `apps/server/src/agent/handler.test.ts`: a `resume` message becomes the reducer event.
- Client tests in `apps/web/src/call/controller.test.ts`, after pull request #5.
- No test uses an API key.

### Decision

Approved by Vipin on 2026-12-24.

## 4. Session token in the WebSocket URL

Roadmap row: section 11, row 4, Phase 5: "A session token in the WebSocket URL."

Source: `docs/abuse-protection.md`, part "Human steps", step 2, on `main`. The block is a copy of that text.

### Contract file

`packages/protocol/src/events.ts`

### Exact change

```ts
// packages/protocol/src/events.ts (proposal, not applied)

// --- HTTP POST /sessions response ---
export const SessionTokenSchema = z.string().min(1).max(512);

export const CreateSessionResponseSchema = z.object({
  session_id: z.string().min(1),
  token: SessionTokenSchema.optional(),
  token_expires_at: z.number().int().nonnegative().optional(),
});

// --- Query of GET /ws/voice ---
export const VoiceWsQuerySchema = z.object({
  session_id: z.string().min(1),
  token: SessionTokenSchema.optional(),
});

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;
export type VoiceWsQuery = z.infer<typeof VoiceWsQuerySchema>;
```

Present names: `CreateSessionBodySchema`.

New names: `SessionTokenSchema`, `CreateSessionResponseSchema`, `VoiceWsQuerySchema`, `CreateSessionResponse`, `VoiceWsQuery`.

Rules of the fields:

- `token` and `token_expires_at` (epoch time in ms) are present only when the server has a token secret.
- The WebSocket URL becomes `/ws/voice?session_id=<id>&token=<token>`.
- `PROTOCOL_VERSION` in `packages/protocol/src/binary.ts` stays 1. The JSON events and the binary frames do not change.
- `CreateSessionBodySchema`, the schema of the request body of `POST /sessions`, does not change.

Server steps:

1. A server variable `SESSION_TOKEN_SECRET`. With no value, the token is off.
2. `POST /sessions` makes the token: an HMAC-SHA256 signature of `session_id` and `token_expires_at`. The life of the token is `SESSION_CONNECT_TTL_MS`.
3. At the upgrade of `/ws/voice`, the server refuses with HTTP 401 and the error `invalid_session_token`. It refuses when the token is absent, expired or has a wrong signature.
4. `apps/web/src/call/controller.ts` reads `token` from the response of `POST /sessions` and adds it to the WebSocket URL. This change comes after pull request #5.

This work comes after the approval and is not part of the contract.

### Reason

- Roadmap section 9 lists a signed session token with a short life as a part of the abuse protection.
- `docs/abuse-protection.md` says that the signed session token is not built. The origin check, the rate limit, the maximum of concurrent sessions and the daily call limit are done.
- Today `packages/protocol` has no schema for the response of `POST /sessions` or for the query of `/ws/voice`. The 2 new schemas give one definition to the server and the client.
- The 2 token fields are optional, so the token can be off.

Repo rules:

- Vendor code: the change has no vendor code and no provider URL.
- Pure modules: the server examines the token at the HTTP upgrade in `apps/server/src/app.ts`. `session/reducer.ts`, `vad/segmenter.ts` and `pipeline/chunker.ts` do not change.
- AbortSignal: the token check comes before a call starts. It adds no async operation to a turn.
- Turn timer: the change adds no pipeline stage.

### Tasks that it opens

- The signed session token of the abuse protection (roadmap Phase 5, section 9). The server part is on `main` (pull request #46, merge commit `2a5b343`).
- The client change in `apps/web/src/call/controller.ts`, after pull request #5. It is on `main` (pull request #59, merge commit `377db10`).

### Compatibility

- Old client with a new server: if `SESSION_TOKEN_SECRET` has no value, the token is off and the old client works as it does today. If the variable has a value, the old client sends no token, and the server refuses the upgrade with HTTP 401. Thus set the variable only after the new client is live.
- New client with an old server: compatible. The old server sends no `token`, and the field is optional. Thus the new client adds no `token` to the URL. The old server reads only `session_id` from the query (`apps/server/src/app.ts`).

### Tests to add

Add these tests after the approval. They are not in this task.

- Round-trip tests of the 2 new schemas in `packages/protocol/src/events.test.ts`.
- Server tests below `apps/server/src/abuse/`: with a secret, `POST /sessions` gives `token` and `token_expires_at`. The upgrade gets HTTP 401 and `invalid_session_token` for an absent token, an expired token and a wrong signature.
- A server test with no secret: the response has no `token`, and the upgrade works with no token.
- No test uses an API key.

### Decision

Approved on 2026-12-24. Vipin approved the text as written.

## Other contract changes in the docs

No other doc on `main` lists a contract change as a human step. The search was on 2026-12-24, in each Markdown file below `docs/` on `main` and in `README.md`.

- `docs/abuse-protection.md` lists the session token as a human step. It is proposal 4.
- `docs/call-cost.md` names the usage fields and gives no text. It is proposal 1.
- `docs/turn-policy.md`, from pull request #35 (merge commit `92753c6`), lists the TurnDetector interface as a human step. It is proposal 2.
- `docs/call-record.md`, from pull request #37 (merge commit `8832226`), lists no contract change. The search was on branch `feat/call-record`, commit `a58ed77`.

## Work that is not done

The 4 decisions of Vipin and the changes to the 2 contract files are done. The column `Decision` of the table `Proposals` gives the pull requests.

- The client part of proposal 3 in `apps/web`: pause, commit and continue. It has no pull request yet.
- The limit for a committed interrupt needs a measurement.
