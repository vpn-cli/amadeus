# Architecture decision records

An architecture decision record (ADR) describes one main design decision of this repo. Each ADR gives the context, the decision, the options that were not chosen and the consequences. Each number in an ADR has a source file in this repo, and the ADR names that file and line. If the repo has no measurement for a claim, the ADR says "not measured". Text marked "judgement" is an opinion, not a measured fact.

| Number | Title | Status | Date |
| --- | --- | --- | --- |
| 0001 | [WebSocket transport with raw PCM16 frames](0001-websocket-pcm-transport.md) | Accepted | 2026-12-23 |
| 0002 | [Two VADs: Silero on the server for turns, vad-web in the browser for barge-in](0002-two-vads.md) | Accepted | 2026-12-23 |
| 0003 | [Functional core and imperative shell for the session](0003-pure-session-reducer.md) | Accepted | 2026-12-23 |
| 0004 | [Sentence chunks into a pre-warmed TTS socket, with provider hosts in India](0004-sentence-tts-prewarm.md) | Accepted | 2026-12-23 |
| 0005 | [Text-level evals through the real runtime, with record and replay of LLM responses](0005-evals-record-replay.md) | Accepted | 2026-12-23 |

## Technical article

The article [Three hard problems of a real-time voice agent](../article-hard-problems.md) explains end-of-turn detection, barge-in with heard-text truncation and the claimed-check defect. Each number in the article has a link to its source file in this repo.
