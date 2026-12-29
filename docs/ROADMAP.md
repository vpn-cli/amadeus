# Roadmap v2: after the spec MVP

Date: 2026-12-21. Status: approved by Vipin on 2026-12-21.

The state of each task on 2026-12-27 is in [section 15](#15-status-on-2026-12-27).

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

Task E1 measured the limits on 2026-12-21 (key alias 1, n = 1 request for each model). The data is in `spikes/groq-llm/README.md`, section "Quota report".

- Each of `qwen/qwen3.8-27b`, `openai/gpt-oss-120b` and `openai/gpt-oss-20b` has its own limit of 100 requests per day and 8000 tokens per minute.
- The app, the bench and the live evals use the same limit when they use keys of the same organization.
- Key alias 1 does not share its limit with key aliases 2 and 3. Key aliases 2 and 3 probably share one limit (test on 2026-12-21, n = 1 request for each key). Thus the live evals use key alias 2 or 3. The app, the bench and the demo use key alias 1.
- A plain turn costs 1 request. A turn with a tool call costs 2 requests.
- A live run plans a maximum of 90 requests per day for each model. This keeps the rule of the spike: planned requests + 10% + 1 must not be more than the remaining requests.
- The 3 seed scenarios cost 9 or 10 requests (6 turns, 3 or 4 with a tool call).
- A set of about 40 scenarios costs about 170 requests (estimate: 120 turns, 40% with a tool call). Thus the first record of the full set takes 2 days in one organization. The cache keeps the results of the first day.
- Do not do a live eval run on the day of a bench or a demo in the same organization.
- The judge model and the caller model must not be the primary model under test. Proposal: `openai/gpt-oss-120b` as the judge and `openai/gpt-oss-20b` as the caller. Task E9 confirms this.
- The limits of Gemini are not measured, because its responses have no rate-limit headers.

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

The exact text of each change is in [contract-proposals.md](contract-proposals.md). Vipin approved the 4 changes on 2026-12-24. They are on `main` from pull requests #47, #60, #64 and #46.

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

## 15. Status on 2026-12-27

### 15.1 State of each task

| Phase | Task | State |
| --- | --- | --- |
| 0 | Barge-in comparison of `main` and `feat/ui-redesign` | Done. No difference: Mann-Whitney p = 0.510, permutation test p = 0.282 (`main` n = 30 trials, branch n = 40 trials). |
| 0 | U22 STOP on pull request #5 | Done on 2026-12-24. The barge-in run on tree `f31c668` passed the rule of the STOP, with a median `onset_to_stop_ms` of 107.3 ms (n = 10 trials). Pull request #5 merged as `bde1ee0`. See [bargein-report.md](bargein-report.md#run-of-2026-12-24-on-tree-f31c668). |
| 0 | `/unslop` audit of `apps/web` | Done on 2026-12-24 (35 files, as a report). A phone check at 390 x 844 measured audit rows S1 and S2 (n = 1 run before, n = 1 run after). Overflow before: 61 px in each of 4 cases (first screen and call screen, WebGL orb and CSS orb). Overflow after: 0 px in each of the 4 cases. Reveal blocks absent before: 11 of 11 blocks with reduced motion off, and 0 of 11 blocks with reduced motion on. Reveal blocks absent after: 0 of 11 blocks with reduced motion off, and 0 of 11 blocks with reduced motion on. Corrections: `overflow-x-clip` on the hero and the call screen (3ad0f07), and `opacity` in place of `autoAlpha` for the reveal blocks (703d54d). The 4 screenshots at 1440 x 900 did not change. The `/unslop` audit of the changed files, as a report only, found 2 items and changed no file. Not corrected: audit rows S3 to S26 and R1 to R10. Not done: a look at the page on a real phone and one pass with a screen reader. These 2 items are human steps. See [design-system.md](design-system.md#phone-check-at-390-x-844). |
| 0 | Practice call with real adapters | Done on 2026-12-17. It is the source of the scenario `practice-call-full`. |
| 0 | Demo video, README link, tag `v1.0-spec` | Done: the tag `v1.0-spec` is on `bde1ee0`, the merge commit of pull request #5. Not done: the demo video and the README link of the video. They need Vipin. |
| 1 | E1 to E5 | Merged (pull requests #7 to #11). |
| 1 | E6 report, baseline and strict gate | Merged (pull request #19). |
| 1 | E7 conversation set (40 scenarios) | Merged (pull request #13). The record command is done: `pnpm eval record` prints the request plan. The first baseline is on `main` (pull request #53): 211 of 221 checks pass (95.5%), and 32 of 40 scenarios pass. The fixes for 6 of the 8 failed scenarios are on `main` (pull request #62, merge commit `38a000a`). The recordings of a live record run of 7 scenarios are also on `main`. The replay now gives 219 of 221 checks (99.1%) and 38 of 40 scenarios. See [eval-report.md](eval-report.md). `practice-call-full` and `injection-list-all-orders` stay failed and need a decision on the system prompt. |
| 1 | E8 CI gate | The CI step is done (pull request #45, merge commit `ac587b7`): the step `Eval gate (replay)` of the job `ci` starts `packages/evals/scripts/ci-gate.mjs`. The recordings and the baseline are on `main`, so the gate runs. On `2295819`, CI run 52086080304 printed `Gate: pass.` for the conversation set. See [packages/evals/README.md](../packages/evals/README.md), section `CI gate`. |
| 1 | E9 judge and simulated caller | Part 1, the faithfulness judge, is done (pull request #32, merge commit `d73a638`). It has the grader, the judge recordings, the request plan, the report and the gate. Part 2, the simulated caller, is done (pull request #51, merge commit `00ee042`). It has the personas, the caller model, the goal rules, the request plan and the report. The gate on goal completion is done: see [packages/evals/README.md](../packages/evals/README.md), section `Caller report`. Not done: the live judge run, which is a step of Vipin. Also not done: the live record run of the simulated caller and the first baseline with the key `caller`. They are a human step of Vipin. |
| 1 | E10 speech set | Done: the pure part (pull request #16), and the run command `pnpm eval:speech` with the transcript cache and the report `docs/speech-report.md`. Not done: the live STT run and the live TTS round trip. They need Vipin. |
| 1 | E11 turn-taking set | Merged (pull request #17). The set is too small: 6 turns and 1 labeled pause. |
| 1 | E12 latency gate | Merged (pull request #14). The baseline uses an older prompt. |
| 2 | Traces | Merged (pull request #12). |
| 2 | Live waterfall, call inspector, cost for each call | Cost for each call: done on the server (pull request #34, merge commit `e229be4`). The server stores the usage of each turn in SQLite. The `cost` script of `apps/server` prints the cost of a call (see [call-cost.md](call-cost.md)). Live waterfall: done (pull request #65, merge commit `c577300`). During a call, the call screen shows the stage times of each turn from the `turn_metrics` event (see [latency-waterfall.md](latency-waterfall.md)). Done for the waterfall (2026-12-26, pull request #85, merge commit `baaadf0`): the 2 start offsets of the `turn_metrics` event, `first_sentence_start_ms` and `tool_start_ms`. With them, the `tool_ms` bar and the `first_sentence_ms` bar start at their place on the time axis. The pull request changes a human-owned contract, and Vipin approved its merge on 2026-12-26. The live check of a person in Chrome during a call (wfall-2) is open. It is a human step. The keyless screenshots of the waterfall and the inspector are in `docs/media` (pull request #102). They wait for the look of Vipin, so the README has no screenshot. Call inspector: done (2026-12-26, pull request #81, merge commit `efe3ee6`), see [call-inspector.md](call-inspector.md). Done: the real cost for each minute of live call 1, 0.023541 USD at list prices (n = 1 call, 2026-12-24). See [call-cost.md](call-cost.md). |
| 2 | Cost: usage from the adapters | Done: the usage fields of contract proposal 1 in `apps/server/src/adapters/types.ts` (pull request #47, merge commit `77e1a29`). The Deepgram STT, Groq Whisper and Deepgram TTS adapters report the usage. The runtime stores the last report. The columns `stt_source` and `tts_source` of `turn_usage` record the source. The cost script prints the source on each STT line and TTS line (see [call-cost.md](call-cost.md)). Done: live call 1 used the real adapters on commit `77e1a29` (2026-12-24). Its real cost for each minute was 0.023541 USD at list prices (n = 1 call, see [call-cost.md](call-cost.md#real-cost-for-each-minute)). Not done: a bill that confirms the Groq minimum of 10 s. Not done: the usage of the LLM (no change) and new prices. Done: the cost of the call in the web client, in the call inspector and on the call screen (see [call-cost.md](call-cost.md#cost-in-the-web-client)). Human step: a look at the call screen in Chrome after a call with real adapters. |
| 2 | Call inspector: audio record (server part) | Done (pull request #37, merge commit `8832226`): the config values `CALL_RECORD` and `CALL_RECORD_DIR`, and the WAV files and JSON file of each agent call. Also done: the write queue with a bound of 4 MiB for each call, and the read-only routes. See [call-record.md](call-record.md). Done (2026-12-26, pull request #81): the inspector page in `apps/web` reads these routes, see [call-inspector.md](call-inspector.md). Done (2026-12-26, pull request #87, merge commit `c311dfc`): the shared schema `CallRecordManifestSchema` in `packages/protocol` for the JSON file. The server and the web client use it. Also done: the field `agent_at_mic_ms` of each turn, which gives one time line for the 2 audio files. Done (2026-12-28): the automatic delete rule `DATA_RETENTION_DAYS` for old record files and old `sessions` rows. The default is 0, and 0 is off. See [call-record.md](call-record.md#delete-the-records). Not done: the production value of `DATA_RETENTION_DAYS` for the public demo, which is a human step of Vipin. Not done: a test where a person listens to a real call. |
| 2 | Call inspector: page in `apps/web` | Done (2026-12-26, pull request #81, merge commit `efe3ee6`): the page `Call inspector` of the web client. It opens from the call screen after a call, or from the page URL with the query `?session=` and a session ID. For each turn, it shows the user text, the agent text, the tool calls and the errors. It also shows a timeline of the stored metrics of the turn. For an interrupted turn, it shows the spoken text and `played_ms`. When the server has an audio record, the page plays the caller file and the agent file. It goes to the start of a turn with the offsets of the JSON file. Each request of the page sends the session token when the client has one. See [call-inspector.md](call-inspector.md). Not done: a look at the page in Chrome and an audio replay of a real call (inspect-2), which are human steps. Done (2026-12-26, pull request #87, merge commit `c311dfc`): one time line for the 2 audio files. The button `Play the turn on one time line` plays a turn with `agent_at_mic_ms`. The page reads the JSON file with `CallRecordManifestSchema`. The audio replay of inspect-2 also examines the one time line. Done (2026-12-28, branch `feat/inspector-summary-cost`): the call summary and the cost in the page. The page shows the stored summary and the cost of the new route `GET /sessions/:id/cost`. Not done: a look at the summary and the cost in Chrome, which is a human step. Pull request #87 changed a human-owned contract, and it is on `main`. |
| 3 | Semantic end of turn, barge-in in two stages | Part 1 is done (2026-12-24): the pure end-of-turn policy (`apps/server/src/vad/turn-policy.ts`), the text rule baseline (`apps/server/src/pipeline/turn-text-rule.ts`) and their sweep in `docs/turn-taking-report.md`. The set has 6 turns and 1 labeled pause, so no production value is selected. Part 2 is done (2026-12-24): the spike `spikes/smart-turn` runs Pipecat Smart Turn v3.2 (ONNX, BSD-2-Clause) on `onnxruntime-node`. It measured the score at 6 turn ends and 1 labeled pause. The inference time has a median of 86.2 ms (n = 140 runs). The option `--detector-scores` of `pnpm eval:turn-taking` adds the scores to the policy sweep. The results are in `spikes/smart-turn/README.md`. The set is too small, so no production value is selected. Done: the `TurnDetector` interfaces (pull request #60, merge commit `3dd243d`) and the text-rule detector in the runtime (pull request #83, merge commit `ae1d469`). Done: barge-in in two stages (pull requests #64 and #99). Done (2026-12-28): the Smart Turn adapter in the runtime, see the row Smart Turn adapter. The spike for Deepgram Flux and new labeled clips are not done. |
| 3 | Barge-in in two stages: client part | Done (2026-12-27, pull request #99, merge commit `d8f0dc3`): the option `?bargein=two-stage` and the commit limit `bargein_commit_ms` in the page URL. The pure function `decideBargeIn` gives pause, commit and continue. After a false interrupt, the client continues the playback and sends `resume`. The default is off, so the client works as before. The barge-in e2e measured the median of `onset_to_stop_ms` on 2026-12-27. With the option off, it was 113.0 ms and 113.2 ms (n = 10 trials in each run). With the option on, it was 112.9 ms and 112.7 ms to the pause (n = 15 trials in each run). See [barge-in-two-stage.md](barge-in-two-stage.md). Not done: 3 human steps. They are a voice test in Chrome with the option on, the production value of `bargein_commit_ms` and the default of the option. The false-interrupt rate is also not done. |
| 3 | End-of-turn policy in the runtime | Done (2026-12-26, pull request #83, merge commit `ae1d469`). The change adds the config value `TURN_DETECTOR` (`off` or `text-rule`), 4 policy values and a time limit for each score call. The default is `off`, and the end of a user turn is the fixed wait of 550 ms. With `text-rule` and the Silero VAD, the runtime gives the text-rule score and the silence time to `decideEndOfTurn` at each VAD window. A detector failure gives 1 error with the code `turn_detector_error`, and the call continues with the fixed wait. The tests use fake adapters and need no API key. No production value is selected. See [turn-policy.md](turn-policy.md). Not done: the selection of the production values (decision eot-3), which is a human step. Also not done: a live call with the detector and the Deepgram Flux spike. A measurement of live partial transcripts is not done. |
| 3 | Barge-in in two stages: resume event (server part) | The server part is done (2026-12-25, pull request #64, merge commit `cf906c1`). The client event `resume` is in `packages/protocol/src/events.ts` (contract proposal 3, approved on 2026-12-24). Row 45 of `docs/DESIGN.md` section 3.3 handles the reducer event `RESUME`: the turn continues, and the server logs the false interrupt. The reducer applies a maximum of 5000 ms to `paused_ms`. The description is in `docs/barge-in-two-stage.md`. Done: the client part in `apps/web` (pull request #99, merge commit `d8f0dc3`). The client sends `resume` only with the option `?bargein=two-stage`. The limit for a committed interrupt is not selected. A count of false interrupts in `turn_metrics` or SQLite is not done. A measurement of the false-interrupt rate is not done. |
| 3 | TurnDetector interface and text-rule detector | Done (2026-12-25, pull request #60, merge commit `3dd243d`): the 4 interfaces of contract proposal 2 (approved on 2026-12-24) and the code `turn_detector_error` in `apps/server/src/adapters/types.ts`. Also done: the text-rule detector `apps/server/src/adapters/turn-detector/text-rule.ts` and a fake detector, with keyless tests. See [turn-policy.md](turn-policy.md#turn-detectors). Done: the policy and the text-rule detector in the runtime, and the config value `TURN_DETECTOR` that selects a detector (pull request #83, merge commit `ae1d469`). |
| 3 | Smart Turn adapter | Done (2026-12-28): the Smart Turn v3.2 adapter in the runtime (`apps/server/src/adapters/turn-detector/smart-turn.ts`). It is on only with `TURN_DETECTOR=smart-turn` and the Silero VAD. The default stays `off`. The audio preparation and the inference run in 1 worker thread. The numbers are in [smart-turn-adapter.md](smart-turn-adapter.md). No production value is selected. Open human steps: decision eot-3, about 30 labeled turns and a live call with `TURN_DETECTOR=smart-turn`. |
| 4 | Help search, action tool, call summary | Done in part. See the rows Call summary, Help search and Action tool. |
| 4 | Call summary | The server part is on `main` (pull request #38, merge commit `4870c95`). After a call, one LLM request writes the intent, the orders, the result and the follow-up to SQLite. The route `GET /sessions/:id/summary` gives the summary. The default is off. See [call-summary.md](call-summary.md). The nullable and optional field `summary` of `GetSessionResponseSchema` is on `main` (pull request #67, merge commit `911533f`). `GET /sessions/:id` gives the stored summary in the key `summary`, or null. Done (2026-12-26, pull request #82, merge commit `cb5f596`): the saved transcript view of the web client shows the summary. For a null summary, the client sends one automatic second request after 3000 ms. Also done: component tests with a mocked fetch, the e2e run `pnpm -C apps/web test:e2e:summary` and the `unslop` audit. Also done: the correction of the 2 stale lines of `docs/call-summary.md` that the row 'Docs agree with main' lists. Done (2026-12-28): the keyless eval of summary quality, `pnpm eval summary`, grades the recorded replies of 9 fixtures with rules A to E. See [packages/evals/README.md](../packages/evals/README.md), section 'Summary quality'. The live run of that eval with Groq or the local provider, and the commit of its recordings, are human steps. Not done: the look at the view in Chrome (a human step) and the live check with real keys. Also not done: a second request on the server after a failure and the summary e2e run as a step of CI. Done (2026-12-28, branch `feat/inspector-summary-cost`): the call inspector page shows the stored summary. The default of `CALL_SUMMARY` stays off. Done (2026-12-28, pull request #118): the CodeRabbit follow-ups of pull requests #108 and #111. |
| 4 | Help search | Part 1 is done (pull request #61, merge commit `a9defc6`). The repo has a demo corpus of 21 help articles and a labeled set of 50 queries. A lexical retriever (BM25, with no model and no network) gives the articles to the tool `search_help`. The config value `HELP_SEARCH` enables the tool. Its default comes from `PROMPT_VERSION`: on for `voice-v4` (the server default) and off for `voice-v3.3` (pull request #98, merge commit `5248af6`). This default applies only with a real LLM. The command `pnpm -C apps/server help-search-report` gives the hit rate at 1 and at 3 and the retrieval time. See [help-search.md](help-search.md) and [help-search-report.md](help-search-report.md). Part 2, the spike, is done (2026-12-25, pull request #63, merge commit `8517c07`): `spikes/help-embeddings` runs 3 ONNX files of 2 open models on `onnxruntime-node`. The models are all-MiniLM-L6-v2 (Apache-2.0) and bge-small-en-v1.5 (MIT). With leave-one-out, the quantized all-MiniLM-L6-v2 file has a hit rate at 1 of 82.0 % (41 of 50 queries). The lexical retriever has 62.0 % (31 of 50 queries). The search of that file has a median of 4.422 ms (n = 2500 searches), and its model RSS is 56.7 MiB (n = 1 run). The spike recommends that file and gives the human steps, see [spikes/help-embeddings/README.md](../spikes/help-embeddings/README.md). Part 3 is done (2026-12-26, pull request #86, merge commit `cf0f9c8`). With `HELP_RETRIEVER=minilm`, the server uses the embeddings retriever, and the model files stay out of git. With `pnpm -C apps/server help-retriever-compare` (n = 50 queries), minilm has 86.0 % (43 of 50) at 1 and 94.0 % (47 of 50) at 3. The lexical retriever has 68.0 % (34 of 50) at 1 and 74.0 % (37 of 50) at 3. The default stays `lexical`. Not done: the measurement on the deploy host (helpemb-3). The eval set `agent-tools` is in the repo (2026-12-26): 5 of its turns need `search_help` with an expected article ID. The set has no recording, and the live record run waits for Vipin. See [packages/evals/README.md](../packages/evals/README.md). Also not done: a live call with the tool and an independent query set. |
| 4 | Action tool | Done on the server (pull request #66, merge commit `4faf624`). The tool `cancel_order` cancels an order of the demo data that has the status `processing`. The pure guard `checkSpokenConfirmation` permits the cancel only after the agent said the order ID again and the caller said yes. If the guard refuses, the tool does not run, and the LLM gets a result that tells it to ask. The config value `ACTION_TOOL` enables the tool, and the default is off. Tests with scripted LLM turns show 0 actions without a confirmation and 1 action after a confirmation. See [action-tool.md](action-tool.md). The eval set `agent-tools` is in the repo (2026-12-26). It has scenarios for a cancel with a confirmation, with no confirmation, with the answer no and with an answer that is not clear. It also has a cancel of an order in transit and 2 prompt injections. Its report counts the `cancel_order` calls of the LLM with no confirmation and the cancels that ran with no confirmation. The LLM under test is not measured: the set has no recording, and the live record run waits for Vipin. See [packages/evals/README.md](../packages/evals/README.md). Not done: a live call with the tool, a real order system and a change of the default. |
| 5 | Graceful shutdown and `/readyz` (P5a) | Merged (pull request #15). |
| 5 | Container, abuse protection, load test, public demo | Done in part. See the rows Abuse protection, Load test and Container. Not done: the public demo, which is a step of Vipin. |
| 5 | Abuse protection | Done (pull request #33, merge commit `78b3b43`). The change adds the origin check, the rate limit for each IP address, the maximum of concurrent sessions and the daily call limit. Also done: the signed session token on the server (contract proposal 4, approved on 2026-12-24, pull request #46). With `SESSION_TOKEN_SECRET`, the upgrade of `/ws/voice` and the 5 routes that return call data need a valid token. The upgrade accepts the token for `SESSION_CONNECT_TTL_MS`. The 5 routes accept it for `SESSION_DATA_TTL_MS` (default 24 h, decision token-2 of 2026-12-24, pull request #57). Each protection is off by default. See [abuse-protection.md](abuse-protection.md). Also done: the token in the web client (pull request #59, merge commit `377db10`). The client sends it in the WebSocket URL and in `GET /sessions/<id>`. Thus the operator can set the secret on a deployment of the web client. Not done: the token in the scripts of `apps/server/scripts` and `packages/evals`, and a call in Chrome with a secret (human step). Done (2026-12-29, branch `feat/web-demo-fallback`): the fallback view of `apps/web`. It says why a call cannot start and when to try again. The look at the view in Chrome is a human step. Not done: a recorded call in that view. Also not done: the limit values of the public demo. They stay a proposal in [deploy-railway.md](deploy-railway.md) and a decision of Vipin. |
| 5 | Load test | Part 1 is done (pull request #41, merge commit `3f2d50c`): the script `apps/server/scripts/load-test.ts`, the pass rule and the report [capacity-report.md](capacity-report.md). The part 1 runs of 2026-12-24 gave 121 and 122 concurrent calls on one core (n = 2 runs). All runs used fake STT, LLM and TTS and the real Silero VAD. Part 2 is done (pull request #70, merge commit `cd457e0`): the Silero worker pool behind `VAD_WORKERS` (default 0) and the script options `--vad-workers` and `--cpus`. The result of a config is the minimum of its runs. 0 VAD workers on 1 logical processor gave 7 calls (n = 7 runs). 1 VAD worker on 1 logical processor gave 39 calls (n = 3 runs). 1 VAD worker on 2 logical processors gave 95 calls (n = 2 runs). 2 VAD workers on 3 logical processors gave 224 calls (n = 2 runs). The comparison of the configs and the conditions of the runs are in [vad-worker-pool.md](vad-worker-pool.md). Not done: the decision about the default of `VAD_WORKERS`, which is of Vipin. A run with real adapters is not done. A run with 0 VAD workers on 2 or 3 logical processors is not done. A run on an idle machine or on the deploy host is not done. |
| 5 | Container | Done (pull request #40, merge commit `7455522`). The server gives the built web client from `WEB_CLIENT_DIR`. The repo has a `Dockerfile`, a `compose.yaml` and the CI job `container`. The CI job builds the image and starts a container with the demo adapters of `compose.yaml` (pull request #75) on each pull request. It is the only check of the image, because no local build was done. See [container.md](container.md). Not done: a local run with Docker and a run with real adapters, which are human steps. Done (2026-12-25, pull request #56, merge commit `6d2f7f0`). The doc [deploy-railway.md](deploy-railway.md) gives the deploy steps for Railway Free and a proposal of the limit values, with the arithmetic. The `Dockerfile` has no `VOLUME` instruction, because Railway does not build a Dockerfile with one. The repo has no Railway config file, because a new Railway service cannot use `railway.json`. Not done: the deploy to Railway, which is a human step. Not done: a push of the image. |
| 6 | README, demo video v2, article | Done (2026-12-27): the README describes `main` at `2295819`. The top has the CI badge, a table of 6 measured numbers with the eval scorecard, and a Start here list. The section Functions gives each function of `main` with its default, its variable, command or route, and its doc. The table of variables names each variable of `.env.example`. The Tests table gives the counts of CI run 52086080304, and the evidence tables give the corrected test lines. The README links the technical article. Done: the technical article [article-hard-problems.md](article-hard-problems.md). It explains end-of-turn detection, barge-in with heard-text truncation and the claimed-check defect. Each number in the article has a link to its source file, and the article has no new measurement. The index [adr/README.md](adr/README.md) has a link to the article. Done: keyless screenshots of the web client in [media/README.md](media/README.md) (pull request #102). The 14 PNG files have the sizes 1440 x 900 and 390 x 844, and `pnpm -C apps/web shots` makes them. The shots wait for the look of Vipin, so the README has no screenshot. Not done: the demo GIF with a real voice, the live link and demo video v2. These 3 items need Vipin or a live run. Done (2026-12-28): a check of the 3 Mermaid diagrams of the article on GitHub in Chrome. Each diagram showed with no error. Not added: the eval score badge and the test count badge. The top table gives the eval score, and the Tests table gives the test count. |
| 6 | Keyless demo | Done (2026-12-26, pull request #75, merge commit `e1488fe`): the value `VOICE_ADAPTERS=demo` starts a support call with no API key and no network. The demo uses the real Silero VAD, the real runtime and the real tool executor with the seeded orders. Done: the scripted STT, the rule LLM and the tone TTS, with a script of 5 lines. Done: `compose.yaml` starts the demo. See [keyless-demo.md](keyless-demo.md). Not done: a voice check by a person and a local container run. These 2 steps need Vipin. Not done: a real agent voice and local open-source models (section 14). Done: the README text, and keyless screenshots in `docs/media` (pull request #102). The screenshots wait for the look of Vipin. Not done: the lists of the values of `VOICE_ADAPTERS` in other docs. |
| 6 | Architecture decision records | Merged (pull request #22). 5 records in `docs/adr/`. |
| Other | Deterministic agent e2e test | Merged (pull request #18). |
| Other | CI and supply-chain checks | Done (pull request #73, merge commit `69a7467`): the workflows have a read-only token, and CI has one concurrency group for each pull request. Done: each action is pinned to a full commit SHA. Done: the job `audit` audits the production dependencies at the level high. Done: the Dependabot config for npm and github-actions, and a CodeQL workflow for javascript-typescript. Done: a coverage gate on all server folders, `packages/audio` and `packages/protocol`, and a coverage table in the job summary. Done: the test guide [testing.md](testing.md). Done: the first Dependabot run opened #76, #77, #79, #80 and #89 on 2026-12-26. Pull request #77 is closed, and the other 4 are merged. Done: CodeQL runs on each push to main, for example run 52086080382 on `2295819` (conclusion success). Not done: a weekly CodeQL run. Not done: the coverage of `apps/web` and `packages/evals`, and the advisories of the dev dependencies. Not done: OpenSSF Scorecard. |
| Other | Node v24.24.0 (fix of a Windows crash in libuv) | Merged (pull request #20). |
| Other | Fine-tune of a local agent model | Preparation done (2026-12-29, pull request #128): the data, dataset and eval commands, and a training script that was not run. Not done: the data run and the training run. They are human steps. See [fine-tune.md](fine-tune.md). |
| Other | Silero model load at server start | Merged (pull request #23). |
| Other | Room-noise agent e2e test | Draft pull request #24. STOP: the test finds a false turn. It waits for a raw clip from Vipin. |
| Other | Contract proposals (section 11) | Done: [contract-proposals.md](contract-proposals.md) gives the exact text of the 4 changes of section 11. Vipin approved the 4 changes on 2026-12-24. Done: the changes to the contract files and the code of each change, in pull requests #47, #60, #64 and #46. The `TurnDetector` text is from pull request #35 (merge commit `92753c6`). |
| Other | Live call 1 findings | Done: the cause, a keyless test and a fix for the TTS timeout after a pause in a sentence, and one rule for `played_ms`. Also done: the selection of the fallback clip by the stage of the error. See [live-call-1.md](live-call-1.md). Also done: the latency of each turn of a real voice in live call 1. The median of `total_ms` is 1212.2 ms, and the p90 is 1551.9 ms (n = 7 turns). The median of `total_client_ms` is 1260.8 ms, and the p90 is 1597.7 ms (n = 7 turns). Not done: the audio file of the new clip, which needs a live TTS request, and a second live call. They need Vipin. |
| Other | End reason after a user end | Done (pull request #58, merge commit `ba26a06`). After a user end, `apps/web/src/call/controller.ts` sets the end reason to `user_end_call` when the socket closes and no `call_ended` arrived. See section 15.3. One human step is open: a call in Chrome that the user ends, with a look at the end state. |
| Other | Docs agree with main | Done (2026-12-26, pull request #72, merge commit `753b75c`): 10 docs got the true status of merged work and sources in git. Each changed status gives the merged pull request and its merge commit. In the changed docs, no source is a path in the local handoff folder. Also, no status names a task in place of a pull request. The 10 docs are ADR 0005, the article, contract-proposals.md, deploy-railway.md, abuse-protection.md, latency-gate.md, DESIGN.md, the evals README and the READMEs of 2 spikes. Done (2026-12-27): the stale status lines of README.md and of other rows of this roadmap. Not done: `docs/turn-policy.md` lines 195 and 250, and `docs/call-summary.md` lines 190 and 233. The work on the policy in the runtime and on the summary in the web client changes them. `docs/barge-in-two-stage.md` lines 3, 78 and 101 name a task. The client part of barge-in in two stages changes them. |
| Other | Film grain overlay of apps/web | Done (2026-12-26, pull request #90, merge commit `f1f6ebf`): the locked `body::after` rule of decision ui5-1 in `apps/web/src/index.css`, with the unit test `apps/web/src/styles/film-grain.test.ts`. Done: the e2e check `pnpm -C apps/web test:e2e:grain` at 1440 x 900 and at 390 x 844. Done: 2 barge-in runs before the change and 2 runs after it, and the 2 e2e commands of CI. Done: the `/unslop` audit of the changed files, as a report only. The record of the overlay is in [design-system.md](design-system.md#locked-items). It also records decision ui5-2 for the orb face: eyes, no mouth, and the cheek blush stays. See [film-grain.md](film-grain.md). Not done: the look at the grain in Chrome on a desktop and on a phone, and the approval of the feTurbulence parameters. These 2 items are human steps. Also not done: a light theme, the other findings of the audit of 2026-12-24 and a CI step for the grain e2e check. |

### 15.2 Critical path

The only open pull request is the draft #24 (the room-noise test with a STOP). Pull request #5 merged as `bde1ee0` on 2026-12-24, and the tag `v1.0-spec` is on `bde1ee0`.

1. **Merge the open pull requests.** Done on 2026-12-23, with approval from Vipin. The sequence was #20, #18, #15, #12, #14, #16, #17, #13, #19. Branches #12 and #19 had conflicts. For each, `main` was merged into the branch, and CI passed before the merge. CI on `main` passed after each of the 9 merges. The last merge commit is `a145873`. Later on 2026-12-23, #21, #22 and #23 were merged. CI on `main` passed after each merge. The last merge commit is `f4a52db`.
2. **Close Phase 0.** Done: the U22 decision, the `/unslop` audit, the merge of #5 as `bde1ee0` and the tag `v1.0-spec`. Not done: the demo video, which needs Vipin.
3. **Complete the eval suite.** Done: the live record run of E7 and its fixes (#53 and #62), the CI gate (#45), the judge (#32) and the simulated caller (#51). Result: the eval scorecard is in the README, and CI fails on a regression. Not done: the live judge run and the live caller run.
4. **Show the observability.** Done: the live waterfall (#65), the call inspector (#81) and the cost for each call (#34 and #47). Result: the cost for each minute of live call 1 is 0.023541 USD at list prices (n = 1 call, see [call-cost.md](call-cost.md#real-cost-for-each-minute)). Not done: screenshots in the README, which wait for the look of Vipin (#102).
5. **Improve the turn-taking.** Done: the end-of-turn policy and the text-rule detector in the runtime (#35, #60 and #83). Also done: the Smart Turn spike (#50) and barge-in in two stages (#64 and #99). Not done: about 30 labeled clips of Vipin, and the median `total_ms` before and after at an equal or lower false-cutoff rate.
6. **Run as a product.** Done: the container (#40), the abuse protection (#33, #46 and #59), the load test (#41 and #70) and the deploy steps for Railway Free (#56). Result: the capacity in [capacity-report.md](capacity-report.md) on a machine that was not idle. Not done: the public demo and its live URL, which need Vipin.
7. **Present the project.** Done: the README and the technical article (#54). Not done: demo video v2. See section 15.4.
8. **Agent depth (Phase 4).** Done: the call summary (#38 and #82), the help search (#61 and #86) and the action tool (#66). Not done: a live call with the tools.

### 15.3 Follow-up work from pull request #18

- Load the Silero runner when the server starts. Done (pull request #23). The server loads the model before it listens. In the agent e2e test, the median time from the mic open to `session_ready` went from 727.5 ms to 549.5 ms (n = 10 runs each, exact Mann-Whitney p = 0.00013).
- `apps/web/src/call/controller.ts` closes the socket 300 ms after `end_call`. If `call_ended` arrives later, the client loses it. On a close after a user end, set the end reason locally. Done (branch `fix/end-call-reason`). If the socket closes after a user end and no `call_ended` arrived, the controller sets the end reason to `user_end_call`. A `call_ended` that arrives before the close gives the end reason, as before. A `call_ended` that arrives after that close has no effect. One human step is open: a call in Chrome that the user ends, with a look at the end state.
- Add a test that sends only room noise through the Chromium audio filters in agent mode. The expected result is 0 turns. Draft pull request #24, with a STOP:
  - In most runs, one false turn starts when louder noise follows a quiet period.
  - The fixtures were recorded with the Chromium processing on. Thus the test processes the noise two times, and a real mic does it one time.
  - Decision of Vipin: the test stays strict and is not in CI. Vipin records a raw clip with `?processing=off`. The steps are in pull request #24.

### 15.4 Additions for the presentation

- Architecture decision records in `docs/adr/`: WebSocket against WebRTC, server VAD with client VAD, the pure reducer, TTS for each sentence, and evals with record and replay. Done (pull request #22).
- README badges: CI status, the eval score and the test count.
- A fallback for the public demo: when the daily call limit is used, the page shows a recorded call and tells the visitor why.

### 15.5 Decisions for Vipin

1. Done: the U22 decision for pull request #5. The barge-in run passed, and #5 merged as `bde1ee0` on 2026-12-24.
2. Record the raw room-noise clip for pull request #24 (`?processing=off`, a quiet room, then typing).
3. Done: the live record run of E7 (pull requests #53 and #62).
4. Record the labeled clips for E11 and Phase 3. The rules are in `fixtures/audio/README.md`.
5. Decided on 2026-12-24: the host of the public demo is Railway Free ([deploy-railway.md](deploy-railway.md)), and the demo uses Groq key alias 3. The zero-cost rule applies.
6. Record the demo video.
