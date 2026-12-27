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
| E2E flows (Chromium) | The echo flow, the phone checks and the agent flow of `apps/web/e2e` work in Chromium against a server process. The agent flow (`apps/web/e2e/agent.e2e.ts`) uses fake STT, LLM and TTS and the real Silero model. | `pnpm --filter @amadeus/web test:e2e` and `pnpm --filter @amadeus/web test:e2e:agent` | `e2e` |
| Eval replay gate | The replay of the recorded LLM output in `packages/evals/recordings` has no regression against the baseline `packages/evals/baseline.json`. The replay makes no live call. | `node packages/evals/scripts/ci-gate.mjs` | `ci` |
| Latency gate | The committed snapshot `docs/latency-snapshot.json` has no regression against the baseline `docs/latency-baseline.json`. The CI test is `apps/server/src/metrics/latency-gate.committed.test.ts`. | `pnpm bench:gate --snapshot=docs/latency-snapshot.json` | `ci` |
| Load test | The load test measures the capacity of one server with fake STT, LLM and TTS and the real Silero model. The results are in `docs/capacity-report.md`. | `pnpm load-test` | Not in CI |
| Live bench | The bench measures the latency of each stage with the real providers in Chromium. It needs API keys. The results are in `docs/latency-report.md`. | `pnpm bench` | Not in CI |

The CI steps of the layers are in `.github/workflows/ci.yml`:

- The step `Test (web and evals)` of the job `ci` runs the tests of `apps/web` and `packages/evals`.
- The job `coverage` runs the tests of `apps/server`, `packages/audio` and `packages/protocol` one time, with coverage.
- Together, these 2 jobs run the layers of rows 1 to 4 and of row 7. The 2 jobs run in parallel.
- The step `Build the web client` of the job `e2e` makes 1 build for the e2e steps. The steps `E2E (echo mode)`, `E2E (phone checks)` and `E2E (agent mode, fake adapters)` of the job `e2e` run the layer of row 5.
- The step `Eval gate (replay)` of the job `ci` runs the layer of row 6.

## Locked test files

A file `*.verify.test.ts` is a locked test. The verifier agent of the orchestrate workflow writes it before the code exists.

The worker agent copies the locked test into the work tree and cannot change it. After the work, the verifier compares the file with its copy. A difference is a failure.

The rules are in `.claude/workflows/orchestrate.js`, at lines 359, 409 and 433:

- Line 359 is a rule for the verifier in the plan stage: "The worker copies it into the work tree and cannot change it".
- Line 409 is a rule for the worker: "Do not change a locked file".
- Line 433 is a rule for the check of the verifier: each locked file "must be identical to its copy".

The worker writes its own tests in the `*.test.ts` file next to the locked test. Thus the 2 files test the same module, and CI runs both. The worker does not write a check that the locked test already has: on 2026-12-27, 60 such copies were deleted.

The script does not give the name of a locked test: the verifier selects it. Some locked tests have the name `*.locked.test.ts`. Other locked tests have a first comment line that starts with `Locked test of subtask`.

## Coverage

The job `coverage` measures the code coverage of `apps/server`, `packages/audio` and `packages/protocol`. If a value is below its threshold, the step fails.

The steps of the job `coverage` in `.github/workflows/ci.yml` are:

- The step `Server coverage` runs `pnpm --filter @amadeus/server exec vitest run --coverage`.
- The step `Audio coverage` runs `pnpm -C packages/audio exec vitest run --coverage`.
- The step `Protocol coverage` runs Vitest in `packages/protocol` with command options for the coverage and the thresholds.
- The step `Coverage summary` runs `pnpm -C apps/server exec tsx scripts/coverage-summary.ts`. It writes the coverage table to the job summary of each run.

The script `apps/server/scripts/coverage-summary.ts` reads the `json-summary` reports of the 3 coverage steps. If a report does not exist, its row says "not measured".

The thresholds are in 3 places:

- `apps/server/vitest.config.ts` has a threshold for each folder of `apps/server/src` that has code, and for the files directly in `src`.
- `packages/audio/vitest.config.ts` has the thresholds of `packages/audio`.
- The step `Protocol coverage` of `.github/workflows/ci.yml` has the thresholds of `packages/protocol` as command options. The reason: `packages/protocol` is a human-owned contract, so this task changed no file below it.

The threshold rule is: the lower value of a local run and a CI run, rounded down, minus 1 point. This task did not lower a threshold that existed before.

The entries of `coverage.exclude` in `apps/server/vitest.config.ts` and their reasons are:

