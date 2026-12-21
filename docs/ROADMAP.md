# Roadmap v2: after the spec MVP

Date: 2026-12-21. Status: approved by Vipin on 2026-12-21.

This document replaces Phase 2 and Phase 3 of [ARCHITECTURE.md](ARCHITECTURE.md) section 10. Phase 0 (spikes) and Phase 1 (spec MVP) of that section are complete.

## 1. Baseline

- All 10 acceptance criteria of the spec pass. The evidence is in [README.md](../README.md).
- Response time (`total_ms`, server): median `1227 ms`, p90 `2019 ms` (n = 60 turns). Source: [latency-report.md](latency-report.md).
- Wait for end of speech (`vad_end_ms`): median `590 ms` (n = 60 turns). This is 48% of the median response time.
- Barge-in (`onset_to_stop_ms`): median `104.3 ms`, p90 `123.8 ms` (n = 40 trials). Source: [bargein-report.md](bargein-report.md).

## 2. Goal

The repo measures speed. It does not measure if the agent gives correct answers. The roadmap adds proof in three areas:

1. **Measured quality.** An eval suite gives a score to the answers, the speech and the turn-taking of the agent.
2. **Faster turn-taking.** A semantic end-of-turn detector decreases the fixed wait for end of speech.
3. **Operation as a product.** Traces, cost for each call, a load test and a public demo.

Each phase ends with a measured result. A phase is complete only when its result is in the repo.

## 3. Phases

| Phase | Work | Result at the end |
| --- | --- | --- |
| 0. Freeze v1 | Close pull request #5 (UI redesign). Do the practice call and the demo video. Tag `v1.0-spec`. | The spec deliverable is safe before new work starts. |
| 1. Eval suite | Five eval sets and a CI gate. | `docs/eval-report.md` with a scorecard. CI fails on a regression. |
| 2. Observability | Traces, a live latency waterfall, a call inspector, cost for each call. | Cost per minute of a call. A trace of one turn in the README. |
| 3. Turn-taking | A semantic end-of-turn detector. Barge-in that ignores short acknowledgements and resumes after a false interrupt. | Median response time before and after, at an equal or lower false-cutoff rate. The false-interrupt rate. |
| 4. Agent depth | A help-article search tool, an action tool with spoken confirmation, a structured call summary. | Tool-selection accuracy and answer faithfulness, from the eval suite. |
| 5. Production | Docker image, session token, rate limit, graceful shutdown, load test, public demo. | The maximum number of concurrent calls on one core. A live URL. |
| 6. Presentation | README for a 30-second scan, demo video v2, a technical article. | The final package. |

If time is short, do Phases 0, 1, 3 and 6. They give most of the value.

## 4. Phase 0: freeze v1

1. Complete the barge-in comparison of `main` and `feat/ui-redesign`. Pull request #5 has an open STOP until this comparison is complete.
2. Run the `/unslop` audit on `apps/web`. `AGENTS.md` asks for it before the merge of a UI change.
3. Merge pull request #5 after Vipin approves it.
4. Do one practice call with real adapters. Save the `GET /sessions/:id` output.
5. Record the demo video (2 to 3 minutes). Put the link in `README.md`.
6. Tag the commit `v1.0-spec`.

Steps 3 to 6 need Vipin.

## 5. Phase 1: eval suite

### 5.1 Design

- The suite is a new workspace package, `packages/evals`.
- A scenario is a data file. It contains the user turns, the seeded tool data and the expected results.
- The runner drives the real `SessionRuntime` at text level. It uses fake VAD, STT and TTS adapters, the real tool executor, and the LLM under test. Thus the suite measures the product logic (tool choice, ack filter, failover, history) and not a copy of it. The task plan of E5 will confirm this design.
- **Record and replay.** A replay adapter saves each LLM response in a cache file. CI replays the cache, so CI needs no API key.
- **Deterministic graders first.** A judge model gives a score only where a rule cannot decide.
- **Live runs start by hand.** A live run makes new requests only for scenarios that are not in the cache.
- The report is `docs/eval-report.md`. A baseline file is in the repo. The command exits with an error if a score falls below the baseline.

### 5.2 Eval sets

| Eval set | What it measures | Grader |
| --- | --- | --- |
| Conversation (about 40 scripted multi-turn scenarios) | Correct tool call and arguments, memory of earlier turns, no claimed check, no invented status, short replies with no markdown | Deterministic rules, and a judge model for faithfulness to the tool result |
| Simulated caller | A model plays a caller with a goal and a persona (impatient, changes the order, off-topic, prompt injection) | Goal completion |
| Speech | Word error rate and order-ID accuracy on labeled clips, clean and with noise at 20, 10 and 5 dB SNR. A TTS round trip (TTS, then STT) finds garbled speech | Deterministic |
| Turn-taking | False-cutoff rate against wait time on labeled pauses. False barge-in rate on short acknowledgements, coughs and echo | Deterministic, from the Audacity labels |
| Latency gate | The 20-turn bench, compared with a committed baseline | Threshold |

### 5.3 Tasks

Each task is one module. Each task gets its own plan with files and tests, and waits for approval.

