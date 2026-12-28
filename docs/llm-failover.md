# LLM failover chain

This document tells how the server selects an LLM model for each turn. It also tells how to add free providers to the chain, and how the server skips a model at its rate limit.

The code is in `apps/server/src/adapters/factory.ts`, `apps/server/src/adapters/llm/` and `apps/server/src/session/config.ts`. The limits and the data rules come from a research report of 2026-12-26 in the local handoff folder (not in git).

## 1. The chain

The chain is an ordered list of models. For each LLM request of a turn, the runtime starts with the first model of the chain.

The default chain has 3 Groq models, in this order:

1. `groq` `qwen/qwen3.8-27b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
2. `groq` `openai/gpt-oss-120b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
3. `groq` `openai/gpt-oss-20b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)

The variable `LLM_MODELS` replaces the whole default chain. It does not add entries to the default chain. Thus, if you want the Groq models in your chain, put them in `LLM_MODELS`. If `LLM_MODELS` has no value, the server uses the default chain, as before.

`LLM_MODELS` is a JSON array on one line. Each entry has `provider`, `model` and `reasoningEffort`. The optional fields are `reasoningFormat`, `temperature` and `maxTokens`. The provider is `groq`, `gemini`, `cloudflare` or `local`. This example has one entry of each provider:

```
LLM_MODELS=[{"provider":"groq","model":"qwen/qwen3.8-27b","reasoningEffort":"low","reasoningFormat":"parsed"},{"provider":"gemini","model":"gemini-3.5-flash-lite","reasoningEffort":"minimal"},{"provider":"cloudflare","model":"@cf/google/gemma-4-26b-a4b-it","reasoningEffort":"low"},{"provider":"local","model":"qwen3-4b-instruct-2507","reasoningEffort":"low","temperature":0,"maxTokens":128}]
```

An entry can set its own request values:

- `temperature`: a number from 0 to 2.
- `maxTokens`: a whole number from 16 to 4096. The adapter sends it as `max_tokens`.
- If an entry does not give a value, its adapter uses the default: temperature 0.2 and 512 tokens.
- The default chain gives no values, so its requests did not change.
- A value out of these limits stops the server start. The `Invalid LLM_MODELS` error gives the path of the field, for example `0.maxTokens`.

Give a local entry `"temperature":0` and a low `maxTokens`, for example 128. Section 8 gives the measured reasons.

The failover rules did not change:

- If a model gives an error or a timeout before its first token, the runtime starts the next model of the chain.
- If a model is at its rate limit, the adapter skips it with no request (section 3). The runtime then starts the next model.
- The first-token timeout is 2,000 ms for each model. All models of one request share the `llm_budget` of 3,500 ms.
- If each model of the chain is skipped or refused, the runtime plays the fallback clip and goes back to `LISTENING`.

The cause of the failure selects the fallback clip ([prompt-v4.md](prompt-v4.md)):

- A failure of the LLM chain (a rate limit, a timeout or a provider error) gives the agent error clip. Its text is "Sorry, I am having trouble on my side. Please try again in a moment.".
- Audio that the agent did not hear or did not understand gives the clip "Sorry, I didn't catch that, could you repeat?".
- Each clip plays with no LLM request. The agent error clip is the file `apps/server/src/assets/clips/fallback-error.pcm` (3680 ms). It was made with `gen:clips --only fallback_error` on 2026-12-27. If the file is missing, the server logs `agent_error_clip_missing`, and the second clip plays for each cause.

## 2. How to turn on each provider

Put the variables in the `.env` file at the repo root. The file [.env.example](../.env.example) has each variable name with an empty value. Do not put a key in a file that is in git.

The server reads `LLM_MODELS` only when the LLM provider is `groq` (`LLM_PROVIDER=groq`, or `VOICE_ADAPTERS=real`). A fake LLM ignores it.

| Provider | Variables | Endpoint |
|---|---|---|
| `groq` | `GROQ_API_KEY` | The Groq OpenAI-compatible endpoint |
| `gemini` | `GEMINI_API_KEY` | The OpenAI-compatible endpoint of the Gemini API (Google AI Studio) |
| `cloudflare` | `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` | The OpenAI-compatible Workers AI endpoint of your account |
| `local` | `LOCAL_LLM_BASE_URL` | Your local OpenAI-compatible server, for example llama-server |

Do these steps to turn on a provider:

1. Set the variables of the provider in `.env`.
2. Add one or more entries of the provider to `LLM_MODELS`.
3. Start the server again.

Rules of the server start:

- If a variable of a provider has no value, the server removes each entry of that provider from the chain. It logs `skipped_llm_models_missing_env` with the variable names only, never a value.
- If no entry is left, the server does not start.
- If `LLM_MODELS` is not valid JSON or not a valid chain, the server does not start. The error message does not show the value.
- `LOCAL_LLM_BASE_URL` must be an `http` or `https` URL, for example `http://127.0.0.1:8081/v1`. Other values stop the server start.

