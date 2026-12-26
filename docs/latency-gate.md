# Latency gate

## Goal

The latency gate compares the stats of bench runs with a committed baseline. If a stage is slower than its limit, `pnpm bench:gate` exits with code 1.

Use the gate after each live bench, before you commit a new `docs/latency-report.md`.

## Files

| File | Content |
| --- | --- |
| `docs/latency-baseline.json` | The stats of the baseline runs and the list of checks. |
| `docs/latency-snapshot.json` | The stats of the last committed bench pool. It has no checks. |
| `apps/server/src/metrics/latency-gate.ts` | The file schemas, the threshold rule and the text output. The module is pure. |
| `apps/server/scripts/latency-gate.ts` | The `bench:gate` command. It reads and writes the files. |
| `apps/server/src/metrics/latency-gate.committed.test.ts` | The CI test. It compares the committed snapshot with the committed baseline. |

The 2 JSON files contain stats, run IDs, prompt versions and a fixture hash only. They contain no transcript, no session ID and no time zone.

Do not commit the raw `handoff/out/latency-bench-*.json` files. They contain the time zone of the machine.

Each JSON file has 3 slices: `all` (all turns), `plain` (turns with no tool call) and `tool` (turns with a tool call). Each slice has `count` and 10 stages. Each stage has `n`, `median` and `p90`. The values are in ms, rounded to 0.1 ms.

`fixtureId` is the first 16 hex characters of the SHA-256 of the bench manifest. If the fixture clips change, `fixtureId` changes. `promptVersions` is the sorted list of the `prompt_version` values of the runs.

The first baseline comes from the 3 bench runs of 2026-12-07 and 2026-12-09 (prompt `voice-v3.1`, n = 60 turns). Vipin approved this choice on 2026-12-22. Replace the baseline at the next live bench (see "Procedure after a live bench").

## Threshold rule

For each check, the gate does these steps:

1. If the baseline value is `null`, the status is `no_baseline`. The check does not run.
2. If the current `n` is 0, the status is `missing`. This is a failure.
3. If the current `n` is less than `minN`, the status is `low_n`. The check does not run.
4. `tolerance = max(absMs, baseline * relPct / 100)`.
5. `limit = baseline + tolerance`. If `maxMs` is not `null`, `limit = min(limit, maxMs)`.
6. If `current > limit`, the status is `regression`. This is a failure.
7. If `current < baseline - tolerance`, the status is `improved`. This is not a failure. The output tells you to examine a baseline update.
8. In all other conditions, the status is `pass`. A value equal to the limit passes.

The gate fails in these conditions:

- One or more checks have the status `regression` or `missing`.
- One or more runs have the status `FAILED` from `summarizeBenchRun`. This status means fewer than 20 turns, a barge-in, or a turn outcome that is not `ok`. For a stats file (`--snapshot` and the CI test), the gate uses the count in `source.failedRuns`.
- The runs use more than one fixture, or a fixture that is not the fixture of the baseline.
- No check ran.

## Default checks

The baseline has these 13 checks. The values come from `docs/latency-baseline.json` (pooled baseline, n = 60 turns of 3 runs). The table shows each value rounded to 0.1 ms. Thus the rounded baseline plus the rounded tolerance can be 0.1 ms different from the rounded limit (check 4).

| # | Slice | Stage | Stat | absMs | relPct | minN | maxMs | Baseline (ms) | Tolerance (ms) | Limit today (ms) | Baseline n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `all` | `total_ms` | median | 50 | 15 | 20 | 1500 | 1227.4 | 184.1 | 1411.5 | 60 |
| 2 | `all` | `total_ms` | p90 | 150 | 25 | 40 | none | 2019.1 | 504.8 | 2523.9 | 60 |
| 3 | `all` | `total_client_ms` | median | 50 | 15 | 20 | 1500 | 1301.8 | 195.3 | 1497.1 | 60 |
| 4 | `all` | `total_client_ms` | p90 | 150 | 25 | 40 | none | 2046.6 | 511.6 | 2558.3 | 60 |
| 5 | `all` | `vad_end_ms` | median | 20 | 5 | 20 | none | 589.8 | 29.5 | 619.3 | 60 |
| 6 | `all` | `stt_final_ms` | median | 30 | 25 | 20 | none | 106.7 | 30.0 | 136.7 | 60 |
| 7 | `all` | `llm_first_token_ms` | median | 75 | 35 | 20 | none | 394.1 | 137.9 | 532.0 | 60 |
| 8 | `all` | `first_sentence_ms` | median | 5 | 0 | 20 | none | 0.0 | 5.0 | 5.0 | 60 |
| 9 | `all` | `tts_first_audio_ms` | median | 30 | 25 | 20 | none | 102.0 | 30.0 | 132.0 | 60 |
| 10 | `plain` | `total_ms` | median | 50 | 15 | 40 | none | 1193.7 | 179.1 | 1372.8 | 48 |
| 11 | `tool` | `total_ms` | median | 100 | 30 | 12 | none | 1689.6 | 506.9 | 2196.5 | 12 |
| 12 | `tool` | `ack_audio_ms` | median | 100 | 30 | 12 | none | 1083.3 | 325.0 | 1408.3 | 12 |
| 13 | `tool` | `tool_ms` | median | 200 | 50 | 12 | none | 306.6 | 200.0 | 506.6 | 12 |

