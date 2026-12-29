# Deploy to Railway Free

This doc gives the steps to deploy the container image of [container.md](container.md) to the Railway Free plan. The deploy needs no code change. The doc also gives a proposal of the limit values of the public demo, with the arithmetic.

The demo is live since 2026-12-29: https://amadeus-production-5e9733ed.up.railway.app. The owner accepted the terms of Railway and pasted the 3 secret values.

## Status

- The first deploy was on 2026-12-29, from main commit `19fc1b2`. Checks 1 to 5 of the section "Checks after the deploy" pass. Check 6, the call, is open.
- The account has the 30-day trial with $5 of usage. The service runs in the region US East.
- Railway deploys each push to main. Do not merge a pull request during a live call, because the deploy stops the open calls after the drain.
- The web client sends the session token. Pull request #59 (merge commit `377db10`) added this. Thus a public host can set `SESSION_TOKEN_SECRET` ([abuse-protection.md](abuse-protection.md), section "Clients").
- The routes that return call data accept the token for `SESSION_DATA_TTL_MS` (default 24 h). Pull request #57 (merge commit `0c4e1df`) added this. See [abuse-protection.md](abuse-protection.md), human step 3.
- Decisions of the owner on 2026-12-24: the host is Railway Free. The demo uses Groq key alias 3, and the eval runs use key alias 2. `CALL_RECORD` is never on for the public demo. `CALL_SUMMARY` stays off.

## Sources

Each page below was read on 2026-12-25. Section "Facts from Railway" gives the facts of each page with its ID.

| ID | Page | Read on |
| --- | --- | --- |
| R1 | https://docs.railway.com/config-as-code | 2026-12-25 |
| R2 | https://docs.railway.com/reference/config-as-code | 2026-12-25 |
| R3 | https://docs.railway.com/infrastructure-as-code | 2026-12-25 |
| R4 | https://docs.railway.com/infrastructure-as-code/reference | 2026-12-25 |
| R5 | https://docs.railway.com/builds/dockerfiles | 2026-12-25 |
| R6 | https://docs.railway.com/deployments/healthchecks | 2026-12-25 |
| R7 | https://docs.railway.com/networking/public-networking/specs-and-limits | 2026-12-25 |
| R8 | https://docs.railway.com/networking/domains/working-with-domains | 2026-12-25 |
| R9 | https://docs.railway.com/networking/troubleshooting/application-failed-to-respond | 2026-12-25 |
| R10 | https://docs.railway.com/volumes | 2026-12-25 |
| R11 | https://docs.railway.com/variables | 2026-12-25 |
| R12 | https://docs.railway.com/variables/reference | 2026-12-25 |
| R13 | https://docs.railway.com/pricing/free-plan | 2026-12-25 |
| R14 | https://docs.railway.com/pricing/plans | 2026-12-25 |
| R15 | https://docs.railway.com/deployments/serverless | 2026-12-25 |
| R16 | https://docs.railway.com/quick-start | 2026-12-25 |
| F1 | https://station.railway.com/questions/volume-bdf55b1d (Railway forum, not the docs) | 2026-12-25 |
| F2 | https://station.railway.com/questions/build-from-dockerfile-error-the-volume-8a90b885 (Railway forum, not the docs) | 2026-12-25 |

## Facts from Railway

### Config as code

- Config as code (`railway.json` or `railway.toml`) is deprecated (R1, R2).
- "New services cannot opt into Config as Code." (R1)
- From 2027-01-01, Railway reads no `railway.json` and no `railway.toml` file (R1).
- The replacement is Infrastructure as Code in the file `.railway/railway.ts` (R1, R3).
- The Railway CLI evaluates that file, and the file imports the npm package `railway` (R3, R4).

### Dockerfile builds

- Railway uses a file named `Dockerfile` at the root of the source. The build log then shows "Using detected Dockerfile!" (R5).
- The variable `RAILWAY_DOCKERFILE_PATH` selects a different Dockerfile (R5, R12). This deploy does not need it.
- The docs pages of the section "Sources" do not name the `VOLUME` instruction. Not confirmed by the docs: Railway rejects a Dockerfile with a `VOLUME` instruction.
- A Railway employee wrote on 2024-04-07 that the `VOLUME` keyword cannot be used in a Dockerfile (F1). F2 quotes the error: "The VOLUME keyword is banned in Dockerfiles. Use Railway volumes instead."
- The image size limit of the Free plan is 4 GB (R14). The size of the image of this repo is not measured.