- `src/**/*.test.ts`: these are the test files. A test file is not code that the tests measure.
- `src/session/__test__/**`: these are the test helpers of the session tests. Only tests use them.
- `src/vad/__test__/**`: these are the test helpers of the VAD tests. Only tests use them. `segmenter-base.ts` is a frozen copy of the segmenter, and the property tests compare the segmenter with it. Task turnrt added this entry on 2026-12-26.
- `src/session/types.ts`: this file has types only. It has no code that runs, so it has no coverage value.

Task cihard added no exclusion. The entries for `src/**/*.test.ts`, `src/session/__test__/**` and `src/session/types.ts` existed before task cihard.

The folder `apps/server/src/container` has test files only, so it has no threshold.

The guard test `apps/server/scripts/coverage-gate.test.ts` reads `apps/server/vitest.config.ts`. Each source file below `apps/server/src` must match an entry of `coverage.include` and a key of `coverage.thresholds`. Thus a new folder with no threshold makes the test fail. The test also examines the form of each key and the 4 metrics of each threshold.

These packages are not in the coverage gate: `apps/web` and `packages/evals`.

## Supply-chain checks

The workflows use a read-only token. The top level of each workflow has `permissions: contents: read`. Only the job `analyze` of `.github/workflows/codeql.yml` also has `security-events: write`, because CodeQL uploads its results.

The workflow `.github/workflows/ci.yml` has a concurrency group for each pull request. A new push to a pull request cancels the older run of the same pull request. No run on main is cancelled, because each run on main has its own group.

Each action of the workflows has a full commit SHA, with its version tag in a comment. The SHA comes from the tag with this command: `gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`.

The job `audit` of `.github/workflows/ci.yml` runs `pnpm audit --prod --audit-level high`. It reads the production dependencies only. If an advisory of the level high or critical exists, the job fails. The dev dependencies are not in this gate.

Dependabot (`.github/dependabot.yml`) opens pull requests for version updates. It is free on GitHub. The config has these settings:

- The ecosystems are npm and github-actions.
- The schedule is weekly.
- Each ecosystem has 1 group, so the updates of an ecosystem are in 1 pull request.
- The npm group holds only minor and patch updates. Dependabot ignores the major updates of the npm packages.
- The github-actions group holds all updates, also the major updates. A major update of an action is a small change, and CI tests it.
- The limit is 2 open pull requests for each ecosystem.

Do a major update of an npm tool (for example TypeScript, Vitest, Vite or ESLint) as a planned task with its own migration. The reason is pull request #77: 9 of its 24 npm updates were major updates, and its job `ci` failed.

A Dependabot pull request follows `.agents/rules/git.md` rule 4. The merge is with a merge commit, after CI passes and when no STOP rule is open. If a Dependabot pull request changes a file below `packages/protocol`, it waits for Vipin (rule 4).

The workflow `.github/workflows/codeql.yml` runs CodeQL for the language javascript-typescript. It runs on a push to main, on each pull request to main and weekly. Code scanning is free for a public repository.

The licences of the tools are:

| Tool | Licence | Repository |
| --- | --- | --- |
| pnpm | MIT | pnpm/pnpm |
| Vitest | MIT | vitest-dev/vitest |
| Dependabot | MIT | dependabot/dependabot-core |
| CodeQL Action | MIT | github/codeql-action |
| CodeQL queries and libraries | MIT | github/codeql |
| CodeQL CLI | NOASSERTION: the GitHub CodeQL Terms and Conditions. The CodeQL CLI is not open source. It is free for a public repository. | github/codeql-cli-binaries |
| Checkout action | MIT | actions/checkout |
| Setup Node.js action | MIT | actions/setup-node |
| Cache action | MIT | actions/cache |
| pnpm setup action | MIT | pnpm/action-setup |

The licence of each row is the `spdx_id` that the GitHub licence API gives for the repository. GitHub gives NOASSERTION for the CodeQL CLI, because its licence is not a standard licence.

## Results of the CI runs

### Coverage table

The table is a copy of the step `Coverage summary` of the CI run 51895011351 on the commit d8b28d0 (n = 1 run).

