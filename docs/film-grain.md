# Film grain overlay of apps/web

Decision ui5-1 of the owner (2026-12-24) adds a film grain overlay on `body::after` to each page of the web client. The locked values of the overlay are in [design-system.md](design-system.md).

## Barge-in latency before the change

This section gives the barge-in latency of the base commit `c311dfc`, before the overlay was added. The runs after the change are compared with these runs.

Each run used the command `pnpm --filter @amadeus/web test:e2e:bargein` with the exclusive lock of the heavy-check tool. The runs were done on 2026-12-26 (UTC). Each run has 10 trials.

The rule of the harness: the median of onset_to_stop_ms is 300 ms or less. Each run below obeys this rule.

| Run | Commit | n (trials) | Median onset_to_stop_ms (ms) | p90 onset_to_stop_ms (ms) | Exit code |
| --- | --- | --- | --- | --- | --- |
| before 1 | `c311dfc` | 10 | 118.4 | 124.5 | 0 |
| before 2 | `c311dfc` | 10 | 112.7 | 122.8 | 0 |

## Barge-in latency after the change

This section gives the barge-in latency of commit `88050da`, with the overlay. The command and the lock are the same as in the runs before the change. The runs were done on 2026-12-26 (UTC).

| Run | Commit | n (trials) | Median onset_to_stop_ms (ms) | p90 onset_to_stop_ms (ms) | Exit code |
| --- | --- | --- | --- | --- | --- |
| after 1 | `88050da` | 10 | 108.7 | 124.0 | 0 |
| after 2 | `88050da` | 10 | 113.7 | 123.1 | 0 |

Each run has n = 10 trials. Before the change, the medians were 118.4 ms and 112.7 ms. After the change, the medians were 108.7 ms and 113.7 ms. Each run after the change obeys the rule of the harness (a median of 300 ms or less). These numbers are facts for the owner. This task sets no new limit.

## E2E runs after the change

The runs used commit `88050da`. They need no API key and make no live call.

- `pnpm --filter @amadeus/web test:e2e`: exit code 0, status PASS.
- `pnpm --filter @amadeus/web test:e2e:agent`: exit code 0, status PASS.
- `pnpm -C apps/web test:e2e:grain`: exit code 0, status PASS. The script reads the computed style of `body::after` at 1440 x 900 and at 390 x 844.

## Unslop audit of the changed files

The audit used one design skill, unslop, as a report only. It examined 4 files, the changed files below apps/web:

- `apps/web/e2e/grain.e2e.ts`
- `apps/web/package.json`
- `apps/web/src/index.css`
- `apps/web/src/styles/film-grain.test.ts`

The audit found 1 finding. Unslop lists grain as a trend, and the `body::after` rule adds a grain. The overlay is locked by decision ui5-1, so the finding gets no change. The audit did not change a locked value. This task corrects no finding.

## Human steps

1. Look at the grain in Chrome on a desktop and on a phone. Only a person can judge the look of the texture.
2. Approve the feTurbulence parameters: type fractalNoise, baseFrequency 0.8, numOctaves 3 and stitchTiles stitch. The locked values of the owner do not give these parameters.