| Task | Module | Output |
| --- | --- | --- |
| E1 | Quota measurement (spike) | A table of the request and token limits of each model. The size of the live sets. |
| E2 | Package skeleton | `packages/evals` with the scenario schema, the loader and a list command. |
| E3 | Deterministic graders | Pure functions. The reply classes of spike `task3e` move into the package. |
| E4 | Replay LLM adapter | An `LlmAdapter` wrapper with record mode and replay mode. |
| E5 | Text-level runner | Scripted user turns through `SessionRuntime`. One result record for each turn. |
| E6 | Report and baseline | `docs/eval-report.md`, the baseline file, the exit code, the `pnpm eval` command. |
| E7 | Conversation set | About 40 scenarios, the first live run and the committed cache. |
| E8 | CI gate | A CI job that runs the suite in replay mode. |
| E9 | Judge and simulated caller | A faithfulness grader and the caller personas. |
| E10 | Speech set | A pure noise-mix function, a pure WER function, order-ID accuracy, the TTS round trip. |
| E11 | Turn-taking set | A sweep of the silence threshold on the labeled fixtures. It needs no API key. |
| E12 | Latency gate | A comparison of a bench run with the baseline. |

### 5.4 Limits

- The Groq free tier allows 100 requests per day for `qwen/qwen3.8-27b` in each organization (429 body, 2026-12-17). The cache and E1 keep the live runs below this limit.
- The judge model and the caller model must not be the model under test.

## 6. Phase 2: observability

- **Traces.** A new module maps the marks of `metrics/turn-timer.ts` to OpenTelemetry spans: one trace for each call, one span for each turn and each stage. The OTLP export is off by default.
- **Live latency waterfall.** The call screen shows the stage times of each turn from the `turn_metrics` event.
- **Call inspector.** The saved-session page shows a timeline for each turn, the transcript, the tool calls and the errors. Audio replay uses an optional local WAV record that is written off the hot path.
- **Cost.** The server stores STT seconds, LLM tokens and TTS characters for each turn. A price table in the config gives the cost of each call.

## 7. Phase 3: turn-taking

1. A spike measures three candidates on the turn-taking eval set:
   - an open-source audio model in ONNX (Pipecat Smart Turn) on `onnxruntime-node`;
   - the turn events of Deepgram Flux;
   - a text rule on the partial transcript, as the baseline.
2. The winner goes behind a new `TurnDetector` adapter interface. A pure policy function maps the silence time and the detector score to the end-of-turn decision. `vad/segmenter.ts` stays pure. The fixed wait of today stays as the fallback.
3. Barge-in gets two stages. On speech onset, the client pauses the playback. The interrupt is committed only when the speech is long enough. After a false interrupt, the playback resumes.
4. Target (not measured): median `total_ms` of `1000 ms` or less, at an equal or lower false-cutoff rate.

## 8. Phase 4: agent depth

- **Help-article search tool.** A small help corpus is in the repo. A local embeddings model in ONNX runs in the server process, with no API key. The task measures the retrieval hit rate and the added latency.
- **Action tool with confirmation.** The agent must repeat the order ID and get a spoken "yes" before it calls the tool. The eval target is zero actions without confirmation.
- **Call summary.** After `call_ended`, one LLM request writes a structured summary (intent, orders, result, follow-up) to SQLite, off the hot path.
- The conversation set grows: tool selection across three tools, faithfulness to the articles, and prompt injection.

## 9. Phase 5: production

- **Container.** A multi-stage Dockerfile and a compose file. A readiness endpoint. On `SIGTERM`, the server accepts no new sessions and lets the open calls end.
- **Abuse protection.** A signed session token with a short life, an origin check, a rate limit for each IP address, and a maximum number of concurrent sessions.
- **Load test.** A Node script starts N sessions on fake adapters with real-time audio. It measures event-loop lag, frame lateness and memory. Silero inference moves to a worker pool. The result goes into `docs/capacity-report.md`.
- **Public demo.** A free host with HTTPS and a daily call limit. Vipin decides the key policy at the start of this task.

## 10. Phase 6: presentation

- The top of the README shows a demo GIF, the live link, the main measured numbers and the eval scorecard.
- Demo video v2 shows the new turn-taking and the call inspector.
- A technical article in `docs/` explains the hard problems: end-of-turn detection, barge-in with heard-text truncation, and the claimed-check defect.
- A README section explains the trade-off between WebSocket and WebRTC transport.

## 11. Proposed changes to human-owned contracts

Each task plan gives the exact schema before an edit. No contract changes without approval.

| Contract | Change | Phase |
| --- | --- | --- |
| `apps/server/src/adapters/types.ts` | Usage fields on STT and TTS results, for cost. The LLM `done` event already has `usage`. | 2 |
| `apps/server/src/adapters/types.ts` | A new `TurnDetector` interface. | 3 |
| `packages/protocol` | A resume event for false interrupts. | 3 |
| `packages/protocol` | A session token in the WebSocket URL. | 5 |

## 12. Rules that stay

- The zero-cost rule: no payment card on a provider account.
- Each new model or provider starts with a spike.
- No test requires an API key. Live evals and the bench are not tests.
- All rules in `AGENTS.md` and `.agents/rules/` apply to each task.

## 13. Not in this roadmap

Telephony, speech-to-speech models, multi-language, WebRTC transport and horizontal scale. The spec excludes most of them.

## 14. Later options

- A full comparison of Deepgram Flux with Silero and Nova-3.
- A fully local mode with no API keys.
- Tools from MCP servers.
- An early LLM request before the end of turn is confirmed. This doubles the request count, so the Groq limit is a problem.