Rules of each provider:

- `gemini`: Give the model id with no `models/` prefix, for example `gemini-3.5-flash-lite`. The server also accepts the old form `models/gemini-3.5-flash-lite` and removes the prefix. A gemini entry sends `reasoningEffort` as `reasoning_effort`, but never `reasoning_format`.
- `cloudflare`: Give a Workers AI model id, for example `@cf/google/gemma-4-26b-a4b-it`. A cloudflare entry does not send `reasoningEffort` or `reasoningFormat`.
- `local`: Give the model name of your local server. A local entry does not send `reasoningEffort` or `reasoningFormat`, and it sends no authorization header. It needs no key.
- The schema requires `reasoningEffort` in each entry, also for cloudflare and local. These 2 providers ignore the value.

Each vendor URL is in its own file: `apps/server/src/adapters/llm/gemini.ts`, `apps/server/src/adapters/llm/cloudflare.ts` and `apps/server/src/adapters/llm/local.ts`. Each of these files uses the OpenAI-compatible adapter of `apps/server/src/adapters/llm/groq.ts` with a different `baseUrl`.

## 3. Rate-limit memory

The rate-limit memory is one `LlmRateLimitRegistry` for the server process. All calls of the process share it. The key of a model is its provider, its endpoint and its model id. With the Groq key fallback (section 4), the key also has the key alias. The code is in `apps/server/src/adapters/llm/rate-limits.ts`.

The adapter records a limit in these 2 cases:

- An HTTP 429 response. The wait comes from the `retry-after` header (seconds or an HTTP date). If that header is absent or not valid, the wait comes from the reset header of a counter at 0. If no value is usable, the wait is the default wait.
- A 2xx response in which `x-ratelimit-remaining-requests` or `x-ratelimit-remaining-tokens` is 0. The wait is the largest value of `x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens` for the counters at 0. If a reset header is absent, the wait is the default wait.

A reset header can be bare seconds or a duration such as `2m59.56s`. The values of the waits are:

- The default wait is 15,000 ms (`LLM_RATE_LIMIT_DEFAULT_WAIT_MS`).
- The maximum wait is 86,400,000 ms, which is 24 h (`LLM_RATE_LIMIT_MAX_WAIT_MS`).
- A new record never makes a wait shorter than the wait that is already set.

When the adapter records a wait, it logs the event `llm_rate_limit_noted` with `provider`, `model`, `waitMs` and `status`. With the Groq key fallback, the log also has `keyAlias`.

Before each request, the adapter reads the wait of its model. If the wait is above 0, the adapter does these steps:

1. It logs the event `llm_rate_limit_skip` with `provider`, `model` and `waitMs` (the time left in ms). With the Groq key fallback, the log also has `keyAlias`.
2. It throws the error `llm_rate_limit` at once, with no request, no wait and no timer.
3. The runtime starts the next model of the chain.

The logs never hold a key. After the reset time, the wait is 0 and the adapter sends requests to the model again.

