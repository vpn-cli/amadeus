# Call inspector

This file describes the call inspector of the web client in apps/web. The call inspector is a page that shows one saved call: each turn, its timeline, its tool calls and its errors. It can also play the audio record of the call.

## What the page shows

The page shows the saved data of one call. It reads the data of the server and changes no data.

The top of the page shows the title, the session ID and a close button. Then a panel shows the facts of the call:

- the start time in UTC;
- the length of the call, or "not ended";
- the end reason;
- the time zone;
- the count of turns.

Below the facts, the page shows the part "Summary and cost": the stored call summary and the cost of the call. See the section "Summary and cost".

When the server has an audio record of the call, the page shows the panel "Call audio" below the part "Summary and cost". See the section "Audio replay".

The page puts each error that has no turn ID in a separate list, "Errors with no turn". This list comes before the turns.

The page takes the turn IDs of the transcript, of the metrics and of the errors. It shows the turns from the lowest ID to the highest. For each turn, the page shows these items:

- the user text and the agent text;
- each tool call, with its name, its arguments, its result, its ok value and its duration;
- each error of the turn, with its time from the start of the call, its stage, its code, its recoverable value and its message;
- the outcome of the turn, and the time to the first audio;
- a timeline of the stages of the turn.

The timeline uses the last stored metrics row of the turn. The pure function `buildTurnWaterfall` of the live waterfall makes the bars from this row. See [latency-waterfall.md](latency-waterfall.md).
The page shows the bars in the table of the live waterfall, with no motion. If the turn has no stored metrics row, the page shows "No stored metrics".

For an interrupted turn, the page also shows the badge "Interrupted", the spoken text and `played_ms`. The spoken text is the text that the caller heard before the barge-in.
If the server stored an estimate of the spoken text, the page shows the mark "estimated". If a value is not stored, the page shows "not stored".

The page shows each value as text. It sets no HTML from the data.

## Summary and cost

The part "Summary and cost" comes after the facts of the call and before the panel "Call audio". On wide screens, the summary and the cost are side by side.

### Summary

The summary comes from the key `summary` of `GET /sessions/<id>`.
The page sends no request to `GET /sessions/<id>/summary`.

- If the key `summary` has a value, the page shows it with the component `CallSummary`. This is the form of the saved transcript view. See [call-summary.md](call-summary.md).
- For a null summary, or a body with no key `summary`, the page shows one short line: "No summary is stored for this call".

The server can store the summary after the load of the page. Thus, for a null summary, the page sends one second `GET /sessions/<id>` 3000 ms after the load.
The delay is `SUMMARY_REFETCH_DELAY_MS` in `apps/web/src/call/session-data.ts`. The saved transcript view uses the same value.

- If the second request gives a summary, the page shows it in the place of the short line. The turns and the audio replay stay. The page also loads the cost again one time, because the cost now includes the summary request. If this load gives no cost, the earlier result stays.
- If the second request fails or gives null again, the page does not change and shows no alert.
- After the second request, the page sends no more session requests. For a body with no key `summary`, it sends no second session request.
- When the page closes, it stops the timer. If the second request is open, the page stops that request.

### Cost

The cost comes from `GET /sessions/<id>/cost`. See the section "Cost route" of [call-cost.md](call-cost.md).
The page sends this request only in the state `loaded`. It sends it before the request for the audio record.
The page does not wait for the cost. The summary, the audio replay and the turns show before the cost has a result.

The attribute `data-cost-state` of the cost part has one of 4 values.

| `data-cost-state` | Cause | What the page shows |
| --- | --- | --- |
| `pending` | The request for the cost has no result yet. | The status line "Loading the cost". |
| `ready` | The route gives HTTP 200, and the page accepts the body. | The component `CallCost`: the total, the cost for each minute and one row for each line of the body. |
| `none` | The route gives HTTP 404. | The line "The server has no cost for this call". |
| `failed` | The route gives a different HTTP status, the page cannot read the body, or the server does not answer. | The line "No cost." and the cause, for example "No cost. The cost did not load." |

A 404 of the cost route gives the state `none`, and the rest of the page loads. A failed cost shows no alert, and the turns stay on the page.
The page accepts a cost body only if its `session_id` is the session ID of the page.

The component `CallCost` shows these items:

- The total cost and the cost for each minute, in USD with 6 decimals, for example "0.000240 USD".
- An amount above 0 that rounds to 0.000000 shows as "less than 0.000001 USD".
- One row for each line: the stage (STT, LLM or TTS), the adapter, the usage and the cost. An LLM row also shows the model.
- The usage of a row: the seconds of STT audio, the LLM tokens and requests, or the TTS characters.
- The count of the LLM requests that ended with no usage report, for example "3 requests, 1 with no usage". An LLM row shows this count only if it is above 0.
- If a call has no usage row, the total is "unknown: no usage is stored". The line "No usage is stored for this call" shows below the cost for each minute.

An unknown price shows in plain words, in the muted text color:

| Value | Text of a row | Text of the total |
| --- | --- | --- |
| `no_price_entry` | "unknown: no price for this adapter" | "unknown: no price for an adapter of this call" |
| `price_not_confirmed` | "unknown: the price is not confirmed" | "unknown: a price of this call is not confirmed" |

If the total is unknown, the cost for each minute shows "unknown: the total is unknown". If the call has no end time, it shows "unknown: the call has no end time".
The fake adapters and the demo adapters have no entry in the price table. Thus a call with these adapters has an unknown total.

The page shows each value of the summary and of the cost as React text. It does not use `dangerouslySetInnerHTML`.

## How to open the page

There are 2 ways to open the page:

1. On the call screen, click the button "Open call inspector". The button shows after an agent call ended. It does not show in the echo mode.
2. Open the page URL with the query `?session=` and a session ID, for example `/?session=<session ID>`.

From the call screen, the close button "Back to the call" goes back to the call screen. From a page URL, the close button "Back to the start page" goes to the start page.
This close button removes only the key `session` from the query of the page URL. The other keys and the hash stay.

An empty value or a malformed value of the key `session` also opens the page. The page then shows the state `malformed_id`.

## Data sources and the session token

The page reads 5 routes of the server. They are read-only routes. See [call-record.md](call-record.md) for the 3 record routes.

| Route | Data |
| --- | --- |
| `GET /sessions/<id>` | The saved session: the facts of the call, the transcript, the tool calls, the metrics and the errors. The page reads it with `GetSessionResponseSchema`. |
| `GET /sessions/<id>/record` | The JSON file of the audio record, with the offsets of each turn. |
| `GET /sessions/<id>/record/mic.wav` | The caller file. |
| `GET /sessions/<id>/record/agent.wav` | The agent file. |
| `GET /sessions/<id>/cost` | The cost of the call, from the stored usage rows and the price table of the server. See [call-cost.md](call-cost.md). |

From the call screen, the page gets a fetch function from the call controller. This function holds the session ID and the session token in a closure.
If the server gave a token for the call, each of the 5 requests sends the token in the query of its URL. See [abuse-protection.md](abuse-protection.md).
The token is not in the page URL, not in the browser storage and not in the DOM. It is also not in a React prop.

A page link has no token. If the server has the value `SESSION_TOKEN_SECRET`, it gives HTTP 401 for each data route with no token.
Then the page shows an error that names the token: "The server needs the session token of this call. Open the inspector from the call screen."

The work on the page changed no server file and no file of `packages/protocol`. It also did not change `apps/server/src/adapters/types.ts`.
The later work of the branch `feat/record-manifest-schema` added `CallRecordManifestSchema` to `packages/protocol`. Vipin approved this change on 2026-12-26 (see [call-record.md](call-record.md)).
The work of the branch `feat/inspector-summary-cost` added the route `GET /sessions/:id/cost` to apps/server. It changed no file of `packages/protocol`.
The work of the branch `feat/web-call-cost` added the key `llm_requests_without_usage` to each line of this body. It also changed no file of `packages/protocol`.
The web client reads the cost body with its own parser in `apps/web/src/components/call-cost.ts`. The response form is not a shared schema of `packages/protocol`.

## States of the page

The attribute `data-state` of the page has one of 5 values.

