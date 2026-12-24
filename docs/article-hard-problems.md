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
