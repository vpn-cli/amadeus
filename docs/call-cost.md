# Cost for each call

This document tells how the server measures the usage of each call. It also tells how to get the cost of a call.

## How the server measures the usage

For STT and TTS, the server uses the usage that the adapter reports. If the adapter reports no usage, the server uses the count of the pipeline side. The code is in `apps/server/src/runtime/executors/audio.ts`, `llm.ts` and `tts.ts`.

- STT seconds: the runtime counts the mic frames that it sends to STT. Each frame is 640 B, which is 20 ms of audio.
  The runtime sends audio to STT only in a capture. A capture starts with the pre-roll burst at the speech confirm.
  Then the runtime sends each mic frame until the capture stops. The count goes to the turn that started the capture.
  KeepAlive messages have no audio, so they do not count.
- LLM tokens: the runtime reads the `usage` of the `done` event of each LLM request.
  Each request of a turn counts: the first request, the follow-up after a tool, a retry and a failover.
  The count is for each adapter and model.
- TTS characters: the runtime counts the Unicode code points of the text that the pipeline sends to TTS.
  This is the spoken form of the text. For example, "order 1042" becomes "order 1 0 4 2".
  If TTS speaks the ack text, the ack text also counts.

The runtime adds the counts in memory only. The server writes the counts to the SQLite table `turn_usage` at the end of each turn and at the end of the session.
The server does not write to the database for each audio frame. Thus the database stays off the hot path of the audio.

The table `turn_usage` has one row for each session, turn, stage, adapter and model. It has these counter columns:

- `stt_audio_ms`: the audio of STT, in ms. It is the audio that the runtime sent to STT, or the value that the STT adapter reported.
- `llm_prompt_tokens` and `llm_completion_tokens`: the tokens from the usage report of the LLM.
- `llm_requests`: the LLM requests that ended.
- `llm_requests_without_usage`: the LLM requests that ended with no usage report.
- `tts_chars`: the characters of TTS. It is the count of the text that the pipeline sent to TTS, or the value that the TTS adapter reported.

The columns `stt_source` and `tts_source` give the source of `stt_audio_ms` and `tts_chars`. See the part "Source of each quantity" below.

A call summary adds one usage row with `turn_id` 0 after the end of the session. The row holds the tokens of the summary request, and the cost of the call includes them. See [call-summary.md](call-summary.md).

## Usage that the adapters report

Contract proposal 1 of [contract-proposals.md](contract-proposals.md) added usage fields to the STT and TTS results of `apps/server/src/adapters/types.ts`. Vipin approved it on 2026-12-24.

- An STT adapter can put `usage.audioMs` on each `final` STT event. The value is the audio of the turn, in ms.
- A TTS adapter can put `usage.chars` on each `flushed` TTS chunk. The value is the characters of the TtsTurn.
- Each value is a total. It is the quantity of the unit from its start to that event, not the quantity after the last event.
- A unit is one turn id of one call for STT. A unit is one TtsTurn for TTS. A turn can have 2 TtsTurns: the spoken ack and the reply.
- Partial events, error events and audio chunks have no usage.

### The rule of each adapter

- Deepgram STT: on each `final` event, `usage.audioMs` is the audio that the adapter sent for the turn until that event. This is also true for the final event of a finalize.
  Each frame of 640 B is 20 ms. For example, 3 frames and then a final event give 60. After 2 more frames, the final event of the finalize gives 100.
  Each turn starts at 0. The next turn with 1 frame gives 20. A turn with no frame gives 0.
- Groq Whisper: `usage.audioMs` is the billed audio of the turn. For each request, the billed audio is the larger of the audio length and 10 s.
  The minimum of 10 s is from docs/ARCHITECTURE.md section 2. No bill confirmed this value.
  For example, a request with 20 ms of audio gives 10000. A request with 12 s of audio gives 12000. 2 requests in one turn give 20000.
  A finalize with no audio sends no request and adds 0. A request that failed stays in the total of the turn.