| `data-state` | Cause | What the page shows |
| --- | --- | --- |
| `loading` | The request for `GET /sessions/<id>` has no result yet. | The status line "Loading the call". |
| `malformed_id` | The session ID is not a UUID in the 8-4-4-4-12 hex form. The server can also give HTTP 400. | A note that the session ID is not valid. |
| `not_found` | The server gives HTTP 404 for `GET /sessions/<id>`. | A note that no saved call has this session ID. |
| `error` | The server gives a different HTTP status, the schema rejects the body, or the server does not answer. | The error message and the button "Try again". |
| `loaded` | The server gives HTTP 200, and `GetSessionResponseSchema` accepts the body. | The facts of the call, the errors with no turn and the turns. |

For a malformed ID, the page sends no request. It finds the malformed ID in the browser.

The button "Try again" starts a new load. It stops the requests of the old load, and it sends the request for the session again.

The page sends a request for the cost and for the audio record only in the state `loaded`. When the page closes, it stops each request that is not complete.

## Audio replay

After the session loads, the page sends `GET /sessions/<id>/record`. If this route gives HTTP 404, the page shows no player and no error.

If the route gives HTTP 200, the page reads the JSON file. It accepts only the form of [call-record.md](call-record.md) and the session ID of the page.
The page examines the form with `CallRecordManifestSchema.safeParse`. The server uses the same schema of `packages/protocol`.
Then the page loads the 2 WAV files as blobs. It plays each file from an object URL. When the page closes, it revokes each object URL.

If one WAV file gives HTTP 404, the page shows the player of the other file only. If the 2 WAV files give HTTP 404, the page shows no player.
If a different error occurs, the page shows the line "No audio replay." with the cause. The turns stay on the page.

For a truncated record, the page shows the status "truncated" and the stop reason.

Each turn has 2 buttons:

- "Play caller audio" goes to `start_ms` of the turn in the caller file.
- "Play agent audio" goes to `start_ms` of the turn in the agent file.

Each button also stops the other player. The 2 files have separate time lines, so each of these 2 buttons plays only one file.

When the record has a number in `agent_at_mic_ms` for the turn, the turn also has the button "Play the turn on one time line". This button plays the 2 files of the turn together:

1. It stops the 2 players.
2. It plays the caller file from `mic.start_ms` of the turn. If the turn has no mic range, or if `agent_at_mic_ms` is earlier, it starts at `agent_at_mic_ms`.
3. After a delay of `agent_at_mic_ms` minus the start position of step 2, it plays the agent file from `agent.start_ms` of the turn.
4. It stops the agent file at `agent.start_ms` plus `played_ms`, and not after `agent.end_ms`. If `played_ms` is `null`, it stops at `agent.end_ms`.

The caller file plays on after the agent file stops. Next to the button, the page shows the position in the caller file where the agent audio starts.
The button shows only when the page has the 2 WAV files. An old record has no `agent_at_mic_ms`, so each turn keeps only the 2 single-file buttons.

The agent file holds only the agent audio that the server sent. It has no silence between turns.
After a barge-in, the agent file has more audio than the caller heard.

For an interrupted turn, the page shows the position in the agent file where the caller stopped to hear the agent. This position is `start_ms` plus `played_ms`.
The position is not more than `end_ms` of the turn.

## Limits

- An old record has no `agent_at_mic_ms`. For such a record, the page plays only one file at a time.
- The one time line uses the send time on the server. The page does not add the playback delay of the client.
- The replay does not stop at the end of a turn. It plays to the end of the file, or until you stop it.
- The page holds each full WAV file in memory. It does not use HTTP Range requests.
- The caller file needs 1.92 MB for each minute of audio (16000 x 2 x 60 bytes, 16 kHz PCM16 mono). This is a computed value, not a measured value.
- The agent file needs 2.88 MB for each minute of audio (24000 x 2 x 60 bytes, 24 kHz PCM16 mono). This is a computed value, not a measured value.
- A page link does not work with a session token. With `SESSION_TOKEN_SECRET`, open the page from the call screen.
- The cost uses the list prices of the price table. It is not a bill of a provider. See [call-cost.md](call-cost.md).
- The cost includes the LLM request of the call summary. The page does not mark the row of this request. The request is in the LLM row of its adapter and model.
- An LLM request that ends with no usage report adds no tokens, so the cost can be too low. The LLM row shows the count of these requests. See [call-cost.md](call-cost.md).
- The page loads the cost again only when its second session request gives a summary. If the second cost request fails, the cost can lack the LLM request of the summary.
- If the server stores the summary after the second session request, the page does not show it. Open the page again to see it.
- README.md still says that the call inspector is not done. This task did not change README.md.

