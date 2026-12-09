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

Four local output files in the gitignored output directory contain complete `n = 10` runs of `pnpm --filter @amadeus/web test:e2e:bargein`. `readme-bargein-e2e.txt` (`2026-12-07 20:39:19`) is the `113.3 ms` run from Handoff 09. `bargein-e2e.txt` (`2026-12-07 18:12:15`, `98.4 ms` median) is also a complete `n = 10` run, so this report includes all four runs (`n = 40` total).

| Run | Source log (gitignored) | Date (local) | Sample size | `onset_to_stop_ms` median | `onset_to_stop_ms` p90 | `onset_to_stop_ms` max | Misfires | `onset_to_stop_acoustic_ms` median / max | `detect_to_stop_ms` median / p90 / max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Run 1 | `bargein-e2e.txt` | `2026-12-07 18:12:15` | `n = 10` | `98.4 ms` | `124.2 ms` | `134.2 ms` | `0` | `138.4 ms` / `174.2 ms` | `0.2 ms` / `0.3 ms` / `0.3 ms` |
| Run 2 | `bargein-e2e2.txt` | `2026-12-07 18:14:55` | `n = 10` | `94.2 ms` | `123.1 ms` | `123.9 ms` | `0` | `134.2 ms` / `163.9 ms` | `0.2 ms` / `0.4 ms` / `0.5 ms` |
| Run 3 | `livefix-bargein.txt` | `2026-12-07 19:08:33` | `n = 10` | `108.8 ms` | `124.3 ms` | `124.6 ms` | `0` | `148.8 ms` / `164.6 ms` | `0.2 ms` / `0.3 ms` / `0.3 ms` |
| Run 4 | `readme-bargein-e2e.txt` | `2026-12-07 20:39:19` | `n = 10` | `113.3 ms` | `123.8 ms` | `123.8 ms` | `0` | `153.3 ms` / `163.8 ms` | `0.2 ms` / `0.3 ms` / `0.3 ms` |
| Pooled | All 4 complete runs | `2026-12-07` | `n = 40` | `104.3 ms` | `123.8 ms` | `134.2 ms` | `0` | `144.3 ms` / `174.2 ms` | `0.2 ms` / `0.3 ms` / `0.5 ms` |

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

## Extracted Select-String Output

Exact lines from `Select-String` on the four `*bargein*` logs (`-Pattern "^Runs \(n\):|^onset_to_stop_ms \(ms\):|^detect_to_stop_ms \(ms\):|^onset_to_stop_acoustic_ms \(ms\):|^vad-web during playback:|^\s+run=\d+"`):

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

## All Local Bargein Output Files

`Get-ChildItem -Filter "*bargein*"` in the local output directory (gitignored) returns `68` files:

