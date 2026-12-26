# Barge-In Latency Report

## Method

- **Harness:** `apps/web/e2e/bargein.e2e.ts` runs headless Chrome with fake-mic playback (`--use-file-for-fake-audio-capture=<wav>%noloop`) against fake server adapters (`apps/server/scripts/bargein-e2e-server.ts`).
- **Command:** `pnpm --filter @amadeus/web test:e2e:bargein`.
- **Fixture:** Turn 1 and Turn 2 speech come from `fixtures/audio/speech-normal.wav` (`apps/web/e2e/bargein.e2e.ts:22-45`).
- **Trials per run:** Each execution runs `10` trials (`RUNS = 10` at `apps/web/e2e/bargein.e2e.ts:24`).

## Metric Definition

`docs/DESIGN.md` §5.3 defines `onset_to_stop_ms` and the diagnostic `detect_to_stop_ms` metric:

- `docs/DESIGN.md:932`:
  > - **`onset_to_stop_ms`:** Time from the user's speech onset sample to the client render stop:
- `docs/DESIGN.md:933`:
  >   - **`t_onset` (start, `[DECIDED I4]`):** Exact capture time of the onset sample (not the frame end time): `t_onset = frameEndAt(seq_onset) - (frameEndSample - onsetSample) / 16` ms, where `frameEndAt` is the client `performance.now()` when `capture.worklet.ts` produced frame `seq_onset`, `frameEndSample` is `(seq_onset + 1) * 320`, and `onsetSample` is the aligned onset sample index in the `16 kHz` capture stream.
- `docs/DESIGN.md:934`:
  >   - **`t_stop` (end, `[DECIDED I1]`):** Client `performance.now()` at client render stop (when `playbackGain.gain` starts its `5 ms` linear ramp to `0` and the `interrupt` message is posted to `playback.worklet.ts`). `audioCtxLatencyMs` (`outputLatency` / `baseLatency`) is logged alongside as a diagnostic (`onset_to_stop_acoustic_ms`).
- `docs/DESIGN.md:936`:
  > - **Diagnostic vs acceptance:** `detect_to_stop_ms` (`t_stop - t_detect` at `vad-web` `onSpeechRealStart`, reported in `interrupt` and persisted nullable in `turn_metrics`) is kept as a diagnostic metric only. **Acceptance:** median `onset_to_stop_ms ≤ 300 ms` over `n ≥ 10` runs.

## Complete E2E Runs

Four complete runs of `pnpm --filter @amadeus/web test:e2e:bargein` (`n = 10` each, `n = 40` total), all on 2026-12-07. The run logs are local and not in the repo; the per-trial values are copied below.

| Run | Date (local) | Sample size | `onset_to_stop_ms` median | `onset_to_stop_ms` p90 | `onset_to_stop_ms` max | Misfires | `onset_to_stop_acoustic_ms` median / max | `detect_to_stop_ms` median / p90 / max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Run 1 | `2026-12-07 18:12:15` | `n = 10` | `98.4 ms` | `124.2 ms` | `134.2 ms` | `0` | `138.4 ms` / `174.2 ms` | `0.2 ms` / `0.3 ms` / `0.3 ms` |
| Run 2 | `2026-12-07 18:14:55` | `n = 10` | `94.2 ms` | `123.1 ms` | `123.9 ms` | `0` | `134.2 ms` / `163.9 ms` | `0.2 ms` / `0.4 ms` / `0.5 ms` |
| Run 3 | `2026-12-07 19:08:33` | `n = 10` | `108.8 ms` | `124.3 ms` | `124.6 ms` | `0` | `148.8 ms` / `164.6 ms` | `0.2 ms` / `0.3 ms` / `0.3 ms` |
| Run 4 | `2026-12-07 20:39:19` | `n = 10` | `113.3 ms` | `123.8 ms` | `123.8 ms` | `0` | `153.3 ms` / `163.8 ms` | `0.2 ms` / `0.3 ms` / `0.3 ms` |
| Pooled | `2026-12-07` | `n = 40` | `104.3 ms` | `123.8 ms` | `134.2 ms` | `0` | `144.3 ms` / `174.2 ms` | `0.2 ms` / `0.3 ms` / `0.5 ms` |

