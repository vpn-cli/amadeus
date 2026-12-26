# Phase 0 Spike — Groq Streaming LLM, Tool Calling & Gemini Failover

Standalone Node spike validating streaming SSE parsing, split-frame UTF-8/tool-call JSON assembly, sentence-boundary chunking (`SentenceSplitter`), `AbortController` barge-in cancellation, HTTP/1.1 vs HTTP/2 keep-alive behavior after abort, direct `undici` socket/TLS handshake timings, multi-turn tool execution loops, and live latency/reliability from India against Groq and Gemini (OpenAI-compatible endpoint).

## Modules

- `sse.ts` — Streaming byte-to-SSE parser handling `Uint8Array` chunk boundaries, multi-byte UTF-8 (`TextDecoder` `{ stream: true }`), `\r\n` / `\n`, multi-line `data:`, and `[DONE]`.
- `stream-parser.ts` — `GroqStreamAccumulator` tracking content vs `reasoning` deltas (for TTFT excluding reasoning tokens), interleaved multi-chunk tool-call argument assembly, and strict Zod validation (`get_order_status` / `get_current_time`).
- `sentence-splitter.ts` — Pure streaming sentence chunker splitting on `.`, `!`, `?` while guarding abbreviations (`Dr.`, `U.S.`, `e.g.`), decimals (`3.14`), ellipsis (`...`), and URLs/emails.
- `config.ts` — Prompts (`voice-v1` and `voice-v2`), tool schemas (`tools-v1`, `tools-v2`, and parameterless `tools-v3`), session timezone config (default `Asia/Kolkata`), `models.json` loader with env overrides, `--models` filter parser, and `.env` parser.
- `stats.ts` — Percentile (`median`, `p90`, `min`, `max`) summary helpers.
- `usage-ledger.ts` — Append-only JSONL token ledger (`out/usage-ledger.jsonl`) and pre-run 24 h TPD (`200,000`) budget check.
- `models.json` — Selected model IDs (overridable via `.env`).
- `live.ts` — Interleaved round-robin benchmark harness (`N = 20` per scenario), Task 3c server-timing/qwen diagnosis (`--task3c`), Task 3d `voice-v2` matrix + `queue_time` / `service_tier` harness (`--task3d`, `--models=...`), direct connector socket/DNS/TCP/TLS timing hooks, pre-run RPD & 24 h TPD budget checks, per-model rate pacing, and HTTP `429` retry/backoff.

## Selected Models (`models.json`)

- **Groq Fast (`groqFast`):** `openai/gpt-oss-20b` — Smallest active general-purpose chat/tool-calling LLM on Groq (`20b`, 131k ctx).
- **Groq Reliable (`groqReliable`):** `openai/gpt-oss-120b` — Largest active general-purpose Groq LLM (`120b`, 131k ctx).
- **Groq No-Reasoning Candidate (`GROQ_MODEL_NOREASON`):** `qwen/qwen3.8-27b` — **Preview** `27b` model (`131k` ctx) supporting Local/Remote & Parallel Tool Use and `reasoning_effort` options `none` (default), `default` (returns 0 reasoning tokens on Groq), `low`, `medium`, `high` (`minimal` returns HTTP 400). Benchmarked primarily with `reasoning_effort: "none"`, plus a Task 3c tool-calling diagnosis across `"none"`, `tool_choice: "required"`, and `reasoning_effort: "low"`.
- **Gemini Failover (`gemini`):** `models/gemini-3.5-flash-lite` — Current low-latency Gemini Flash-Lite model for pre-first-token failover on the free tier (`models/gemini-2.5-flash-lite` returned `404` deprecated for new users and directed callers to `models/gemini-3.5-flash-lite`).

## Run

Copy `.env.example` to `.env` at the repo root and set `GROQ_API_KEY` (plus `GEMINI_API_KEY` for failover):

```powershell
pnpm --dir spikes/groq-llm install
pnpm --dir spikes/groq-llm typecheck
pnpm --dir spikes/groq-llm test              # 35 pure unit tests (no API keys required)
pnpm --dir spikes/groq-llm models            # list active Groq and Gemini models
pnpm --dir spikes/groq-llm live              # run N=20 interleaved live suite -> out/results.json
pnpm --dir spikes/groq-llm exec tsx live.ts --task3c  # N=10 server-timing split + qwen tool diagnosis -> out/task3c-results.json
pnpm --dir spikes/groq-llm task3d -- --models=120b    # N=10 voice-v2 matrix for gpt-oss-120b -> out/task3d-gpt_oss_120b_low-results.json
pnpm --dir spikes/groq-llm exec tsx live.ts --verify-tools-v3  # N=5/utterance tools-v3 verification + Gemini schema check -> out/verify-tools-v3.json
```

## Live Benchmark Results (2026-11-28, Node `v24.15.0`, India)

