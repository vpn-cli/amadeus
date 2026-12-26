# Testing

This doc gives the test layers of the repo. For each layer, it gives what a pass proves, its command and its CI job.

Start each command from the repo root. No layer needs an API key, except the live bench.

## Test layers

| Layer | What it proves | Command | CI job |
| --- | --- | --- | --- |
| Pure and table tests | The reducer (`apps/server/src/session/reducer.ts`) obeys each row of the table in section 3.3 of `docs/DESIGN.md`. The chunker (`apps/server/src/pipeline/chunker.ts`) and the segmenter (`apps/server/src/vad/segmenter.ts`) give the expected output. These modules use no I/O and no timers. | `pnpm -C apps/server exec vitest run src/session src/pipeline src/vad` | `ci` |
| Property tests (fast-check) | The invariants of the reducer (`apps/server/src/session/reducer.property.test.ts`) and of the turn policy (`apps/server/src/vad/turn-policy.property.test.ts`) stay true for random inputs from fast-check. | `pnpm -C apps/server exec vitest run src/session/reducer.property.test.ts src/vad/turn-policy.property.test.ts` | `ci` |
| Adapter tests (mock server or mocked fetch) | Each vendor adapter in `apps/server/src/adapters` works against a local mock server (WebSocket or HTTP) or a mocked fetch. The tests also examine abort and close. | `pnpm -C apps/server exec vitest run src/adapters` | `ci` |
| Integration tests (real Silero model) | The test streams `fixtures/audio/speech-normal.wav` through the runtime (`apps/server/src/runtime`) with the real Silero model and fake STT, LLM and TTS. It asserts the turn order, the time margins and the DB rows. A second test in the file uses a fake VAD. | `pnpm -C apps/server exec vitest run src/runtime/recorded-audio.int.test.ts` | `ci` |
| E2E flows (Chromium) | The echo flow and the agent flow of `apps/web/e2e` work in Chromium against a server process. The agent flow (`apps/web/e2e/agent.e2e.ts`) uses fake STT, LLM and TTS and the real Silero model. | `pnpm --filter @amadeus/web test:e2e` and `pnpm --filter @amadeus/web test:e2e:agent` | `e2e` |
| Eval replay gate | The replay of the recorded LLM output in `packages/evals/recordings` has no regression against the baseline `packages/evals/baseline.json`. The replay makes no live call. | `node packages/evals/scripts/ci-gate.mjs` | `ci` |
| Latency gate | The committed snapshot `docs/latency-snapshot.json` has no regression against the baseline `docs/latency-baseline.json`. The CI test is `apps/server/src/metrics/latency-gate.committed.test.ts`. | `pnpm bench:gate --snapshot=docs/latency-snapshot.json` | `ci` |
| Load test | The load test measures the capacity of one server with fake STT, LLM and TTS and the real Silero model. The results are in `docs/capacity-report.md`. | `pnpm load-test` | Not in CI |
| Live bench | The bench measures the latency of each stage with the real providers in Chromium. It needs API keys. The results are in `docs/latency-report.md`. | `pnpm bench` | Not in CI |

The CI steps of the layers are in `.github/workflows/ci.yml`:

- The step `Test` of the job `ci` runs the layers of rows 1 to 4 and of row 7.
- The steps `E2E (echo mode)` and `E2E (agent mode, fake adapters)` of the job `e2e` run the layer of row 5.
- The step `Eval gate (replay)` of the job `ci` runs the layer of row 6.

## Locked test files

A file `*.verify.test.ts` is a locked test. The verifier agent of the orchestrate workflow writes it before the code exists.

The worker agent copies the locked test into the work tree and cannot change it. After the work, the verifier compares the file with its copy. A difference is a failure.

The rules are in `.claude/workflows/orchestrate.js`, at lines 359, 409 and 433:

- Line 359 is a rule for the verifier in the plan stage: "The worker copies it into the work tree and cannot change it".
- Line 409 is a rule for the worker: "Do not change a locked file".
- Line 433 is a rule for the check of the verifier: each locked file "must be identical to its copy".

The worker writes its own tests in the `*.test.ts` file next to the locked test. Thus the 2 files test the same module, and the step `Test` runs both.

The script does not give the name of a locked test: the verifier selects it. Some locked tests have the name `*.locked.test.ts`. Other locked tests have a first comment line that starts with `Locked test of subtask`.
