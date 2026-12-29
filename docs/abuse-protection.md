# Abuse protection

The server has 5 protections against abuse of a public deployment. Four are limits: an origin check, a rate limit for each IP address, a maximum of concurrent sessions and a daily call limit. The fifth is the signed session token. Each protection is off when its variable has no value. The 4 limits need no change in the client. The web client shows a refusal in plain words: see "Fallback view of the web client". The web client sends the token (pull request #59, merge commit `377db10`). The scripts do not send it.

The code is in `apps/server/src/abuse/`, `apps/server/src/db/daily-call-repo.ts`, `apps/server/src/record/routes.ts` and `apps/server/src/app.ts`.

## Configuration

The server reads the variables from the environment when it starts. A variable that is not set, is empty or has only spaces turns its limit off. If a value is wrong, the server does not start. It stops with an error.

| Variable | Meaning | Form of the value | Default |
| --- | --- | --- | --- |
| `ALLOWED_ORIGINS` | The origins that can send `POST /sessions` and open `/ws/voice`. | A list of origins with commas, for example `https://demo.example.com`. Each origin has a scheme (`http` or `https`), a host and an optional port. | Off |
| `RATE_LIMIT_PER_MINUTE` | The maximum number of requests from one client address in a window of 60 s. | An integer of 1 or more. | Off |
| `MAX_CONCURRENT_SESSIONS` | The maximum number of sessions at the same time. | An integer of 1 or more. | Off |
| `DAILY_CALL_LIMIT` | The maximum number of sessions that `POST /sessions` makes in one UTC day. | An integer of 1 or more. | Off |
| `TRUSTED_PROXY_HOPS` | The number of trusted proxies in front of the server. The rate limit uses it to find the client address. | An integer of 0 or more. | 0 (off: the client address is the socket address) |
| `SESSION_TOKEN_SECRET` | The secret that signs the session token. | A text of 32 characters or more. | Off |
| `SESSION_DATA_TTL_MS` | The data life of the session token: the life at the 6 routes that return call data. | An integer in ms, equal to or larger than `SESSION_CONNECT_TTL_MS`. | 86400000 (24 h) |

An integer value has only digits. Thus `1.5`, `-1` and `1e2` are wrong values. For `ALLOWED_ORIGINS`, these are wrong values: a list with no origin, an origin that is not `http` or `https`, and an origin with a path, a query or a fragment.

The server removes the spaces at the start and at the end of `SESSION_TOKEN_SECRET`. If the value has less than 32 characters, the server does not start. The error message names the variable, but it does not show the value.

`SESSION_DATA_TTL_MS` is not a limit, and it has an effect only when the token is on. With no value, the server uses the default of 86400000 ms (24 h). If the value is not an integer, the server does not start. If the value is smaller than `SESSION_CONNECT_TTL_MS`, the server also does not start. The error message names the variable. If you set `SESSION_CONNECT_TTL_MS` to more than 86400000, also set `SESSION_DATA_TTL_MS`.

## Refusals

A refusal is an HTTP response with a fixed status and the JSON body `{ error, message }`. This is the same form as the other errors of `POST /sessions`. A refusal makes no session.

| Limit | HTTP status | `error` | Applies to |
| --- | --- | --- | --- |
| Origin check | 403 | `origin_not_allowed` | `POST /sessions`, upgrade of `/ws/voice` |
| Rate limit | 429 | `rate_limited` | `POST /sessions`, upgrade of `/ws/voice` |
| Concurrent sessions | 503 | `too_many_sessions` | `POST /sessions` |
| Daily call limit | 503 | `daily_limit_reached` | `POST /sessions` |
| Session token | 401 | `invalid_session_token` | Upgrade of `/ws/voice`, the 6 routes that return call data |

The refusals of the rate limit and of the daily call limit have a `retry-after` header in seconds. Its minimum value is 1. The refusal of the concurrent sessions has no `retry-after` header. The 401 of the session token has no `www-authenticate` header.

At `POST /sessions`, the server does the checks in this sequence. The first check that fails gives the response.

1. The origin check: 403 `origin_not_allowed`.
2. The rate limit: 429 `rate_limited`.
3. The drain at shutdown: 503 `server_draining`.
4. The body: 400 `bad_request`.
5. The maximum of concurrent sessions: 503 `too_many_sessions`.
6. The daily call limit: 503 `daily_limit_reached`.

At the upgrade of `/ws/voice`, the server does the checks in this sequence. The first check that fails gives the response.

1. The origin check: 403 `origin_not_allowed`.
2. The rate limit: 429 `rate_limited`.
3. The session token: 401 `invalid_session_token`.

The server sends a refusal as an HTTP response before a WebSocket opens. A browser does not show the status or the body to the page. It reports only a failed connection.

At a route that returns call data, the server does the checks in this sequence. The first check that fails gives the response.

1. The form of the session ID: 400 `bad_request`.
2. The session token: 401 `invalid_session_token`.
3. The read of the database or of the disk: 404 or 200.

At `GET /sessions/:id/cost`, one more check comes after the token check: the price table. If it did not load at start, the route gives 503 `cost_unavailable`. See [call-cost.md](call-cost.md).

These routes have no origin check and no rate limit. At `GET /sessions/:id/record/<file>`, the token check also comes before the check of the file name.

## Origin check

The server compares the `Origin` header with the list in `ALLOWED_ORIGINS`. Before the comparison, the server normalizes the header and each origin of the list. The scheme and the host change to lower case, and the server removes a default port (80 for `http`, 443 for `https`). After this step, the match must be exact. For example, `https://Demo.Example.com:443` matches `https://demo.example.com`, but `https://demo.example.com:8443` does not match.

If the `Origin` header is absent, the server refuses the request. The server also refuses the header value `null` and a value that is not an `http` or `https` origin.

When `ALLOWED_ORIGINS` has a value, a script (for example a bench or `curl`) must send an `Origin` header with an allowed origin. Without it, the script gets 403 `origin_not_allowed`.

The check adds no CORS header. The server has no handler for `OPTIONS` preflight requests.

A script can send a false `Origin` header. Thus the check stops the pages of other sites in a browser, but it does not stop a script. The rate limit and the daily call limit also apply to a script.

## Rate limit for each IP address

The rule is a fixed window of 60 s for each client address. The window of an address starts at its first request. In the window, the server accepts a maximum of `RATE_LIMIT_PER_MINUTE` requests from the address. The next request in the same window gets 429 `rate_limited`. After 60 s, a new window starts at the next request of the address.

`POST /sessions` and the upgrade of `/ws/voice` share one count. Thus one call from the web client uses 2 requests: one `POST /sessions` and one upgrade.

A request that the origin check or the rate limit refuses does not count. A request that a later check refuses (for example 400 `bad_request`) counts. Thus a request that the token check refuses (401 `invalid_session_token`) also counts.

The `retry-after` header gives the seconds until the window of the address ends. The server rounds this time up to the next full second.

The memory of the rate limit holds a maximum of 10000 addresses (`DEFAULT_RATE_LIMIT_MAX_KEYS` in `apps/server/src/abuse/rate-limit.ts`). If the memory is full and a new address sends a request, the server removes the address with the oldest window.

### Client address

`TRUSTED_PROXY_HOPS` tells the server how to find the client address:

- With 0 or no value (the default), the client address is the address of the socket. The `X-Forwarded-For` header has no effect.
- With a value n of 1 or more, the server makes a chain. The chain is the entries of `X-Forwarded-For` from left to right, and then the socket address. The client address is the entry that is n positions before the end of the chain. If the chain is shorter, the server uses the first entry.

Each trusted proxy adds one entry to the chain. The entries to the left of the client address come from the client, so the server does not trust them.

Example (not a value for a deployment): one proxy, thus n is 1. The socket address is `10.0.0.5`, and the header is `X-Forwarded-For: 203.0.113.7, 198.51.100.2`. The chain is `203.0.113.7`, `198.51.100.2`, `10.0.0.5`. The client address is `198.51.100.2`. The client wrote `203.0.113.7`, so the server ignores it.

Set `TRUSTED_PROXY_HOPS` to the number of proxies in front of the server. If the server is behind a proxy and the value is 0, all clients share the address of the proxy. Then all clients share one count.

Do not set a value larger than the number of proxies. With such a value, a client can select its own address with a false `X-Forwarded-For` entry.

## Maximum of concurrent sessions

The server counts the sessions in the session store. A session counts from `POST /sessions` until its WebSocket closes. If no WebSocket connects, the session counts until `SESSION_CONNECT_TTL_MS` ends (default 60000 ms).

If the count is equal to `MAX_CONCURRENT_SESSIONS`, `POST /sessions` gets 503 `too_many_sessions`. The upgrade of `/ws/voice` does not examine this limit, because its session already counts.

## Daily call limit

The server counts the sessions that `POST /sessions` makes in one UTC day. The day starts at 00:00 UTC. The server uses the clock of the system for the day.

A session counts also if the client does not connect. A refused request does not count. Thus a request that the maximum of concurrent sessions refuses does not change the count.

If the count of the day is equal to `DAILY_CALL_LIMIT`, `POST /sessions` gets 503 `daily_limit_reached`. The `retry-after` header gives the seconds to the next 00:00 UTC.

The count is in the SQLite table `daily_call_counts`. The table has one row for each day, with the columns `day` (`YYYY-MM-DD`) and `count`. Thus the count is correct after a restart of the server.

The server reads and writes the row in `POST /sessions`, not on the audio path of a call. The server does not remove old rows.

## Signed session token

The session token is the approved contract proposal 4 (see `docs/contract-proposals.md`, section 4). The code is in `apps/server/src/abuse/session-token.ts`.

### Token off

The token is off when `SESSION_TOKEN_SECRET` has no value. Then the response of `POST /sessions` has only `session_id`, and no route examines a token. Each response and each upgrade is the same as before the token.

### Token on

With a secret, the response of `POST /sessions` also has `token` and `token_expires_at`. The value of `token_expires_at` is an epoch time in ms. It is the time of the server clock plus `SESSION_CONNECT_TTL_MS` (default 60000 ms). The token has 2 lives: the connect life at the upgrade, and the data life at a read of call data. See "Life of the token".

The token text has the form `v1.<token_expires_at>.<signature>`. The signature is an HMAC-SHA256 of the text `v1.<token_expires_at>.<session_id>`, with the secret as the key. It has 43 base64url characters. Each character of the token is safe in a URL. A token has a maximum of 512 characters.

The token text holds the data that the check needs. Thus the server stores no token. The server cannot cancel one token before the end of its life.

The client sends the token as the query parameter `token`:

- At the upgrade: `/ws/voice?session_id=<id>&token=<token>`.
- At a route that returns call data: `?token=<token>` after the path, for example `/sessions/<id>?token=<token>`.

### Check of the token

The server makes the signature again from the session ID and `token_expires_at` of the token. At the upgrade, the session ID is the `session_id` of the query. At a route that returns call data, it is the ID of the path. The server compares the 2 signatures in constant time with `timingSafeEqual` of `node:crypto`. Then it compares the server time with the end of the life of the token. The life depends on the route. See "Life of the token".

The 401 `invalid_session_token` is the same for each cause. These causes give the same 401:

- an absent token or an empty token;
- a token with a wrong form or with more than 512 characters;
- a token after the end of its life for the route;
- a wrong signature, a token of a different secret or a token of a different session;
- 2 `token` parameters in one query.

A refused upgrade does not use the session. After a 401, the client can open the WebSocket with the correct token in the connect life of the token.

### Life of the token

The token has 2 lives. The token text has no start time. It has only `token_expires_at`.

- The connect life applies at the upgrade of `/ws/voice`. The token is valid when the server time is less than `token_expires_at`. Thus the connect life is `SESSION_CONNECT_TTL_MS`.
- The data life applies at the 6 routes that return call data. The computed start time of the token is `token_expires_at - SESSION_CONNECT_TTL_MS`. The data life is `SESSION_DATA_TTL_MS` from the computed start time.

Thus a route that returns call data accepts a token when its signature is valid for the session ID, and when this rule is true:

```text
now <= token_expires_at - SESSION_CONNECT_TTL_MS + SESSION_DATA_TTL_MS
```

In the rule, `now` is the server time in ms. With the defaults, a client can open the WebSocket for 60 s after `POST /sessions`. It can read the call data for 24 h after `POST /sessions`.

The rule uses the value of `SESSION_CONNECT_TTL_MS` at the time of the read, not at the time of `POST /sessions`. Thus a change of `SESSION_CONNECT_TTL_MS` after a token was made moves the computed start time of that token. For example, a token was made with 60000 ms, and then the server starts again with 30000 ms. Then the computed start time is 30000 ms later, and the data life ends 30000 ms later. A larger value moves the end of the data life earlier.

The rule needs no new field and no new token form. Thus `packages/protocol` does not change. Vipin selected this rule on 2026-12-24 (step 3 of "Human steps").

### Routes that return call data

With a secret, these 6 routes have the token check:

- `GET /sessions/:id`
- `GET /sessions/:id/summary`
- `GET /sessions/:id/record`
- `GET /sessions/:id/record/mic.wav`
- `GET /sessions/:id/record/agent.wav`
- `GET /sessions/:id/cost`

The 3 record routes exist only when `CALL_RECORD` is `on`. The token check comes before each read of the database or of the disk. Thus the 401 is the same for a known and an unknown session ID, and a refusal does not show if a session exists.

These routes use the data life of the token, and the upgrade of `/ws/voice` uses the connect life. Thus a client can read the call data after the end of the call. After the data life, each of the 6 routes gives 401. See "Life of the token".

### Log lines

The server replaces the value of `token` with `[redacted]` in each URL that it logs. No log line has the secret. When the token is on, the server writes the log line `session_token_on` at the start. The line has the connect life in ms (`ttl_ms`) and the data life in ms (`data_ttl_ms`). It does not have the secret.

The token is in the URL. Thus a proxy in front of the server can write the token in its own log.

### Clients

#### Web client

The web client sends the token (pull request #59, merge commit `377db10`). The code is in `apps/web/src/call/controller.ts`.

1. The client reads the response of `POST /sessions` with `CreateSessionResponseSchema` of `packages/protocol`.
2. If the response has a token, the client opens `/ws/voice?session_id=<id>&token=<token>`. It encodes each value with `encodeURIComponent`.
3. When the client loads the saved transcript, it sends `GET /sessions/<id>?token=<token>`.

If the response has no token, the client sends `/ws/voice?session_id=<id>` and `GET /sessions/<id>`. Thus with no secret, each request and each URL is the same as before the token.

If the response does not pass the schema, the call does not start. Examples are an empty token, a token with more than 512 characters and a `token_expires_at` that is not an integer. The client shows the error `POST /sessions returned an invalid session_id`. This is the same error state as for an invalid `session_id`.

If `GET /sessions/<id>` gives 401, the client shows the transcript error `Failed to load transcript (HTTP 401).` This is the same form as for each other HTTP error.

The token stays in the memory of the page. The client does not write it to `localStorage`, `sessionStorage`, a cookie, the console or the URL of the page. The token is not in the snapshot of the controller, so no component can show it. A new call removes the token of the earlier call.

Of the 6 routes that return call data, the web client reads 5. The call screen reads `GET /sessions/<id>` and `GET /sessions/<id>/cost`, with the token if the server gave one. The call inspector reads `GET /sessions/<id>`, `GET /sessions/<id>/cost` and the 3 record routes. It sends the token in each of these requests. The web client does not read `GET /sessions/<id>/summary`. See [call-inspector.md](call-inspector.md).

#### Scripts

The scripts of `apps/server/scripts` and `packages/evals` send no token. With a secret, they get 401 at the upgrade of `/ws/voice` and at the routes that return call data. Do not set the secret on a server that a script uses.

#### When to set the secret

The operator can now set `SESSION_TOKEN_SECRET` on a deployment of the web client, for example the public demo. Deploy the new web client before you set the secret. An old web client sends no token, so it gets 401 at each upgrade.

#### Check with the e2e run

`apps/web/e2e/agent.e2e.ts` has a token mode. Run this command from the repo root:

```sh
pnpm -C apps/web test:e2e:agent --token
```

The run builds the web client. It starts the server with a secret of the test and the fake adapters, so it needs no API key. It needs the Chromium of Playwright, as the other e2e runs do. In Chromium, it makes a call of 4 turns and then loads the transcript. It checks these results:

- The WebSocket URL has `session_id` and `token`, and the call connects.
- The page sends `GET /sessions/<id>?token=<token>` with the token of the WebSocket URL, and it gets 200.
- The same request with no token gets 401.
- The token is not in the URL of the page, `localStorage`, `sessionStorage`, `document.cookie` or the console.

With no flag, the run starts the server with an empty secret. Then it checks that the WebSocket URL has only `session_id`, and that `GET /sessions/<id>` has no query. CI runs it with no flag (`pnpm --filter @amadeus/web test:e2e:agent`).

### Check with no UI

You can examine the token with `curl` and with no browser. Start the server from the repo root with a secret. The server uses the fake adapters by default, so it needs no API key. The value below is an example for a local check only. Do not use it on a deployment.

In PowerShell:

```powershell
$env:SESSION_TOKEN_SECRET="local-check-secret-of-32-characters"; pnpm -C apps/server start
```

In a POSIX shell:

```sh
SESSION_TOKEN_SECRET=local-check-secret-of-32-characters pnpm -C apps/server start
```

The server listens on `127.0.0.1:8787` by default. In a second terminal, send `POST /sessions`:

```sh
curl -s -X POST http://127.0.0.1:8787/sessions
```

The response is a JSON body with `session_id`, `token` and `token_expires_at`. With no secret, the body has only `session_id`.

Then read a session with no token:

```sh
curl -s -i http://127.0.0.1:8787/sessions/00000000-0000-4000-8000-000000000000
```

The response has the status 401 and a JSON body with the error `invalid_session_token`. The session ID of this command is a fixed UUID. The token check comes before the read of the database, so the 401 needs no stored session. With no secret, the same command gives 404 `not_found`.

#### Read after the connect life

To examine the 2 lives, stop the server. Then start it again with a short connect life and a short data life. The values below are for a local check only.

In PowerShell:

```powershell
$env:SESSION_TOKEN_SECRET="local-check-secret-of-32-characters"; $env:SESSION_CONNECT_TTL_MS="5000"; $env:SESSION_DATA_TTL_MS="60000"; pnpm -C apps/server start
```

In a POSIX shell:

```sh
SESSION_TOKEN_SECRET=local-check-secret-of-32-characters SESSION_CONNECT_TTL_MS=5000 SESSION_DATA_TTL_MS=60000 pnpm -C apps/server start
```

The log line `session_token_on` has `"ttl_ms":5000` and `"data_ttl_ms":60000`. Send `POST /sessions` with the command above. Copy `session_id` and `token` from the response. Wait 10 s. Then read the session with the token, and send a request to `/ws/voice` with the same token:

```sh
curl -s -i "http://127.0.0.1:8787/sessions/<session_id>?token=<token>"
curl -s -i "http://127.0.0.1:8787/ws/voice?session_id=<session_id>&token=<token>"
```

The read gives 404 `not_found`, not 401. Thus the server accepted the token after the connect life. The session has no stored call, so the result is 404. The request to `/ws/voice` gives 401 `invalid_session_token`, because the connect life ended. After 60 s from `POST /sessions`, the read also gives 401 `invalid_session_token`.

In Windows PowerShell, `curl` is an alias of `Invoke-WebRequest`. There, the command name is `curl.exe`. Write `curl.exe` in place of `curl` in each command of "Check with no UI".

## Fallback view of the web client

If the server refuses a call, or if the connection fails before `session_ready`, the call screen shows a fallback view. The view takes the place of the start button. If the microphone or the audio of the browser fails, the screen shows an error message, and the start button stays.

The view says why the call did not start and when to try again. The text comes from the pure function `describeRefusal` in `apps/web/src/call/refusal.ts`. The component is `apps/web/src/components/RefusalNotice.tsx`.

The client reads the status, the JSON body and the `retry-after` header of `POST /sessions`. It uses the field `error` of the body, and it does not show the field `message`.

| Case | Title | Reason | Text with no usable `retry-after` |
| --- | --- | --- | --- |
| `origin_not_allowed` | Calls can't start from this address | This page is not on the list of sites that can start a call. | Open the demo at its own address and try again there. |
| `rate_limited` | Too many calls just now | The demo permits only a few calls each minute. | Try again later. |
| `too_many_sessions` | The demo is busy | Every call line is in use right now. | Try again in a few minutes. |
| `daily_limit_reached` | No more calls today | The demo is at its daily call limit. | Try again later. |
| `invalid_session_token` | This call is no longer valid | The server did not accept the pass for this call. | Try again to start a new call. |
| `server_draining` | The demo is restarting | The server takes no new calls while it restarts. | Try again later. |
| Another code or no JSON body, status below 500 | The call can't start | The server did not accept the call. | Try again later. |
| Another code or no JSON body, status 500 or higher | The call can't start | The server has a problem and can't start a call. | Try again later. |
| No answer to `fetch` | No connection to the server | The server did not answer. | Check your internet connection, then try again. |
| `/ws/voice` fails before `session_ready`, with no reason below | Couldn't connect | The call could not connect. | You can try again later. |
| Error event `server_shutdown` before `session_ready` | The demo is restarting | The server takes no new calls while it restarts. | Try again later. |
| Error event `protocol_mismatch` before `session_ready` | This page is out of date | The server has a different version of the demo. | Reload the page, then try again. |

A browser does not show the status of a refused upgrade to the page. Thus the text "The call could not connect." names no cause. On an open WebSocket, the server can state a reason in an error event. The last 2 rows use that reason.

### Retry rule

- If the body does not arrive in 2000 ms, the client uses only the status and `retry-after`.
- The client accepts a `retry-after` value of 1 to 86400 whole seconds. It ignores each other value, for example a date. Then the view gives no exact time.
- For a wait of 90 s or less, the last sentence is, for example, "Wait 45 seconds, then try again."
- For a longer wait, and always for `daily_limit_reached`, the last sentence gives the time of day. An example is "Try again after 00:00 UTC (05:30 your time)."
- The local time uses the time zone of the browser. For `daily_limit_reached`, if the retry time is 15 minutes or less from 00:00 UTC, the text shows 00:00 UTC. Thus a small error of the browser clock does not change the text.
- `retry-after` has no effect for `origin_not_allowed` and `invalid_session_token`, because a wait does not repair these refusals.
- If the view has a retry time, the button "Try again" is disabled and shows the time that is left. At the retry time, the client enables the button with no reload.
- If the view has no retry time, the button is enabled immediately.
- The view does not open the microphone and sends no request by itself. Only a click starts a new call.
- "Back to overview" opens the landing page. Its start button has no wait. If a visitor uses it too early, the server refuses the call again.

### Check with the e2e run of the fallback view

Run this command from the repo root:

```sh
pnpm -C apps/web test:e2e:refusal
```

The run builds the web client. It starts the server with `DAILY_CALL_LIMIT=1` and the fake adapters, so it needs no API key. It does one call, then starts a second call on the same page. It checks the text of `daily_limit_reached`, the disabled button, and that the page sends no request by itself for 2500 ms.

### Unslop audit of the fallback view

The skill `frontend-design` did the design pass of `RefusalNotice.tsx`. On 2026-12-29, the skill `unslop` did an audit as a separate pass, with 10 images with fixed data. The verdict is light slop. The changed files use only tokens, with no emoji, no icon and no motion.

| Id | Pass | Where | Finding | State |
| --- | --- | --- | --- | --- |
| R1 | Copy | `StatusPill.tsx` and `RefusalNotice.tsx` | The headline "Call not started" and the title of the view are 2 headings for one event. | not fixed: a matter of taste |
| R2 | Layout | `RefusalNotice.tsx` | At 1440 px, the panel is narrower than the panels below it. | not fixed: a matter of taste, because the narrow panel keeps the lines short |
| R3 | Copy | `StatusPill.tsx` | The chips show the technical words `Disconnected` and `IDLE` to a visitor. | not fixed: the chips are older than this change, and the e2e runs read them |

## Routes with no limit

`GET /healthz` and `GET /readyz` have no limit and no token check. The 6 routes that return call data have no origin check and no rate limit. With a secret, they have the token check.

The limits do not apply to the messages and the audio frames of an open call.

## Known limits

- The memory of the rate limit and the count of the sessions are in one process. They are empty after a restart. Two processes do not share them.
- Each IPv6 address has its own count. The server does not make groups of addresses with the same IPv6 prefix.
- A script can send a false `Origin` header. The origin check does not stop a script.
- The scripts of `apps/server/scripts` and `packages/evals` send no session token. With a secret, they get 401. See "Scripts".
- The token is in the URL, so a proxy in front of the server can write it in its own log.
- A token gives a read of the call data for the data life (default 24 h). If a person gets a token from a log, that person can read the call data until the data life ends. If 24 h is too long, set a smaller `SESSION_DATA_TTL_MS`.
- The computed start time of a token uses the value of `SESSION_CONNECT_TTL_MS` at the time of the read. A change of that value moves the end of the data life of each token that the server made before the change.
- The limit values of the public demo are not selected. See step 1 of "Human steps".

## Human steps

1. Vipin selects the values of the 5 variables for the public demo: `ALLOWED_ORIGINS`, `RATE_LIMIT_PER_MINUTE`, `MAX_CONCURRENT_SESSIONS`, `DAILY_CALL_LIMIT` and `TRUSTED_PROXY_HOPS`. This doc gives no value. The values depend on the host, its proxies and the cost of the providers. [deploy-railway.md](deploy-railway.md) gives a proposal of the values for Railway Free, with the arithmetic.
2. Decision: Vipin approved the contract change for the signed session token on 2026-12-24. The change is in `packages/protocol/src/events.ts`, a human-owned contract. The approved text is below.

   ```ts
   // packages/protocol/src/events.ts (proposal, not applied)

   // --- HTTP POST /sessions response ---
   export const SessionTokenSchema = z.string().min(1).max(512);

   export const CreateSessionResponseSchema = z.object({
     session_id: z.string().min(1),
     token: SessionTokenSchema.optional(),
     token_expires_at: z.number().int().nonnegative().optional(),
   });

   // --- Query of GET /ws/voice ---
   export const VoiceWsQuerySchema = z.object({
     session_id: z.string().min(1),
     token: SessionTokenSchema.optional(),
   });

   export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;
   export type VoiceWsQuery = z.infer<typeof VoiceWsQuerySchema>;
   ```

   `token` and `token_expires_at` (epoch time in ms) are present only when the server has a token secret. Thus `PROTOCOL_VERSION` stays 1, and the JSON events and the binary frames do not change. The WebSocket URL becomes `/ws/voice?session_id=<id>&token=<token>`.

   This work comes after the approval. It is not part of the contract:

   - A server variable `SESSION_TOKEN_SECRET`. With no value, the token is off.
   - The token is an HMAC-SHA256 signature of `session_id` and `token_expires_at`. Its life is `SESSION_CONNECT_TTL_MS`.
   - The server refuses the upgrade with HTTP 401 and the error `invalid_session_token` when the token is absent, expired or has a wrong signature.
   - `apps/web/src/call/controller.ts` reads `token` from the `POST /sessions` response and adds it to the WebSocket URL. This change comes after pull request #5.
   - Round-trip tests of the 2 new schemas in `packages/protocol/src/events.test.ts`.

   Status on 2026-12-24: the server part is done. This doc describes it in "Signed session token".

   Status on 2026-12-25: the change in `apps/web` is done (pull request #59, merge commit `377db10`). See "Web client". The scripts still send no token. See "Scripts".
3. Decision: on 2026-12-24, Vipin selected the rule for a read of call data after the connect life (item token-2, option a). The routes that return call data accept the token for a longer life. The new variable `SESSION_DATA_TTL_MS` gives this life, with a default of 24 h. The connect life `SESSION_CONNECT_TTL_MS` does not change. The rule needs no contract change.

   Status on 2026-12-25: done. This doc describes the rule in "Life of the token".
4. Vipin makes one call in Chrome with a server that has a secret. This step is open.

   1. Start the server and the web client from the repo root with a secret and the fake adapters. The fake adapters need no API key. The secret below is an example for a local check only. In PowerShell:

      ```powershell
      $env:SESSION_TOKEN_SECRET="local-check-secret-of-32-characters"; $env:VOICE_ADAPTERS="fake"; $env:VOICE_MODE="agent"; pnpm dev
      ```

      In a POSIX shell:

      ```sh
      SESSION_TOKEN_SECRET=local-check-secret-of-32-characters VOICE_ADAPTERS=fake VOICE_MODE=agent pnpm dev
      ```

   2. Open `http://127.0.0.1:5173` in Chrome. Open the DevTools, and select the "Network" tab.
   3. Start a call. Speak one sentence. Wait for the answer. Then end the call.
   4. Click "View transcript". Make sure that the saved transcript shows each turn of the call.
   5. In the "Network" tab, make sure that `/ws/voice?session_id=<id>&token=<token>` has the status 101.
   6. Make sure that `/sessions/<id>?token=<token>` has the status 200.
   7. In the "Application" tab, make sure that "Local storage", "Session storage" and "Cookies" do not have the token.
   8. In the "Console" tab, make sure that no line has the token.
5. Vipin looks at the fallback view in Chrome. This step is open.

   1. Start the server and the web client with a limit of 1 call and the fake adapters. Run the command from the repo root. Each start uses a new database file, so the count of the day starts at 0. In PowerShell:

      ```powershell
      $env:DAILY_CALL_LIMIT="1"; $env:DATABASE_PATH="$env:TEMP\fallback-$(Get-Random).db"; $env:VOICE_ADAPTERS="fake"; $env:VOICE_MODE="agent"; pnpm dev
      ```

   2. Open `http://127.0.0.1:5173` in Chrome. Do one call and end it. Then start a second call.
   3. Examine the view in a wide and in a narrow window. Make sure that the text is clear and that the local time is correct.
