# Abuse protection

The server has 4 limits against abuse of a public deployment: an origin check, a rate limit for each IP address, a maximum of concurrent sessions and a daily call limit. Each limit is off when its variable has no value. The client does not change.

The code is in `apps/server/src/abuse/`, `apps/server/src/db/daily-call-repo.ts` and `apps/server/src/app.ts`.

## Configuration

The server reads the variables from the environment when it starts. A variable that is not set, is empty or has only spaces turns its limit off. If a value is wrong, the server does not start. It stops with an error.

| Variable | Meaning | Form of the value | Default |
| --- | --- | --- | --- |
| `ALLOWED_ORIGINS` | The origins that can send `POST /sessions` and open `/ws/voice`. | A list of origins with commas, for example `https://demo.example.com`. Each origin has a scheme (`http` or `https`), a host and an optional port. | Off |
| `RATE_LIMIT_PER_MINUTE` | The maximum number of requests from one client address in a window of 60 s. | An integer of 1 or more. | Off |
| `MAX_CONCURRENT_SESSIONS` | The maximum number of sessions at the same time. | An integer of 1 or more. | Off |
| `DAILY_CALL_LIMIT` | The maximum number of sessions that `POST /sessions` makes in one UTC day. | An integer of 1 or more. | Off |
| `TRUSTED_PROXY_HOPS` | The number of trusted proxies in front of the server. The rate limit uses it to find the client address. | An integer of 0 or more. | 0 (off: the client address is the socket address) |

An integer value has only digits. Thus `1.5`, `-1` and `1e2` are wrong values. For `ALLOWED_ORIGINS`, these are wrong values: a list with no origin, an origin that is not `http` or `https`, and an origin with a path, a query or a fragment.

## Refusals

A refusal is an HTTP response with a fixed status and the JSON body `{ error, message }`. This is the same form as the other errors of `POST /sessions`. A refusal makes no session.

| Limit | HTTP status | `error` | Applies to |
| --- | --- | --- | --- |
| Origin check | 403 | `origin_not_allowed` | `POST /sessions`, upgrade of `/ws/voice` |
| Rate limit | 429 | `rate_limited` | `POST /sessions`, upgrade of `/ws/voice` |
| Concurrent sessions | 503 | `too_many_sessions` | `POST /sessions` |
| Daily call limit | 503 | `daily_limit_reached` | `POST /sessions` |

The refusals of the rate limit and of the daily call limit have a `retry-after` header in seconds. Its minimum value is 1. The refusal of the concurrent sessions has no `retry-after` header.

At `POST /sessions`, the server does the checks in this sequence. The first check that fails gives the response.

1. The origin check: 403 `origin_not_allowed`.
2. The rate limit: 429 `rate_limited`.
3. The drain at shutdown: 503 `server_draining`.
4. The body: 400 `bad_request`.
5. The maximum of concurrent sessions: 503 `too_many_sessions`.
6. The daily call limit: 503 `daily_limit_reached`.

At the upgrade of `/ws/voice`, the server does the origin check and then the rate limit. The server sends a refusal as an HTTP response before a WebSocket opens. A browser does not show the status or the body to the page. It reports only a failed connection.

## Origin check

The server compares the `Origin` header with the list in `ALLOWED_ORIGINS`. Before the comparison, the server normalizes the header and each origin of the list. The scheme and the host change to lower case, and the server removes a default port (80 for `http`, 443 for `https`). After this step, the match must be exact. For example, `https://Demo.Example.com:443` matches `https://demo.example.com`, but `https://demo.example.com:8443` does not match.

If the `Origin` header is absent, the server refuses the request. The server also refuses the header value `null` and a value that is not an `http` or `https` origin.

When `ALLOWED_ORIGINS` has a value, a script (for example a bench or `curl`) must send an `Origin` header with an allowed origin. Without it, the script gets 403 `origin_not_allowed`.

The check adds no CORS header. The server has no handler for `OPTIONS` preflight requests.

A script can send a false `Origin` header. Thus the check stops the pages of other sites in a browser, but it does not stop a script. The rate limit and the daily call limit also apply to a script.

## Rate limit for each IP address

The rule is a fixed window of 60 s for each client address. The window of an address starts at its first request. In the window, the server accepts a maximum of `RATE_LIMIT_PER_MINUTE` requests from the address. The next request in the same window gets 429 `rate_limited`. After 60 s, a new window starts at the next request of the address.

`POST /sessions` and the upgrade of `/ws/voice` share one count. Thus one call from the web client uses 2 requests: one `POST /sessions` and one upgrade.

A request that the origin check or the rate limit refuses does not count. A request that a later check refuses (for example 400 `bad_request`) counts.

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

## Routes with no limit

`GET /healthz` and `GET /readyz` have no limit. `GET /sessions/:id` also has no limit.

The limits do not apply to the messages and the audio frames of an open call.

## Known limits

- The memory of the rate limit and the count of the sessions are in one process. They are empty after a restart. Two processes do not share them.
- Each IPv6 address has its own count. The server does not make groups of addresses with the same IPv6 prefix.
- A script can send a false `Origin` header. The origin check does not stop a script.
- The signed session token is not built. See step 2 of "Human steps".
- The limit values of the public demo are not selected. See step 1 of "Human steps".

## Human steps

1. Vipin selects the values of the 5 variables for the public demo: `ALLOWED_ORIGINS`, `RATE_LIMIT_PER_MINUTE`, `MAX_CONCURRENT_SESSIONS`, `DAILY_CALL_LIMIT` and `TRUSTED_PROXY_HOPS`. This doc gives no value. The values depend on the host, its proxies and the cost of the providers.
2. Vipin approves the contract change for the signed session token. The change is in `packages/protocol/src/events.ts`, a human-owned contract. It is a proposal and it is not applied. The work waits for the approval of Vipin.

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
