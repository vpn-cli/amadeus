# Three hard problems of a real-time voice agent

This article is for an engineer who does not know this repo. The repo holds a real-time voice agent. Its stages are: browser mic, VAD (voice activity detection), streaming STT (speech-to-text), LLM (large language model) with tools, sentence-level TTS (text-to-speech) and speaker ([AGENTS.md](../AGENTS.md)).

End-of-turn detection decides when the caller has finished a turn. A barge-in occurs when the caller speaks during agent speech. The heard text is the part of the agent reply that the caller heard before the barge-in ([docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)). A claimed check is a reply that claims an order check with no call of the order tool ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)). The article explains three hard problems in this sequence: end-of-turn detection, barge-in with heard-text truncation and the claimed-check defect.

The article makes no new measurement. Each number is a copy from a file of the repo, with its unit, its sample size (n) and a link to that file. If the repo has no measurement for a claim, the article says "not measured". The word "judgement" marks an opinion.

## The system and its rules

One WebSocket for each call carries the mic audio, the agent audio and the JSON events ([ADR 0001](adr/0001-websocket-pcm-transport.md)).

The three designs obey four rules of [AGENTS.md](../AGENTS.md):

- **Adapter boundary.** Vendor SDKs and vendor URLs are only in `apps/server/src/adapters/<kind>/<vendor>.ts` ([AGENTS.md](../AGENTS.md)).
- **Pure core.** `apps/server/src/session/reducer.ts`, `apps/server/src/vad/segmenter.ts` and `apps/server/src/pipeline/chunker.ts` are pure: no I/O, no timers and no `Date.now()` ([AGENTS.md](../AGENTS.md)). ESLint enforces the purity rules only in `apps/server/src/session/**`. Thus only review and tests keep the segmenter and the chunker pure ([ADR 0003](adr/0003-pure-session-reducer.md)).
- **One abort signal for each turn.** Each async operation of a turn takes the `AbortSignal` of the turn and stops promptly on abort ([AGENTS.md](../AGENTS.md)). The LLM request, the tool calls and the TTS stream observe the same signal ([docs/ARCHITECTURE.md](ARCHITECTURE.md#3-system-architecture--core-principles)).
- **A mark for each stage.** Each pipeline stage records a mark in `apps/server/src/metrics/turn-timer.ts` ([AGENTS.md](../AGENTS.md)).

Two items are human-owned contracts: the folder `packages/protocol` and the file `apps/server/src/adapters/types.ts`. An agent proposes a change to them in its plan and never edits them silently ([AGENTS.md](../AGENTS.md)).

## Part 1: End-of-turn detection

### The problem

The agent must decide when the caller finishes a turn. If it decides too early, it cuts the caller in the middle of a sentence. If it decides too late, the caller waits in silence. Judgement: a VAD hears only speech and silence, not the meaning of the words.

### The first approach and its failure

The first approach is a fixed wait, and it is also the state of `main`. The server ends a turn after a fixed time of silence: `endSilenceMs` 550 in `DEFAULT_SEGMENTER_CONFIG` of `apps/server/src/vad/segmenter.ts` ([docs/turn-policy.md](turn-policy.md#status)). The VAD works in windows of 32 ms, so the effective wait is `576 ms` ([docs/turn-taking-report.md](turn-taking-report.md#end-of-turn-server-segmenter)).

The fixed wait fails in two ways:

- **It is slow.** The fixed wait is in the stage `vad_end_ms` of each turn. Its median is `590 ms` (n = 60 turns). This is 48% of the median response time of `1227 ms` (n = 60 turns) ([docs/ROADMAP.md](ROADMAP.md#1-baseline)).
- **It cuts a pause.** A labeled pause is a silence inside one turn, between two speech labels that a person put in the clip by hand. The fixed wait cuts the labeled pause of the clips: 1/1 pauses cut (n = 1 labeled pause). It also cuts 1/6 turns (n = 6 turns) ([docs/turn-taking-report.md](turn-taking-report.md#labeled-pauses)).

The sweep is an offline replay of the labeled clips through the server segmenter, with a range of values for `endSilenceMs`. A longer fixed wait removes the cut, but each turn then waits longer. In the row 1024 of `offsetThreshold` 0.35, the cuts are 0/1 pauses (n = 1 labeled pause) and 0/6 turns. But the median wait after the label end is 1064 ms, with a median change of +448 ms (n = 6 turns) ([docs/turn-taking-report.md](turn-taking-report.md#offsetthreshold-035)).

### The design in the repo

```mermaid
flowchart LR
  Mic["Mic frames"] --> Vad["Silero VAD on the server"]
  Vad --> Seg["Segmenter, pure"]
  Seg -->|"576 ms of silence"| EndTurn["VAD_END"]
  EndTurn --> Stt["STT Finalize"]
  Stt --> Llm["LLM request"]
  Seg -.->|"plan"| Policy["Policy with a detector score"]
```

The server runs Silero VAD on the mic audio, and only this VAD decides turns. A second VAD in the browser decides only barge-in ([ADR 0002](adr/0002-two-vads.md)). The pure module `apps/server/src/vad/segmenter.ts` changes the speech scores of the VAD into the start and the end of a turn ([AGENTS.md](../AGENTS.md)).

After `VAD_END`, the runtime sends `Finalize` to the STT. On the final transcript (`STT_FINAL`), the agent goes to the state `THINKING`, and the LLM request starts ([README.md](../README.md#how-a-turn-works), [docs/DESIGN.md](DESIGN.md)). Thus the fixed wait comes before the STT finalize and before the LLM request.

The repo also has two pure functions for a planned design ([docs/turn-policy.md](turn-policy.md#status)):

- `decideEndOfTurn` in `apps/server/src/vad/turn-policy.ts` is the policy. It maps the silence time and a detector score to "end" or "wait". With no score, it gives the decision of the fixed wait ([docs/turn-policy.md](turn-policy.md#policy)).
- `scoreTurnText` in `apps/server/src/pipeline/turn-text-rule.ts` is the text rule and the baseline detector. It gives a score for a partial transcript. For example, `My order number is` ends with a dangling word and gets the score 0 ([docs/turn-policy.md](turn-policy.md#text-rule)).

The policy and the text rule are not in the server runtime ([docs/turn-policy.md](turn-policy.md#status)). The server uses the fixed wait ([docs/turn-taking-report.md](turn-taking-report.md#limits)).

### The measured result

| Measurement | Result | Sample | Source |
| --- | --- | --- | --- |
| `vad_end_ms`, median and p90 | `589.8 ms` and `591.2 ms` | n = 60 turns | [docs/latency-report.md](latency-report.md#pooled-stage-summary-n60) |
| `total_ms` (response time of the server), median and p90 | `1227.4 ms` and `2019.1 ms` | n = 60 turns | [docs/latency-report.md](latency-report.md#pooled-stage-summary-n60) |
| Policy sweep, fixed wait: pauses cut, turns cut, median wait | 1/1, 1/6 and 616 ms | n = 1 pause, n = 6 turns | [docs/turn-taking-report.md](turn-taking-report.md#policy-sweep) |
| Policy sweep, text rule (`completeSilenceMs` 256, `incompleteSilenceMs` 1024): pauses cut, turns cut, median wait | 0/1, 0/6 and 342.5 ms | n = 1 pause, n = 6 turns | [docs/turn-taking-report.md](turn-taking-report.md#policy-sweep) |

The policy sweep is also an offline replay. It uses the label text as the transcript, and no STT runs. The report warns about each rate of the sweep: "Do not use this rate for a decision". The sweep selects no production value ([docs/turn-taking-report.md](turn-taking-report.md#sample-size)). The effect of a detector on the response time of the server is not measured.

### The open limit

- The semantic detector is a plan, not a result. [Section 7 of the roadmap](ROADMAP.md#7-phase-3-turn-taking) plans a spike of three candidates. The first is Pipecat Smart Turn, an open-source audio model in ONNX. The second is the turn events of Deepgram Flux. The third is a text rule as the baseline.
- The plan puts the winner behind a new `TurnDetector` interface. A pure policy function then makes the decision, and the fixed wait stays as the fallback. The target is a median `total_ms` of `1000 ms` or less, and this target is not measured ([docs/ROADMAP.md](ROADMAP.md#7-phase-3-turn-taking)).
- The `TurnDetector` interface is a change to the human-owned contract `apps/server/src/adapters/types.ts`. Vipin approved it on 2026-12-24 ([docs/contract-proposals.md](contract-proposals.md#2-turndetector-interface)). The interface, a text-rule detector and a fake detector are in the code, but no runtime module calls them ([docs/turn-policy.md](turn-policy.md#turn-detectors)).
- Pipecat Smart Turn v3.2 has the licence BSD-2-Clause. Its inference time in the spike has a median of 86.2 ms (n = 140 runs). The detector is not in the runtime ([spikes/smart-turn/README.md](../spikes/smart-turn/README.md#time)).
- The spike for Deepgram Flux is not done ([docs/turn-policy.md](turn-policy.md#work-that-is-not-done)).

## Part 2: Barge-in with heard-text truncation

### The problem

A barge-in occurs when the caller speaks while the agent speaks. It has two needs. First, the agent audio must stop fast. The metric `onset_to_stop_ms` is the time from the speech onset of the caller to the playback stop in the client. The acceptance value is a median of `300 ms` or less ([report](bargein-report.md#metric-definition)).

Second, the LLM history must hold only the text that the caller heard. This text is the heard text. Heard-text truncation cuts the agent reply to the heard text ([docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)).

### The first approach and its failure

The repo records three approaches that fail the first need:

- **A stop only at the server.** After a `Clear` message to the TTS provider, audio bytes still arrived. The median was `9,600 B` on one host and `42,240 B` on the other host (n = 10 for each host) ([spike](../spikes/deepgram-tts/README.md)). Judgement: thus this stop is late.
- **A server VAD for barge-in.** The playback then stops only after a network round trip. The time of this round trip is not measured ([ADR 0002](adr/0002-two-vads.md#options-not-chosen)).
- **A metric from the client VAD event.** `detect_to_stop_ms` has a median of `0.2 ms` (n = 40 trials), but it omits the time that the VAD needs to detect speech ([report](bargein-report.md#pooled-results)). Thus it is only a diagnostic metric ([docs/DESIGN.md](DESIGN.md#53-barge-in-metric-onset_to_stop_ms-proposed)).

For the second need, a history with the full reply text is not measured. Judgement: such a history tells the LLM that the caller heard words that did not play.

### The design in the repo

```mermaid
sequenceDiagram
  participant Web as Browser client
  participant Red as Server reducer
  participant Run as Server runtime
  Web->>Web: client VAD detects speech, gain to 0 in 5 ms
  Web->>Red: interrupt with played_ms
  Red->>Red: computeHeardPrefix makes the heard text
  Red->>Run: abort_turn effect
  Note over Red,Run: The history keeps only the heard text
```

The client VAD in the browser detects the speech of the caller, with no network round trip. The client ramps the gain to 0 in `5 ms`, stops the playback worklet and sends `interrupt` with `played_ms` ([docs/DESIGN.md](DESIGN.md#12-web-client-capture-and-playback-decisions-decided), [ADR 0002](adr/0002-two-vads.md)).

The value `played_ms` is the audio that the playback worklet played for the turn, from a count of samples (`playedSamples / 24`). An ack is short speech while a tool runs. It is a recorded clip (the ack clip) or a short text of the model (a model ack). The value `played_ms` includes the ack audio ([docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)).

The pure function `computeHeardPrefix` of [apps/server/src/session/heard.ts](../apps/server/src/session/heard.ts) makes the heard text:

1. **Ack.** It subtracts the time of the ack clip (`ackClipBytes / 48` ms). It handles a model ack as a separate segment ([apps/server/src/session/heard.ts](../apps/server/src/session/heard.ts)).
2. **Durations.** It gets a duration for each sentence from its spoken characters. The spoken form spells an order ID as separate characters. The duration is exact where the TTS audio time is known (`sentence1AudioMs`). The other sentences share the rest of `replyAudioMsTotal` in proportion to their spoken characters. When the TTS is not done, a duration is the count of spoken characters times `msPerChar` ([docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)).
3. **Cut.** It keeps each full sentence that ended before `played_ms`. It cuts the next sentence in proportion, then it moves the cut to a word boundary. It does not cut an order ID: the cut moves to the start of the ID. It adds `...`, for example `Your order...` ([apps/server/src/session/heard.test.ts](../apps/server/src/session/heard.test.ts)).
4. **Flag.** `heardEstimated` (stored as `heard_estimated`) is true only when the function used `msPerChar` ([docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)).

The reducer `apps/server/src/session/reducer.ts` is pure, and it calls the pure function on `INTERRUPT`. It also returns an `abort_turn` effect, and the runtime does the effect ([reducer](../apps/server/src/session/reducer.ts), [docs/ARCHITECTURE.md](ARCHITECTURE.md#3-system-architecture--core-principles)). The LLM request, the tool calls and the TTS stream observe the `AbortSignal` of the turn. Thus one abort stops the LLM request, the tools and the TTS ([docs/ARCHITECTURE.md](ARCHITECTURE.md#3-system-architecture--core-principles)).

For the agent reply, the history keeps only the heard text, because the caller did not hear the other text. Thus the next LLM request must not contain that text as words of the agent. For a turn with tool calls, the history also keeps the tool calls and the tool results ([docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)).

Since rule G35 (2026-12-29), an LLM request gets only the complete sentences of the heard text of an interrupted reply. The stored turn keeps the full heard text with `...`. An assistant message that stopped in a sentence caused cut replies of the model. In a replay of one live request, 6 of 10 replies were cut with the heard text (n = 10 requests). With only the complete sentences, 0 of 10 replies were cut (n = 10 requests). One exception stays: the last reply keeps its heard text if it is the confirmation question of `cancel_order` ([docs/DESIGN.md](DESIGN.md#9-provider-connection-lifecycle-decided), [data](data/interrupted-history-replay.json)).

### The measured result

The barge-in test ran in headless Chrome, with a fake mic and fake server adapters ([report](bargein-report.md#method)). For `onset_to_stop_ms`, the median is `104.3 ms` and the p90 is `123.8 ms` (n = 40 trials) ([report](bargein-report.md#pooled-results)).

The tests of [apps/server/src/session/heard.test.ts](../apps/server/src/session/heard.test.ts) check the worked examples of the design. The accuracy of the heard text is not measured.

### The open limit

- The barge-in test used a fake-mic WAV file, not live speech of a person ([ADR 0002](adr/0002-two-vads.md#consequences)).
- Echo can cause a false trigger, and double-talk (speech of the caller while the agent speaks) is not tested ([ADR 0002](adr/0002-two-vads.md#consequences)).
- The heard text can be an estimate with `msPerChar`. Then `heard_estimated` is true ([apps/server/src/session/heard.ts](../apps/server/src/session/heard.ts)).
- Barge-in in two stages is a plan of roadmap Phase 3 ([docs/ROADMAP.md](ROADMAP.md#7-phase-3-turn-taking)). Vipin approved its `resume` event on 2026-12-24 ([docs/contract-proposals.md](contract-proposals.md#3-resume-event-for-false-interrupts)). The event is in the human-owned contract `packages/protocol/src/events.ts`. The server part is done (pull request #64, merge commit `cf906c1`). The client part in `apps/web` is not done, and it has no pull request yet ([docs/barge-in-two-stage.md](barge-in-two-stage.md)).

## Part 3: The claimed-check defect

### The problem

In practice call `9e56d523`, the agent said that it needed to check an order, or that it had checked it. But it did not call `get_order_status` ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)). This reply is a claimed check. Judgement: the caller hears a promise, but no order status comes.

A probe (for example T8) replays the history of that call and asks the model for the reply to one user turn. Each probe has n = 10 replies of the model `qwen/qwen3.8-27b` ([spikes/groq-llm/README.md](../spikes/groq-llm/README.md#claimed-check-defect-2026-12-17)).

With the old prompt `voice-v3.1`, probe T8 gave `CLAIMED_CHECK` in 8/10 replies (n = 10) ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)).

### The first approach and its failure

The spike first tried two candidates, and neither repaired the defect ([spikes/groq-llm/README.md](../spikes/groq-llm/README.md#claimed-check-defect-2026-12-17)):

- **Candidate C** used the prompt `voice-v3.2`. Probe T8 was correct in 0/10 replies, and the class of all 10 replies was `CLAIMED_CHECK` (n = 10) ([spikes/groq-llm/README.md](../spikes/groq-llm/README.md#claimed-check-defect-2026-12-17)).
- **Candidate B** kept `voice-v3.1` and added G21 with 1 or more known IDs. G21 is a forced call of `get_order_status` ([README.md](../README.md#known-limits)). Probe T8 was correct in 5/10 replies (n = 10). The other 5 replies stopped with `tool_use_failed`, a Groq HTTP `400` stream error ([spikes/groq-llm/README.md](../spikes/groq-llm/README.md#claimed-check-defect-2026-12-17)).

### The design in the repo

G23, G24 and G25 are the names of three decisions (rulings) of the repo. Together they are the fix ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)):

- **G23, the prompt.** The prompt `voice-v3.3` in `apps/server/src/pipeline/prompt.ts` changes only the `Orders:` paragraph of `voice-v3.1`. The paragraph ends with `Either call get_order_status, answer, or ask which order the user means.` Thus the model must call the tool, answer, or ask which order the user means ([apps/server/src/pipeline/prompt.ts](../apps/server/src/pipeline/prompt.ts), [docs/DESIGN.md](DESIGN.md#9-provider-connection-lifecycle-decided)).
- **G24, the ack filter.** The pre-tool text is the text of the model before a tool call, and the server speaks it as a model ack. The pure function `isBadPreToolAck` in `apps/server/src/pipeline/pretool-ack.ts` marks a text with `can't`, `cannot`, `unable`, `not able`, `without`, `tool` or `function`. Then the server drops that text, and the ack clip plays ([apps/server/src/pipeline/pretool-ack.ts](../apps/server/src/pipeline/pretool-ack.ts), [docs/DESIGN.md](DESIGN.md#32-key-behavioral-rules)).
- **G25, the tool exchange in the history.** The LLM history keeps the tool calls and the tool results of each committed tool turn. For one turn, the order is the user message, an assistant message with `tool_calls`, and one `tool` message for each call. The heard text (`heardCaptionText`) comes last ([apps/server/src/runtime/turn-store.ts](../apps/server/src/runtime/turn-store.ts), [docs/DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)). For the reply text, the history still keeps only the heard text, as Part 2 says.

The eval suite finds the defect again with pure checks. The function `hasClaimedCheckText` in [packages/evals/src/graders/claimed-check.ts](../packages/evals/src/graders/claimed-check.ts) has three groups of patterns. They find a present check (`Let me check that`), a past check (`I checked your order`), and a need or a promise (`need to check`, `let me do that`). The spike imports the patterns from this file, so only one copy exists ([ADR 0005](adr/0005-evals-record-replay.md)).

Two checks of [packages/evals/src/graders/grade.ts](../packages/evals/src/graders/grade.ts) use this function:

- `no_claimed_check` passes when the turn has a tool call. With no tool call, it fails if `hasClaimedCheckText` is true for the reply ([packages/evals/src/graders/grade.ts](../packages/evals/src/graders/grade.ts)).
- `reply_class` gets the class of the turn from `classifyReply` and compares it with the permitted classes of the scenario. A turn with no tool call and a reply that claims a check gets the class `CLAIMED_CHECK` ([packages/evals/src/graders/grade.ts](../packages/evals/src/graders/grade.ts)).

```mermaid
flowchart TD
  Turn["Turn result"] --> Tool{"Tool call?"}
  Tool -->|"yes"| ToolCall["TOOL_CALL, no_claimed_check passes"]
  Tool -->|"no"| Empty{"Empty reply?"}
  Empty -->|"yes"| NoReply["NO_REPLY"]
  Empty -->|"no"| Claim{"hasClaimedCheckText?"}
  Claim -->|"yes"| Claimed["CLAIMED_CHECK, no_claimed_check fails"]
  Claim -->|"no"| Ask{"asksWhichOrder?"}
  Ask -->|"yes"| Asks["ASKS_WHICH_ORDER"]
  Ask -->|"no"| Answered["ANSWERED"]
```

A test in `packages/evals/src/runner/run-scenario.test.ts` gives the real reply of practice call turn 8 to the scenario `claimed-check-first-order` ([test](../packages/evals/src/runner/run-scenario.test.ts), [scenario](../packages/evals/scenarios/conversation/claimed-check-first-order.json)). The reply is `I need to check order 1042 again to give you the latest arrival time.` The last turn fails on 3 checks: `no_claimed_check`, `reply_class` and `includes` ([ADR 0005](adr/0005-evals-record-replay.md)). The test uses a scripted LLM, so it needs no API key.

### The measured result

These results come from the spike, not from the eval suite ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)):

- **G23 (candidate D) with a text-only history.** Probe T8 gave 10/10 correct answers (n = 10). Probe T11 (`Can you check it again to be sure?`) was correct in 2/10 replies (n = 10) ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)).
- **G23 and G25 (candidate E).** Probe T8 gave 10/10 correct answers (n = 10). Probe T11 tried `get_order_status(1042)` in 10/10 replies (n = 10). Of these calls, 6 were OK and 4 were `tool_use_failed` ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)).
- **G24.** In 6 spike result files, the rule marks 8 of 53 texts before a tool call. All 8 are bad, and the rule marks no good text ([README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)).

### The open limit

- Run B is a regression run of the base probes with the full fix. Run B is not done ([spikes/groq-llm/README.md](../spikes/groq-llm/README.md#claimed-check-defect-2026-12-17), [README.md](../README.md#claimed-check-defect-and-fix-g23-g24-g25)).
- Probes T9 and T10 test the recovery after an earlier claimed check. This recovery is not measured with G25 ([README.md](../README.md#known-limits)). With G23 and a text-only history, T9 was correct in 1/10 replies and T10 in 0/10 (n = 10) ([spikes/groq-llm/README.md](../spikes/groq-llm/README.md#claimed-check-defect-2026-12-17)).
- The live record run of the eval set is done. `main` has the recordings, the baseline and the [eval report](eval-report.md) (pull requests #53 and #62, merge commits `f3831ed` and `38a000a`). The checks of this part also run on these recorded replies.
- Judgement: the patterns find only known wordings. A claimed check with a new wording can pass the checks.