The skip obeys the `AbortSignal` of the turn. If the signal is aborted before the request, the adapter stops with `finishReason` `abort` and does not read the memory. The skip itself has no timer, so it cannot delay an abort.

## 4. Groq key fallback

The Groq key fallback gives each Groq model of the chain more than one API key. If a model is at its rate limit on one key, the chain tries the same model on the next key.

The fallback is off by default. If `GROQ_API_KEY_FALLBACKS` has no value, the chain and the logs are the same as before.

**Warning:** Read the terms of Groq before you use the fallback. Each key of a different Groq organization has its own quota. The terms of Groq forbid "orchestrating usage between multiple organizations". Vipin accepted this risk on 2026-12-27 with the words "doesnt matter just apply the fallback".

### How to use the fallback

1. Put each extra Groq key in its own variable in `.env`, for example `GROQ_API_KEY_2` and `GROQ_API_KEY_3`.
2. Set `GROQ_API_KEY_FALLBACKS` to the names of these variables, with a comma between 2 names.
3. Start the server again.

Example: `GROQ_API_KEY_FALLBACKS=GROQ_API_KEY_2,GROQ_API_KEY_3`.

Rules of the list:

- The list holds names of variables, never key values. A name has only upper-case letters, digits and `_`.
- If an item is not a name, the server does not start. The error message gives the position of the item, not its text.
- If an item is `GROQ_API_KEY`, or if a name is 2 times in the list, the server does not start.
- If the variable of a name is empty or absent, the server skips the name. It logs `groq_key_fallback_missing` with the name only.
- If the value of a name is the same as the value of an earlier key, the server skips the name. It logs `groq_key_fallback_same_value` with the name only.
- If no fallback name is left, the fallback stays off.
- The server reads the list only when the LLM provider is `groq`.

### The chain order

The key alias of a key is the name of its variable, for example `GROQ_API_KEY_2`. The factory makes one chain entry for each key alias of each `groq` entry, in this order:

1. The model on `GROQ_API_KEY`.
2. The same model on each fallback key, in the order of the list.
3. The next entry of the chain.

Gemini, Cloudflare and local entries do not change. This example has the chain `groq` model A, `gemini` model G and `groq` model B, with 2 fallback keys:

| Index | Provider | Model | Key alias |
|---|---|---|---|
| 0 | `groq` | A | `GROQ_API_KEY` |
| 1 | `groq` | A | `GROQ_API_KEY_2` |
| 2 | `groq` | A | `GROQ_API_KEY_3` |
| 3 | `gemini` | G | none |
| 4 | `groq` | B | `GROQ_API_KEY` |
| 5 | `groq` | B | `GROQ_API_KEY_2` |
| 6 | `groq` | B | `GROQ_API_KEY_3` |

With the default chain of 3 Groq models and 2 fallback keys, the chain has 9 entries. The `llm_budget` of 3,500 ms does not change. A skipped entry uses no time.

The failover rules of section 1 do not change. Thus a first-token timeout or an error on one key also starts the next entry. That entry is usually the same model on the next key. After a first-token timeout of 2,000 ms, only 1,500 ms of the budget is left for that entry.

The rate-limit memory keeps one state for each key alias and model (section 3). Thus a limit on `GROQ_API_KEY` does not skip the same model on `GROQ_API_KEY_2`.

### Logs and records

- At the start, the server logs `groq_key_fallback_on` with `keyAliases` and the chain, as names only.
- The logs `llm_request_summary`, `llm_prewarm`, `llm_rate_limit_noted` and `llm_rate_limit_skip` have `keyAlias`.
- The `stage_error` log of a failover, a retry or a fallback has the `keyAlias` of the entry that failed.
- The session record (`config_json`) keeps the chain with the key aliases. It holds names only.
- No log, error message, metric or database row holds a key value.
- The error messages do not hold the key alias, because the last error of a turn goes to the client.
- The usage rows and the turn metrics give the provider and the model, not the key alias.

These parts do not change:

- With the groq provider, the call summary uses only `GROQ_API_KEY`.
- The evals use `GROQ_API_KEY_2` by default, with their own adapter. They do not read `GROQ_API_KEY_FALLBACKS`.
- If `GROQ_API_KEY_2` is a fallback key, the server and the evals use the same quota.
- The Railway deploy uses one key ([deploy-railway.md](deploy-railway.md)). Do not set `GROQ_API_KEY_FALLBACKS` there.
- The Groq Whisper STT uses only `GROQ_API_KEY`.

The code is in `apps/server/src/adapters/factory.ts`. The tests are in `apps/server/src/adapters/factory.groq-keys.test.ts`, and they use fake keys and a local mock server.

## 5. Data use of each provider

Read these rules before you put a provider in the chain. The speech of a caller can contain personal data.

- Gemini: The free tier of Gemini uses the prompts and replies to train Google products and models. Human reviewers can read them. Source: https://aistudio.google.com/docs/terms
- Groq: Groq does not train models on the prompts or the replies. Groq keeps logs for a maximum of 30 days. Source: https://console.groq.com/docs/your-data
- Cloudflare: Cloudflare does not train models on the content that Workers AI processes. Source: https://developers.cloudflare.com/workers-ai/platform/data-usage/
- Local: A local entry sends no data off the computer. The prompts stay on your computer.

If the data rule is more important than the capacity, put the Cloudflare entry before the Gemini entry. For a public demo, tell callers not to say personal data.

## 6. Free limits

These are the free limits on 2026-12-26. The providers can change them without notice.

| Provider | Free limit | Source |
|---|---|---|
| Groq | 10 RPM, 100 RPD, 8K TPM and 200K TPD for each of the 3 models. The limits are for each organization. | https://console.groq.com/docs/rate-limits (seen on 2026-12-26) |
| Gemini | `gemini-3.5-flash-lite`: 15 RPM, 250,000 TPM, 500 RPD. These are third-party (3P) numbers, because Google does not publish them. | https://aistudio.google.com/docs/rate-limits (seen on 2026-12-26) |
| Cloudflare | 10,000 neurons each day for the account, and 300 RPM for text generation. That is about 640 requests each day of `@cf/google/gemma-4-26b-a4b-it` at our request size. | https://developers.cloudflare.com/workers-ai/platform/pricing/ (seen on 2026-12-26) |
| Local | No limit. One call at a time on this laptop. | Not applicable |

RPM is requests each minute. RPD is requests each day. TPM is tokens each minute, and TPD is tokens each day.

The Groq RPD was 1,000 on 2026-11-28 and 100 on 2026-12-21 (repo probes, n = 1 request for each model). The Gemini RPD resets at midnight Pacific time. The Cloudflare neurons reset at 00:00 UTC.

## 7. Measured numbers

The script `pnpm -C apps/server llm-failover-cost` measures the cost of a first model at its limit. It uses no key and no network outside the computer. A local mock server serves 2 models:

- Model 1 always gives HTTP 429 with `retry-after` 60 s.
- Model 2 gives one token.
- The mock server waits 200 ms before each response.

The script runs the 2-model chain for 20 turns in 2 modes. In the mode `before`, the adapters have no rate-limit memory, as before this change. In the mode `after`, the adapters share one rate-limit memory.

Output of one run on 2026-12-26 (default options, n = 1 run):

```
CONFIG mock_delay_ms=200 retry_after_s=60 turns=20
RESULT mode=before n=20 unit=ms model1_requests=20 first_token_median_ms=418.3 first_token_p90_ms=427.4
RESULT mode=after n=20 unit=ms model1_requests=1 first_token_median_ms=212.4 first_token_p90_ms=217.1
```

The results are:

- Before: model 1 got 20 requests (n = 20 turns). The median time to the first token was 418.3 ms, and the p90 was 427.4 ms (n = 20 turns).
- After: model 1 got 1 request (n = 20 turns). The median time to the first token was 212.4 ms, and the p90 was 217.1 ms (n = 20 turns).
- Thus the memory removed one round trip of about 200 ms from each turn after the first 429.