Reasons for the values:

- Stages of our own code (`vad_end_ms`, `first_sentence_ms`) get small tolerances. Provider stages get large tolerances.
- Checks 1 and 3 have `maxMs` 1500. This is the spec target for the median time from the end of user speech to the first agent audio.
- `groq_queue_time_ms` has no check. It is the queue time of the provider. The output shows its median as information.
- A p90 check needs n = 40 or more. At n = 20, the p90 value depends on 2 turns only.
- Evidence for check 1: the per-run medians of `all.total_ms` are 1277.3, 1206.8 and 1099.2 ms (n = 20 turns each). Their standard deviation is 89.7 ms (n = 3 runs). Divided by the square root of 3, this gives 51.8 ms for a pool of 3 runs. The tolerance of check 1 (184.1 ms) is 3.6 times this value.
- Evidence for check 7: the per-run medians of `all.llm_first_token_ms` are 447.0, 312.7 and 287.7 ms (n = 20 turns each). Their standard deviation is 85.7 ms (n = 3 runs). Divided by the square root of 3, this gives 49.5 ms for a pool of 3 runs. The tolerance of check 7 (137.9 ms) is 2.8 times this value.
- Each of the 3 single runs passes checks 1, 3, 5, 6, 7, 8 and 9. The other checks are `low_n` for a single run. A table test in `apps/server/src/metrics/latency-gate.test.ts` checks this.
- This evidence comes from 3 runs only. It is weak. The tolerances can change after more runs.

## Command

`pnpm bench:gate [options]`

Run the command in the repo root. Then a relative path starts at the repo root.

| Option | Effect |
| --- | --- |
| `--baseline=<path>` | The baseline file. The default is `docs/latency-baseline.json`. |
| `--runs=<a.json,b.json,...>` | The bench artifacts to pool. The default is the last 3 `latency-bench-*.json` names in `handoff/out`, in sort order. `pnpm bench:pool` uses the same rule. |
| `--snapshot=<path>` | Compare a stats file, not bench artifacts. |
| `--write-snapshot` | After the comparison, write `docs/latency-snapshot.json`. If a run has a problem, the command does not write the file. |
| `--write-baseline` | Write the stats of the runs into the baseline file. The checks of the old file stay. If no baseline file exists, the command uses the 13 default checks. If a run has a problem, the command writes nothing. |
| `--help` | Print the usage text. |

These combinations are usage errors (exit code 2):

- `--runs` with `--snapshot`.
- `--write-snapshot` or `--write-baseline` with `--snapshot`.
- `--write-baseline` with `--write-snapshot`.

| Exit code | Result |
| --- | --- |
| 0 | The gate passes, or `--write-baseline` wrote the file. |
| 1 | The gate fails, or `--write-baseline` refused runs with a problem. |
| 2 | A usage error or an input error. Examples: no bench file, a file that is not JSON, a schema error, no baseline file. |

The root script calls `pnpm --dir apps/server bench:gate`. It does not use `pnpm --filter`, because `pnpm --filter` changes exit code 2 to exit code 1.

Output of `pnpm bench:gate --write-snapshot` on the 3 baseline runs (lines 3 to 21 of the saved output, [shortened]: 11 table rows removed). The saved output file is not in the repo. The stats of the 3 runs are in `docs/latency-snapshot.json`:

```text
Runs: latency-bench-2026-12-07T14-45-51-384Z.json, latency-bench-2026-12-09T09-36-41-082Z.json, latency-bench-2026-12-09T09-46-22-658Z.json
Latency gate: PASS (13 checks: 13 pass, 0 improved, 0 regression, 0 missing, 0 skipped)
Baseline: 3 runs, 60 turns, prompts voice-v3.1, fixture b9a2cc65f008d9b9
Current:  3 runs, 60 turns, prompts voice-v3.1, fixture b9a2cc65f008d9b9
SLICE  STAGE               STAT    BASE    NOW     LIMIT   N   STATUS
all    total_ms            median  1227.4  1227.4  1411.5  60  pass
tool   tool_ms             median  306.6   306.6   506.6   12  pass
Info: groq_queue_time_ms median 68.5 ms (baseline), 68.5 ms (current)
```