| Package or folder | Statements (%) | Branches (%) | Functions (%) | Lines (%) |
| --- | ---: | ---: | ---: | ---: |
| apps/server/src | 94.21 | 91.51 | 97.20 | 94.21 |
| apps/server/src/*.ts | 90.29 | 92.40 | 93.33 | 90.29 |
| apps/server/src/abuse | 100.00 | 99.31 | 100.00 | 100.00 |
| apps/server/src/adapters | 88.23 | 83.89 | 96.37 | 88.23 |
| apps/server/src/adapters/clips | 100.00 | 100.00 | 100.00 | 100.00 |
| apps/server/src/adapters/fakes | 88.83 | 84.00 | 93.67 | 88.83 |
| apps/server/src/adapters/llm | 87.69 | 84.59 | 100.00 | 87.69 |
| apps/server/src/adapters/stt | 85.25 | 71.33 | 100.00 | 85.25 |
| apps/server/src/adapters/tts | 77.60 | 71.09 | 91.66 | 77.60 |
| apps/server/src/adapters/turn-detector | 100.00 | 93.75 | 100.00 | 100.00 |
| apps/server/src/adapters/vad | 93.80 | 91.70 | 100.00 | 93.80 |
| apps/server/src/agent | 89.47 | 83.92 | 87.50 | 89.47 |
| apps/server/src/assets | 91.33 | 90.00 | 100.00 | 91.33 |
| apps/server/src/db | 96.99 | 92.64 | 89.09 | 96.99 |
| apps/server/src/echo | 47.10 | 89.18 | 83.33 | 47.10 |
| apps/server/src/lifecycle | 97.14 | 95.55 | 100.00 | 97.14 |
| apps/server/src/metrics | 98.06 | 91.78 | 97.95 | 98.06 |
| apps/server/src/metrics/__test__ | 100.00 | 100.00 | 100.00 | 100.00 |
| apps/server/src/pipeline | 97.04 | 88.14 | 100.00 | 97.04 |
| apps/server/src/record | 93.79 | 91.30 | 100.00 | 93.79 |
| apps/server/src/runtime | 97.61 | 95.43 | 98.02 | 97.61 |
| apps/server/src/runtime/executors | 98.86 | 96.78 | 100.00 | 98.86 |
| apps/server/src/session | 99.09 | 95.49 | 100.00 | 99.09 |
| apps/server/src/static | 98.00 | 93.10 | 100.00 | 98.00 |
| apps/server/src/summary | 97.15 | 95.41 | 93.75 | 97.15 |
| apps/server/src/tools | 99.52 | 96.91 | 100.00 | 99.52 |
| apps/server/src/tools/help | 100.00 | 97.84 | 100.00 | 100.00 |
| apps/server/src/usage | 98.55 | 96.47 | 100.00 | 98.55 |
| apps/server/src/vad | 97.93 | 99.00 | 100.00 | 97.93 |
| apps/server/src/ws | 90.76 | 73.07 | 100.00 | 90.76 |
| packages/audio | 80.57 | 74.14 | 86.66 | 80.57 |
| packages/protocol | 98.81 | 95.45 | 100.00 | 98.81 |

The CI run 51895011351 has the conclusion success, so each value of the table meets its threshold (n = 1 run).

### Dependency audit

The first CI run with the job `audit` is the run 51890180064 on the commit 8b630d9 (n = 1 run). The conclusion of the job `audit` is success. The summary line of the audit step is `No known vulnerabilities found`.

The dev dependencies are not in the gate. On 2026-12-26, a local audit of the dev dependencies used pnpm audit with the options `--dev` and `--audit-level high` (n = 1 run). The audit gave exit code 1 and these 2 last lines:

- `12 vulnerabilities found` (n = 1 run)
- `Severity: 1 low | 6 moderate | 2 high | 3 critical` (n = 1 run)

### CodeQL

The first CodeQL run is the run 51890180208 on the commit 8b630d9, with the conclusion success (n = 1 run). The branch has no older CodeQL run with a different conclusion.

The first analysis of the pull request gave 0 alerts (n = 1 run). The head run 51895011341 on the commit d8b28d0 also has 0 open alerts (n = 1 run). The list of open alerts is empty, so no alert needs a decision.

## Not done

- Dependabot: no item is open. Dependabot opened #76, #77, #79, #80 and #89 on 2026-12-26. Pull request #77 is closed, and the other 4 are merged.
- CodeQL on main: the CodeQL runs on main and on the weekly schedule start after the merge into main.
- The coverage of `apps/web` and `packages/evals` is not measured, and these packages have no threshold.
- The advisories of the dev dependencies are not repaired. The dev dependencies are not in the audit gate.
- A decision for each CodeQL alert: the first run has no alert, so no decision is necessary now.
- OpenSSF Scorecard: no workflow runs it. A publication of its results is a decision of Vipin.