The mock times are not live times. In live call 3 of 2026-12-26, Groq refused a model 19 times from turn 8. The median `llm_first_token_ms` went from 390.8 ms (n = 7 turns) to 859.7 ms (n = 7 turns). On 2 turns, all 3 models were refused, and the fallback clip played.

### Speed test from India (2026-12-26)

Vipin ran a speed test from India on 2026-12-26 with real keys. Each provider got 20 requests (n = 20 requests for each provider). The outputs are `speedtest-2026-12-26.txt` and `speedtest-cloudflare-2026-12-26.txt` in the local handoff folder (not in git).

| Provider and model | Requests ok | First token median | First token p90 | First token min | Total median | Tool calls |
| --- | --- | --- | --- | --- | --- | --- |
| `gemini` `gemini-3.5-flash-lite` | 20 of 20 | 2681.1 ms | 4027.1 ms | 521.0 ms | 2888.0 ms | 7 |
| `cloudflare` `@cf/google/gemma-4-26b-a4b-it` | 16 of 20 | 3435.1 ms | 7663.9 ms | 1139.7 ms | 3609.2 ms | 0 |

The results are:

- Gemini `gemini-3.5-flash-lite`: 20 of 20 requests were ok (n = 20 requests). The first token median was 2681.1 ms, the p90 was 4027.1 ms and the min was 521.0 ms. The total median was 2888.0 ms. The replies had 7 tool calls in 20 requests.
- Cloudflare `@cf/google/gemma-4-26b-a4b-it`: 16 of 20 requests were ok (n = 20 requests). The replies had 0 tool calls in 20 requests.
- The Cloudflare times are of the 16 requests that were ok (n = 16 requests). The first token median was 3435.1 ms, the p90 was 7663.9 ms and the min was 1139.7 ms. The total median was 3609.2 ms.
- 4 of 20 Cloudflare requests failed (n = 20 requests). Requests 8 and 18 gave `length_no_output`: the stream got to `max_tokens` with no text and no tool call. Requests 13 and 14 gave no token.

### Why the chain is 3 Groq models, then Gemini

The Groq models are first because they are fast. The Groq first-token median was 394.1 ms (n = 60 turns, [latency-report.md](latency-report.md)).

The first-token timeout is 2,000 ms for each model. The Gemini median of 2681.1 ms (n = 20 requests) is above this limit. Thus Gemini is too slow as a first model.

Gemini is good as the last model. It is used only when the 3 Groq models are at their rate limits, as in live call 3. It then gives a reply when its first token comes in less than 2,000 ms. If it does not, the agent error clip plays, as without Gemini.

Cloudflare is not in the chain for 3 reasons:

- It is slow. Its first-token median was 3435.1 ms (n = 16 requests).
- 4 of 20 requests failed (n = 20 requests).
- It made 0 tool calls in 20 requests (n = 20 requests). Thus it cannot look up an order.

The code default chain did not change. It has the 3 Groq models only. This chain is a recommendation. To use it, put this line in `.env`, and set `GEMINI_API_KEY`:

```
LLM_MODELS=[{"provider":"groq","model":"qwen/qwen3.8-27b","reasoningEffort":"low","reasoningFormat":"parsed"},{"provider":"groq","model":"openai/gpt-oss-120b","reasoningEffort":"low","reasoningFormat":"parsed"},{"provider":"groq","model":"openai/gpt-oss-20b","reasoningEffort":"low","reasoningFormat":"parsed"},{"provider":"gemini","model":"gemini-3.5-flash-lite","reasoningEffort":"minimal"}]
```

Read the data rule of Gemini in section 5 before you use this chain. The free tier of Gemini can use the speech of a caller to train models.

## 8. Local LLM for summary and evals

A local LLM is a model on a local OpenAI-compatible server, for example llama-server. With a loopback address in `LOCAL_LLM_BASE_URL`, it sends no data off the computer. It needs no key and has no daily limit.

