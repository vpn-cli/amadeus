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