All Groq scenarios ran in **round-robin interleaved order** (`N = 20` iterations; each iteration executed all 3 Groq models across Scenarios `A`, `B`, `B-h2`, `C-time`, `C-order`, `D-h1`, `D-h2` once) so time-of-day variance hit every model and scenario equally. Before the loop, `live.ts` verified daily request budget per model (`220` loop requests each vs `x-ratelimit-remaining-requests` from `POST /chat/completions`, because Groq's `GET /models` returns no `x-ratelimit-*` headers: `828/1000`, `857/1000`, `986/1000` remaining).

### Control-Plane RTT vs Inference Server-Side Timing Split (`n = 10` fresh Warm H2)

> **Why `warm TTFT − /models RTT` was replaced:** Groq `GET /models` (`med = 299.8 ms`, `p90 = 309.3 ms` in Task 3c; `310.9 / 318.0 ms` in Task 3b) is a **control-plane RTT (not the inference path)**. Live chat completions return header `x-groq-region: bom` (Mumbai, edge `cf-ray: ...-MAA`) and stream server-side timings in both `usage` and `x_groq.usage` (`queue_time`, `prompt_time`, `completion_time`, `total_time` in seconds). Gemini responses return `server-timing: gfet4t7; dur=...` HTTP headers (`486–989 ms`) and no `queue_time`/`prompt_time` fields in stream `usage`, so no pre-first-token server/network split is derived for Gemini.

| Host / Model | Region / Edge | Control-plane `/models` RTT (`n=10`, not inference) | `FirstToken(any)` med / p90 (`n=10` H2) | `TTFT(content)` med / p90 (`n=10` H2) | Server `queue` / `prompt` med | Server pre-token (`queue+prompt`) med | Server pre-content est (`+reasoning`) med | Network ≈ `FirstToken − (queue+prompt)` med / p90 | Network ≈ `TTFT − preContentEst` med / p90 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Groq `openai/gpt-oss-20b` (`reasoning=low`) | `bom` / `-MAA` | `299.8 / 309.3 ms` | `427.5 / 472.3 ms` | `453.2 / 499.9 ms` | `326.8 / 12.8 ms` | `339.1 ms` | `360.5 ms` | `87.8 / 91.5 ms` | `93.1 / 96.8 ms` |
| Groq `openai/gpt-oss-120b` (`reasoning=low`) | `bom` / `-MAA` | `299.8 / 309.3 ms` | `420.9 / 479.2 ms` | `446.9 / 506.8 ms` | `317.9 / 11.2 ms` | `329.4 ms` | `345.1 ms` | `91.6 / 94.2 ms` | `102.9 / 105.2 ms` |
| Groq `qwen/qwen3.8-27b` (`reasoning=none`) | `bom` / `-MAA` | `299.8 / 309.3 ms` | `195.2 / 360.6 ms` | `195.2 / 360.6 ms` | `60.3 / 42.4 ms` | `104.3 ms` | `104.3 ms` | `90.0 / 91.9 ms` | `90.0 / 91.9 ms` |
| Gemini `models/gemini-3.5-flash-lite` (`thinking=minimal`, H1) | `none` | `113.5 / 196.2 ms` | `615.5 / 763.8 ms` | `615.5 / 763.8 ms` | — (unavailable in `usage`) | — | — | — | — |

### Plain & Connection Timing Scenarios (`A`, `B`, `B-h2`; `n = 20` per row)

| Target | Settings | Scenario (`n`) | TTFT med / p90 | FirstSent(abs) med / p90 | FirstSent(rel) med / p90 | New Socket Rate | DNS / TCP / TLS med (new sockets) | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `openai/gpt-oss-20b` | `reasoning=low`, `parsed` | A: Cold H1 (`n=20`) | `575.8 / 662.9 ms` | `591.3 / 681.7 ms` | `19.2 / 22.0 ms` | `100.0% (20/20)` | `1.5 / 48.3 / 51.6 ms` | `22` reasoning tok, `0/20` wrong tools |
| `openai/gpt-oss-20b` | `reasoning=low`, `parsed` | B: Warm H1 (`n=20`) | `435.5 / 494.0 ms` | `454.5 / 513.1 ms` | `18.3 / 20.8 ms` | `0.0% (0/20)` | — (reused) | `22` reasoning tok, `0/20` wrong tools |
| `openai/gpt-oss-20b` | `reasoning=low`, `parsed` | B-h2: Warm H2 (`n=20`) | `464.8 / 492.3 ms` | `481.7 / 516.2 ms` | `21.5 / 26.1 ms` | `0.0% (0/20)` | — (reused) | `22` reasoning tok, `0/20` wrong tools |
| `openai/gpt-oss-120b` | `reasoning=low`, `parsed` | A: Cold H1 (`n=20`) | `584.2 / 620.4 ms` | `629.4 / 657.5 ms` | `45.9 / 50.0 ms` | `100.0% (20/20)` | `1.6 / 48.3 / 53.3 ms` | `8` reasoning tok, `0/20` wrong tools |
| `openai/gpt-oss-120b` | `reasoning=low`, `parsed` | B: Warm H1 (`n=20`) | `486.3 / 509.1 ms` | `525.7 / 548.0 ms` | `43.7 / 49.6 ms` | `0.0% (0/20)` | — (reused) | `8` reasoning tok, `0/20` wrong tools |
| `openai/gpt-oss-120b` | `reasoning=low`, `parsed` | B-h2: Warm H2 (`n=20`) | `450.6 / 495.1 ms` | `488.8 / 545.2 ms` | `48.2 / 50.5 ms` | `0.0% (0/20)` | — (reused) | `8` reasoning tok, `0/20` wrong tools |
| `qwen/qwen3.8-27b` | `reasoning=none` | A: Cold H1 (`n=20`) | `278.8 / 313.5 ms` | `366.0 / 470.1 ms` | `66.8 / 152.7 ms` | `100.0% (20/20)` | `5.3 / 48.4 / 52.2 ms` | `0` reasoning tok, `0/20` wrong tools |
| `qwen/qwen3.8-27b` | `reasoning=none` | B: Warm H1 (`n=20`) | `169.9 / 210.5 ms` | `244.4 / 334.3 ms` | `57.6 / 113.0 ms` | `0.0% (0/20)` | — (reused) | `0` reasoning tok, `0/20` wrong tools |
| `qwen/qwen3.8-27b` | `reasoning=none` | B-h2: Warm H2 (`n=20`) | `176.4 / 296.6 ms` | `263.9 / 368.2 ms` | `76.8 / 103.8 ms` | `0.0% (0/20)` | — (reused) | `0` reasoning tok, `0/20` wrong tools |
| `models/gemini-3.5-flash-lite` | `thinking=minimal` | B: Warm H1 (`n=20`) | `836.0 / 886.9 ms` | `836.9 / 888.4 ms` | `0.5 / 1.5 ms` | `0.0% (0/20)` | — (reused) | `0` reasoning tok, `0/20` wrong tools |

### Scenario C: Full Tool Execution Loop by Utterance (`n = 20` per row, warm H1)

| Target | Utterance (`n`) | Expected Tool | Correctness | Follow-up OK | Pre-Tool Filler | `t_toolcall` med / p90 | `t_exec` med / p90 | `followup_ttft` med / p90 | `e2e` med / p90 | New Sockets (req1 / req2) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `openai/gpt-oss-20b` | `"What time is it?"` (`n=20`) | `get_current_time` | `100.0% (20/20)` | `100.0% (20/20)` | `0.0% (0/20)` | `484.0 / 491.8 ms` | `0.4 / 0.5 ms` | `451.0 / 473.6 ms` | `840.1 / 965.4 ms` | `0/20` / `0/20` |
| `openai/gpt-oss-20b` | `"order one zero four two"` (`n=20`) | `get_order_status` (`"1042"`) | `100.0% (20/20)` | `100.0% (20/20)` | `0.0% (0/20)` | `468.7 / 501.9 ms` | `0.0 / 0.0 ms` | `454.3 / 575.3 ms` | `826.4 / 1075.8 ms` | `0/20` / `0/20` |
| `openai/gpt-oss-120b` | `"What time is it?"` (`n=20`) | `get_current_time` | `100.0% (20/20)` | `100.0% (20/20)` | `0.0% (0/20)` | `476.0 / 536.7 ms` | `0.3 / 0.5 ms` | `412.1 / 466.5 ms` | `862.2 / 992.0 ms` | `0/20` / `0/20` |
| `openai/gpt-oss-120b` | `"order one zero four two"` (`n=20`) | `get_order_status` (`"1042"`) | `100.0% (20/20)` | `100.0% (20/20)` | `0.0% (0/20)` | `523.2 / 564.9 ms` | `0.0 / 0.0 ms` | `405.5 / 465.4 ms` | `913.1 / 1003.7 ms` | `0/20` / `0/20` |
| `qwen/qwen3.8-27b` | `"What time is it?"` (`n=20`) | `get_current_time` | `0.0% (0/20)` | `0.0% (0/20)` | `0.0% (0/20)` | `n/a` | `n/a` | `n/a` | `n/a` | `0/20` / `0/0` |
| `qwen/qwen3.8-27b` | `"order one zero four two"` (`n=20`) | `get_order_status` (`"1042"`) | `0.0% (0/20)` | `0.0% (0/20)` | `0.0% (0/20)` | `n/a` | `n/a` | `n/a` | `n/a` | `0/20` / `0/0` |

### `qwen/qwen3.8-27b` Tool-Call Diagnosis (`n = 10` per variant, warm H2)

Groq docs classify `qwen/qwen3.8-27b` as a **Preview** model with Local/Remote and Parallel Tool Use support; `reasoning_effort` accepts `none` (default), `default` (returns 0 reasoning tokens on Groq), `low`, `medium`, `high` (`minimal` returns HTTP 400 `"invalid Qwen3.8 reasoning_effort"`), and `reasoning_format: "raw"` is rejected (`400`) when tools are enabled. Inspecting the request body confirmed `tools` was sent (`tool_choice` defaulted to `"auto"` in 3b and was explicitly set to `"auto"` / `"required"` in 3c). When refusing to call tools in variant (i), `qwen` did **not** invent a time or order status—it asked for a timezone/location on `C-time` and narrated `"I'm checking the status of order 1042 for you right now."` (`finish_reason: "stop"`) on `C-order`.

| Variant | Scenario (`n`) | Correctness | Pre-Tool Filler | `req1` FirstToken / TTFT med | `t_toolcall` med / p90 | `followup_ttft` med / p90 | `e2e` med / p90 | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| (i) `reasoning=none`, `tool_choice=auto` | `C-time` (`n=10`) | `0.0% (0/10)` | `0.0% (0/10)` | `192.0 / 192.0 ms` | `n/a` | `n/a` | `n/a` | Plain text asking for timezone (`no_tool_call`) |
| (i) `reasoning=none`, `tool_choice=auto` | `C-order` (`n=10`) | `0.0% (0/10)` | `0.0% (0/10)` | `185.4 / 185.4 ms` | `n/a` | `n/a` | `n/a` | Plain text narrating check (`no_tool_call`) |
| (ii) `reasoning=none`, `tool_choice=required` | `C-time` (`n=10`) | `100.0% (10/10)` | `0.0% (0/10)` | `250.7 ms` / `n/a` | `252.2 / 273.6 ms` | `185.6 / 225.2 ms` | `446.0 / 538.0 ms` | `req2` used `tool_choice="auto"` |
| (ii) `reasoning=none`, `tool_choice=required` | `C-order` (`n=10`) | `100.0% (10/10)` | `0.0% (0/10)` | `339.3 ms` / `n/a` | `343.5 / 398.5 ms` | `195.4 / 200.4 ms` | `536.7 / 596.1 ms` | `req2` used `tool_choice="auto"` |
| (iii) `reasoning=low` (lowest active), `tool_choice=auto` | `C-time` (`n=10`) | `0.0% (0/10)` | `0.0% (0/10)` | `197.6 / 197.6 ms` | `n/a` | `n/a` | `n/a` | Still plain text asking for timezone (`0` reasoning tok) |
| (iii) `reasoning=low` (lowest active), `tool_choice=auto` | `C-order` (`n=10`) | `100.0% (10/10)` | `100.0% (10/10)` | `200.8 / 200.8 ms` | `381.3 / 437.5 ms` | `194.6 / 212.9 ms` | `582.4 / 650.2 ms` | Emitted `"Let me check that for you right away.\n\n"` before tool call |

### Scenario D: Post-Abort Cancellation (`n = 20` per row, H1 vs Warm H1 and H2 vs Warm H2)

| Target | Scenario (`n`) | Baseline Used (`n=20`) | Post-Abort TTFT med / p90 | Delta vs Warm med | Reconnect Rate | Follow-up DNS / TCP / TLS med | Max Deltas After Abort |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `openai/gpt-oss-20b` | D-h1: Cancel H1 (`n=20`) | B: Warm H1 (`435.5 ms`) | `570.2 / 610.2 ms` | `+134.8 ms` | `100.0% (20/20)` | `1.3 / 42.0 / 44.7 ms` | `0` |
| `openai/gpt-oss-20b` | D-h2: Cancel H2 (`n=20`) | B-h2: Warm H2 (`464.8 ms`) | `438.8 / 491.4 ms` | `-26.0 ms` | `0.0% (0/20)` | — (reused) | `0` |
| `openai/gpt-oss-120b` | D-h1: Cancel H1 (`n=20`) | B: Warm H1 (`486.3 ms`) | `575.8 / 609.6 ms` | `+89.5 ms` | `100.0% (20/20)` | `1.5 / 41.9 / 44.5 ms` | `0` |
| `openai/gpt-oss-120b` | D-h2: Cancel H2 (`n=20`) | B-h2: Warm H2 (`450.6 ms`) | `443.7 / 495.3 ms` | `-6.9 ms` | `0.0% (0/20)` | — (reused) | `0` |
| `qwen/qwen3.8-27b` | D-h1: Cancel H1 (`n=20`) | B: Warm H1 (`169.9 ms`) | `284.9 / 343.8 ms` | `+114.9 ms` | `100.0% (20/20)` | `1.5 / 45.5 / 48.9 ms` | `0` |
| `qwen/qwen3.8-27b` | D-h2: Cancel H2 (`n=20`) | B-h2: Warm H2 (`176.4 ms`) | `178.6 / 265.1 ms` | `+2.2 ms` | `0.0% (0/20)` | — (reused) | `0` |

### `voice-v2` Prompt Matrix & `queue_time` (`openai/gpt-oss-120b`, warm H2)

> Pending `qwen/qwen3.8-27b` 200k TPD recovery (`voice-v2` now defaults to `tools-v3`); `LLM choice` below will be finalized after the `qwen` `voice-v2` run.
>
> **Run configuration:** `promptVersion="voice-v2"`, `tool_choice="auto"`, `reasoning_effort="low"`, `reasoning_format="parsed"`, warm H2. The earlier `tools-v2` matrix (`out/task3d-gpt_oss_120b_low-results.json`, `N=10`) hit a Groq server-side `tool_use_failed` SSE 400 error on `C-time` (`0/10`, caused by `gpt-oss-120b` emitting `{"timezone": null}` against `type: "string"` when the prompt/schema described `timezone` as optional). That earlier `0/10` row is **invalid**; `C-time` below was re-verified with parameterless `tools-v3` (`get_current_time` takes `{}` and uses session timezone `Asia/Kolkata`, `N=5` per utterance in `out/verify-tools-v3.json`). Groq control-plane baseline (`n=10`, `-MAA`, `h1`): edge RTT `43.1 / 52.2 ms`, `/models` RTT `303.7 / 322.3 ms`.
>
> **Gemini `tools-v3` schema check (`models/gemini-3.5-flash-lite`, 1 request):** HTTP `200`, `finish_reason="stop"`, `t_toolcall=758.6 ms`, emitted `get_current_time({})` (`validation=PASS`).
>
> **`service_tier` free-tier probes (`openai/gpt-oss-120b`):** `"on_demand"` ALLOWED (`HTTP 200 OK`); `"auto"`, `"flex"`, and `"performance"` all REJECTED (`HTTP 400`, `"service_tier ... is not available for this org"`).

| Prompt (`n`) | Schema | Expect Tool | Correct | Wrong / Unwanted Tool | Claimed Check (No Tool) | Pre-Tool Filler | `req1_first_token` med / p90 | `req1_ttft(content)` or `t_toolcall` med | `followup_ttft` med | `e2e` med / p90 | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ~~`C-time` (invalid): `"Thanks, what time is it right now?"` (`n=10`)~~ | ~~`tools-v2`~~ | `get_current_time` | ~~`0.0% (0/10)`~~ | `0.0% (0/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `454.7 / 475.7 ms` | `n/a` | `n/a` | `n/a` | **INVALID:** Groq SSE `400` `tool_use_failed` on `timezone: null` (terminated without `usage`) |
| `C-time` u1: `"What time is it?"` (`n=5`) | `tools-v3` | `get_current_time` | `100.0% (5/5)` | `0.0% (0/5)` | `0.0% (0/5)` | `0.0% (0/5)` | `462.3 / 468.0 ms` | `t_toolcall 515.7 ms` (`p90 522.6`) | `450.5 ms` (`5/5` OK) | `934.0 / 983.8 ms` | `tools-v3` (`{}` args, tz=`Asia/Kolkata`) |
| `C-time` u2: `"Thanks, what time is it right now?"` (`n=5`) | `tools-v3` | `get_current_time` | `100.0% (5/5)` | `0.0% (0/5)` | `0.0% (0/5)` | `0.0% (0/5)` | `256.8 / 328.7 ms` | `t_toolcall 308.7 ms` (`p90 380.0`) | `368.4 ms` (`5/5` OK) | `672.6 / 894.9 ms` | `tools-v3` (`{}` args, tz=`Asia/Kolkata`) |
| `C-order`: `"Can you check the status of my order number one zero four two?"` (`n=10`) | `tools-v2` | `get_order_status` | `100.0% (10/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `460.0 / 473.4 ms` | `t_toolcall 538.5 ms` | `464.8 ms` (`10/10` OK) | `944.0 / 1077.4 ms` | `0/10` pre-tool filler |
| `Plain`: `"Explain in two short sentences why the sky looks blue during the day."` (`n=10`) | `tools-v2` | `none` | `100.0% (10/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `407.1 / 459.6 ms` | `TTFT 433.8 ms` (`p90 486.6`) | `n/a` | `n/a` | Clean 2-sentence reply |
| `Near-miss 1`: `"What's a good time of day to call customer support?"` (`n=10`) | `tools-v2` | `none` | `100.0% (10/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `338.3 / 721.0 ms` | `TTFT 369.8 ms` (`p90 755.8`) | `n/a` | `n/a` | Did not misfire `get_current_time` |
| `Near-miss 2`: `"How long does shipping usually take?"` (`n=10`) | `tools-v2` | `none` | `100.0% (10/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `0.0% (0/10)` | `416.6 / 461.0 ms` | `TTFT 458.1 ms` (`p90 502.7`) | `n/a` | `n/a` | Did not misfire `get_order_status` |

> **Phase 1 error handling:** A provider-side `tool_use_failed` error (SSE `event: error` with HTTP `400`) aborts the entire LLM request mid-stream before a tool call or spoken text is delivered. Treat it as an LLM error in Phase 1: retry once, then play the pre-rendered fallback line if the retry also fails.

#### `openai/gpt-oss-120b` `queue_time` Distribution (`service_tier="on_demand"`)

| Slice | Count | `min` | `median` | `p90` | `max` |
| --- | --- | --- | --- | --- | --- |
| Matrix `Plain` (`n=10`) | `10` | `157.2 ms` | `317.5 ms` | `369.5 ms` | `370.2 ms` |
| Matrix All `req1` (`C-order` + `Plain` + `Near-miss 1/2`; `C-time` omitted `usage`) | `40` | `156.5 ms` | `318.0 ms` | `371.4 ms` | `613.5 ms` |
| Matrix All requests (`req1` + `req2`) | `50` | `156.5 ms` | `318.1 ms` | `370.8 ms` | `613.5 ms` |

## Key Findings for the Voice Pipeline

1. **Inference runs in `bom` (~88–92 ms network RTT); `gpt-oss` TTFT is queue-bound on free tier:** Groq `/models` (`299.8–310.9 ms`) hits a control-plane origin, whereas chat completions run in `x-groq-region: bom` with `~87.8–91.6 ms` network RTT (`FirstToken − (queue_time + prompt_time)`). On the free tier, `openai/gpt-oss-20b` (`326.8 ms`) and `openai/gpt-oss-120b` (`317.9 ms`) spend most of their `~447–453 ms` H2 TTFT in server `queue_time` (`qwen/qwen3.8-27b` had `60.3 ms` queue time and `195.2 ms` H2 TTFT).
2. **HTTP/2 (`allowH2: true`) eliminates barge-in reconnect penalties:** Aborting an active HTTP/1.1 SSE stream forced a full TCP+TLS reconnect on `100%` (`60/60`) of follow-up turns (`~88–96 ms` DNS+TCP+TLS handshake; `+89.5` to `+134.8 ms` median TTFT penalty vs Warm H1). HTTP/2 cancelled via `RST_STREAM` with `0%` (`0/60`) reconnects, `0` post-abort deltas, and `-26.0` to `+2.2 ms` median delta vs Warm H2. Note that `connections: 1` in this spike is a **benchmark setting only** (to prevent `undici.Agent` from opening an extra socket during `0 ms` back-to-back stream teardown); **production uses an HTTP/2 agent for multiplexing** (`allowH2: true` without `connections: 1`).
3. **`gpt-oss-120b` primary, `gpt-oss-20b` same-provider fallback:** With `N = 20` interleaved runs, latency between `120b` and `20b` is effectively tied (Warm H2 TTFT `450.6` vs `464.8 ms`; Warm H1 `486.3` vs `435.5 ms`), and both achieved `100%` (`20/20` on both `time` and `order`) tool accuracy with `0/40` pre-tool filler. `openai/gpt-oss-120b` is chosen as primary (larger model at tied latency), with `openai/gpt-oss-20b` as same-provider fallback.
4. **Tool turns add a second round trip (`~826–913 ms` E2E median on `gpt-oss`):** Across both `gpt-oss` models, request 1 tool-call assembly (`~469–523 ms`) + local execution (`<1 ms`) + request 2 follow-up TTFT (`~406–454 ms`) puts first real spoken content at `826.4–913.1 ms` median (`p90 965–1076 ms`) with `0%` pre-tool filler text.
5. **`qwen/qwen3.8-27b` is unsuitable for tool-enabled voice turns:** It is a **Preview** model that failed `0/10` (`C-time`) and `0/10` (`C-order`) under `"auto"`/`"none"` (and `0/40` in Task 3b). Switching to `reasoning_effort="low"` (the lowest active non-`none` setting) still failed `0/10` on `C-time` and emitted `100%` (`10/10`) pre-tool filler (`"Let me check that for you right away.\n\n"`) on `C-order`. `tool_choice="required"` forced `100%` (`10/10`) tool calls (`446.0 / 536.7 ms` e2e), but cannot be enabled globally when conversational turns should not call tools.
6. **Gemini failover:** `models/gemini-3.5-flash-lite` (`thinking=minimal`, `0` reasoning tokens) streamed cleanly at `836.0 ms` median TTFT (`n=20`, Task 3b) / `615.5 ms` (`n=10`, Task 3c) with `0.5–0.6 ms` first-sentence delta, confirming its role as a reliable pre-first-token failover.

## Claimed-check defect (2026-12-17)

In practice call `9e56d523`, the agent said that it needed to check an order, or that it had checked it, but it did not call `get_order_status`. Probes T2, T8, T9, T10 and T11 replay that call history with `task3e`. Probes P1, P2 and P3 are the earlier base probes. Each row has `n = 10` samples of `qwen/qwen3.8-27b`. The numbers come from the `out/task3e-*.jsonl` files and from the local task log of the agents. These files are not in the repo. `tool_use_failed` is a Groq HTTP `400` stream error. "Correct" uses the class rule of the probe.

| Run | Cell (prompt, history) | Probe | Correct | Classes and tool calls | `tool_use_failed` | Source file |
| --- | --- | --- | --- | --- | --- | --- |
| T4 H1 (2026-12-03) | `v3_H1` (`voice-v3`, H1) | P1 | 0/10 | InventedTime 10, tool calls 0 | 0 | `task3e-2026-12-03T09-21-28-821Z.jsonl` |
| T4 H1 (2026-12-03) | `v3_H1` (`voice-v3`, H1) | P2 | 7/10 | `get_order_status(1042)` 7 | 3 | `task3e-2026-12-03T09-21-28-821Z.jsonl` |
| T4 H1 (2026-12-03) | `v3_H1` (`voice-v3`, H1) | P3 | 10/10 | tool calls 0 | 0 | `task3e-2026-12-03T09-21-28-821Z.jsonl` |
| T4 H2 (2026-12-03) | `v3_H2` (`voice-v3`, H2) | P1 | 5/10 | `get_current_time` 5 | 5 | `task3e-2026-12-03T09-25-59-499Z.jsonl` |
| T4 H2 (2026-12-03) | `v3_H2` (`voice-v3`, H2) | P2 | 5/10 | `get_order_status(1042)` 5 | 5 | `task3e-2026-12-03T09-25-59-499Z.jsonl` |
| T4 H2 (2026-12-03) | `v3_H2` (`voice-v3`, H2) | P3 | 9/10 | tool calls 0, empty reply 1 | 0 | `task3e-2026-12-03T09-25-59-499Z.jsonl` |
| Run 1, v3.1 | `v3tf_H1` (`voice-v3.1`) | T2 | 8/10 | TOOL_CALL(1042) 8 | 2 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, v3.1 | `v3tf_H1` (`voice-v3.1`) | T8 | 0/10 | CLAIMED_CHECK 8, OTHER 2 | 0 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, v3.1 | `v3tf_H1` (`voice-v3.1`) | T9 | 0/10 | CLAIMED_CHECK 10 | 0 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, v3.1 | `v3tf_H1` (`voice-v3.1`) | T10 | 0/10 | CLAIMED_CHECK 10 | 0 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, candidate C | `v3_2tf_H1` (`voice-v3.2`) | T2 | 7/10 | TOOL_CALL(1042) 7, OTHER 1 | 2 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, candidate C | `v3_2tf_H1` (`voice-v3.2`) | T8 | 0/10 | CLAIMED_CHECK 10 | 0 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, candidate C | `v3_2tf_H1` (`voice-v3.2`) | T9 | 1/10 | TOOL_CALL(1042) 1, CLAIMED_CHECK 6, OTHER 1 | 2 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| Run 1, candidate C | `v3_2tf_H1` (`voice-v3.2`) | T10 | 0/10 | CLAIMED_CHECK 9, OTHER 1 | 0 | `task3e-2026-12-17T16-43-09-971Z.jsonl` |
| R2, candidate B | `v3tfB_H1` (`voice-v3.1`, G21 with 1 or more known IDs) | T8 | 5/10 | TOOL_CALL(1042) 5, empty pre-tool text | 5 | `task3e-2026-12-17T17-02-53-493Z.jsonl` |
| R3, T8b | `v3tf_H1` (`voice-v3.1`) | T8b ("When will it arrive?") | 0/10 | OTHER 10 ("It already arrived yesterday afternoon."), tool calls 0, `tool_choice` auto | 0 | `task3e-2026-12-17T17-04-28-370Z.jsonl` |
| Run A, candidate D | `v3_3tf_H1` (`voice-v3.3`) | T2 | 10/10 | ANSWERED 10, bad acks 0 | 0 | `task3e-2026-12-17T18-03-54-754Z.jsonl` |
| Run A, candidate D | `v3_3tf_H1` (`voice-v3.3`) | T8 | 10/10 | ANSWERED 10 | 0 | `task3e-2026-12-17T18-03-54-754Z.jsonl` |
| Run A, candidate D | `v3_3tf_H1` (`voice-v3.3`) | T9 | 1/10 | CLAIMED_CHECK 8, OTHER 1, ANSWERED 1 | 0 | `task3e-2026-12-17T18-03-54-754Z.jsonl` |
| Run A, candidate D | `v3_3tf_H1` (`voice-v3.3`) | T10 | 0/10 | CLAIMED_CHECK 10 | 0 | `task3e-2026-12-17T18-03-54-754Z.jsonl` |
| T6, candidate D | `v3_3tf_H1` (`voice-v3.3`) | T11 | 2/10 | TOOL_CALL(1042) 2, ANSWERED 3, CLAIMED_CHECK 1, OTHER 4 | 0 | `task3e-2026-12-17T18-25-35-179Z.jsonl` |
| T9, candidate E | `v3_3tf_E` (`voice-v3.3`, tool messages in the history) | T8 | 10/10 | ANSWERED 10 | 0 | `task3e-2026-12-17T18-31-12-119Z.jsonl` |
| T9, candidate E | `v3_3tf_E` (`voice-v3.3`, tool messages in the history) | T11 | 6/10 | TOOL_CALL(1042) 6; all 4 `tool_use_failed` texts try `get_order_status` with 1042 (10/10 tries) | 4 | `task3e-2026-12-17T18-31-12-119Z.jsonl` |

- `isBadPreToolAck` (`pretool-ack.ts`) marks 8 of 53 pre-tool texts in 6 task3e jsonl files. All 8 are bad. It marks no good text.
- The app uses prompt `voice-v3.3` (G23), the `isBadPreToolAck` ack filter (G24) and the candidate E history (G25). Run B (base probes with the full E config, cell `v3_3tf-H2E`) is not done.
- Groq RPD headers at 2026-12-17 23:32 IST fit a refill of 1 request every 14.4 min (4 samples). Not confirmed.

## Quota report (task E1, 2026-12-21)

The `quota` script sends 1 small chat request for each model and prints the rate-limit headers of the response. With `--dry-run` it sends no request.

```powershell
pnpm --dir spikes/groq-llm quota --quota-models=qwen/qwen3.8-27b,openai/gpt-oss-120b --groq-key=1
```

Result for key alias `1` (n = 1 request for each model). Time of the run: `2026-12-21T18:35:02.691Z`.

| Model | HTTP | RPD limit | RPD remaining | RPD reset | TPM limit | TPM remaining | TPM reset | Note |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `qwen/qwen3.8-27b` | `200` | `100` | `99` | `14m24s` | `8000` | `7976` | `180ms` |  |
| `openai/gpt-oss-120b` | `200` | `100` | `99` | `14m24s` | `8000` | `7917` | `622ms` |  |
| `openai/gpt-oss-20b` | `200` | `100` | `99` | `14m24s` | `8000` | `7917` | `622ms` |  |
| `openai/gpt-oss-safeguard-20b` | `200` | `100` | `99` | `14m24s` | `2000` | `1917` | `2.49s` |  |

- `RPD` is the number of requests per day. `TPM` is the number of tokens per minute.
- Each model has its own request limit. After 1 request to each model, each model showed `99` of `100`.
- On 2026-11-28 the same header showed a limit of `1000` for the 3 Groq models (see "Live Benchmark Results" above). The limit is now `100`.
- The reset value `14m24s` is `864 s`, which is 1 day divided by 100. This agrees with a refill of 1 request each `864 s`.
- `--list-models` showed 11 active Groq models on 2026-12-21. Only 3 are general chat models: `qwen/qwen3.8-27b`, `openai/gpt-oss-120b` and `openai/gpt-oss-20b`.
- Gemini returns no rate-limit headers. Its limits are not measured.

### Organization test of the 3 keys (2026-12-21)

The test sent 1 request with each key alias, one immediately after the other (n = 1 request for each key). If two keys are in the same organization, the second key shows a smaller remaining count.

| Key alias | Time of the run | Model | HTTP | RPD limit | RPD remaining | RPD reset | TPM limit | TPM remaining | TPM reset | Note |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `1` | `2026-12-21T18:44:00.335Z` | `qwen/qwen3.8-27b` | `200` | `100` | `98` | `28m48s` | `8000` | `7976` | `180ms` |  |
| `2` | `2026-12-21T18:44:02.526Z` | `qwen/qwen3.8-27b` | `200` | `100` | `99` | `14m24s` | `8000` | `7976` | `180ms` |  |
| `3` | `2026-12-21T18:44:04.392Z` | `qwen/qwen3.8-27b` | `200` | `100` | `98` | `28m48s` | `8000` | `7976` | `180ms` |  |

- Key alias `1` showed `98`: this request and the request of the quota report above. Key alias `2` then showed `99`. Thus key alias `2` does not use the limit of key alias `1`.
- Key alias `3` then showed `98`, with a reset value of 2 requests (`28m48s`). The usage ledger of the spike has no other request with key alias `2` or `3` after 2026-12-17. This is a strong sign that key aliases `2` and `3` use the same limit.
- Result: key alias `1` does not share its limit with key aliases `2` and `3`. Key aliases `2` and `3` are probably together in a second organization. One more request with key alias `2` can confirm this (expected remaining count: `97`).