The call summary and the evals (the judge and the simulated caller) make no tool calls. Before this change, each of their requests used the free daily limit of a Groq model. Now each of them can use the local server of `LOCAL_LLM_BASE_URL`. The default of each stays Groq.

### Why the local LLM is not a live chain step

The measurement of 2026-12-27 used llama.cpp b13368 with Qwen3-4B-Instruct-2507 Q4_K_M on the laptop GPU. The output files are `llm-step4-latency.txt` and `llm-turns-v4-temp0.txt` in the local handoff folder (not in git).

- With the full request in the prompt cache, the median time to the first token was 26.0 ms (n = 20 turns).
- With only the system prompt in the cache, the median was 119.8 ms (n = 20 turns). With an empty cache, it was 498.2 ms (n = 20 turns).
- The model made the correct tool call in 35 of 42 turns that needed a tool call (n = 42 turns).

Thus the local model is fast, but its tool calls are not reliable. A wrong tool call can give a wrong status to the caller. Do not put it first in the chain.

### Request values of a local chain entry

Give a local entry `"temperature":0` and a low `maxTokens`. These are the measured reasons. The file `localuse-reply-tokens.txt` in the local handoff folder holds the commands and the counts.

- 2 turn tests of the prompt `voice-v4` used temperature 0. In each test, 4 of 119 turns ran to the default limit of 512 tokens (n = 119 turns for each test).
- These 4 turns took 9966.1 ms to 11077.0 ms in the first test (n = 4 turns). They took 11337.1 ms to 12136.2 ms in the second test (n = 4 turns).
- In the server log of the second test, the longest reply that stopped by itself had 77 tokens (n = 120 requests).

A `maxTokens` of 128 is above this longest reply. With 128, a runaway reply stops after 128 tokens, not after 512 tokens.

### Call summary with the local LLM

Set these variables in `.env`, and start the server again:

```
LOCAL_LLM_BASE_URL=http://127.0.0.1:8081/v1
CALL_SUMMARY=on
CALL_SUMMARY_PROVIDER=local
CALL_SUMMARY_MODEL=qwen3-4b-instruct-2507
```

