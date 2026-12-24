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
- The `TurnDetector` interface is a change to the human-owned contract `apps/server/src/adapters/types.ts`. It is not in the code, and it waits for a decision ([docs/contract-proposals.md](contract-proposals.md#2-turndetector-interface)).
- Pipecat Smart Turn v3.2 has the licence BSD-2-Clause. Its inference time in the spike has a median of 86.2 ms (n = 140 runs). The detector is not in the runtime ([spikes/smart-turn/README.md](../spikes/smart-turn/README.md#time)).
- The spike for Deepgram Flux is not done ([docs/turn-policy.md](turn-policy.md#work-that-is-not-done)).