### Health checks

- Railway sends a request to the health check path. Each `2xx` status is a pass (R6).
- The default time limit is 300 s. The variable `RAILWAY_HEALTHCHECK_TIMEOUT_SEC` changes it (R6, R12).
- The request comes from the hostname `healthcheck.railway.app`, on the port of the `PORT` variable (R6). The server has no check of the host name.
- Railway checks at the deploy, and it continues to check each replica after the deploy (R6).
- A redeploy of a service with a volume has a short downtime (R6).

### WebSocket and public network

- The edge supports WebSocket over HTTP/1.1. A WebSocket "can stay open indefinitely, even while idle" (R7).
- The edge adds the header `X-Real-IP` with the address of the client (R7).
- R7 does not name `X-Forwarded-For`. The number of proxies in front of the service is not stated (R7).
- Each service can get a domain of the form `*.up.railway.app` with Generate Domain (R8).
- The target port of the domain must be the port where the app listens (R8, R9).
- The server must listen on `0.0.0.0` and on the port of `PORT` (R9). The image sets `HOST=0.0.0.0`.
- All traffic uses HTTPS with TLS 1.2 or 1.3 (R7). Thus a browser gives the mic to the page ([container.md](container.md), section "Known limits").

### Volumes and variables

- Railway mounts a volume as the user `root` (R10). If the image runs as a different user, set `RAILWAY_RUN_UID=0` (R10, R12).
- A volume is mounted at the start of the container, not at the build (R10).
- `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` is the time from SIGTERM to SIGKILL. Its default is 0 (R12).
- The RAW Editor accepts a `.env` text. A sealed value is never visible in the UI or the API (R11).
- A change of a variable gives staged changes. They take effect after you deploy them (R11).

### Free plan

- The Free plan needs no payment card. It gives $5 of usage each month (R13).
- Each service gets a maximum of 1 vCPU and 0.5 GB RAM. The plan has 1 volume of 0.5 GB (R13, R14).
- A service sleeps after 5 to 10 minutes with no outbound traffic. The next request wakes it (R13, R15).
- The first request after a sleep can give 502 (R15). The wake time is not stated.
- Railway selects the region for a service with no volume (R13). The region rule for a service with a volume is not confirmed.
- When the $5 is spent, the services stop until the next billing cycle (R13).
- A new account starts with a 30-day trial. A trial with no GitHub verification has restricted outbound network access (R13).
- Not confirmed: if a wake starts a new container. Thus the counts in memory can start again at 0 after a sleep.

## Config file for Railway

The repo has no `railway.json` and no `railway.toml`. Reason: R1 says that a new service cannot use config as code. Also, from 2027-01-01, Railway does not read these files.

The replacement file `.railway/railway.ts` needs the npm package `railway` and the Railway CLI (R3). The rule of the owner permits no new npm dependency. Thus the repo has no Infrastructure as Code file. The steps below use the Railway dashboard.

The settings of the dashboard replace the config file:

| Setting | Value | Source |
| --- | --- | --- |
| Builder | `Dockerfile`. The dashboard showed Railpack as the default, so select it. | Dashboard, 2026-12-29 |
| Health check path | `/readyz` | R6 |
| Target port of the domain | `8787` | R8 |
| Volume mount path | `/data` | R10 |

`/readyz` gives 200 when the server accepts calls, and 503 during the drain at shutdown ([container.md](container.md), section "Stop").

## Change in the image for Railway

The `Dockerfile` has no `VOLUME` instruction. The reason is F1 and F2. The test `apps/server/src/container/dockerfile.test.ts` makes sure that the instruction stays out. `compose.yaml` still mounts its volume at `/data` ([container.md](container.md), section "Volume").

## Steps for the owner