## Licences

No new dependency. The work did not change a package.json file or pnpm-lock.yaml.

The work uses no paid service and no outside service. The page reads only the server of the repo.

The page and its tests use these libraries. Each licence is the field `license` of the package.json of the library, as node finds it from apps/web.

- react: MIT
- tailwindcss: MIT
- vite: MIT
- vitest: MIT
- @testing-library/react: MIT
- jsdom: MIT
- playwright: Apache-2.0

Design pass 1 used the skill frontend-design. Design pass 2 used the skill unslop as an audit. These 2 skills are local skill files, and they call no outside service.

The work of 2026-12-28 on the summary and the cost adds no new dependency. It changed no package.json file and not pnpm-lock.yaml.
It used the skills impeccable, frontend-design and unslop. These skills were local skill files, and they called no outside service.

## Tests

The tests use fixed responses and a mocked fetch. They need no API key and make no live call.

`pnpm -C apps/web exec vitest run src/inspector` runs the 8 test files of the inspector, with 163 tests. They prove these facts:

- The model of the page groups the transcript, the tool calls, the metrics and the errors of each turn.
- The timeline of each turn comes from `buildTurnWaterfall` and the stored metrics.
- The page has one state and one test for each case: loading, not found, malformed ID, and an error of the server.
- A malformed ID sends no request.
- A 404 of the record route gives no player and no error.
- The turn buttons go to `start_ms` in the caller file and in the agent file.
- Each request of the page sends the token, and the page does not show it.
- At the close, the page stops its requests and revokes its object URLs.

The counts above are from the branch `feat/call-inspector`. On 2026-12-26, on the branch `feat/record-manifest-schema`, the same command ran 9 test files with 199 tests (n = 1 run). All tests passed. The new tests of this branch also prove these facts:

- The button "Play the turn on one time line" shows only for a turn with a number in `agent_at_mic_ms`. An old record keeps the 2 single-file buttons.
- The one time line of a turn starts the agent file at `agent_at_mic_ms` of the caller file.

On 2026-12-28, on the branch `feat/inspector-summary-cost`, the same command ran 13 test files with 272 tests (n = 1 run). All tests passed.
The new tests of the summary and the cost use a mocked fetcher. They prove these facts:

- A null summary, or a body with no key `summary`, gives the line "No summary is stored for this call".
- An ok summary shows with `CallSummary` in the part "Summary and cost".
- A known cost shows the total, the cost for each minute and one row for each line.
- An unknown cost shows in plain words, for example "unknown: no price for this adapter".
- A 404 of the cost route gives the state `none`, and the rest of the page loads.
- A cost failure, with HTTP 500 or a rejected request, gives the state `failed`. The turns stay, and the page shows no alert.
- The page sends no request to `GET /sessions/<id>/summary`. The part comes after the call facts and before the replay and the turns.
- Text that looks like HTML in the summary or the cost shows as text only.

`pnpm -C apps/web exec vitest run src/App.inspector.test.tsx` runs 12 tests of the 2 ways to open the page.
They prove that the page link sends no token, and that the button of the call screen uses the fetch function of the call controller.

CI runs 2 e2e commands:

- `pnpm --filter @amadeus/web test:e2e` runs a call in the echo mode. The inspector is not in this mode, but the command must still pass.
- `pnpm --filter @amadeus/web test:e2e:agent` runs an agent call with fake adapters and an audio record. Then it opens the inspector from the call screen.

The agent e2e compares the turns, the texts and the totals of the page with `GET /sessions/<id>`. It also examines the 2 players and 2 turn buttons.
Then it closes the page, and it opens the page link with the same session ID. The page link must show the same count of turns.

The agent e2e has 2 options. The option `--token` turns on the session token on the server of the test.
With this option, each request of the inspector must send the token, and the page and its URL must not hold the token.
Also with this option, the page link must show the error of the token and no player.
The option `--inspector-shot=` with a file path saves images of the page.

The agent e2e also examines the part "Summary and cost". It waits for the cost state `ready`.
Then it compares the count of cost rows with the count of lines of `GET /sessions/<id>/cost`.
With no summary, the e2e requires the line of no summary. With the option `--summary`, it requires one call summary.
The e2e also requires that the page sends no request to a URL that ends with `/summary`.

