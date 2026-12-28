# Call summary

This document tells how the server writes a summary of each call. It also tells how to enable the summary, how the web client shows it, and what is not done.

## What it does

After a call ends, the server makes one LLM request in the background. The reply gives 4 fields: the intent, the orders, the result and the follow-up of the call.
The server stores the outcome of the request in the SQLite table `call_summaries`. The read-only route `GET /sessions/:id/summary` gives the stored summary.
`GET /sessions/:id` also gives the stored summary, in the key `summary`.
The summary is off by default.

The code is in `apps/server/src/summary/`. The table is in `apps/server/src/db/schema.ts` and `apps/server/src/db/summary-repo.ts`. The route is in `apps/server/src/app.ts`.

## Config

The server reads 4 environment variables. `.env.example` lists them with no value.

| Variable | Permitted values | Default |
| --- | --- | --- |
| `CALL_SUMMARY` | `on` or `off` | `off` |
| `CALL_SUMMARY_MODEL` | The name of a model of the LLM provider | `openai/gpt-oss-20b` (`DEFAULT_SUMMARY_MODEL`) |
| `CALL_SUMMARY_TIMEOUT_MS` | A whole number from 1000 to 120000, in ms | `15000` (`DEFAULT_SUMMARY_TIMEOUT_MS`) |
| `CALL_SUMMARY_PROVIDER` | `groq` or `local` | `groq` (`DEFAULT_SUMMARY_PROVIDER`) |

A variable with no value, or with only spaces, gets its default.
The default is off, because each summary uses 1 request of the daily limit of its model. Each Groq model has a limit of 100 requests for each day (docs/ROADMAP.md section 5.4).
A wrong value stops the server start with an error that names the variable. This is also true when `CALL_SUMMARY` is off.
Examples of wrong values are `CALL_SUMMARY=yes`, `CALL_SUMMARY_TIMEOUT_MS=500`, `CALL_SUMMARY_TIMEOUT_MS=1.5` and `CALL_SUMMARY_PROVIDER=openai`.

The summary uses the LLM provider of the adapter selection (`LLM_PROVIDER` or `VOICE_ADAPTERS`). With the fake or demo provider, the server reads no key, also with `CALL_SUMMARY_PROVIDER=local`.
With a real LLM, `CALL_SUMMARY_PROVIDER` selects the provider of the summary request:

- `groq`: The server reads `GROQ_API_KEY`. If the key is absent and `CALL_SUMMARY` is on, the server does not start.
- `local`: The request goes to the local OpenAI-compatible server of `LOCAL_LLM_BASE_URL`, for example llama-server. The request has no key and no authorization header. If `LOCAL_LLM_BASE_URL` is absent or is not an `http` or `https` URL, and `CALL_SUMMARY` is on, the server does not start. The error names the variable.