- Deepgram TTS: on each `flushed` chunk, `usage.chars` counts the text that the adapter sent for the TtsTurn until that chunk. It counts Unicode code points.
  The count is the same as the count of `countTtsChars`. The field `flushedChars` does not change: it is the UTF-16 length.
  For example, the text `Hi \u{1F600}` gives `flushedChars` 5 and `usage.chars` 4. Each TtsTurn starts at 0.
- Fake adapters: the fake STT and the fake TTS report usage only when a test sets the option `usageAudioMs` or `usageChars`.
  No config value and no env value sets these options. With no option, the fakes send the same events as before, with no usage.

### How the runtime uses a report

1. Before the first report of a unit, the runtime adds the pipeline counts of the unit, as before.
2. A report sets the value of the unit to the reported total. The runtime does not add the report and the pipeline count.
3. Each later report replaces the value again. Thus the stored value is the last report of the unit.
4. After the first report of a unit, the runtime adds no pipeline count for that unit.
5. A unit with no report keeps the pipeline count.
6. The runtime ignores a report that is not a finite number of 0 or more. A report of 0 is a correct report.
7. The row of a turn has the sum of its units. The row has the source `adapter` if a minimum of one of its units has a report.

For example, a test sets `usageAudioMs` to [300, 700, 10000] and `usageChars` to [5, 12, 40]. The stored values are 10000 ms and 40 characters.
The pipeline counts of the same call are 1100 ms and 16 characters. With no option, the row keeps these counts.
A tool turn with a spoken ack has 2 TtsTurns. Reports of 30 on the ack, and of 8 and then 50 on the reply, give 80 characters.

The reports change only the stored usage. The events that the server sends to the client do not change.

### Source of each quantity

- The table `turn_usage` has the columns `stt_source` and `tts_source`. The value is `adapter` or `pipeline`. The default is `pipeline`.
- `stt_source` has a meaning only on an STT row, and `tts_source` only on a TTS row. An LLM row has `pipeline` in the 2 columns.
- A row from before the migration has `pipeline` in the 2 columns.
- If the server writes the same row 2 times, the counters add. The source becomes `adapter` if one write has `adapter`. It does not go back to `pipeline`.
- The server writes the source with the counters, at the end of each turn and at the end of the session. Thus the write stays off the hot path.
- The cost report prints the source on each STT line and each TTS line: `(source: adapter)` or `(source: pipeline)`. The LLM line has no source.
- The report has one line for each stage, adapter, model and source. The line of the source `adapter` comes before the line of the source `pipeline`.
- With `--json`, each object of `cost.lines` has the field `source`. Its value is `"adapter"`, `"pipeline"`, or `null` for an LLM line.

These are the formats of the STT line and the TTS line:

```
STT <adapter>: <seconds> s of audio (source: adapter), cost <cost>
TTS <adapter>: <characters> characters (source: pipeline), cost <cost>
```

In this example, turn 1 of a call has reports and turn 2 has no report. Thus the report has 2 STT lines and 2 TTS lines.
The costs come from the test price table of `apps/server/src/usage/reported-usage.int.test.ts`, not from `apps/server/config/price-table.json`:

```
STT fake-stt: 10.000 s of audio (source: adapter), cost 0.001000 USD
STT fake-stt: 1.300 s of audio (source: pipeline), cost 0.000130 USD
TTS fake-tts: 33 characters (source: adapter), cost 0.000990 USD
TTS fake-tts: 31 characters (source: pipeline), cost 0.000930 USD
```

## Limits of the measurement

- No quantity is from the bill of the provider. The adapters count the audio and the text that they send. A provider can bill a different quantity, for example after rounding.
- The Groq Whisper adapter applies a minimum of 10 s billed for each request. This value is from docs/ARCHITECTURE.md section 2. No bill confirmed this value.
- A Groq Whisper request that failed or that the adapter aborted counts as billed. This is an assumption.
- `usage` is only on a `final` STT event. Thus an STT turn with no final event keeps the pipeline count.
- After the first report of a unit, audio or text that goes out after the last report is not in the stored value.
  One example is a Deepgram STT turn that stops with no later final event. A second example is a TtsTurn that a barge-in stops before its last flushed chunk.
