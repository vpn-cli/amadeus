# Call inspector

This file describes the call inspector of the web client in apps/web. The call inspector is a page that shows one saved call: each turn, its timeline, its tool calls and its errors. It can also play the audio record of the call.

## Unslop audit

On 2026-12-26, design pass 2 used the skill unslop as an audit of InspectorPage.tsx, TurnCard.tsx, CallReplay.tsx and the button open-inspector-btn of the call screen.
The verdict is light slop: the page uses only the tokens and has no emoji, glow or motion, but it had small signs.

| Id | Pass | Where | Finding | State |
| --- | --- | --- | --- | --- |
| U1 | spacing | InspectorPage.tsx, sections inspector-call-errors and Turns | The gap under a section label was 12 px, 16 px or 24 px, so the sections did not have one rhythm. | fixed |
| U2 | color | InspectorPage.tsx inspector-error and TurnCard.tsx inspector-tool-call | Each error and each failed tool call had a red border and red text, so the red signal was double. | fixed |
| U3 | type | TurnCard.tsx inspector-turn-title and inspector-total | Each turn title and each total used the weight 600, the same weight as the page title. | fixed |
| U4 | details | TurnCard.tsx inspector-outcome | Each turn had an outcome chip, so each ok was a pill of meta data. Now only a failed outcome has a chip. | fixed |
| U5 | details | TurnCard.tsx replay-turn-mic and replay-turn-agent | The replay buttons were large filled pills, and they were the loudest chrome of each turn. | fixed |
| U6 | copy | InspectorPage.tsx inspector-loading, inspector-malformed-id and inspector-not-found | The short status line and the 2 lead lines had a period at the end. | fixed |
| U7 | copy | TurnCard.tsx inspector-outcome and inspector-interrupted-badge | An interrupted turn shows the word interrupted 2 times, in 2 different letter cases. | not fixed: the DOM contract of S3 requires both elements and the fixed text Interrupted. |
| U8 | layout | TurnCard.tsx TurnCard | A turn with short text has a tall empty area in the left column, next to the stage times. | not fixed: the stored data sets the height, and a new turn layout needs the design approval of Vipin. |

Findings: 8. Fixed: 6. Not fixed: 2.

The audit used 2 images of the page before the fixes and 2 images after the fixes, from the agent e2e with the option `--inspector-shot=`.