The rules are in [call-summary.md](call-summary.md#config). The summary request keeps temperature 0 and a limit of 1024 tokens. It needs no `GROQ_API_KEY`.

The summary request sends the call text to the host of `LOCAL_LLM_BASE_URL`. If this host is not a loopback address (`localhost`, 127.0.0.0/8 or ::1), the server writes 1 warning at the start. The log line is `call_summary_host_not_loopback`, and it gives the host. The server still starts.

A server version from before merge commit `6d97a4c` (pull request #108) ignores `CALL_SUMMARY_PROVIDER=local`. With the summary on and a real LLM, it sends the call text to Groq. With the same settings and no `GROQ_API_KEY`, it does not start. Before a rollback past that commit, set `CALL_SUMMARY=off`.

A one-time run on 2026-12-27 used the summary code with `CALL_SUMMARY_PROVIDER=local`: `CallSummarizer`, the summary prompt and the summary parser. It read the 10 newest recorded calls with a user turn from a copy of the local database. The output is `localuse-summary-measure.txt` in the local handoff folder.

- 10 of 10 replies were valid by the summary schema (n = 10 calls).
- The median latency was 1906.3 ms. The minimum was 1552.0 ms, and the maximum was 3147.8 ms (n = 10 calls).
- The replies had 59 to 148 completion tokens (n = 10 calls).
- The default timeout of 15,000 ms was sufficient for each of these calls (n = 10 calls).

The run did not compare the summary text with a Groq summary of the same call.

### Local summary and Groq summary of the same calls

A second one-time run on 2026-12-27 sent the same requests to the local server and to Groq `openai/gpt-oss-20b`. It read the 10 newest recorded calls with a user turn. Both providers used the summary adapter, the summary prompt and the summary parser of the app. The output is `summary-compare-1.txt` in the local handoff folder.

| Value (n = 10 calls) | Local Qwen3-4B | Groq gpt-oss-20b |
| --- | --- | --- |
| Valid replies | 10 of 10 | 10 of 10 |
| Median latency | 1841.8 ms | 499.1 ms |
| Maximum latency | 3138.3 ms | 719.5 ms |
| Order IDs of tool calls that the summary did not give | 0 of 13 | 1 of 13 |
| Order IDs that are not in the transcript | 0 | 0 |

- Groq did not give the order `1098`, whose tool result was `not_found`. The local summary gave it with the status `null`, and its result text said that the order was not found.
- Groq `openai/gpt-oss-120b` compared each pair of summaries with the transcript. The position of the 2 summaries changed from call to call.
- This judge found the local summary better in 2 calls and the Groq summary better in 2 calls. It found no difference in 6 calls (n = 10 calls).

The summary runs after the call, so its latency does not delay the caller. The local server uses no daily request limit. Thus use `CALL_SUMMARY_PROVIDER=local` when a local server runs.

### Server context for the summary

The summary prompt keeps a maximum of 12,000 characters of the transcript. A test request at this limit had 4061 prompt tokens. The output is `summary-worstcase-c12288.txt` in the local handoff folder.

With `-c 8192 -np 2`, llama-server gives each of its 2 slots 4096 tokens. Then only 35 tokens stay for the reply, but the reply to the test request had 136 tokens. Thus start llama-server with `-c 12288 -np 2`, which gives each slot 6144 tokens:

```
llama-server -m Qwen3-4B-Instruct-2507-Q4_K_M.gguf -ngl 99 -c 12288 -np 2 -fa on -ctk q8_0 -ctv q8_0 -ub 512 --jinja --host 127.0.0.1 --port 8081
```

- With 6144 tokens in each slot, the test request gave a valid summary in 3 of 3 runs. The latencies were 5577.3 ms, 3010.3 ms and 3018.9 ms (n = 3 runs).
- On the laptop GPU, the VRAM use went from 3165 MiB to 3477 MiB (n = 1 server start).
- With the new value, the 10 calls of the comparison had a median latency of 1826.7 ms (n = 10 calls). The output is `summary-compare-local-c12288.txt`.

### Judge with the local LLM

Start the live judge run from the repo root:

```
node --env-file=.env packages/evals/scripts/run-cli.mjs judge --live --judge-provider=local --judge-model=qwen3-4b-instruct-2507 --judge-recordings=handoff/judge-recordings-local
```

- The local provider needs `--judge-model`. It reads no key, and it does not need `--remaining`. A given `--remaining` is still checked.
- The run does not wait between 2 requests, because the local server has no rate limit.
- Use a separate judge recording directory. A judge run writes the file of each scenario again, with the responses of its own judge model only.
- The run writes `"provider": "local"` in each judge recording file. A file with no `provider` counts as `groq`.
- The run reuses a recorded response only of the same provider and the same model.

To read the score again, give the same provider, model and directory to the run command. Also give a separate baseline file:

```
pnpm eval run --judge-provider=local --judge-model=qwen3-4b-instruct-2507 --judge-recordings=handoff/judge-recordings-local --baseline=handoff/baseline-judge-local.json
```

- The first run of this command needs the option `--update-baseline`, because the baseline file does not exist. Without the option, the gate fails with exit code 3.
- The separate file keeps the verdicts of the local judge out of packages/evals/baseline.json.
- A judge recording of a different provider gives no verdict. Its turns are not judged, with the cause `stale_recording`.
- The baseline key `judge` holds the provider and the model of the judge. If the run has a different judge, the gate compares no verdict and fails with exit code 3.

The rules of the judge and the gate are in [packages/evals/README.md](../packages/evals/README.md), section 'Report, baseline and gate'.

A local judge run on the conversation set on 2026-12-27 gave these results. The output is `localuse-judge-local.txt` in the local handoff folder.

- 42 of 42 judge requests got a response in the strict format (n = 42 turns). Thus no turn was "not judged".
- The judge found 35 of 42 turns faithful, which is 83.3% (n = 42 turns).
- The whole command took 44805 ms (n = 1 run with 42 requests).
- The run command then replayed the recordings and gave the same faithfulness line (n = 1 run).

The judge recordings of that run have no `provider`, because the run was before the provider rule. Thus they count as `groq`, and the command above gives no verdict for their turns. Only a person starts the live judge run again. That run writes the files again with their provider. Use `--update-baseline` only after that run.

The agreement of the local judge with the Groq judge is not measured, because no Groq judge recording exists.

### Simulated caller with the local LLM

Start the live record run of the simulated caller from the repo root:

```
node --env-file=.env packages/evals/scripts/run-cli.mjs record --caller --live --caller-provider=local --caller-model=qwen3-4b-instruct-2507 --caller-recordings=handoff/caller-recordings-local
```

- The local provider needs `--caller-model`. The caller requests go to the local server with no key.
- The run reads no limit of the caller model, because the local server has no daily limit.
- The agent model stays on Groq. Thus the run still needs `GROQ_API_KEY_2` and the daily limit of the agent model.
- Use a separate caller recording directory, as in the command. The default directory is for the recordings of the Groq caller.
- The run writes `"provider": "local"` in each caller recording. A caller recording with no `provider` counts as `groq`.
- A live run does not overwrite or reuse a caller recording of a different caller provider. If it finds one for a persona, it prints 1 line and gives exit code 7. It sends no request.

No live run of the simulated caller with the local LLM was done. It needs a Groq key and the daily limit of the agent model.

### Licences

The change of 2026-12-28 adds the warning of the summary host and the provider rules of the evals. It adds no npm dependency, no component and no model. These are the licences of the open-source parts of the local LLM:

- llama.cpp (llama-server): MIT licence.
- Qwen3-4B-Instruct-2507: Apache-2.0 licence.

## 9. Open items for Vipin

- Decide about the extra keys `GEMINI_API_KEY_2` to `GEMINI_API_KEY_4`. The terms of Google forbid more projects to get more limit (terms risk). The server does not use these keys.
- The extra Groq keys `GROQ_API_KEY_2` and `GROQ_API_KEY_3` are decided: Vipin accepted the terms risk on 2026-12-27 (section 4). Set `GROQ_API_KEY_FALLBACKS` in `.env` to use them.
- Do a live call with `GROQ_API_KEY_FALLBACKS` set. Make sure that a 429 on one key goes to the next key. The tests use a mock server only.
- Get a free Gemini key and a free Cloudflare account and API token, if you want those entries. The Gemini key needs no payment card. The research found no card rule for the Workers Free plan of Cloudflare.
- The speed test of Gemini and Cloudflare from India was done on 2026-12-26 ([speed test](#speed-test-from-india-2026-12-26)). The recommended chain is 3 Groq models, then Gemini. Decide if you set this `LLM_MODELS` chain in `.env`.
- Run the eval sets of `packages/evals` for each new model before it goes into the chain. The tool-call quality changes from model to model.
- Do a live call with the new chain.
- The support of `reasoning_effort` and `stream_options` on the Gemini, Cloudflare and local endpoints is not tested live. The unit tests use mock servers only.
- The adapter does not read the Gemini `retryDelay` value in the body of a 429 response. It uses the headers or the default wait.
- The call summary adapter does not use the shared rate-limit memory. It uses the Groq model of `CALL_SUMMARY_MODEL`, or the local server with `CALL_SUMMARY_PROVIDER=local`.
- Compare the text of local summaries with Groq summaries of the same calls. The run of section 8 measured only the schema and the latency.
- Do the local judge run of section 8 again. The judge recordings of 2026-12-27 have no provider, so they give no verdict for the local judge.
- Compare the local judge verdicts with the Groq judge on the same turns. The agreement is not measured.
- Do one record run of the simulated caller with `--caller-provider=local`. It needs `GROQ_API_KEY_2` for the agent model. Use the command of section 8, because it gives a separate caller recording directory.