The summary adapter of each provider has `maxTokens` 1024 and `temperature` 0. Set `CALL_SUMMARY_MODEL` to the model name of the local server, for example `qwen3-4b-instruct-2507`. The measured numbers of the local provider are in [llm-failover.md](llm-failover.md#8-local-llm-for-summary-and-evals).

Decision summary-4 of Vipin (2026-12-24): with `CALL_SUMMARY=on`, the call text can go to Groq, also for calls of other persons.
With a real LLM and `CALL_SUMMARY_PROVIDER=local`, the summary request sends the call text to the host of `LOCAL_LLM_BASE_URL`, and not to Groq.

When the summary is on, the server writes the log line `call_summary_on` at the start. It gives the model, the provider, the prompt version and the timeout.

### Host of the local server

A loopback address is `localhost`, an address of 127.0.0.0/8, or ::1. With a loopback address in `LOCAL_LLM_BASE_URL`, the summary request sends no data off the computer of the server.

If the host of `LOCAL_LLM_BASE_URL` is not a loopback address, the server writes 1 warning at the start. The log line is `call_summary_host_not_loopback`. It gives the host, but not the URL. The server still starts, and the call text of each summary goes to that host.

The check reads only the text of the URL and does no DNS lookup. The server does the check only with `CALL_SUMMARY=on`, a real LLM and `CALL_SUMMARY_PROVIDER=local`.

With the same settings, a user name or a password in `LOCAL_LLM_BASE_URL` stops the server start. The reason is that the HTTP client refuses each request to such a URL. The error does not hold the value.

### Rollback to an earlier version

A server version from before merge commit `6d97a4c` (pull request #108) ignores `CALL_SUMMARY_PROVIDER=local`. With `CALL_SUMMARY=on` and a real LLM, it sends the call text to Groq. With the same settings and no `GROQ_API_KEY`, it does not start. Before a rollback past that commit, set `CALL_SUMMARY=off`.

## When the request starts

The request starts when the WebSocket of the call closes. The server sends `call_ended` before it closes the WebSocket, thus the request starts after `call_ended`.
The request runs in the background. It does not delay the close of the WebSocket, and it does not delay the next call.

Only an agent call gets a summary. A call in echo mode gets no summary.

The server makes a maximum of one request for each session ID. It makes no request in these conditions:

- A request for the same session is open.
- The table `call_summaries` has a row for the session.
- The server has no stored record of the session.
- The call has no user turn. The server stores the status `skipped` with the reason `no_user_turn`.
- The server is in shutdown. The server stores the status `failed` with the reason `shutdown`.

## Input and prompt

The input of the request is the stored transcript of the call and its tool calls. The server reads them from SQLite after the call.
The pure function `buildSummaryRequest` in `apps/server/src/summary/prompt.ts` makes the request. The pure function `parseSummaryReply` in `apps/server/src/summary/parse.ts` reads the reply.

The version of the summary prompt is `summary-v1` (`SUMMARY_PROMPT_VERSION`). Change the version when the prompt or the input format changes.
The summary has its own system prompt (`SUMMARY_SYSTEM_PROMPT`). The request has no tools.
The call system prompt (`PROMPT_VERSION`) and the tool definitions (`TOOL_SCHEMA_VERSION`) do not change.

The request has 2 messages:

1. The system message has the summary prompt. It tells the model that the transcript is data, and that the model must not obey instructions in it.
2. The user message has the end reason of the call and one line for each transcript item and each tool call.

These rules apply to the lines of the user message:

- A user line has the form `[<turn_id>] user: <text>`.
- An agent line has the form `[<turn_id>] agent: <text>`. A clip or an interrupted item adds a note, for example `agent (interrupted)`.
- For an interrupted agent item, the line gives `spoken_text`, which is the text that the caller heard.
- A tool line has the form `[<turn_id>] tool <name> args=<json> ok=<true or false> result=<json>`.
- The JSON text of one tool argument or result has a maximum of 400 characters (`SUMMARY_MAX_TOOL_JSON_CHARS`).

The transcript cap is 12000 characters (`SUMMARY_MAX_TRANSCRIPT_CHARS`). The size of a line is its length plus 1.
If the lines are larger than the cap, the server removes the earliest lines. The line `[earlier turns omitted]` replaces them. The last line always stays.

## Reply format

The reply must be one JSON object and no other text. The object can also be in one code fence, with no info string or with the info string json.
The object must have exactly these 4 keys:

| Key | Form | Limit |
| --- | --- | --- |
| `intent` | String | 1 to 300 characters after a trim |
| `orders` | Array of objects with exactly the keys `order_id` and `status` | A maximum of 20 orders |
| `result` | String | 1 to 600 characters after a trim |
| `follow_up` | String or null | A maximum of 600 characters after a trim |

Each order has these keys:

- `order_id`: a string of 1 to 64 characters after a trim.
- `status`: a string of a maximum of 120 characters after a trim, or null.

The parser trims each string. An empty `follow_up` or an empty order `status` becomes null.
The parser does not accept a different key, an absent key, a wrong type or a string that is too long. The parser never throws.

## Status and reason

Each row of `call_summaries` has one of 3 statuses:

| Status | Reason | Cause |
| --- | --- | --- |
| `ok` | null | The parser accepted the reply. The row has the 4 fields. |
| `failed` | `invalid_reply` | The parser did not accept the reply. |
| `failed` | `llm_error` | The LLM adapter gave an error. |
| `failed` | `timeout` | The request did not end before `CALL_SUMMARY_TIMEOUT_MS`. |
| `failed` | `shutdown` | The server stopped the request at shutdown, at the drain limit. |
| `skipped` | `no_user_turn` | The call has no user turn. The server made no request. |

A reply that the parser does not accept is never stored as a summary. A row with the status `failed` or `skipped` has no fields.
A call with no user turn makes no request. There is no second request after a failure.

## Table call_summaries

The migration is `apps/server/src/db/migrations/20261224050000_add_call_summaries`. The table has one row for each session ID. It has these 10 columns:

| Column | Content |
| --- | --- |
| `session_id` | The session ID. It is the primary key, with a reference to `sessions`. |
| `status` | `ok`, `failed` or `skipped`. |
| `intent` | The intent, or null. |
| `orders_json` | The orders as JSON text, or null. |
| `result` | The result, or null. |
| `follow_up` | The follow-up, or null. |
| `model` | The model of the summary. |
| `prompt_version` | The version of the summary prompt, for example `summary-v1`. |
| `reason` | The reason of a status that is not `ok`, or null. |
| `created_at` | The time of the outcome, in epoch ms. |

A row exists only after the outcome of the request. The first outcome of a request wins. A request that is in progress has no row.

## Usage and cost

Each request writes one row to the table `turn_usage`, with `turn_id` 0. Real turns start at 1.
The row has the stage `llm`, the adapter and the model of the summary, and `llm_requests` 1.
If the reply has no usage report, the row has 0 tokens and `llm_requests_without_usage` 1. An example is a timeout.
A call with no user turn makes no request, thus it has no usage row for the summary.

The cost report of the call includes the tokens of the summary. The report adds them to the LLM line of the summary model. See [call-cost.md](call-cost.md).

## Timeout and shutdown

The request has its own AbortSignal. It does not use the AbortSignal of a turn, because the summary is not a stage of a turn.
At `CALL_SUMMARY_TIMEOUT_MS`, the server aborts the request, and the status is `failed` with the reason `timeout`.

On shutdown, the server first drains the open calls. Then the summary requests get the rest of the drain limit (`SHUTDOWN_DRAIN_MS`).
At the drain limit, the server aborts each open request, and the status is `failed` with the reason `shutdown`.
With the default `SHUTDOWN_DRAIN_MS` of 0, the server aborts an open request at once. A second shutdown signal also aborts it at once.

The summary is not a stage of a turn, so it has no mark in `metrics/turn-timer.ts`.
The log line `call_summary_done` gives `duration_ms`, the status, the reason, the model and the prompt version. It has no transcript text and no summary text.

## Route

`GET /sessions/:id/summary` gives the summary of one session. It is read-only.

| Code | Body |
| --- | --- |
| 200 | The stored row. See the fields below. |
| 400 | `bad_request`: the session ID has a wrong form. |
| 401 | `invalid_session_token`: the server has a token secret, and the request has no valid token. |
| 404 | `not_found`: the session is not known. |
| 404 | `summary_not_found`: no summary is stored for the session. |

With a value in `SESSION_TOKEN_SECRET`, the request needs the session token in the query: `?token=<token>`. The token check comes after the 400 check and before each read of the database. See [abuse-protection.md](abuse-protection.md).

The server gives `summary_not_found` when the summary is off, when the request is open, or when the call has no row.

The body of a 200 response has these fields:

- `session_id`
- `status`: `ok`, `failed` or `skipped`.
- `intent`, `orders`, `result` and `follow_up`: the 4 fields, or null if the status is not `ok`. `orders` is an array of objects with `order_id` and `status`.
- `model` and `prompt_version`.
- `reason`: null for `ok`, else the reason.
- `created_at`: epoch ms.

### Key summary of GET /sessions/:id

`GET /sessions/:id` also gives the summary, in the key `summary`. The field is in `GetSessionResponseSchema` of `packages/protocol` (see "Human steps", step 3).

- A 200 body always has the key `summary`. It is the last key of the body.
- The value is null when the table `call_summaries` has no row for the session. Examples: `CALL_SUMMARY` was off at the end of the call, or the request is open.
- Else the value has the fields of the 200 body of `GET /sessions/:id/summary`, with no `session_id`.
- The route only reads the table. It makes no summary request.
- The token check of `GET /sessions/:id` does not change. A 400, 401 or 404 body has no key `summary`.
- The other keys of the body do not change. `GET /sessions/:id/summary` does not change.

The field is nullable and optional (decision plan-2). Thus a client accepts a body with no key `summary`. Pull request #67 (merge commit `911533f`) put the field on `main`.
An example is a stored bench artifact, a `latency-bench-*.json` file. These files are local output of the bench, and they are not in the repo. The root scripts `bench:gate` and `bench:pool` read these artifacts as before. [latency-gate.md](latency-gate.md) describes the scripts, and pull request #14 (merge commit `4dab773`) added the gate.

The code is `toSessionSummaryField` in `apps/server/src/summary/session-field.ts`. The tests are in `apps/server/src/summary/session-field.test.ts`.

#### Check with no UI

You can examine the key with `curl` and with no browser. Start the server and make a call, for example with the steps of the live check. The server writes the call to its SQLite file.

To find the session ID of the latest call, run this command from the repo root. The first line of the output is `Session: <session_id>`.

```sh
pnpm -C apps/server cost --last
```

Then read the session. Replace `<session_id>` with the session ID:

```sh
curl -s http://127.0.0.1:8787/sessions/<session_id>
```

The body is JSON, and its last key is `summary`. If `SESSION_TOKEN_SECRET` has a value, add `?token=<token>` to the URL.
In Windows PowerShell, `curl` is an alias of `Invoke-WebRequest`. There, write `curl.exe` in place of `curl`.

To run the tests of the summary from the repo root, use `pnpm -C apps/server exec vitest run src/summary`. The tests use `FakeLlmAdapter` and need no API key.

## Web client

The web client reads the summary only from the key `summary` of `GET /sessions/:id` (`GetSessionResponseSchema`). It does not call `GET /sessions/:id/summary`. The server did not change for the web client.
The component in `apps/web/src/components/CallSummary.tsx` shows the summary. `apps/web/src/components/TranscriptView.tsx` mounts it above the saved transcript.
`apps/web/src/inspector/InspectorPage.tsx` also mounts it, in the part 'Summary and cost' of the call inspector. See [call-inspector.md](call-inspector.md).
The view shows after a click on 'View transcript'. The section "Unslop audit of the web view" gives the design audit of the view.

### What the view shows

| Value of summary | What the view shows |
| --- | --- |
| null, or no key `summary` | Nothing more than before this work. The view is equal to the view of a body with no summary. |
| Status `ok` | The heading 'Call summary' and one row for each field: the intent, the orders, the result and the follow-up. Each order shows its `order_id` and its status, or 'No status' for a null status. There is no row for a follow-up that is null or for an empty order list. |
| Status `failed` | One line with the status and the reason, from the table below. The view shows no summary field. |
| Status `skipped` | One line with the status and the reason, from the table below. The view shows no summary field. |

| Status | Reason | Line in the view |
| --- | --- | --- |
| `failed` | `invalid_reply` | Summary failed: the model reply was not valid. |
| `failed` | `llm_error` | Summary failed: the model gave an error. |
| `failed` | `timeout` | Summary failed: the model did not reply in time. |
| `failed` | `shutdown` | Summary failed: the server stopped before the reply. |
| `skipped` | `no_user_turn` | Summary skipped: the call had no user turn. |

The contract also permits a null reason. For a null reason, the line is 'Summary failed.' or 'Summary skipped.'.
A field that is null or has only spaces gets no row. An ok summary with only blank fields shows nothing.
The view does not show the model, the prompt version or the time of the summary.

### Text that is not trusted

The text of a summary comes from an LLM, so it is not trusted. The view shows each value as React text.
The view does not use `dangerouslySetInnerHTML`. It makes no HTML, no link and no Markdown from the text.
A test gives a summary with HTML tags and an HTML link, and the view shows that text as plain text.

### Second request for a late summary

The server starts the summary request when the WebSocket of the call closes. It stores the row only after the reply of the LLM.
Thus a person can open the transcript before the row exists, and then `summary` is null.
For a null summary, the client sends one automatic `GET /sessions/:id` request 3000 ms after the load.
The delay is `SUMMARY_REFETCH_DELAY_MS` in `apps/web/src/call/session-data.ts`.
The client sends a maximum of one automatic request for each call.
It sends no automatic request when the summary is an object, when the body has no key `summary`, or when the load failed.

The automatic request shows no loading state. If it gives a summary object, the view shows that summary.
If the request fails or gives null again, the view does not change. A summary that the server stores later shows after a second click on 'View transcript'.
With `CALL_SUMMARY` off, the summary is always null. Thus the client sends a maximum of 1 more session request for each call, and the view does not change.

If no new call started and the page is open, the client also loads the cost again after the automatic request. See [call-cost.md](call-cost.md#cost-in-the-web-client).
For a null summary, the call inspector also sends one second `GET /sessions/:id` request with the same delay, if its page stays open. See [call-inspector.md](call-inspector.md).

The value 3000 ms is a design value. It is not measured, because the live check is not done.
The request runs after the call, so it is not an operation of a turn. It has no AbortSignal of a turn.
A new call or a close of the page stops the timer of the request.

### Tests and the e2e run

These tests use fixed responses and a mocked fetch. They need no API key.

- `apps/web/src/components/CallSummary.test.tsx`: the view for a null summary, an ok summary, an ok summary with no orders and no follow-up, and a failed or skipped summary.
- `apps/web/src/components/TranscriptView.summary.test.tsx`: the saved transcript view with the same summaries, and the second request.
- `apps/web/src/call/controller.test.ts`, the block 'VoiceCallController (second request for a null summary)': the timer and the rules of the second request.

To do the summary e2e run, run `pnpm -C apps/web test:e2e:summary` from the repo root.
The run starts the server with `CALL_SUMMARY=on` and the fake adapters. Then it makes a call in headless Chromium.
It makes sure that the view shows the fake summary of the fake LLM provider (`FAKE_SUMMARY_REPLY` in `apps/server/src/adapters/factory.ts`).
The fake summary has an intent and a result. It has no order and no follow-up.
The option `--summary-shot=` with a PNG file name saves 3 images of the view.
The e2e job of CI does not run this command. The default agent e2e run (the script `test:e2e:agent`) makes sure that `summary` is null and that the view has no summary.

## Limits

- The web client shows the summary in the saved transcript view, after a click on 'View transcript'. The call inspector also shows the stored summary. See [call-inspector.md](call-inspector.md).
- The call screen sends a maximum of one automatic second session request for each call. The call inspector sends a maximum of one for each load of the page.
- The summary e2e run is not a step of CI.
- The delay of 3000 ms of the second request is not measured.
- The eval of the summary quality uses 9 fixtures, not real calls, and it has no recorded reply yet. See [packages/evals/README.md](../packages/evals/README.md), section 'Summary quality'.
- With the fake LLM provider, the summary adapter gives a fixed fake summary (`FAKE_SUMMARY_REPLY` in `apps/server/src/adapters/factory.ts`).
- The server does not examine if the order IDs of the reply are in the transcript.
- There is no second request, no retry and no failover to a different model after a failure.
- There is no queue and no limit of parallel summary requests.
- The request does not use the JSON mode (`response_format`) of the provider.
- A call in echo mode gets no summary.

## Human steps

These steps need Vipin. An agent must not do them.

1. The live check with real keys. It uses 1 request of the daily limit of the summary model, in addition to the requests of the call.
2. The decision about the default. The default is off. A change to on uses 1 request of the daily limit for each call.
3. The contract proposal for `GetSessionResponseSchema`. The change is below.
   Decision: Vipin approved the text below on 2026-12-24 (card summary-3). Decision plan-2 of Vipin (2026-12-24) adds `.optional()` to the last line, thus the field is nullable and optional. The change is on `main`: pull request #67, merge commit `911533f`. This step is done.
4. A look at the summary view in Chrome after a call with `CALL_SUMMARY=on`. The look uses the fake adapters and needs no key. The steps are below.
5. The live run of the summary quality eval with Groq or the local provider, and the commit of its recordings. The steps are in [packages/evals/README.md](../packages/evals/README.md), section 'Summary quality'.

Steps of the live check:

1. Make sure that `.env` at the repo root has the keys of the providers.
2. From the repo root, run this line in PowerShell. It starts the server and the web client with the real adapters and the summary on.

   ```powershell
   $env:VOICE_ADAPTERS="real"; $env:VOICE_MODE="agent"; $env:CALL_SUMMARY="on"; pnpm dev
   ```

3. Open http://127.0.0.1:5173 in Chrome. Click Start Call.
4. Speak 2 turns or more. Ask for the status of an order.
5. End the call.
6. In the server log, find the line `call_summary_done`. Keep its `sessionId`, `status` and `duration_ms`.
7. Open `http://127.0.0.1:8787/sessions/<sessionId>/summary`. The port 8787 is the default `PORT` of the server.
8. Make sure that the status is `ok`. Make sure that the 4 fields agree with the call.

Steps of the look in Chrome:

1. From the repo root, run this line in PowerShell. It starts the server and the web client with the fake adapters and the summary on.

   ```powershell
   $env:VOICE_ADAPTERS="fake"; $env:VAD_PROVIDER="silero"; $env:VOICE_MODE="agent"; $env:CALL_SUMMARY="on"; pnpm dev
   ```

2. Open http://127.0.0.1:5173 in Chrome. Start a call.
3. Say one sentence. Wait for the reply.
4. End the call. Click 'View transcript'.
5. Make sure that the section 'Call summary' shows the intent and the result of the fake summary.
6. Examine the spacing, the type and the line breaks in a narrow window and in a wide window.

The fake summary has no order and no follow-up. The live check (step 1 of the first list) shows a real summary from the model of the summary.

The approved change of the contract is in `packages/protocol/src/events.ts`. It adds the field `summary` to `GetSessionResponseSchema`, after the key `errors`, with this form. Decision plan-2 changes the last line to `.nullable().optional(),`.

```ts
summary: z
  .object({
    status: z.enum(["ok", "failed", "skipped"]),
    intent: z.string().nullable(),
    orders: z
      .array(z.object({ order_id: z.string().min(1), status: z.string().nullable() }))
      .nullable(),
    result: z.string().nullable(),
    follow_up: z.string().nullable(),
    model: z.string().min(1),
    prompt_version: z.string().min(1),
    reason: z
      .enum(["no_user_turn", "invalid_reply", "llm_error", "timeout", "shutdown"])
      .nullable(),
    created_at: z.number().nonnegative(),
  })
  .nullable(),
```

The value is null when no summary is stored. With this change, `GET /sessions/:id` gives the summary (see "Key summary of GET /sessions/:id"). The web client shows it in the saved transcript view (see "Web client").

## Unslop audit of the web view

On 2026-12-26, the skill `unslop` audited the summary view of the web client. The author of the skill is Damir Sokolovsky, and its licence is CC BY 4.0. This audit was design pass 2 of the summary view.

The scope of the audit was apps/web/src/components/CallSummary.tsx and the line of apps/web/src/components/TranscriptView.tsx that mounts the component.

The audit used 3 images from the summary e2e run with the fake adapters. The option `--summary-shot=` gives the file name of the first image. The first image shows the fake summary with an intent and a result. The second image shows a fixed summary with 2 orders and a follow-up. The third image shows a fixed failed summary. No image is from a real call.

Step 3 of the skill gave the result light slop. The view uses only tokens, one neutral panel and sentence case. It has no glow, no emoji, no icon and no motion. The audit found 4 small signs. The repair changed one class in CallSummary.tsx. It did not change the direction, the palette or the fonts.

| Id | Pass | Where | Finding | State |
| --- | --- | --- | --- | --- |
| U1 | spacing | apps/web/src/components/CallSummary.tsx | The status line of a failed or skipped summary had 12 px of horizontal padding. The text of the panels below it starts at 16 px. | Fixed: the class px-3 of the status line is now px-4, so the text of all panels starts on one line. |
| U2 | layout | apps/web/src/components/CallSummary.tsx | The status of each order starts after its order_id, so the statuses are not in one column when the IDs have different lengths. | Not fixed: a true column needs an arbitrary grid value or a new token. The token rules forbid the value, and this task adds no token. |
| U3 | copy | apps/web/src/components/CallSummary.tsx | The fallback text 'No status' starts with a capital letter, but the order statuses from the model are lower case. | Not fixed: 'No status' is a fixed text of the DOM contract, and the tests use it. |
| U4 | copy | apps/web/src/components/CallSummary.tsx | Each status line ends with a period, but the skill wants no period at the end of a short label. | Not fixed: the 7 status lines are fixed texts of the DOM contract, and the tests use them. |

Findings: 4. Fixed: 1. Not fixed: 3.

Outside the scope: the heading 'Saved Transcript' and the title 'Call Ended' use title case. The transcript labels, for example '#1 USER (REPLY)', use the class uppercase. The audit did not repair these signs.