- A TTS row with 2 TtsTurns can hold a reported value and a pipeline count. The row then shows the source `adapter`.
  For example, a report of 30 on the ack and no report on the reply give 61 characters: 30 reported and 31 from the pipeline.
- Live call 1 is the only call with the real adapters (n = 1 call). Its STT line and its TTS line show `(source: adapter)`. See the section "Real cost for each minute".
- An LLM request that ends with no usage report adds no tokens. Examples are an abort at a barge-in, an error and a timeout. The column `llm_requests_without_usage` counts these requests. The provider can bill their tokens.
- A capture that the runtime discards later (for example, echo) counts, because the runtime sent its audio to STT.
- If a TtsTurn has no report, the text that the pipeline sent to TTS before a barge-in counts in full.
- The ack clip, the fallback clip and the goodbye clip are recorded audio. They use no TTS characters.
- The prices are list prices on the date of the check. The accounts of the project use free plans with no payment card (the zero-cost rule of docs/ARCHITECTURE.md section 2). Thus the real bill is 0, and the command gives the cost at list prices.
- A call that the server stored before this change has no usage rows. For such a call, the command prints "No usage is stored for this call."
- The server writes the remaining counts one time, at the end of the session. Usage that arrives after the end of the session is not stored.

## Price table

The price table is the file `apps/server/config/price-table.json`. It is data, not code. It has one entry for each provider and model. Each entry has these fields:

- `stage`, `provider`, `model` and `adapter`. The calculation finds the entry of a usage row by stage and adapter. For the LLM, the model must also be the same.
- The price: `price` for STT and TTS, or `inputPrice` and `outputPrice` for the LLM.
- `unit`: `usd_per_audio_minute`, `usd_per_audio_hour`, `usd_per_million_tokens` or `usd_per_thousand_characters`.
- `sourceUrl`: the price page of the provider.
- `checkedOn`: the date of the check, in the form YYYY-MM-DD.
- `note`: optional text, for example a promo price or a minimum billed length.

The prices are Pay As You Go list prices from the price pages, checked on 2026-12-24. For the STT of Nova-3, the table uses the standard price, 0.0077 USD for each audio minute. The Deepgram page also gives a promo price, but the table does not use it. Read the prices in the JSON file, not in this document.

The table is a JSON file because ESLint permits provider URLs in `.ts` files only below `apps/server/src/adapters`.

A null price, or no entry for a usage row, gives the cost `unknown`:

- If the price of the entry is null, the cost of the line is "unknown (price not confirmed)".
- If no entry matches the usage row, the cost of the line is "unknown (no price entry)". The fake adapters have no entry.
- If one line has an unknown cost, the total cost and the cost for each minute are also `unknown`.

The cost for each minute is the total cost divided by the minutes of the call. The minutes of the call come from `ended_at` - `started_at` of the session. If the call has no end time, the cost for each minute is `unknown`.

## How to get the cost of a call

The `cost` script of `apps/server` prints the usage and the cost of one call. It reads the SQLite database and the price table. It reads no `.env` file, makes no network call and does not make a database file.

To see the options, run `pnpm -C apps/server cost --help` from the repo root.

Run one of these commands from the repo root:

```
pnpm -C apps/server cost --last
pnpm -C apps/server cost <session-id>
pnpm -C apps/server cost --last --json
```

The options are:

- `--last`: use the call with the latest start time.
- `--db=<path>`: the SQLite file. The default is `DATABASE_PATH`, or `apps/server/data/amadeus.db` if `DATABASE_PATH` is not set.
- `--prices=<path>`: the price table file. The default is `apps/server/config/price-table.json`.
- `--json`: print the report as JSON.
- `--help`: print the usage text.

