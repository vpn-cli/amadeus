# Live latency waterfall

This file describes the live latency waterfall of the call screen in apps/web. The waterfall shows the stage times of each turn from the turn_metrics event.

## What the call screen shows

The waterfall is on the call screen, in agent mode only. `apps/web/src/App.tsx` mounts `LatencyWaterfall` when the call is not in echo mode.

The only data source is the turn_metrics event (`TurnMetricsEventSchema` of `packages/protocol/src/events.ts`). The server and the event have no change in this task.

The call controller keeps each turn_metrics event of the call in arrival sequence (`apps/web/src/call/controller.ts`). If a second event for the same turn arrives, it replaces the first event. A new call starts with an empty list.

Before the first turn_metrics event of a call, the component shows nothing. After that event, the panel "Latency waterfall" shows these parts (`apps/web/src/components/LatencyWaterfall.tsx`):

- The legend. It says that the time axis starts at the end of the speech of the caller, on the server clock. It also gives the meaning of a solid bar and of an outlined bar.
- The latest turn, first.
- The earlier turns, newest first, in a closed details element. Its summary is "Earlier turns (N)", and N is the count of earlier turns.

The header of a turn has the title "Turn" with the turn id, the outcome of the turn, and the LLM provider label. The provider label is not shown when `llm_provider` is null. If `total_ms` is not null, the header also gives it as "To first audio".

Below the header, a table has one row for each bar. A row has these columns:

- The label of the stage, and the field name below it.
- Start: the start of the bar on the time axis, or the text "not in the event". On small screens, this column is hidden.
- Time: the value of the field.
- The bar, on the track of the turn.

The header row of the table gives the two ends of the time axis: 0 ms and the scale of the turn. Each time is text with 1 decimal, for example "590.0 ms". This example is `vad_end_ms` of the fixed test event `PLAIN_TURN` in `apps/web/src/waterfall/fixtures.ts`.

Each value is text in the table, not a colour only. The track and the fill of each bar are `aria-hidden`, so a screen reader reads only the table. If a turn has no bar, the turn shows the text "No stage times".

If reduced motion is off, each fill has the CSS class `waterfall-grow`, and the fill grows from the left edge. If reduced motion is on, the component does not add this class (`apps/web/src/hooks/usePrefersReducedMotion.ts`). The `prefers-reduced-motion` media query of `apps/web/src/index.css` also stops the motion. The text and the values are the same in the two modes.

## Meaning of each field

The pure function `buildTurnWaterfall` of `apps/web/src/waterfall/turn-waterfall.ts` maps one turn_metrics event to the bars. The meaning of each field comes from the marks of [turn-timer.ts](../apps/server/src/metrics/turn-timer.ts). An offset is the time from `t0Server` to the end mark. A duration is the time between the start mark and the end mark.

`t0Server` is the time when the server received the mic frame `t0_seq`. The mic frame `t0_seq` holds the end of the speech of the caller.

| Field | Kind | Start mark | End mark | Meaning |
|---|---|---|---|---|
| `vad_end_ms` | offset | `t0Server` | `tVadEnd` | The server VAD found the end of the utterance. |
| `stt_final_ms` | duration | `tVadEnd` | `tSttFinal` | The STT adapter gave the final transcript. |
| `llm_first_token_ms` | duration | `tSttFinal` | `tLlmFirstContentOrTool` | The first request to the LLM gave its first content token or its first tool call. |
| `ack_audio_ms` | offset | `t0Server` | `tFirstAckSent` | The server wrote the first frame of the ack clip to the WebSocket. |
| `tool_ms` | duration | `tToolComplete` | `tFollowUpFirst` | The follow-up request to the LLM gave its first content or tool call. This time does not include the run time of the tool. |
| `first_sentence_ms` | duration | `tLlmFirstContent` | `tFirstSentence` | The first content token of the LLM became the first sentence to TTS. |
| `tts_first_audio_ms` | duration | `tFirstFlushSent` | `tFirstReplySent` | The time from the first flush to TTS to the first frame of the reply audio on the WebSocket. This bar ends at `total_ms`. |
| `total_ms` | offset | `t0Server` | `tFirstReplySent` | The server wrote the first frame of the reply audio to the WebSocket. |
| `detect_to_stop_ms` | duration | none | none | The client measured it and sent it in the interrupt event. The value is null when the turn was not interrupted. |

The event has 3 more fields that give no bar:

- `t0_seq` is the sequence number of the mic frame of time 0. The function does not use it.
- `total_client_ms` is null in each event, because `buildMetrics` of `turn-timer.ts` always sends null.
- `client_latency_source` is also null in each event, for the same reason.

## Rules of the bars

A field with the value null gives no row and no bar. It does not show as 0. The value 0 gives a row and a bar.

The fixed test event `PLAIN_TURN` has `first_sentence_ms` 0, and the unit test expects a bar for it (`apps/web/src/waterfall/turn-waterfall.test.ts`).

The time axis of a turn starts at `t0Server` (0 ms). This table gives the start of each bar:

| Stage | Field | Start of the bar |
|---|---|---|
| vad_end | `vad_end_ms` | 0 |
| stt_final | `stt_final_ms` | `vad_end_ms` |
| llm_first_token | `llm_first_token_ms` | `vad_end_ms` + `stt_final_ms` |
| ack_audio | `ack_audio_ms` | 0 |
| tool | `tool_ms` | No start |
| first_sentence | `first_sentence_ms` | No start |
| tts_first_audio | `tts_first_audio_ms` | `total_ms` - `tts_first_audio_ms` |
| total | `total_ms` | 0 |
| detect_to_stop | `detect_to_stop_ms` | No start |