| File | Bytes | LastWriteTime | Contents |
| --- | --- | --- | --- |
| `bargein-plan-search.txt` | `540712` | `2026-12-07 17:39:27` | Plan search log |
| `bargein-plan-search2.txt` | `27713` | `2026-12-07 17:39:38` | Plan search log |
| `bargein-plan-design-lines.txt` | `27604` | `2026-12-07 17:40:26` | Design line extract |
| `bargein-design-905-920.txt` | `3302` | `2026-12-07 17:47:14` | Design line extract |
| `bargein-c1-tc.txt` | `554` | `2026-12-07 17:48:57` | Typecheck log |
| `bargein-c1-lint.txt` | `652` | `2026-12-07 17:48:57` | Lint log |
| `bargein-c2-install.txt` | `4012` | `2026-12-07 17:51:21` | Package install log |
| `bargein-c2-pnpm.txt` | `890` | `2026-12-07 17:51:36` | Package command log |
| `bargein-c2-tc.txt` | `10370` | `2026-12-07 17:52:25` | Typecheck log |
| `bargein-c2-lint.txt` | `652` | `2026-12-07 17:52:25` | Lint log |
| `bargein-c2-build.txt` | `6738` | `2026-12-07 17:52:37` | Build log |
| `bargein-c2-test.txt` | `964` | `2026-12-07 17:52:41` | Unit test log |
| `bargein-c2-tc2.txt` | `554` | `2026-12-07 17:53:03` | Typecheck log |
| `bargein-c2-lint2.txt` | `652` | `2026-12-07 17:53:03` | Lint log |
| `bargein-c2-test2.txt` | `966` | `2026-12-07 17:53:10` | Unit test log |
| `bargein-c3-tc.txt` | `554` | `2026-12-07 17:53:39` | Typecheck log |
| `bargein-c3-lint.txt` | `652` | `2026-12-07 17:53:39` | Lint log |
| `bargein-c3-test.txt` | `974` | `2026-12-07 17:53:46` | Unit test log |
| `bargein-c4-tc.txt` | `2288` | `2026-12-07 17:57:12` | Typecheck log |
| `bargein-c4-lint.txt` | `652` | `2026-12-07 17:57:12` | Lint log |
| `bargein-c4-test.txt` | `21292` | `2026-12-07 17:57:22` | Unit test log |
| `bargein-c4-tc2.txt` | `554` | `2026-12-07 17:57:49` | Typecheck log |
| `bargein-c4-lint2.txt` | `652` | `2026-12-07 17:57:49` | Lint log |
| `bargein-c4-test2.txt` | `3274` | `2026-12-07 17:57:57` | Unit test log |
| `bargein-c5-tc.txt` | `3714` | `2026-12-07 17:59:08` | Typecheck log |
| `bargein-c5-lint.txt` | `652` | `2026-12-07 17:59:08` | Lint log |
| `bargein-c5-proto.txt` | `20584` | `2026-12-07 17:59:14` | Protocol test log |
| `bargein-c5-web.txt` | `3274` | `2026-12-07 17:59:18` | Web test log |
| `bargein-c5-tc2.txt` | `554` | `2026-12-07 17:59:41` | Typecheck log |
| `bargein-c5-lint2.txt` | `652` | `2026-12-07 17:59:41` | Lint log |
| `bargein-c5-proto2.txt` | `1988` | `2026-12-07 17:59:47` | Protocol test log |
| `bargein-c5-srv2.txt` | `1584` | `2026-12-07 17:59:51` | Server test log |
| `bargein-c5-web2.txt` | `1162` | `2026-12-07 17:59:59` | Web test log |
| `bargein-c6-tc.txt` | `9710` | `2026-12-07 18:02:28` | Typecheck log |
| `bargein-c6-lint.txt` | `652` | `2026-12-07 18:02:28` | Lint log |
| `bargein-c6-test.txt` | `16534` | `2026-12-07 18:02:37` | Server test log |
| `bargein-c6-tc2.txt` | `554` | `2026-12-07 18:03:42` | Typecheck log |
| `bargein-c6-lint2.txt` | `652` | `2026-12-07 18:03:42` | Lint log |
| `bargein-c6-test2.txt` | `16312` | `2026-12-07 18:03:51` | Server test log |
| `bargein-c6-tc3.txt` | `554` | `2026-12-07 18:04:30` | Typecheck log |
| `bargein-c6-lint3.txt` | `652` | `2026-12-07 18:04:30` | Lint log |
| `bargein-c6-test3.txt` | `14338` | `2026-12-07 18:04:39` | Server test log |
| `bargein-c6-tc4.txt` | `554` | `2026-12-07 18:05:16` | Typecheck log |
| `bargein-c6-lint4.txt` | `652` | `2026-12-07 18:05:16` | Lint log |
| `bargein-c6-alltests.txt` | `19404` | `2026-12-07 18:05:55` | Server test log |
| `bargein-i9-prop.txt` | `6348` | `2026-12-07 18:06:37` | Reducer property test log |
| `bargein-i9-rec1.txt` | `3718` | `2026-12-07 18:06:54` | Recorded-audio integration log |
| `bargein-i9-rec2.txt` | `3736` | `2026-12-07 18:07:12` | Recorded-audio integration log |
| `bargein-i9-rec3.txt` | `3730` | `2026-12-07 18:07:29` | Recorded-audio integration log |
| `bargein-c7-tc.txt` | `1960` | `2026-12-07 18:10:04` | Typecheck log |
| `bargein-c7-lint.txt` | `652` | `2026-12-07 18:10:04` | Lint log |
| `bargein-e2e.txt` | `10876` | `2026-12-07 18:12:15` | Complete E2E run 1 (`n = 10`) |
| `bargein-c7-tc2.txt` | `554` | `2026-12-07 18:12:45` | Typecheck log |
| `bargein-c7-lint2.txt` | `652` | `2026-12-07 18:12:45` | Lint log |
| `bargein-e2e2.txt` | `10872` | `2026-12-07 18:14:55` | Complete E2E run 2 (`n = 10`) |
| `bargein-final-tc.txt` | `554` | `2026-12-07 18:15:31` | Typecheck log |
| `bargein-final-lint.txt` | `652` | `2026-12-07 18:15:31` | Lint log |
| `bargein-final-audio.txt` | `1798` | `2026-12-07 18:15:38` | Audio test log |
| `bargein-final-proto.txt` | `1988` | `2026-12-07 18:15:40` | Protocol test log |
| `bargein-final-web.txt` | `3272` | `2026-12-07 18:15:44` | Web test log |
| `bargein-final-srv.txt` | `19420` | `2026-12-07 18:16:21` | Server test log |
| `bargein-docs.txt` | `12580` | `2026-12-07 18:23:42` | Docs diff log |
| `bargein-cov.txt` | `13522` | `2026-12-07 18:24:20` | Server coverage log |
| `bargein-diag.txt` | `8788` | `2026-12-07 18:27:02` | Trial timing diagnostic JSON |
| `bargein-cov2.txt` | `24058` | `2026-12-07 18:27:55` | Server coverage log |
| `bargein-check.txt` | `29448` | `2026-12-07 18:28:15` | Verification summary log |
| `livefix-bargein.txt` | `10886` | `2026-12-07 19:08:33` | Complete E2E run 3 (`n = 10`) |
| `readme-bargein-e2e.txt` | `9386` | `2026-12-07 20:39:19` | Complete E2E run 4 (`n = 10`) |

## Scope Notes

- No local output file or file in `docs/` states the reason why some `onset_to_stop_ms` values fall below `96 ms`.
- No local output file or file in `docs/` records manual headphones or speakers barge-in checks.