If `.env` sets `DATABASE_PATH`, give the same path with `--db`, because the script does not read `.env`. A relative path starts from the directory of the command.

The exit code is 0 if the script prints the report. The exit code is 2 for a usage error or an input error.

This is an example of the text output. The call used the fake adapters, so each cost is `unknown`:

```
Session: 5f0c2a9e-1b7d-4c3e-9a61-2d8e4f7b0c15
Call duration: 74.500 s
STT fake-stt: 5.400 s of audio (source: pipeline), cost unknown (no price entry)
LLM fake-llm fake-qwen: 1717 prompt tokens, 84 completion tokens, 4 requests, 1 requests with no usage, cost unknown (no price entry)
TTS fake-tts: 228 characters (source: pipeline), cost unknown (no price entry)
Total usage: 5.400 s of STT audio, 1717 LLM prompt tokens, 84 LLM completion tokens, 228 TTS characters
Total cost: unknown
Cost for each minute: unknown
```

The report has one line for each stage, adapter, model and source. A call that used 2 LLM models has 2 `LLM` lines.
The line `Total usage:` gives the sums for the call: the STT audio, the LLM prompt tokens, the LLM completion tokens and the TTS characters.
If no usage is stored for the call, the report does not have the line `Total usage:`.
With `--json`, the field `usageTotals` of the report has the same sums and the 2 counts of the LLM requests.

If the price table has a number price for a line, the line gives a cost in USD. The value `unknown` means that the price table has no number price for a line.

## Cost route

The read-only route `GET /sessions/:id/cost` gives the cost of one saved call as JSON. The call inspector and the call screen of the web client read it. See the section "Cost in the web client".
The code is in `apps/server/src/usage/cost-route.ts`. The tests are in `apps/server/src/usage/cost-route.test.ts` and `apps/server/src/usage/cost-route.verify.test.ts`.

The route uses `buildCallCostReport` of `apps/server/src/usage/report.ts`, and thus `computeCallCost`. It computes no price in a new way.
The `cost` script uses the same function, so the 2 give the same total with the same price table.

### Price table of the route

The server reads the price table one time at start, in `buildApp`. The default file is `apps/server/config/price-table.json`.
A change of the file after the start does not change the response. Restart the server to use a new price table.
If the file cannot load, the server starts. It writes one error log line `price_table_unavailable` with the path and the reason.
Then the cost route gives 503 for each request that passes the checks of the ID and the token. The other routes do not change.

For tests, `buildApp` has 2 options:

- `priceTable`: a test price table. With this option, `buildApp` reads no file and ignores `priceTablePath`.
- `priceTablePath`: the path of the price table file. The default is `DEFAULT_PRICE_TABLE_PATH`.

### Checks and codes

For 400, 401 and 404, the route has the same rules as `GET /sessions/:id/summary`. The server does the checks in this sequence:

1. The form of the session ID: 400.
2. The session token: 401. The token check comes before each read of the database.
3. The price table: 503, if it did not load at start.
4. The session: 404, if no session has the ID.

| Code | Body | Cause |
| --- | --- | --- |
| 200 | The cost body below. | The session exists. |
| 400 | `{ "error": "bad_request", "message": "Malformed session id" }` | The session ID is not a UUID. |
| 401 | `{ "error": "invalid_session_token", "message": "The session token is absent or not valid." }` | `SESSION_TOKEN_SECRET` has a value, and the token is absent or not valid. |
| 404 | `{ "error": "not_found", "message": "Session not found" }` | No session has the ID. |
| 503 | `{ "error": "cost_unavailable", "message": "The price table is not available" }` | The price table did not load at start. |

The 401 is the same for a known and an unknown session ID. See [abuse-protection.md](abuse-protection.md). The route writes no log line of its own.

### Body of a 200 response

The body has exactly these 6 keys:

- `session_id`: the session ID.
- `currency`: the currency of the price table, `USD`.
- `total_usd`: the total cost of the call, or null if the cost of a line is unknown.
- `usd_per_minute`: the cost for each minute, or null. It is null if the total is unknown, if the call has no end time, or if the length is 0 ms.
- `call_duration_ms`: the length of the call from `started_at` to `ended_at`, in ms, or null if the call has no end time.
- `lines`: one object for each line of the cost report, thus for each stage, adapter, model and source. The body has no `source`, so 2 objects can have the same `stage`, `adapter` and `model`.

Each object of `lines` has exactly these 11 keys:

- `stage`: `stt`, `llm` or `tts`.
- `adapter` and `model`: the names of the usage row.
- `cost_usd`: the cost of the line, or null.
- `unknown_reason`: `no_price_entry`, `price_not_confirmed`, or null for a known cost.
- `stt_audio_ms`: the audio of STT, in ms.
- `llm_prompt_tokens` and `llm_completion_tokens`: the tokens of the LLM.
- `llm_requests`: the LLM requests that ended.
- `llm_requests_without_usage`: the LLM requests that ended with no usage report. If the count is above 0, `cost_usd` can be too low.
- `tts_chars`: the characters of TTS.

A call with no usage row gives `lines` [] and `total_usd` 0. The fake adapters have no price entry, so their lines give `cost_usd` null and `no_price_entry`.

### Limits of the route

- The body has no `source` field. The `cost` script with `--json` gives the source of each line.
- The response form is not in `packages/protocol`. The server type is in `cost-route.ts`, and the web client has its own parser.
- A shared `CallCostResponseSchema` in `packages/protocol` is a proposal only. It changes a human-owned contract, so Vipin decides.

## Cost in the web client

The web client shows the cost of a saved call in 2 places:

- The call inspector, in the part "Summary and cost". See [call-inspector.md](call-inspector.md).
- The call screen, in a panel below the saved transcript view. The code of the panel is in `apps/web/src/components/SavedCallCost.tsx`.

The 2 places use the component `CallCost` of `apps/web/src/components/CallCost.tsx`. It shows the total cost, the cost for each minute and one row for each stage, adapter and model.
If the body has 2 lines with the same stage, adapter and model, the row shows their sum. If one of the 2 costs is unknown, the cost of the row is unknown.
The functions in `apps/web/src/components/call-cost.ts` examine the body and make the text of each value. The web client computes no price.
The cost is text only. The 2 components do not use `dangerouslySetInnerHTML`.

### When the client sends the request

On the call screen, a click on 'View transcript' loads the saved session. The code of the requests is in `apps/web/src/call/controller.ts`.
If the page stays open and no new call starts, the sequence is:

1. The client sends `GET /sessions/<id>`.
2. If this load does not fail, the client shows the transcript and sends one `GET /sessions/<id>/cost`.
3. If the key `summary` of the session is null, the client sends a second `GET /sessions/<id>` 3000 ms after the load.
4. After the second session request gives a result or fails, the client sends the cost request one more time.

The server stores the usage of the summary request with the call. Thus the second cost request can give a higher cost than the first.

- If a new call starts or the page closes, the client sends no more of these requests for the earlier call.
- The client does steps 3 and 4 a maximum of one time for each call.
- At the end of the 3000 ms, the client examines the last load. If that load is open or failed, or if its `summary` is not null, the client does not do steps 3 and 4.
- A new click on 'View transcript' does steps 1 and 2 again.
- A load that fails starts no cost request.
- The client sends no cost request before the first load of the saved session, thus also not during the call.
- The transcript and the summary do not wait for the cost.
- A new cost request, a new call or a close of the page stops an open cost request.

The call inspector sends one cost request for each load of the page that gives the saved session. If its second session request gives a summary, it sends one second cost request. If that request gives no cost, the earlier result stays.

### Session token in the URL