If a value of a start rule is null, the bar has no start. If the start of the tts_first_audio bar is less than 0, the bar has no start.

The end of a bar is its start plus its value. The scale of a turn is the largest end of its bars. For a bar with no start, the function uses the value. If a turn has no bar, its scale is 0.

The left edge of a bar is its start as a part of the scale. The width of a bar is its value as a part of the scale (`toPercent`).

A solid bar has a start on the time axis. An outlined bar has no start, and it gives only the length of a stage. An outlined bar starts at the left edge of the track. The total bar uses the muted colour step, and the other bars use the accent colour.

## Limits

- The tool_ms bar and the first_sentence_ms bar have no start. Their start marks tToolComplete and tLlmFirstContent are not in the event (`apps/server/src/metrics/turn-timer.ts`). The function does not derive a start from other fields.
- detect_to_stop_ms is a time that the client measured and sent in the interrupt event (`recordInterrupt` of `turn-timer.ts`). Thus it has no place on the time axis of the server.
- total_client_ms is not in the waterfall. `buildMetrics` of `turn-timer.ts` sends null. The client computes its own value in `apps/web/src/call/controller.ts` for the table "Per-Turn Client Latency".
- `docs/DESIGN.md` section 5.2 and line 12 of `docs/latency-report.md` say that tool_ms includes the tool execution. But the code records tToolComplete after the tool calls return (`apps/server/src/runtime/executors/tools.ts`). Thus tool_ms starts after the tool execution. This task changes no server file and neither of these 2 docs.
- Each turn has its own time scale. Thus the length of a bar does not compare two turns.
- The agent e2e test has only plain turns (`apps/web/e2e/agent.e2e.ts`). Only component tests cover a tool turn, an interrupted turn and a turn with null stages.
- No person examined the waterfall in a real call. That is a human step.

## Design passes and licences

Pass 1 used the design skill `dataviz`. The "Design pass:" line of `apps/web/src/components/LatencyWaterfall.tsx` names it. Pass 2 used the design skill `unslop` (see the section "Unslop audit").

No new dependency. The waterfall uses only the libraries that `apps/web` had before this task:

- React, version 19.3.1, licence MIT (`apps/web/node_modules/react/package.json`).
- Tailwind CSS, version 4.3.5, licence MIT (`apps/web/node_modules/tailwindcss/package.json`).
- The fonts Hanken Grotesk Variable and JetBrains Mono Variable have the licence SIL OFL 1.1 (`docs/design-system.md`).

The colours and the spacing come only from the tokens of `apps/web/src/styles/tokens.css`. This task added no token.

The repo holds no copy of a design skill. The SKILL.md of `unslop` gives the licence CC BY 4.0 (by Damir Sokolovsky). No SKILL.md of `dataviz` was found on this computer, so this file gives no licence for it.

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

## Tests

The tests use fixed turn_metrics events and fake adapters. No test needs an API key, and no test makes a live call.

- `apps/web/src/waterfall/turn-waterfall.test.ts`: unit tests of `buildTurnWaterfall`, `toPercent` and `formatMs`. They cover a plain turn, a tool turn, an interrupted turn and turns with null stages.
- `apps/web/src/components/LatencyWaterfall.test.tsx`: component tests of the rows, the texts, the solid and outlined bars, the earlier turns and reduced motion.
- `apps/web/src/App.waterfall.test.tsx`: tests of the mount of the waterfall on the call screen.
- `apps/web/src/call/controller.turn-metrics.test.ts` and `apps/web/src/call/controller.test.ts`: tests of the list of turn_metrics events in the call controller.
- `apps/web/src/waterfall/fixtures.ts`: the fixed test events `PLAIN_TURN`, `TOOL_TURN`, `INTERRUPTED_TURN`, `NULL_STAGES_TURN` and `ALL_NULL_TURN`.
- `apps/web/e2e/agent.e2e.ts`: the agent e2e test. It examines one waterfall turn for each turn of the call, and the total of each turn.

Run these commands from the repo root:

- `pnpm -C apps/web exec vitest run src/waterfall/turn-waterfall.test.ts`
- `pnpm -C apps/web exec vitest run src/components/LatencyWaterfall.test.tsx`
- `pnpm --filter @amadeus/web test:e2e`
- `pnpm --filter @amadeus/web test:e2e:agent`

The agent e2e test has the option `--waterfall-shot=<file>`. With this option, the test saves an image of the waterfall to that file.

## Human steps

These steps need a person. No agent of this task did them.

1. Look at the waterfall in Chrome during a call. Start the app with pnpm dev from the repo root. Speak 3 turns: a plain turn, a tool turn and a barge-in. Then turn on reduced motion in the operating system, and look at the waterfall again.
2. Make a screenshot of the waterfall for the README. README.md has no change in this task.
3. Make the decision about the proposal of the section "Proposal for the turn_metrics event".

## Proposal for the turn_metrics event

Not done. This change needs a decision of Vipin, because `packages/protocol/**` is a human-owned contract.

The exact change: in `TurnMetricsEventSchema` of `packages/protocol/src/events.ts`, add these 2 fields:

- `first_sentence_start_ms: z.number().nonnegative().nullable().default(null)`, with the value `tLlmFirstContent - t0Server`.
- `tool_start_ms: z.number().nonnegative().nullable().default(null)`, with the value `tToolComplete - t0Server`.

The work after the decision:

1. `TurnTimer.buildMetrics` of `apps/server/src/metrics/turn-timer.ts` sets the 2 fields.
2. The SQLite table `turn_metrics` of `apps/server/src/db/schema.ts` gets 2 columns for the 2 fields.
3. `buildTurnWaterfall` uses the 2 fields as the start of the first_sentence bar and of the tool bar.