## What CI checks

CI runs no bench. CI checks these 3 items with no API key:

1. The unit tests of the compare function and of the command (`latency-gate.test.ts` in `apps/server/src/metrics` and in `apps/server/scripts`).
2. The schema of `docs/latency-baseline.json` and `docs/latency-snapshot.json`.
3. The gate result of the committed snapshot against the committed baseline (`latency-gate.committed.test.ts`).

`pnpm -r test` runs these tests. Thus `.github/workflows/ci.yml` did not change.

If a pull request commits a slower snapshot, CI fails. Then the pull request must also change the baseline, and the reviewer sees that change.

CI cannot find a regression in a pull request that commits no new snapshot. The gate checks committed measurements only. It does not monitor the live system. The live gate runs on the machine of Vipin after `pnpm bench`.

CI does not run the real bench, for these reasons:

- The real bench needs Deepgram and Groq keys. No test may need an API key.
- One run uses about 24 Groq requests (16 plain turns x 1 + 4 tool turns x 2). The free tier gives 100 requests per day for each model.
- The network path from a CI runner to the providers is different. Its numbers do not compare with a baseline from the machine of Vipin.
- One bench run is paced in real time. It takes about 5 minutes.

A bench on fake adapters is not a useful latency gate, for these reasons:

- The fake STT, LLM and TTS adapters reply after fixed timer delays. The defaults are 80 ms, 20 ms and 20 ms (`apps/server/src/adapters/fakes/`). Thus `stt_final_ms`, `llm_first_token_ms` and `tts_first_audio_ms` measure constants.
- In the real bench, the provider stages are about half of `total_ms`. Pooled medians (n = 60 turns): STT 106.7 ms, LLM 394.1 ms, TTS 102.0 ms, `total_ms` 1227.4 ms.
- With fakes, only `vad_end_ms` is real. The segmenter tests and task E11 measure it.
- Time measurements in CI are not stable. `recorded-audio.int.test.ts` accepts any `total_ms` from 576 ms to 2000 ms.

## Procedure after a live bench

1. Run `pnpm bench` 3 times with key alias 1. Each run takes about 5 minutes and uses about 24 to 28 Groq requests.
2. Run `pnpm bench:pool`.
3. Run `pnpm bench:gate --write-snapshot`.
4. If the exit code is 0, commit `docs/latency-report.md` and `docs/latency-snapshot.json`.
5. If the exit code is 1, read the table. Run the bench one more time before you accept the failure. Free-tier Groq queue time changes much from run to run.
6. If the regression stays, stop. Find the cause before you commit.
7. If a change makes a stage slower or faster on purpose, run `pnpm bench:gate --write-baseline`. Commit `docs/latency-baseline.json` with the reason in the commit message.

Do not do a live eval run on the day of a bench (`docs/ROADMAP.md`, section 5.4).

At the next live bench, replace the first baseline, because it uses prompt `voice-v3.1`:

1. Run `pnpm bench:gate` and keep the output. The output shows the effect of all changes since 2026-12-09.
2. Run `pnpm bench:gate --write-baseline`.
3. Run `pnpm bench:gate --write-snapshot`.
4. Commit the 2 JSON files. Write the new prompt version in the commit message.

## Limits

- The baseline comes from 3 runs only (n = 60 turns). The tolerances come from the spread of 3 run medians. This estimate is weak.
- The baseline runs used prompt `voice-v3.1`. `main` now uses `voice-v3.3`. The next bench can be different for this reason only. The output shows the prompt versions of the baseline and of the current runs.
- `total_client_ms` includes the output latency of the audio device. In one baseline run, `total_client_ms` minus `total_ms` is about 190 ms; in most other turns it is 25 to 65 ms (`README.md`). A device change can fail checks 3 and 4 with no code change.
- Free-tier Groq queue time goes from about 50 ms to more than 10 s (`docs/latency-report.md`, section "Known Limits"). A slow queue can fail checks 1, 2 and 7 with no code change.
- One run (n = 20 turns) cannot run checks 2, 4, 10, 11, 12 and 13 (`low_n`). Thus the gate pools the last 3 runs by default.
- The JSON files use `Math.round(x * 10) / 10`. `docs/latency-report.md` uses `toFixed(1)`. A value can be different by 0.1 ms between the two files. The gate compares the JSON files only, so this has no effect on the result.