1. Make sure that the CI of main passes. The session token of the web client is on main (pull request #59, merge commit `377db10`).
2. Make a Railway account on the Free plan. Do not add a payment card.
3. Connect the GitHub account to Railway for the verification. Reason: with no verification, the outbound network is restricted (R13), and the calls to Deepgram and Groq can fail.
4. In the dashboard, click New Project, and then select GitHub repo (R16).
5. Select the GitHub repo of this project, branch main.
6. Click Add variables, not Deploy Now. Reason: Deploy Now starts a build with no variables (R16).
7. Add each variable of the section "Variables" to the service.
8. Seal `DEEPGRAM_API_KEY`, `GROQ_API_KEY` and `SESSION_TOKEN_SECRET` (R11).
9. Do not paste the local `.env` file into the RAW Editor. Reason: it holds key alias 2, and a line with no value can replace a value of the image ([container.md](container.md), section "Variables").
10. Add a volume to the service with the mount path `/data` (R10).
11. In the settings of the service, set the health check path to `/readyz` (R6).
12. In Settings, Networking, Public Networking, click Generate Domain (R8).
13. Set the target port of the domain to `8787` (R8).
14. Set `ALLOWED_ORIGINS` to `https://${{RAILWAY_PUBLIC_DOMAIN}}`. Railway makes the domain only at the first deploy.
15. Click Deploy (R16).
16. In the build log, find the line "Using detected Dockerfile!" (R5).
17. Do the checks of the section "Checks after the deploy".

## Variables

Set these variables on the service. Write only the values below or your own secret values. Never write a key value in a file of the repo.

| Variable | Value or rule | Reason |
| --- | --- | --- |
| `VOICE_MODE` | `agent` | The default is `echo` (`apps/server/src/config.ts`). |
| `VOICE_ADAPTERS` | `real` | Deepgram STT and TTS, Groq LLM and Silero VAD (`apps/server/src/adapters/factory.ts`). |
| `DEEPGRAM_API_KEY` | The Deepgram key of the owner. Seal it. | STT and TTS need it. |
| `GROQ_API_KEY` | The value of Groq key alias 3. Seal it. | Decision of 2026-12-24. The server reads only `GROQ_API_KEY`, not `GROQ_API_KEY_3`. |
| `SESSION_TOKEN_SECRET` | A random text of 32 characters or more. Seal it. | [abuse-protection.md](abuse-protection.md). The web client sends the token (pull request #59, merge commit `377db10`). |
| `ALLOWED_ORIGINS` | `https://${{RAILWAY_PUBLIC_DOMAIN}}` | Section "ALLOWED_ORIGINS". |
| `RATE_LIMIT_PER_MINUTE` | `4` | Section "RATE_LIMIT_PER_MINUTE". |
| `MAX_CONCURRENT_SESSIONS` | `1` | Section "MAX_CONCURRENT_SESSIONS". |
| `DAILY_CALL_LIMIT` | `10` | Section "DAILY_CALL_LIMIT". |
| `HELP_SEARCH` | `on` | The agent answers questions about the help articles. |
| `ACTION_TOOL` | `on` | The agent can cancel an order of the demo data after a yes. |
| `DATA_RETENTION_DAYS` | `7` | The server deletes the transcripts of the calls after 7 days. |
| `TRUSTED_PROXY_HOPS` | `0` | Section "TRUSTED_PROXY_HOPS". |
| `CALL_RECORD` | `off` | Decision of 2026-12-24: never on for the public demo. |
| `CALL_SUMMARY` | `off` | Decision of 2026-12-24: it stays off. |
| `SHUTDOWN_DRAIN_MS` | `15000` | The same value as `compose.yaml`. |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `30` | The default is 0 (R12). 30 s is more than the drain of 15 s plus the close limit of 5 s ([container.md](container.md)). |
| `PORT` | `8787` | The port of the image. The health check uses `PORT` (R6), and the target port is 8787. |
| `RAILWAY_RUN_UID` | `0` | The volume is mounted as `root` (R10), and the image runs as the user node. |

Do not set `HOST`, `DATABASE_PATH`, `WEB_CLIENT_DIR` or `NODE_ENV`. The image gives their values, and an empty value replaces a value of the image ([container.md](container.md)).

Do not set a Gemini key or `GROQ_API_KEY_2`. The factory uses only Groq models when the LLM provider is `groq` (`apps/server/src/adapters/factory.ts`).

To make a secret of 64 characters, run this command from the repo root. It prints the secret one time. Paste it into Railway, and do not save it in a file.

```bash
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

## Proposal of the limit values

The values below are a proposal. Each value comes from a number that a repo file states. Section "Human steps" lists the numbers that the repo does not state.

If a limit refuses a call, the web client says why and when to try again. See [abuse-protection.md](abuse-protection.md), section "Fallback view of the web client".

### Inputs

| ID | Number | Source | n |
| --- | --- | --- | --- |
| G1 | Each of `qwen/qwen3.8-27b`, `openai/gpt-oss-120b` and `openai/gpt-oss-20b` has a limit of 100 requests per day. | [ROADMAP.md](ROADMAP.md), section 5.4 | n = 1 request for each model |
| G2 | Key alias 3 showed a limit of 100 requests per day and 8000 tokens per minute for `qwen/qwen3.8-27b`. | [spikes/groq-llm/README.md](../spikes/groq-llm/README.md), section "Organization test of the 3 keys" | n = 1 request |
| G3 | Key aliases 2 and 3 probably share one limit. | [spikes/groq-llm/README.md](../spikes/groq-llm/README.md), section "Organization test of the 3 keys" | n = 1 request for each key |
| G4 | The limit gives back 1 request each 864 s. | [spikes/groq-llm/README.md](../spikes/groq-llm/README.md), section "Quota report" | n = 1 request for each model |
| G5 | A plan has a maximum of 90 requests per day for each model. Planned requests + 10% + 1 must not be more than the remaining requests. | [ROADMAP.md](ROADMAP.md), section 5.4 | rule |
| G6 | A plain turn costs 1 request. A turn with a tool call costs 2 requests. | [ROADMAP.md](ROADMAP.md), section 5.4 | rule |
| G7 | `qwen/qwen3.8-27b` has a limit of 10 requests per minute. | [packages/evals/README.md](../packages/evals/README.md), section "Live record run" | n = 1 HTTP 429 message |
| G8 | An LLM error or a 429 before the first token fails over to the next model of the chain. | [ARCHITECTURE.md](ARCHITECTURE.md), section 8, "Failover & retries" | rule |
| C1 | The practice call has 10 user turns. Its recording has 14 requests. | [practice-call-full.json](../packages/evals/scenarios/conversation/practice-call-full.json) and [its recording](../packages/evals/recordings/conversation/practice-call-full.json) | n = 1 call |
| C2 | The 14 requests of C1 have 15205 prompt tokens and 344 completion tokens. The largest request has 1488 tokens. | [the recording of C1](../packages/evals/recordings/conversation/practice-call-full.json) | n = 14 requests |
| C3 | The 40 scenarios have 77 turns. Their recordings have 117 requests, thus 1.52 requests for each turn. | [eval-report.md](eval-report.md) and [the recordings](../packages/evals/recordings/conversation) | n = 77 turns |
| A1 | One call from the web client uses 2 requests of the rate limit. | [abuse-protection.md](abuse-protection.md), section "Rate limit for each IP address" | rule |
| A2 | A session that does not connect counts for `SESSION_CONNECT_TTL_MS`, 60000 ms by default. | [abuse-protection.md](abuse-protection.md), section "Maximum of concurrent sessions" | rule |
| A3 | A call has a maximum length of 600000 ms (`maxCallMs`). | `apps/server/src/session/config.ts` | rule |
| M1 | With 8 calls and fake adapters, the server used a maximum RSS of 164.2 MiB. | [capacity-report.md](capacity-report.md), run 1, table B | n = 30 memory samples |
| D1 | Deepgram gives a signup credit of $200. | [ARCHITECTURE.md](ARCHITECTURE.md), section 2 | not measured |
| D2 | Nova-3 STT costs 0.0077 USD for each audio minute. Aura-2 TTS costs 0.03 USD for 1000 characters. | `apps/server/config/price-table.json` | not measured |
| D3 | The TTS WebSocket has a throughput limit of 2400 characters per minute. | [spikes/deepgram-tts/README.md](../spikes/deepgram-tts/README.md), section "Phase 1 design constraints" | not measured |

C1 counts the entries of the recording. Each entry is one LLM request. C3 adds the entries of the 40 files in `packages/evals/recordings/conversation`. The record runs sent these requests to `qwen/qwen3.8-27b` on 2026-12-24.

### DAILY_CALL_LIMIT

Proposal: `5`. The live demo uses `10` since 2026-12-29.

With 10 calls of 10 turns, the demo needs 10 × 15.2 = 152 requests in a day. This is more than the 100 requests of G1. Then G8 sends the next requests to `openai/gpt-oss-120b`. Short calls use fewer requests.

The steps below give the arithmetic of the proposal.

1. The budget of one day is 90 requests of `qwen/qwen3.8-27b` (G1, G5).
2. The proposal takes the practice call as the model of one call. Thus one call has 10 turns (C1).
3. One turn uses 1.52 requests (C3). Thus one call uses 10 × 1.52 = 15.2 requests.
4. 90 / 15.2 = 5.9. The value is rounded down to 5.
5. Check of the rule of G5: 5 × 15.2 = 76 requests. 76 + 7.6 + 1 = 84.6. This is not more than 100.
6. Check with the practice call: 5 × 14 = 70 requests (C1).

The value counts calls, not requests. A call with more than 10 turns uses more requests. With 2 requests for each turn (G6), 5 calls of 10 turns use 100 requests. Then the margin of G5 is gone, and G8 sends the next requests to `openai/gpt-oss-120b`.

The count of the server starts again at 00:00 UTC. The Groq limit gives back only 1 request each 864 s (G4). Thus 2 days of calls can come in a short time near 00:00 UTC: 2 × 76 = 152 requests. Then up to 52 requests can go over the limit of 100. G8 sends them to `openai/gpt-oss-120b`.

Key aliases 2 and 3 probably share one limit (G3). Then a live eval run with key alias 2 uses the same daily requests as the demo. [ROADMAP.md](ROADMAP.md) section 5.4 says: do not do a live eval run on the day of a demo in the same organization.

Cost check for Deepgram: one call of the maximum length of 10 min (A3) costs a maximum of 0.077 USD for STT (D2). TTS gives a maximum of 10 × 2400 = 24000 characters, thus 0.72 USD (D2, D3). 5 calls cost a maximum of 5 × 0.797 = 3.985 USD each day. The remaining Deepgram credit is not in the repo.

### RATE_LIMIT_PER_MINUTE

Proposal: `4`.

1. One call start uses 2 requests: `POST /sessions` and the upgrade of `/ws/voice` (A1).
2. For each call, the web client sends one `POST /sessions` and opens one WebSocket. It does not try again (`apps/web/src/call/controller.ts`).
3. The proposal permits 2 call starts in 60 s: the first call, and one new start after an error. Thus 2 × 2 = 4 requests.

The factor 2 of step 3 is a choice of this proposal, not a number of the repo. With `TRUSTED_PROXY_HOPS=0`, all clients probably share one count (section "TRUSTED_PROXY_HOPS"). Then the limit is 2 call starts in 60 s for all clients together.

### MAX_CONCURRENT_SESSIONS

Proposal: `1`.

1. `qwen/qwen3.8-27b` permits 10 requests and 8000 tokens in each minute (G2, G7). All calls share these limits.
2. The largest request of the practice call has 1488 tokens (C2). 8000 / 1488 = 5.4. Thus 5 requests of this size fit in one minute.
3. The mean request has 15549 / 14 = 1110.6 tokens (C2). 8000 / 1110.6 = 7.2. Thus 7 requests of this size fit in one minute.
4. The token limit is the lower limit: 5 to 7 requests in one minute for all calls.
5. The repo has no measured requests per minute of a call by a person. The record runs sent requests at the pace of a script.
6. Thus the repo cannot show that 2 calls at the same time stay below 5 requests per minute. The proposal is 1, the smallest valid value.

The memory and the CPU are not the limit. With 8 calls and fake adapters, the RSS was 164.2 MiB or less (M1). The Free plan gives 0.5 GB (R13). This measurement used no real adapters.

A session that does not connect holds the only place for up to 60 s (A2). Then a second client gets 503 `too_many_sessions`.

### ALLOWED_ORIGINS

Proposal: `https://` and the domain of Generate Domain, for example `https://<name>.up.railway.app`.

- The server gives the web client, the API and `/ws/voice` from one origin ([container.md](container.md)). Thus the list has one origin.
- The domain exists only after the first deploy with Generate Domain (R8). The reference `${{RAILWAY_PUBLIC_DOMAIN}}` gives the domain after the first deploy. The live site accepted its own origin and refused a different origin.
- The Free plan gives no custom domain to a container service (R13). Thus there is no second origin.

### TRUSTED_PROXY_HOPS

Proposal: `0`, the default.

- The server finds the client address only from `X-Forwarded-For` ([abuse-protection.md](abuse-protection.md), section "Client address").
- R7 names `X-Real-IP`, but not `X-Forwarded-For`. R7 does not state the number of proxies.
- A value larger than the number of proxies lets a client select its own address ([abuse-protection.md](abuse-protection.md)). Thus the safe value is 0.
- With 0, the client address is the socket address. On Railway, this is probably the address of the proxy. Not confirmed.

## Checks after the deploy

In Windows PowerShell, write `curl.exe` in place of `curl`. Replace `<domain>` with the generated domain.

1. Run the smoke script of the repo from the repo root. It sends no `POST /sessions`, so it uses no call of the day.

   ```bash
   bash scripts/container-smoke.sh https://<domain>
   ```

   Expected: the last line is `SMOKE PASS`.
2. Send the 2 health requests:

   ```bash
   curl -i https://<domain>/healthz
   curl -i https://<domain>/readyz
   ```

   Expected: `/healthz` gives 200 with `{"ok":true}`. `/readyz` gives 200 with `"ready":true`.
3. Send `POST /sessions` with a wrong origin:

   ```bash
   curl -i -X POST -H "Origin: https://example.invalid" https://<domain>/sessions
   ```

   Expected: 403 with the error `origin_not_allowed`. The refusal makes no session and does not count for the rate limit.
4. Read a session with no token:

   ```bash
   curl -i https://<domain>/sessions/00000000-0000-4000-8000-000000000000
   curl -i https://<domain>/sessions/00000000-0000-4000-8000-000000000000/record
   ```

   Expected: the first command gives 401 `invalid_session_token`, thus the token is on. The second command gives 404, thus `CALL_RECORD` is off. With `CALL_RECORD=on`, it gives 401.
5. In the deploy log, find the line `session_token_on`. The log must have no line `call_record_on` and no line `call_summary_on`.
6. Make one call. Open `https://<domain>` in a browser and permit the mic. Ask for the status of an order, and listen to the reply. This call uses 1 of the 10 calls of the day.

Do not send `POST /sessions` with the correct origin in a check. Each such request uses 1 call of `DAILY_CALL_LIMIT`.

## Known limits

- The rate limit probably has one count for all clients, because the server does not read `X-Real-IP`. A change of the server can read it.
- The counts of the rate limit and of the sessions are in memory. A restart sets them to 0 ([abuse-protection.md](abuse-protection.md)). The daily count is in SQLite on the volume.
- With `RAILWAY_RUN_UID=0`, the server runs as root in the container. With no volume, it runs as the user node, but each redeploy sets the daily count to 0.
- A redeploy with a volume has a short downtime (R6). A redeploy stops the open calls after the drain.
- The database on the volume holds the transcripts of the calls. `CALL_RECORD=off` keeps the audio out, but not the transcripts.
- [ROADMAP.md](ROADMAP.md) section 5.4 says that the demo uses key alias 1. The decision of 2026-12-24 replaces this: the demo uses key alias 3.

## Human steps

1. Do the deploy of the section "Steps for the owner". Reason: it needs an account, the keys and the dashboard.
2. Make sure that key aliases 2 and 3 share one limit or not. Send 1 request with each key with the `quota` script of `spikes/groq-llm`, and compare the remaining requests. Reason: the test of G3 had n = 1 request for each key.
3. Measure the LLM requests per minute of 3 demo calls. The log line `llm_request_summary` of each request has a time. Then decide if `MAX_CONCURRENT_SESSIONS` can be 2. Reason: the repo has no rate of a call by a person.
4. Find the number of proxies and the `X-Forwarded-For` header of Railway. Then decide on `TRUSTED_PROXY_HOPS`. Reason: R7 does not state them.
5. Read the size of the image in the build log. The limit of the Free plan is 4 GB (R14).
6. Read the remaining Deepgram credit in the Deepgram console. Reason: the repo gives only the signup credit (D1).
7. After one week, read the usage of the $5 credit on Railway. Reason: the repo has no RAM and CPU use with real adapters on Railway.
8. After a sleep of the service, open the page and make one call. Reason: the wake time and the 502 rule of R15 are not measured.
9. Decide if the repo gets an Infrastructure as Code file. Reason: it needs the npm package `railway` and the Railway CLI (R3).