If the server gave a session token for the call, each cost request of the call screen sends the token in its URL query.
If the server gave no token, the URL has no query. The snapshot of the controller does not hold the token.
See [abuse-protection.md](abuse-protection.md) for the token and for the requests of the call inspector.

### States of the cost on the call screen

| State | Cause | What the call screen shows |
| --- | --- | --- |
| `idle` | No cost request has a result yet. | No panel. |
| `ready` | The route gave HTTP 200, and the client accepted the body. | The panel with the component `CallCost`. |
| `none` | The route gave HTTP 404, or the request failed. | The panel with the line 'No cost is available for this call'. |

A request also fails if the client does not accept the body, for example because its `session_id` is a different one.

- If a cost shows and the next request fails or gives HTTP 404, the earlier cost stays.
- If the state is `none` and the next request gives a cost, the state changes to `ready`.
- A new call sets the state to `idle`.
- The state `none` shows no alert, and the transcript stays.
- A call in the echo mode shows no panel.

The call inspector has different states. See the section "Cost" of [call-inspector.md](call-inspector.md).

### Text of an unknown value

An unknown value shows in plain words. The client does not show an unknown total as 0 USD.

| Value | Cause | Text |
| --- | --- | --- |
| Total cost | The price table has no entry for a usage row of the call (`no_price_entry`). | 'unknown: no price for an adapter of this call' |
| Total cost | The price of a usage row is null in the price table (`price_not_confirmed`). | 'unknown: a price of this call is not confirmed' |
| Total cost | The call has no usage row. | 'unknown: no usage is stored' |
| Cost for each minute | The total is unknown. | 'unknown: the total is unknown' |
| Cost for each minute | The total is known, but the call has no end time. | 'unknown: the call has no end time' |
| No value, state `none` of the call screen | The route gave HTTP 404, or the request failed. | 'No cost is available for this call' |

If a call has the 2 reasons, the first row with an unknown cost gives the text of the total.
If the total is known and the length of the call is 0 ms, the cost for each minute shows only 'unknown'.

For a call with no usage row, the route gives `lines` [] and `total_usd` 0. The real cost is not known, so the client does not show this 0.
It shows 'unknown: no usage is stored' for the total and 'unknown: the total is unknown' for the cost for each minute.
Below these values, it shows the line 'No usage is stored for this call'.

An LLM row shows the count of `llm_requests_without_usage` after the count of the requests. The text is `<n> with no usage`, for example '3 requests, 1 with no usage'.
If the count is 0, the row does not show it. The tokens of these requests are not in the cost, so the cost can be too low.

### Tests of the web client

The tests use fixed responses and a mocked fetch. They need no API key and make no live call.

On 2026-12-29, `pnpm -C apps/web exec vitest run src/call src/components src/inspector` ran 37 test files with 812 tests (n = 1 run). All tests passed. The tests of the cost in these files prove these facts:

- `controller.test.ts` and `controller.call-cost.verifier.test.ts`: the sequence of the requests, the token in the URL, a 404, a failure and the stop of an open request.
- `call-cost.test.ts`: the texts of the total and of the cost for each minute.
- `SavedCallCost.test.tsx`: the 3 states of the call screen.
- `CallCost.no-usage.verifier.test.tsx`: the count of the LLM requests with no usage.
- `useInspectorData.refetch.verifier.test.ts`: a maximum of 2 session requests for each load of the call inspector that gives the saved session. A second cost request goes out only after a late summary.

`apps/web/src/App.saved-cost.test.tsx` is not in this command. It proves that the panel comes after the transcript view and before the button 'Open call inspector'.

CI runs the e2e files of the 2 commands below. On 2026-12-29, the 2 commands passed on the code of the branch `feat/web-call-cost`:

- `pnpm --filter @amadeus/web test:e2e`: the echo e2e and the phone e2e. The 2 files gave the status PASS (n = 1 run).
- `pnpm --filter @amadeus/web test:e2e:agent`: an agent call of 4 turns with the fake adapters. It gave the status PASS (n = 1 run).
  The total on the call screen was 'unknown: no price for an adapter of this call' (n = 1 run).