On 2026-12-26, on the code of the branch `feat/call-inspector`, the 2 test commands of the inspector passed (n = 1 run each).
On the same code, 3 e2e runs passed: the echo e2e, the agent e2e, and the agent e2e with `--token` (n = 1 run each).
In the agent e2e with no option, the page showed 4 turns (n = 1 run). The caller file had 20860 ms of audio, and the agent file had 640 ms (n = 1 run).
In the agent e2e with `--token`, the page showed 4 turns (n = 1 run). The caller file had 20940 ms of audio, and the agent file had 640 ms (n = 1 run).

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

### Audit of 2026-12-28

On 2026-12-28, the skill impeccable did the design pass of CallCost.tsx. The skill frontend-design did the design pass of the part "Summary and cost" in InspectorPage.tsx.
Then the skill unslop did an audit of the 2 files, CallCost.tsx and InspectorPage.tsx.
The verdict is light slop. The part uses only tokens, with no glow, no gradient, no emoji and no motion.

| Id | Pass | Where | Finding | State |
| --- | --- | --- | --- | --- |
| W1 | Details | InspectorPage.tsx, inspector-cost-loading | The loading line had no border, but the none line and the failed line had a border. Thus the box changed its shape when the cost loaded. | fixed |
| W2 | Spacing | CallCost.tsx, call-cost-line-name | The class min-w-0 on a table cell has no effect. The class was removed. | fixed |
| W3 | Copy | InspectorPage.tsx, inspector-cost-error | The failed line ends with a period, for example "No cost. The cost did not load." | not fixed: the DOM contract of S4 and the locked tests give this exact text |
| W4 | Type | InspectorPage.tsx, inspector-summary-cost | The h2 "Summary and cost" sits above the h3 "Call summary" and the h3 "Call cost", so the part has 3 labels. | not fixed: CallSummary.tsx is locked, and the h3 of CallCost is in the DOM contract of S2 |
| W5 | Details | InspectorPage.tsx, inspector-summary-cost | The inner boxes use the radius md (12 px) inside a panel with the radius lg (20 px) and a padding of 20 px. | not fixed: the panel of the call facts uses the same radius tokens, and docs/design-system.md sets them |
| W6 | Layout | InspectorPage.tsx, inspector-summary | With no stored summary, the short line has no h3. On wide screens, its top is 24 px above the top of the cost box. | not fixed: the DOM contract permits only the short line in this state |
| W7 | Layout | CallCost.tsx, call-cost-lines | At 390 x 844, the box of the cost lines had a sideways scroll, and the cost column was out of view. | fixed |

Findings: 7. Fixed: 3. Not fixed: 4.

A second audit, before the merge, gave W7. On narrow screens, each cost line is now a stack: the stage and the adapter, then the usage, then the cost.
The agent e2e sets the page to 390 x 844 and requires that the box of the cost lines has no sideways scroll.

## Human steps

These 3 steps are open. Only a person can do them.

1. Look at the page in Chrome. Open the inspector after an agent call, and examine the layout and the text. Vipin approves the visual design.
2. Do an audio replay of a real call. Start the server with `CALL_RECORD=on` and the keys of the providers, and make a real call. Then open the inspector, play the 2 files and use the turn buttons. Listen to the audio of each turn.

The pull request waits for Vipin, because it changes apps/web.

In step 2, also click "Play the turn on one time line" for each turn. Listen to the turn, and examine if the agent audio starts at the correct place after the caller.

3. Look at the summary and the cost in Chrome after a call. Open the inspector, and examine the part "Summary and cost". Vipin approves the visual design.
   With the fake adapters, each cost is unknown. A known cost needs a real call with the keys of the providers.
   A stored summary needs `CALL_SUMMARY=on` on the server.

## Proposals

- A correction of the one time line for the playback delay of the client. Now `agent_at_mic_ms` is the send time on the server.
- A page link that works with the session token. This is a decision of Vipin, because the token must not be in the page URL now.
- A shared schema `CallCostResponseSchema` in `packages/protocol` for the body of `GET /sessions/<id>/cost`. This is a change of a human-owned contract, so Vipin decides.