`audioCtxLatencyMs` (`outputLatency` / `baseLatency` per `docs/DESIGN.md:934`) is `40.0 ms` in `38` of `40` trials and `48.0 ms` in `2` of `40` trials (`bargein-e2e.txt` run 3 and `readme-bargein-e2e.txt` run 10).

## Pooled Results

`apps/web/e2e/bargein.e2e.ts:88-99` computes quantiles from the sorted array `sorted` (0-indexed) as:

```text
idx = (sorted.length - 1) * p
lo = Math.floor(idx), hi = Math.ceil(idx), frac = idx - lo
quantile(values, p) = sorted[lo] * (1 - frac) + sorted[hi] * frac
```

The `40` `onset_to_stop_ms` values (ms) from the four runs, sorted in ascending order:

```text
[
   0] 92.4,  92.8,  93.5,  93.5,  93.5,  93.7,  93.8,  93.9,  93.9,  94.1,
  [10] 94.1,  94.3,  94.5,  94.7,  94.8, 102.1, 103.1, 103.2, 103.7, 104.1,
  [20] 104.5, 104.5, 112.1, 112.9, 113.1, 113.5, 113.7, 113.9, 114.3, 122.8,
  [30] 123.0, 123.0, 123.1, 123.1, 123.8, 123.8, 123.9, 124.3, 124.6, 134.2
]
```

- **Pooled median (`n = 40`, `p = 0.5`):** `idx = (40 - 1) * 0.5 = 19.5`, so `lo = 19`, `hi = 20`, `frac = 0.5`. `(sorted[19] + sorted[20]) / 2 = (104.1 + 104.5) / 2 = 104.3 ms`.
- **Pooled p90 (`n = 40`, `p = 0.9`):** `idx = (40 - 1) * 0.9 = 35.1`, so `lo = 35`, `hi = 36`, `frac = 0.1`. `123.8 * 0.9 + 123.9 * 0.1 = 123.81 ms` (`123.8 ms`).
- **Pooled min and max (`n = 40`):** `sorted[0] = 92.4 ms` min, `sorted[39] = 134.2 ms` max.
- **Pooled misfires (`n = 40`):** `0 + 0 + 0 + 0 = 0` misfires across `40` triggers.
- **Pooled `detect_to_stop_ms` (`n = 40`):** median `0.2 ms` (`idx = 19.5`, `(0.2 + 0.2) / 2`), p90 `0.3 ms` (`idx = 35.1`, `0.3 * 0.9 + 0.3 * 0.1`), max `0.5 ms`.
- **Pooled `onset_to_stop_acoustic_ms` (`n = 40`):** median `144.3 ms` (`idx = 19.5`, `(144.1 + 144.5) / 2`), p90 `163.8 ms` (`idx = 35.1`, `163.8 * 0.9 + 163.9 * 0.1`), max `174.2 ms`.

## Per-trial data

Lines copied from the four run logs.