The agent e2e requires this exact total, and 1 or 2 cost requests of the call screen. It also requires that no text of the panel has the amount 0.000000 USD.
At 390 x 844, it requires that the box of the cost lines has no sideways scroll.

### Limits of the cost in the web client

- If the server stores the summary after the second session request, the cost on the call screen can lack the summary request. Click 'View transcript' again to load the cost again.
- The call inspector loads the cost again only after a late summary. If the summary comes after its second session request, open the page again.
- The cost uses the list prices of the price table. It is not a bill of a provider.
- The demo adapters and the fake adapters have no price in the price table. Thus the total of a call with these adapters is unknown.
- The delay of 3000 ms is a design value. It is not measured.
- The web client shows no live cost during the call and no cost for each turn.

### Licences of the web part

The work adds no new dependency. It changed no package.json file and not pnpm-lock.yaml.
The work uses no paid service and no outside service.
The panel uses the libraries react (MIT) and tailwindcss (MIT). Each licence is the field `license` of the package.json of the library.
The skills frontend-design and unslop are local skill files, and they called no outside service. The licence of unslop is CC BY 4.0.

### Unslop audit of the call screen

The skill frontend-design did the design pass of SavedCallCost.tsx. On 2026-12-29, the skill unslop did an audit as a separate pass.
The audit examined SavedCallCost.tsx, CallCost.tsx, InspectorPage.tsx and the new part of App.tsx. It used 5 images of the call screen with fixed data, not a real call.
The verdict is light slop. The files use only tokens, with no glow, no gradient, no emoji, no icon and no motion.

The DOM contract in the table is the list of elements, texts and classes in the plan of this work.

| Id | Pass | Where | Finding | State |
| --- | --- | --- | --- | --- |
| U1 | Layout | SavedCallCost.tsx, saved-call-cost-none | The state none shows one line with a border inside a panel with a border. Thus a full panel holds only one short line. | not fixed: the DOM contract gives the same panel for the states ready and none |
| U2 | Layout | App.tsx, saved-call-cost | The panel appears after the transcript, with no reserved space. Thus the button Open call inspector moves down when the cost arrives. | not fixed: the DOM contract gives no element in the state idle |
| U3 | Copy | CallCost.tsx, call-cost-empty | For a call with no usage, the line "No usage is stored for this call" repeats the total "unknown: no usage is stored". | not fixed: the tests of CallCost.tsx give the 2 texts |
| U4 | Layout | CallCost.tsx, call-cost-line-cost | On a wide screen, the text "unknown: no price for this adapter" uses 2 lines in the cost column. Thus each row of a keyless call is taller. | not fixed: the call inspector uses the same table, and a new layout of the table is not in this work |
| U5 | Copy | CallCost.tsx, call-cost-total | An unknown value starts with a lowercase letter, but each label and each quiet line starts with a capital letter. | not fixed: the tests of call-cost.ts give the exact texts |
| U6 | Details | CallCost.tsx, call-cost | The inner boxes have the radius md (12 px) in a panel with the radius lg (20 px) and a padding of 20 px. The rule of nested radii gives a smaller inner radius. | not fixed: the transcript panel and the inspector use the same radius tokens of docs/design-system.md |

InspectorPage.tsx has only a changed comment, so it has no finding.

Findings: 6. Fixed: 0. Not fixed: 6.

### Human step of the web part

This step is open. Only a person can do it, because it needs a real call and a look at the page.

Look at the call screen in Chrome after a call with real adapters. Examine the cost below the transcript. Vipin approves the visual design.

1. Make sure that `.env` at the repo root has the keys of the providers.
2. From the repo root, run this line in PowerShell. It starts the server and the web client with the real adapters.

   ```powershell
   $env:VOICE_ADAPTERS="real"; $env:VOICE_MODE="agent"; pnpm dev
   ```

