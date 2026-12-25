# Live latency waterfall

This file describes the live latency waterfall of the call screen in apps/web. The waterfall shows the stage times of each turn from the turn_metrics event.

## Unslop audit

The audit was done on 2026-12-25 with the design skill `unslop` (by Damir Sokolovsky, licence CC BY 4.0). It was design pass 2 of the waterfall.

Scope of the audit:

- `apps/web/src/components/LatencyWaterfall.tsx` (the component).
- The line of `apps/web/src/App.tsx` that mounts the component.
- The `.waterfall-grow` block of `apps/web/src/index.css`.

The audit used an image from the agent e2e test with fake adapters (`pnpm -C apps/web test:e2e:agent --waterfall-shot=<file>`). In that call, all 4 turns are plain turns. Thus the image shows no tool turn, no interrupted turn and no turn with null stages.

Result of step 3 of the skill: light slop. The screen has a design, and only a small number of signs were found. Thus the audit did only polish repairs. It did not change the direction, the palette or the fonts.

| Id | Pass | Where | Finding | State |
|---|---|---|---|---|
| U1 | details | apps/web/src/components/LatencyWaterfall.tsx | The track and the fills had a radius of 6 px on a height of 12 px. Thus each bar was a pill, and a short bar of about 30 ms showed as a round dot. | Fixed: the track, the fills and the legend swatches have square ends. |
| U2 | colour | apps/web/src/components/LatencyWaterfall.tsx | Each bar used the accent colour, also the total bar. Thus no bar led, and each turn had 6 accent bars. | Fixed: the total bar uses the neutral muted step. The stage bars keep the accent. |
| U3 | layout | apps/web/src/components/LatencyWaterfall.tsx | In the legend, the outlined swatch was at the end of line 1, and its text was at the start of line 2. | Fixed: each swatch and its text are one group. The groups are 16 px apart, and a swatch is 8 px from its text. |
| U4 | spacing | apps/web/src/components/LatencyWaterfall.tsx | The cells of the table had a vertical padding of 6 px (py-1.5), which is not on the 4 px grid. | Fixed: the cells use py-2 (8 px). |
| U5 | details | apps/web/src/components/LatencyWaterfall.tsx | The summary "Earlier turns" had no hover state, but the summary "Developer details" on the same screen has one. | Fixed: the summary has a pointer cursor and the text colour on hover, with no transition. |
| U6 | motion | apps/web/src/components/LatencyWaterfall.tsx | The key of an earlier turn was its index in the list with the newest turn first. Each new turn changed the keys, so the open earlier turns played the grow motion again. | Fixed: the key uses the arrival index of the turn. |
| U7 | copy | apps/web/src/components/LatencyWaterfall.tsx | The header figure "To first audio" and the row "Total to first audio" show the same number in each turn. | Not fixed: the row label comes from turn-waterfall.ts, and the header total is in the DOM contract of S3. |
| U8 | type | apps/web/src/components/LatencyWaterfall.tsx | The heading "Latency waterfall" (mono, 12 px, muted) is smaller than the turn titles (14 px, semibold). | Not fixed: the other panels of the call screen use the same heading style, so a change needs a change of a different screen. |

Findings: 8. Fixed: 6. Not fixed: 2.

The images of the audit are in the run folder, not in git: `waterfall-audit-before.png` and `waterfall-audit-after.png`.