```text
bargein-e2e.txt:47: Runs (n): 10
bargein-e2e.txt:48: onset_to_stop_ms (ms): median=98.4, p90=124.2, max=134.2
bargein-e2e.txt:49: detect_to_stop_ms (ms): median=0.2, p90=0.3, max=0.3
bargein-e2e.txt:50: onset_to_stop_acoustic_ms (ms): median=138.4, max=174.2
bargein-e2e.txt:51: vad-web during playback: triggers=10, misfires=0
bargein-e2e.txt:52:   run=1 onset_to_stop_ms=102.1 detect_to_stop_ms=0.10 audioCtxLatencyMs=40.0 afterStartMs=1848.8 beforeEndMs=2151.2 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:53:   run=2 onset_to_stop_ms=93.9 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1858.6 beforeEndMs=2141.4 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:54:   run=3 onset_to_stop_ms=112.1 detect_to_stop_ms=0.20 audioCtxLatencyMs=48.0 afterStartMs=1874.4 beforeEndMs=2125.6 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:55:   run=4 onset_to_stop_ms=123.1 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1830.3 beforeEndMs=2169.7 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:56:   run=5 onset_to_stop_ms=134.2 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1858.0 beforeEndMs=2142.0 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:57:   run=6 onset_to_stop_ms=94.8 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1859.0 beforeEndMs=2141.0 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:58:   run=7 onset_to_stop_ms=93.5 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1840.9 beforeEndMs=2159.1 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:59:   run=8 onset_to_stop_ms=114.3 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1860.1 beforeEndMs=2139.9 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:60:   run=9 onset_to_stop_ms=94.5 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1842.9 beforeEndMs=2157.1 triggers=1 misfires=0 ncc=0.646
bargein-e2e.txt:61:   run=10 onset_to_stop_ms=93.8 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1841.4 beforeEndMs=2158.6 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:47: Runs (n): 10
bargein-e2e2.txt:48: onset_to_stop_ms (ms): median=94.2, p90=123.1, max=123.9
bargein-e2e2.txt:49: detect_to_stop_ms (ms): median=0.2, p90=0.4, max=0.5
bargein-e2e2.txt:50: onset_to_stop_acoustic_ms (ms): median=134.2, max=163.9
bargein-e2e2.txt:51: vad-web during playback: triggers=10, misfires=0
bargein-e2e2.txt:52:   run=1 onset_to_stop_ms=94.7 detect_to_stop_ms=0.10 audioCtxLatencyMs=40.0 afterStartMs=1823.3 beforeEndMs=2176.7 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:53:   run=2 onset_to_stop_ms=93.5 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1858.6 beforeEndMs=2141.4 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:54:   run=3 onset_to_stop_ms=94.3 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1840.1 beforeEndMs=2159.9 triggers=1 misfires=0 ncc=0.616
bargein-e2e2.txt:55:   run=4 onset_to_stop_ms=94.1 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1831.7 beforeEndMs=2168.3 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:56:   run=5 onset_to_stop_ms=123.9 detect_to_stop_ms=0.50 audioCtxLatencyMs=40.0 afterStartMs=1856.8 beforeEndMs=2143.2 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:57:   run=6 onset_to_stop_ms=113.5 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1869.7 beforeEndMs=2130.3 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:58:   run=7 onset_to_stop_ms=93.5 detect_to_stop_ms=0.40 audioCtxLatencyMs=40.0 afterStartMs=1877.8 beforeEndMs=2122.2 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:59:   run=8 onset_to_stop_ms=92.4 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1861.5 beforeEndMs=2138.5 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:60:   run=9 onset_to_stop_ms=123.0 detect_to_stop_ms=0.10 audioCtxLatencyMs=40.0 afterStartMs=1857.3 beforeEndMs=2142.7 triggers=1 misfires=0 ncc=0.646
bargein-e2e2.txt:61:   run=10 onset_to_stop_ms=92.8 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1861.1 beforeEndMs=2138.9 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:47: Runs (n): 10
livefix-bargein.txt:48: onset_to_stop_ms (ms): median=108.8, p90=124.3, max=124.6
livefix-bargein.txt:49: detect_to_stop_ms (ms): median=0.2, p90=0.3, max=0.3
livefix-bargein.txt:50: onset_to_stop_acoustic_ms (ms): median=148.8, max=164.6
livefix-bargein.txt:51: vad-web during playback: triggers=10, misfires=0
livefix-bargein.txt:52:   run=1 onset_to_stop_ms=122.8 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1846.4 beforeEndMs=2153.6 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:53:   run=2 onset_to_stop_ms=104.5 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1846.9 beforeEndMs=2153.1 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:54:   run=3 onset_to_stop_ms=94.1 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1858.6 beforeEndMs=2141.4 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:55:   run=4 onset_to_stop_ms=124.3 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1829.3 beforeEndMs=2170.7 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:56:   run=5 onset_to_stop_ms=123.0 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1869.7 beforeEndMs=2130.3 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:57:   run=6 onset_to_stop_ms=104.1 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1849.2 beforeEndMs=2150.8 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:58:   run=7 onset_to_stop_ms=113.1 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1879.3 beforeEndMs=2120.7 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:59:   run=8 onset_to_stop_ms=103.1 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1848.8 beforeEndMs=2151.2 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:60:   run=9 onset_to_stop_ms=124.6 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1830.8 beforeEndMs=2169.2 triggers=1 misfires=0 ncc=0.646
livefix-bargein.txt:61:   run=10 onset_to_stop_ms=103.2 detect_to_stop_ms=0.10 audioCtxLatencyMs=40.0 afterStartMs=1849.1 beforeEndMs=2150.9 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:41: Runs (n): 10
readme-bargein-e2e.txt:42: onset_to_stop_ms (ms): median=113.3, p90=123.8, max=123.8
readme-bargein-e2e.txt:43: detect_to_stop_ms (ms): median=0.2, p90=0.3, max=0.3
readme-bargein-e2e.txt:44: onset_to_stop_acoustic_ms (ms): median=153.3, max=163.8
readme-bargein-e2e.txt:45: vad-web during playback: triggers=10, misfires=0
readme-bargein-e2e.txt:46:   run=1 onset_to_stop_ms=123.8 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1837.0 beforeEndMs=2163.0 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:47:   run=2 onset_to_stop_ms=123.1 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1849.7 beforeEndMs=2150.3 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:48:   run=3 onset_to_stop_ms=93.9 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1864.5 beforeEndMs=2135.5 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:49:   run=4 onset_to_stop_ms=93.7 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1857.5 beforeEndMs=2142.5 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:50:   run=5 onset_to_stop_ms=113.9 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1840.2 beforeEndMs=2159.8 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:51:   run=6 onset_to_stop_ms=103.7 detect_to_stop_ms=0.30 audioCtxLatencyMs=40.0 afterStartMs=1844.1 beforeEndMs=2155.9 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:52:   run=7 onset_to_stop_ms=113.7 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1858.8 beforeEndMs=2141.2 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:53:   run=8 onset_to_stop_ms=123.8 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1860.1 beforeEndMs=2139.9 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:54:   run=9 onset_to_stop_ms=112.9 detect_to_stop_ms=0.20 audioCtxLatencyMs=40.0 afterStartMs=1839.5 beforeEndMs=2160.5 triggers=1 misfires=0 ncc=0.646
readme-bargein-e2e.txt:55:   run=10 onset_to_stop_ms=104.5 detect_to_stop_ms=0.20 audioCtxLatencyMs=48.0 afterStartMs=1865.2 beforeEndMs=2134.8 triggers=1 misfires=0 ncc=0.646
```

