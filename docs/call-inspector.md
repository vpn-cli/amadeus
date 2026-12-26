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

When the server has an audio record of the call, the page shows the panel "Call audio" below the facts. See the section "Audio replay".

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

## How to open the page

There are 2 ways to open the page:

1. On the call screen, click the button "Open call inspector". The button shows after an agent call ended. It does not show in the echo mode.
2. Open the page URL with the query `?session=` and a session ID, for example `/?session=<session ID>`.

From the call screen, the close button "Back to the call" goes back to the call screen. From a page URL, the close button "Back to the start page" goes to the start page.
This close button removes only the key `session` from the query of the page URL. The other keys and the hash stay.

An empty value or a malformed value of the key `session` also opens the page. The page then shows the state `malformed_id`.

## Data sources and the session token

The page reads 4 routes of the server. They are read-only routes. See [call-record.md](call-record.md) for the 3 record routes.

| Route | Data |
| --- | --- |
| `GET /sessions/<id>` | The saved session: the facts of the call, the transcript, the tool calls, the metrics and the errors. The page reads it with `GetSessionResponseSchema`. |
| `GET /sessions/<id>/record` | The JSON file of the audio record, with the offsets of each turn. |
| `GET /sessions/<id>/record/mic.wav` | The caller file. |
| `GET /sessions/<id>/record/agent.wav` | The agent file. |

From the call screen, the page gets a fetch function from the call controller. This function holds the session ID and the session token in a closure.
If the server gave a token for the call, each of the 4 requests sends the token in the query of its URL. See [abuse-protection.md](abuse-protection.md).
The token is not in the page URL, not in the browser storage and not in the DOM. It is also not in a React prop.

A page link has no token. If the server has the value `SESSION_TOKEN_SECRET`, it gives HTTP 401 for each data route with no token.
Then the page shows an error that names the token: "The server needs the session token of this call. Open the inspector from the call screen."

The work on the page changed no server file and no file of `packages/protocol`. It also did not change `apps/server/src/adapters/types.ts`.
The later work of the branch `feat/record-manifest-schema` added `CallRecordManifestSchema` to `packages/protocol`. Vipin approved this change on 2026-12-26 (see [call-record.md](call-record.md)).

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

The page sends a request for the audio record only in the state `loaded`. When the page closes, it stops each request that is not complete.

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
- The page does not show the call summary or the cost of the call.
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

## Tests

The tests use fixed responses and a mocked fetch. They need no API key and make no live call.

`pnpm -C apps/web exec vitest run src/inspector` runs the 8 test files of the inspector, with 163 tests. They prove these facts:

- The model of the page groups the transcript, the tool calls, the metrics and the errors of each turn.
- The timeline of each turn comes from `buildTurnWaterfall` and the stored metrics.
- The page has one state and one test for each case: loading, not found, malformed ID, and an error of the server.
- A malformed ID sends no request.
- A 404 of the record route gives no player and no error.
- The turn buttons go to `start_ms` in the caller file and in the agent file.
- Each of the 4 requests sends the token, and the page does not show it.
- At the close, the page stops its requests and revokes its object URLs.

The counts above are from the branch `feat/call-inspector`. On 2026-12-26, on the branch `feat/record-manifest-schema`, the same command ran 9 test files with 199 tests (n = 1 run). All tests passed. The new tests of this branch also prove these facts:

- The button "Play the turn on one time line" shows only for a turn with a number in `agent_at_mic_ms`. An old record keeps the 2 single-file buttons.
- The one time line of a turn starts the agent file at `agent_at_mic_ms` of the caller file.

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

## Human steps

These 2 steps are open. Only a person can do them.

1. Look at the page in Chrome. Open the inspector after an agent call, and examine the layout and the text. Vipin approves the visual design.
2. Do an audio replay of a real call. Start the server with `CALL_RECORD=on` and the keys of the providers, and make a real call. Then open the inspector, play the 2 files and use the turn buttons. Listen to the audio of each turn.

The pull request waits for Vipin, because it changes apps/web.

In step 2, also click "Play the turn on one time line" for each turn. Listen to the turn, and examine if the agent audio starts at the correct place after the caller.

## Proposals

- A correction of the one time line for the playback delay of the client. Now `agent_at_mic_ms` is the send time on the server.
- A page link that works with the session token. This is a decision of Vipin, because the token must not be in the page URL now.
- The call summary and the cost of the call in the page.