3. Open http://127.0.0.1:5173 in Chrome. Click 'Start a call'.
4. Speak 2 turns or more. Click 'End Call'.
5. Click 'View transcript'. Make sure that the panel 'Call cost' shows a total in USD below the transcript.
6. Examine the spacing, the type and the line breaks in a narrow window and in a wide window.

## Real cost for each minute

Live call 1 measured the real cost for each minute on 2026-12-24 (n = 1 call). The call used the real adapters on commit `77e1a29`.
The session ID is `6c7ebd54-3570-4e5f-9a9b-935bca170206`. The call length was 74.991 s (n = 1 call).

The cost script used the price table of commit `7fe05aa`. That table has the standard Nova-3 price of 0.0077 USD for each audio minute.
The table of commit `77e1a29` had the promo price of 0.0048 USD. These lines are a copy of the cost report:

```
Session: 6c7ebd54-3570-4e5f-9a9b-935bca170206
Call duration: 74.991 s
STT deepgram-nova-3: 27.700 s of audio (source: adapter), cost 0.003555 USD
LLM groq openai/gpt-oss-20b: 725 prompt tokens, 90 completion tokens, 1 requests, 0 requests with no usage, cost 0.000156 USD
LLM groq qwen/qwen3.8-27b: 10358 prompt tokens, 269 completion tokens, 12 requests, 1 requests with no usage, cost 0.009362 USD
TTS deepgram-aura-2: 545 characters (source: adapter), cost 0.016350 USD
Total usage: 27.700 s of STT audio, 11083 LLM prompt tokens, 359 LLM completion tokens, 545 TTS characters
Total cost: 0.029423 USD
Cost for each minute: 0.023541 USD
```

The cost for each minute was 0.023541 USD at list prices (n = 1 call). The total cost of the call was 0.029423 USD (n = 1 call).

### Price table of the result

The command `git diff --exit-code 7fe05aa 91f123e -- apps/server/config/price-table.json` gave no output and the exit code 0.
Thus the price table of the result is the same as the price table of main at commit `91f123e`. No price is different.

### Limits of the result

- The sample is 1 call (n = 1 call). A call with different turns, tool calls or text gives a different cost.
- The costs use the list prices of the price table. The prices were checked on 2026-12-24.
- The accounts of the project use free plans. Thus the real bill of the call was 0 USD.
- CALL_SUMMARY was on. Thus the LLM lines include the summary request: 1 request of `openai/gpt-oss-20b`.
- The line of `qwen/qwen3.8-27b` has 1 request with no usage. Its tokens are not in the cost, but the provider can bill them.
- The STT line and the TTS line show `(source: adapter)`. No bill of a provider confirmed these quantities.

The values of this section are also in the data file [data/measured-2026-12-24.json](data/measured-2026-12-24.json).
The keyless test `packages/evals/src/docs/measured-2026-12-24.test.ts` compares the data file with this section.

### Steps for a new measurement

A new measurement needs one live call with the real adapters, and a person must do the call. An agent must not make a live call.

Steps for Vipin:

1. Make sure that `.env` at the repo root has the keys of the providers.
2. From the repo root, run this line in PowerShell. It starts the server and the web client with the real adapters.

   ```powershell
   $env:VOICE_ADAPTERS="real"; $env:VOICE_MODE="agent"; pnpm dev
   ```

3. Open http://127.0.0.1:5173 in Chrome. Click Start Call.
4. Speak for 60 s or more, with 4 turns or more.
5. End the call.
6. In a second terminal, run this command from the repo root. If `.env` sets `DATABASE_PATH`, add `--db=` with that path.

   ```
   pnpm -C apps/server cost --last
   ```

7. Keep the output. The line `Cost for each minute:` gives the real cost for each minute at list prices.
   Each STT line and each TTS line must show `(source: adapter)`, because the real adapters report the usage.