## Run of 2026-12-24 on tree f31c668

This run measured the barge-in latency of the UI of pull request #5 before its merge. It is not a part of the pooled results of n = 40 trials above.

- Tree: `f31c668`. This tree is commit `a1212b0` of pull request #5, merged with main at commit `795a890`.
- Main got the same UI with the merge commit `bde1ee0` of pull request #5.
- Command: `pnpm -C apps/web test:e2e:bargein`. The run used the fake server adapters and headless Chromium, with no API key.
- Sample: 1 run of 10 trials (n = 10 trials).

### Pass rule of the run

The coordinator wrote this rule before the run. One run decides, and the rule did not change after the result.

1. The median of `onset_to_stop_ms` is 114.3 ms or less.
2. The p90 of `onset_to_stop_ms` is 134 ms or less.
3. The count of misfires is 0.

If the 3 conditions are true, the run passes, and pull request #5 merges.
The rule also stated a known weakness. The values lie on steps of about 10 ms, and the limit of 114.3 ms is on a step.
Thus one run of 10 trials can fail with no real change.

### Result of the run

These lines are a copy of the run log (n = 10 trials):

```text
Runs (n): 10
onset_to_stop_ms (ms): median=107.3, p90=123.0, max=123.6
detect_to_stop_ms (ms): median=0.2, p90=0.3, max=0.3
onset_to_stop_acoustic_ms (ms): median=158.0, max=301.0
vad-web during playback: triggers=10, misfires=0
```

