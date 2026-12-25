# Abuse protection

The server has 5 protections against abuse of a public deployment. Four are limits: an origin check, a rate limit for each IP address, a maximum of concurrent sessions and a daily call limit. The fifth is the signed session token. Each protection is off when its variable has no value. The 4 limits need no change in the client. The token needs a change in the web client (task `tokweb`).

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

An integer value has only digits. Thus `1.5`, `-1` and `1e2` are wrong values. For `ALLOWED_ORIGINS`, these are wrong values: a list with no origin, an origin that is not `http` or `https`, and an origin with a path, a query or a fragment.

The server removes the spaces at the start and at the end of `SESSION_TOKEN_SECRET`. If the value has less than 32 characters, the server does not start. The error message names the variable, but it does not show the value.

## Refusals

A refusal is an HTTP response with a fixed status and the JSON body `{ error, message }`. This is the same form as the other errors of `POST /sessions`. A refusal makes no session.

| Limit | HTTP status | `error` | Applies to |
| --- | --- | --- | --- |
| Origin check | 403 | `origin_not_allowed` | `POST /sessions`, upgrade of `/ws/voice` |
| Rate limit | 429 | `rate_limited` | `POST /sessions`, upgrade of `/ws/voice` |
| Concurrent sessions | 503 | `too_many_sessions` | `POST /sessions` |
| Daily call limit | 503 | `daily_limit_reached` | `POST /sessions` |
| Session token | 401 | `invalid_session_token` | Upgrade of `/ws/voice`, the 5 routes that return call data |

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

With a secret, the response of `POST /sessions` also has `token` and `token_expires_at`. The value of `token_expires_at` is an epoch time in ms. It is the time of the server clock plus `SESSION_CONNECT_TTL_MS` (default 60000 ms). Thus the life of the token is `SESSION_CONNECT_TTL_MS`. The token is valid when the server time is less than `token_expires_at`.

The token text has the form `v1.<token_expires_at>.<signature>`. The signature is an HMAC-SHA256 of the text `v1.<token_expires_at>.<session_id>`, with the secret as the key. It has 43 base64url characters. Each character of the token is safe in a URL. A token has a maximum of 512 characters.

The token text holds the data that the check needs. Thus the server stores no token. The server cannot cancel one token before the end of its life.

The client sends the token as the query parameter `token`:

- At the upgrade: `/ws/voice?session_id=<id>&token=<token>`.
- At a route that returns call data: `?token=<token>` after the path, for example `/sessions/<id>?token=<token>`.

### Check of the token

The server makes the signature again from the session ID and `token_expires_at` of the token. At the upgrade, the session ID is the `session_id` of the query. At a route that returns call data, it is the ID of the path. The server compares the 2 signatures in constant time with `timingSafeEqual` of `node:crypto`. Then it compares `token_expires_at` with the server time.

The 401 `invalid_session_token` is the same for each cause. These causes give the same 401:

- an absent token or an empty token;
- a token with a wrong form or with more than 512 characters;
- an expired token;
- a wrong signature, a token of a different secret or a token of a different session;
- 2 `token` parameters in one query.

A refused upgrade does not use the session. After a 401, the client can open the WebSocket with the correct token in the life of the token.

### Routes that return call data

With a secret, these 5 routes have the token check:

- `GET /sessions/:id`
- `GET /sessions/:id/summary`
- `GET /sessions/:id/record`
- `GET /sessions/:id/record/mic.wav`
- `GET /sessions/:id/record/agent.wav`

The 3 record routes exist only when `CALL_RECORD` is `on`. The token check comes before each read of the database or of the disk. Thus the 401 is the same for a known and an unknown session ID, and a refusal does not show if a session exists.

A read of call data is possible only in the life of the token. After `token_expires_at`, each of the 5 routes gives 401. The decision for a read after the life of the token is open. See step 3 of "Human steps".

### Log lines

The server replaces the value of `token` with `[redacted]` in each URL that it logs. No log line has the secret. When the token is on, the server writes the log line `session_token_on` at the start. The line has the life of the token in ms (`ttl_ms`), and not the secret.

The token is in the URL. Thus a proxy in front of the server can write the token in its own log.

### Clients

The web client of today sends no token. With a secret, it gets 401 at the upgrade of `/ws/voice` and at `GET /sessions/<id>`. The scripts of `apps/server/scripts` and `packages/evals` also send no token.

Set `SESSION_TOKEN_SECRET` only after the web client sends the token (task `tokweb`). Until then, do not set the secret on a public demo.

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

In Windows PowerShell, `curl` is an alias of `Invoke-WebRequest`. There, the command name is `curl.exe`. Write `curl.exe` in place of `curl` in the 2 commands.

## Routes with no limit

`GET /healthz` and `GET /readyz` have no limit and no token check. The 5 routes that return call data have no origin check and no rate limit. With a secret, they have the token check.

The limits do not apply to the messages and the audio frames of an open call.

## Known limits

- The memory of the rate limit and the count of the sessions are in one process. They are empty after a restart. Two processes do not share them.
- Each IPv6 address has its own count. The server does not make groups of addresses with the same IPv6 prefix.
- A script can send a false `Origin` header. The origin check does not stop a script.
- The web client and the scripts send no session token. See step 2 of "Human steps".
- A read of call data after the life of the token is not possible. See step 3 of "Human steps".
- The token is in the URL, so a proxy in front of the server can write it in its own log.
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

   Status on 2026-12-24: the server part is done. This doc describes it in "Signed session token". The change in `apps/web` (task `tokweb`) is not done. Until it is done, do not set `SESSION_TOKEN_SECRET` on a public demo.
3. Decision: Vipin selects the rule for a read of call data after the life of the token. Today, a read of call data is possible only in the life of the token. The approved contract gives one life for the token and no rule for a later read. The options are:

   - a longer life of the token;
   - no expiry check on the routes that return call data;
   - a second token for the routes that return call data, which needs a new contract line in `packages/protocol`.

   This doc selects no option.