These are the values of each trial (n = 10 trials):

| Trial | `onset_to_stop_ms` | `audioCtxLatencyMs` | Misfires |
| --- | --- | --- | --- |
| 1 | 122.5 ms | 40.0 ms | 0 |
| 2 | 122.9 ms | 40.0 ms | 0 |
| 3 | 101.8 ms | 40.0 ms | 0 |
| 4 | 102.5 ms | 40.0 ms | 0 |
| 5 | 101.3 ms | 40.0 ms | 0 |
| 6 | 112.1 ms | 40.0 ms | 0 |
| 7 | 92.0 ms | 208.0 ms | 0 |
| 8 | 93.0 ms | 208.0 ms | 0 |
| 9 | 113.4 ms | 40.0 ms | 0 |
| 10 | 123.6 ms | 40.0 ms | 0 |

The command `node scripts/measured-stats.mjs bargein` computes the statistics again from the data file. This is its output:

```text
barge-in run, tree f31c668, quantile rule of apps/web/e2e/bargein.e2e.ts
onset_to_stop_ms: n = 10, median = 107.3 ms, p90 = 123.0 ms, max = 123.6 ms, misfires = 0
sorted onset_to_stop_ms (ms): 92.0 93.0 101.3 101.8 102.5 112.1 113.4 122.5 122.9 123.6
```

The median and the p90 use the quantile rule of `apps/web/e2e/bargein.e2e.ts`, as in the section "Pooled Results". They do not use the nearest-rank method.

The result against the rule (n = 10 trials):

- The median of `onset_to_stop_ms` is 107.3 ms. The limit is 114.3 ms. Pass.
- The p90 of `onset_to_stop_ms` is 123.0 ms. The limit is 134 ms. Pass.
- The count of misfires is 0. Pass.

Thus the run passed, and pull request #5 merged as commit `bde1ee0`. The maximum of `onset_to_stop_ms` was 123.6 ms (n = 10 trials).

### Conditions and limits of the run

- The total CPU load before the run was 100 % in each of 4 samples of 2 s (n = 4 samples). The cause of this load is not known.
- `audioCtxLatencyMs` was 208.0 ms in 2 trials (trials 7 and 8) and 40.0 ms in 8 trials (n = 10 trials).
- The pooled results of n = 40 trials above had an `audioCtxLatencyMs` of 40.0 ms or 48.0 ms in each trial.
- `onset_to_stop_ms` does not include `audioCtxLatencyMs`. `onset_to_stop_acoustic_ms` is `onset_to_stop_ms` plus `audioCtxLatencyMs` (`apps/web/e2e/bargein.e2e.ts`).
  Thus trials 7 and 8 have the 2 largest values of `onset_to_stop_acoustic_ms`. The maximum is 301.0 ms (n = 10 trials).
- The sample is 1 run (n = 10 trials). The pooled results of n = 40 trials above do not include this run.

The values of this section are also in the data file [data/measured-2026-12-24.json](data/measured-2026-12-24.json).
The keyless test `packages/evals/src/docs/measured-2026-12-24.test.ts` compares the data file with this section.
