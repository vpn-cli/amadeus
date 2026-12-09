# Voice Agent Latency Report

## Method & Fixture

- **Harness:** Headless Chromium via `apps/web/e2e/bench.e2e.ts` with `--use-file-for-fake-audio-capture=<wav>%noloop` against the real-adapter server (`VOICE_ADAPTERS=real`, Silero VAD v6.3, Deepgram Nova-3 STT, Groq LLM failover chain starting at `qwen/qwen3.8-27b`, Deepgram Aura-2 TTS `aura-2-phoebe-en`).
- **Synthesized user turns:** All 20 user turns are scripted support conversation lines synthesized with Deepgram Aura-2 (`aura-2-apollo-en`), trimmed and stored as 16 kHz mono PCM16LE clips under `fixtures/audio/bench-20turns/`.
- **Turn mix & gaps:** 16 plain turns (12 s trailing silence) and 4 `get_order_status` tool turns (15 s trailing silence, order IDs `1042`, `1089`, `451289`, and `1042`), preceded by 2 s lead silence. Tool vs plain classification uses actual `tool_calls` from `GET /sessions/:id`.
- **Metric definitions (`DESIGN.md` §5.1–5.2):**
  - `total_ms` (server): `t1_server - t0_server` to the first real-reply `agent_audio` frame (`audio_start { kind: "reply" }`), excluding the `"One moment"` ack clip.
  - `total_client_ms` (client): `t1_client - t0_client` including `AudioContext.outputLatency` (or `baseLatency`), measured on the client clock via `t0_seq`.
  - `ack_audio_ms`: reported as a separate column on tool turns (`t_ack_clip_sent - t0_server`).
  - `tool_ms`: named per `DESIGN.md` §5.2 as tool execution plus follow-up LLM first token (`t_followup_llm_ready - t_tool_call_complete`, with local `t_exec` also in `tool_calls[].duration_ms`).
  - `groq_queue_time_ms`: extracted from server `llm_request_summary` logs (`groq_timings.queue_time`).

## Pooled Results (n=60 turns across 3 runs)

- **Run status:** 3 PASS, 0 FAILED
- **Headline spec (`median <= 1500 ms`):** server=1227.4 ms (PASS), client=1301.8 ms (PASS)

- **LLM providers:** `groq:qwen/qwen3.8-27b`: 56, `groq:openai/gpt-oss-120b`: 4
- **Client latency sources:** `outputLatency`: 60
- **Errors & failovers:** total=4, recoverable=4, fatal=0, failovers=4, retries=0 (`llm:llm_tool_use_failed`: 3, `llm:llm_timeout`: 1)

### Pooled Stage Summary (n=60)

| Stage | All turns (med / p90) | Plain turns (med / p90) | Tool turns (med / p90) |
| --- | --- | --- | --- |
| `total_ms` (server end-to-end) | 1227.4 ms / 2019.1 ms (n=60) | 1193.7 ms / 1443.0 ms (n=48) | 1689.6 ms / 2087.3 ms (n=12) |
| `total_client_ms` (client end-to-end) | 1301.8 ms / 2046.6 ms (n=60) | 1273.1 ms / 1513.7 ms (n=48) | 1795.7 ms / 2255.4 ms (n=12) |
| `ack_audio_ms` (tool ack clip) | 1083.3 ms / 1591.2 ms (n=12) | — | 1083.3 ms / 1591.2 ms (n=12) |
| `vad_end_ms` | 589.8 ms / 591.2 ms (n=60) | 580.9 ms / 591.2 ms (n=48) | 589.9 ms / 590.9 ms (n=12) |
| `stt_final_ms` | 106.7 ms / 146.6 ms (n=60) | 107.6 ms / 148.3 ms (n=48) | 97.6 ms / 134.8 ms (n=12) |
| `llm_first_token_ms` | 394.1 ms / 736.6 ms (n=60) | 392.2 ms / 651.2 ms (n=48) | 403.4 ms / 910.4 ms (n=12) |
| `first_sentence_ms` | 0.0 ms / 0.1 ms (n=60) | 0.0 ms / 0.1 ms (n=48) | 0.1 ms / 0.5 ms (n=12) |
| `tool_ms` (tool exec + follow-up LLM TTFT) | 306.6 ms / 763.8 ms (n=12) | — | 306.6 ms / 763.8 ms (n=12) |
| `tts_first_audio_ms` | 102.0 ms / 107.2 ms (n=60) | 101.9 ms / 106.3 ms (n=48) | 104.1 ms / 108.8 ms (n=12) |
| `groq_queue_time_ms` (from `llm_request_summary`) | 68.5 ms / 301.6 ms (n=60) | 57.8 ms / 284.1 ms (n=48) | 109.2 ms / 349.6 ms (n=12) |

### Per-Run Summary

| Run | Status | Turns | Server `total_ms` (med / p90) | Client `total_client_ms` (med / p90) | Plain `total_ms` med | Tool `total_ms` med | Tool `ack_audio_ms` med | Failovers | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `2026-12-07T14-45-51-384Z` | PASS | 20 | 1277.3 ms / 2055.0 ms (n=20) | 1324.2 ms / 2096.5 ms (n=20) | 1243.3 ms | 2070.0 ms | 1339.3 ms | 2 | 2 |
| `2026-12-09T09-36-41-082Z` | PASS | 20 | 1206.8 ms / 2081.0 ms (n=20) | 1240.7 ms / 2175.2 ms (n=20) | 1108.6 ms | 1875.5 ms | 1036.9 ms | 1 | 1 |
| `2026-12-09T09-46-22-658Z` | PASS | 20 | 1099.2 ms / 1462.8 ms (n=20) | 1286.0 ms / 1648.5 ms (n=20) | 1085.6 ms | 1450.2 ms | 1037.3 ms | 1 | 1 |

# Latency Bench Run: 2026-12-07T14-45-51-384Z

- **Status:** PASS
- **Session ID:** `f03d4f1b-ba2f-4ed5-9a94-b415330e59ee`
- **Timestamp:** 2026-12-07T14:45:51.384Z
- **Turns:** 20 total, 20 ok, 0 barge-in(s)
- **Headline spec (`median <= 1500 ms`):** server=1277.3 ms (PASS), client=1324.2 ms (PASS)

- **LLM providers:** `groq:qwen/qwen3.8-27b`: 18, `groq:openai/gpt-oss-120b`: 2
- **Client latency sources:** `outputLatency`: 20
- **Errors & failovers:** total=2, recoverable=2, fatal=0, failovers=2, retries=0 (`llm:llm_tool_use_failed`: 2)

### Stage Summary (n=20)

| Stage | All turns (med / p90) | Plain turns (med / p90) | Tool turns (med / p90) |
| --- | --- | --- | --- |
| `total_ms` (server end-to-end) | 1277.3 ms / 2055.0 ms (n=20) | 1243.3 ms / 1374.9 ms (n=16) | 2070.0 ms / 2354.1 ms (n=4) |
| `total_client_ms` (client end-to-end) | 1324.2 ms / 2096.5 ms (n=20) | 1294.9 ms / 1438.2 ms (n=16) | 2111.7 ms / 2396.3 ms (n=4) |
| `ack_audio_ms` (tool ack clip) | 1339.3 ms / 1923.3 ms (n=4) | — | 1339.3 ms / 1923.3 ms (n=4) |
| `vad_end_ms` | 572.6 ms / 590.6 ms (n=20) | 571.7 ms / 590.7 ms (n=16) | 589.8 ms / 590.2 ms (n=4) |
| `stt_final_ms` | 110.4 ms / 156.9 ms (n=20) | 113.5 ms / 158.4 ms (n=16) | 99.6 ms / 126.6 ms (n=4) |
| `llm_first_token_ms` | 447.0 ms / 689.1 ms (n=20) | 443.1 ms / 578.3 ms (n=16) | 634.8 ms / 1241.6 ms (n=4) |
| `first_sentence_ms` | 0.0 ms / 0.1 ms (n=20) | 0.0 ms / 0.1 ms (n=16) | 0.1 ms / 0.3 ms (n=4) |
| `tool_ms` (tool exec + follow-up LLM TTFT) | 368.0 ms / 682.4 ms (n=4) | — | 368.0 ms / 682.4 ms (n=4) |
| `tts_first_audio_ms` | 103.6 ms / 107.6 ms (n=20) | 103.6 ms / 107.4 ms (n=16) | 104.7 ms / 107.8 ms (n=4) |
| `groq_queue_time_ms` (from `llm_request_summary`) | 60.4 ms / 167.4 ms (n=20) | 58.5 ms / 129.4 ms (n=16) | 148.8 ms / 306.0 ms (n=4) |

### Per-Turn Breakdown

| # | Turn ID | Class (exp/act) | Outcome | Server `total_ms` | Client `total_client_ms` | `ack_audio_ms` | `tool_ms` (tool exec + follow-up LLM TTFT) | Order ID (exp/act) | Provider | Flags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | tool/tool | ok | 1473.3 ms | 1515.2 ms | 1104.1 ms | 262.0 ms | 1042/1042 | `groq:qwen/qwen3.8-27b` | ok |
| 2 | 2 | plain/plain | ok | 1476.3 ms | 1519.0 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 3 | 3 | plain/plain | ok | 1181.7 ms | 1223.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 4 | 4 | tool/tool | ok | 2467.8 ms | 2510.1 ms | 2102.6 ms | 260.1 ms | 1089/1089 | `groq:openai/gpt-oss-120b` | ok |
| 5 | 5 | plain/plain | ok | 1141.3 ms | 1184.3 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 6 | 6 | plain/plain | ok | 1225.1 ms | 1266.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 7 | 7 | plain/plain | ok | 1224.0 ms | 1266.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 8 | 8 | tool/tool | ok | 2088.7 ms | 2130.7 ms | 1505.0 ms | 474.0 ms | 451289/451289 | `groq:openai/gpt-oss-120b` | ok |
| 9 | 9 | plain/plain | ok | 1290.2 ms | 1331.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 10 | 10 | plain/plain | ok | 1264.4 ms | 1307.2 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 11 | 11 | plain/plain | ok | 1321.0 ms | 1363.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 12 | 12 | plain/plain | ok | 1235.5 ms | 1278.2 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 13 | 13 | tool/tool | ok | 2051.3 ms | 2092.7 ms | 1173.6 ms | 771.6 ms | 1042/1042 | `groq:qwen/qwen3.8-27b` | ok |
| 14 | 14 | plain/plain | ok | 1295.2 ms | 1353.6 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 15 | 15 | plain/plain | ok | 1208.7 ms | 1275.6 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 16 | 16 | plain/plain | ok | 1251.2 ms | 1316.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 17 | 17 | plain/plain | ok | 1315.2 ms | 1381.4 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 18 | 18 | plain/plain | ok | 1203.5 ms | 1269.6 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 19 | 19 | plain/plain | ok | 1428.8 ms | 1494.9 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 20 | 20 | plain/plain | ok | 1216.6 ms | 1282.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |


# Latency Bench Run: 2026-12-09T09-36-41-082Z

- **Status:** PASS
- **Session ID:** `bb1b203f-e621-49b2-83e7-8d88545336d4`
- **Timestamp:** 2026-12-09T09:36:41.082Z
- **Turns:** 20 total, 20 ok, 0 barge-in(s)
- **Headline spec (`median <= 1500 ms`):** server=1206.8 ms (PASS), client=1240.7 ms (PASS)

- **LLM providers:** `groq:qwen/qwen3.8-27b`: 19, `groq:openai/gpt-oss-120b`: 1
- **Client latency sources:** `outputLatency`: 20
- **Errors & failovers:** total=1, recoverable=1, fatal=0, failovers=1, retries=0 (`llm:llm_timeout`: 1)

### Stage Summary (n=20)

| Stage | All turns (med / p90) | Plain turns (med / p90) | Tool turns (med / p90) |
| --- | --- | --- | --- |
| `total_ms` (server end-to-end) | 1206.8 ms / 2081.0 ms (n=20) | 1108.6 ms / 2076.2 ms (n=16) | 1875.5 ms / 2051.1 ms (n=4) |
| `total_client_ms` (client end-to-end) | 1240.7 ms / 2175.2 ms (n=20) | 1164.6 ms / 2103.1 ms (n=16) | 1909.5 ms / 2199.8 ms (n=4) |
| `ack_audio_ms` (tool ack clip) | 1036.9 ms / 1432.2 ms (n=4) | — | 1036.9 ms / 1432.2 ms (n=4) |
| `vad_end_ms` | 589.9 ms / 591.3 ms (n=20) | 590.1 ms / 591.4 ms (n=16) | 580.4 ms / 590.3 ms (n=4) |
| `stt_final_ms` | 107.5 ms / 137.0 ms (n=20) | 102.2 ms / 135.2 ms (n=16) | 124.3 ms / 134.9 ms (n=4) |
| `llm_first_token_ms` | 312.7 ms / 1267.9 ms (n=20) | 314.1 ms / 1299.0 ms (n=16) | 312.7 ms / 739.4 ms (n=4) |
| `first_sentence_ms` | 0.0 ms / 0.1 ms (n=20) | 0.0 ms / 0.1 ms (n=16) | 0.1 ms / 0.3 ms (n=4) |
| `tool_ms` (tool exec + follow-up LLM TTFT) | 534.8 ms / 816.2 ms (n=4) | — | 534.8 ms / 816.2 ms (n=4) |
| `tts_first_audio_ms` | 91.7 ms / 96.7 ms (n=20) | 91.2 ms / 96.7 ms (n=16) | 92.0 ms / 94.4 ms (n=4) |
| `groq_queue_time_ms` (from `llm_request_summary`) | 92.7 ms / 731.3 ms (n=20) | 132.1 ms / 695.3 ms (n=16) | 72.4 ms / 512.4 ms (n=4) |

### Per-Turn Breakdown

| # | Turn ID | Class (exp/act) | Outcome | Server `total_ms` | Client `total_client_ms` | `ack_audio_ms` | `tool_ms` (tool exec + follow-up LLM TTFT) | Order ID (exp/act) | Provider | Flags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | tool/tool | ok | 2074.8 ms | 2269.3 ms | 1600.8 ms | 375.9 ms | 1042/1042 | `groq:qwen/qwen3.8-27b` | ok |
| 2 | 2 | plain/plain | ok | 984.2 ms | 1178.3 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 3 | 3 | plain/plain | ok | 1092.2 ms | 1135.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 4 | 4 | tool/tool | ok | 1995.9 ms | 2037.8 ms | 1039.0 ms | 868.7 ms | 1089/1089 | `groq:qwen/qwen3.8-27b` | ok |
| 5 | 5 | plain/plain | ok | 2015.5 ms | 2041.5 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 6 | 6 | plain/plain | ok | 1075.8 ms | 1103.8 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 7 | 7 | plain/plain | ok | 958.9 ms | 985.4 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 8 | 8 | tool/tool | ok | 1331.3 ms | 1357.4 ms | 1034.9 ms | 202.8 ms | 451289/451289 | `groq:qwen/qwen3.8-27b` | ok |
| 9 | 9 | plain/plain | ok | 3307.0 ms | 3332.9 ms | — | — | —/— | `groq:openai/gpt-oss-120b` | ok |
| 10 | 10 | plain/plain | ok | 1125.0 ms | 1151.0 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 11 | 11 | plain/plain | ok | 1058.2 ms | 1085.3 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 12 | 12 | plain/plain | ok | 1305.6 ms | 1333.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 13 | 13 | tool/tool | ok | 1755.1 ms | 1781.2 ms | 969.0 ms | 693.7 ms | 1042/1042 | `groq:qwen/qwen3.8-27b` | ok |
| 14 | 14 | plain/plain | ok | 1267.8 ms | 1310.9 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 15 | 15 | plain/plain | ok | 1229.8 ms | 1271.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 16 | 16 | plain/plain | ok | 1183.8 ms | 1209.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 17 | 17 | plain/plain | ok | 2136.9 ms | 2164.7 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 18 | 18 | plain/plain | ok | 1017.5 ms | 1043.4 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 19 | 19 | plain/plain | ok | 1047.0 ms | 1073.4 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 20 | 20 | plain/plain | ok | 1037.6 ms | 1064.5 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |


# Latency Bench Run: 2026-12-09T09-46-22-658Z

- **Status:** PASS
- **Session ID:** `30746826-2aac-449a-b1fc-57b7ef3eeb3f`
- **Timestamp:** 2026-12-09T09:46:22.658Z
- **Turns:** 20 total, 20 ok, 0 barge-in(s)
- **Headline spec (`median <= 1500 ms`):** server=1099.2 ms (PASS), client=1286.0 ms (PASS)

- **LLM providers:** `groq:qwen/qwen3.8-27b`: 19, `groq:openai/gpt-oss-120b`: 1
- **Client latency sources:** `outputLatency`: 20
- **Errors & failovers:** total=1, recoverable=1, fatal=0, failovers=1, retries=0 (`llm:llm_tool_use_failed`: 1)

### Stage Summary (n=20)

| Stage | All turns (med / p90) | Plain turns (med / p90) | Tool turns (med / p90) |
| --- | --- | --- | --- |
| `total_ms` (server end-to-end) | 1099.2 ms / 1462.8 ms (n=20) | 1085.6 ms / 1305.1 ms (n=16) | 1450.2 ms / 1573.7 ms (n=4) |
| `total_client_ms` (client end-to-end) | 1286.0 ms / 1648.5 ms (n=20) | 1272.3 ms / 1491.1 ms (n=16) | 1640.6 ms / 1759.7 ms (n=4) |
| `ack_audio_ms` (tool ack clip) | 1037.3 ms / 1200.1 ms (n=4) | — | 1037.3 ms / 1200.1 ms (n=4) |
| `vad_end_ms` | 590.3 ms / 591.4 ms (n=20) | 581.1 ms / 591.2 ms (n=16) | 590.9 ms / 592.4 ms (n=4) |
| `stt_final_ms` | 103.1 ms / 146.6 ms (n=20) | 106.5 ms / 146.9 ms (n=16) | 90.2 ms / 97.9 ms (n=4) |
| `llm_first_token_ms` | 287.7 ms / 514.6 ms (n=20) | 281.3 ms / 488.5 ms (n=16) | 354.1 ms / 535.5 ms (n=4) |
| `first_sentence_ms` | 0.0 ms / 0.1 ms (n=20) | 0.0 ms / 0.1 ms (n=16) | 0.1 ms / 0.5 ms (n=4) |
| `tool_ms` (tool exec + follow-up LLM TTFT) | 264.6 ms / 319.3 ms (n=4) | — | 264.6 ms / 319.3 ms (n=4) |
| `tts_first_audio_ms` | 102.9 ms / 107.9 ms (n=20) | 102.1 ms / 106.3 ms (n=16) | 106.0 ms / 109.0 ms (n=4) |
| `groq_queue_time_ms` (from `llm_request_summary`) | 63.1 ms / 257.8 ms (n=20) | 54.5 ms / 274.1 ms (n=16) | 114.1 ms / 164.1 ms (n=4) |

### Per-Turn Breakdown

| # | Turn ID | Class (exp/act) | Outcome | Server `total_ms` | Client `total_client_ms` | `ack_audio_ms` | `tool_ms` (tool exec + follow-up LLM TTFT) | Order ID (exp/act) | Provider | Flags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | tool/tool | ok | 1444.3 ms | 1639.4 ms | 1062.5 ms | 274.9 ms | 1042/1042 | `groq:qwen/qwen3.8-27b` | ok |
| 2 | 2 | plain/plain | ok | 1045.3 ms | 1240.0 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 3 | 3 | plain/plain | ok | 992.0 ms | 1186.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 4 | 4 | tool/tool | ok | 1292.4 ms | 1486.5 ms | 973.7 ms | 211.0 ms | 1089/1089 | `groq:qwen/qwen3.8-27b` | ok |
| 5 | 5 | plain/plain | ok | 1014.5 ms | 1208.5 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 6 | 6 | plain/plain | ok | 961.1 ms | 1147.3 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 7 | 7 | plain/plain | ok | 1083.9 ms | 1270.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 8 | 8 | tool/tool | ok | 1624.1 ms | 1810.2 ms | 1259.0 ms | 254.3 ms | 451289/451289 | `groq:openai/gpt-oss-120b` | ok |
| 9 | 9 | plain/plain | ok | 1022.3 ms | 1210.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 10 | 10 | plain/plain | ok | 1109.7 ms | 1296.5 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 11 | 11 | plain/plain | ok | 1223.5 ms | 1410.3 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 12 | 12 | plain/plain | ok | 1002.9 ms | 1188.6 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 13 | 13 | tool/tool | ok | 1456.2 ms | 1641.9 ms | 1012.0 ms | 338.3 ms | 1042/1042 | `groq:qwen/qwen3.8-27b` | ok |
| 14 | 14 | plain/plain | ok | 1055.3 ms | 1242.6 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 15 | 15 | plain/plain | ok | 1088.6 ms | 1275.6 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 16 | 16 | plain/plain | ok | 1325.4 ms | 1511.4 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 17 | 17 | plain/plain | ok | 1171.2 ms | 1357.1 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 18 | 18 | plain/plain | ok | 1284.8 ms | 1470.9 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 19 | 19 | plain/plain | ok | 1087.4 ms | 1274.4 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |
| 20 | 20 | plain/plain | ok | 1521.9 ms | 1707.5 ms | — | — | —/— | `groq:qwen/qwen3.8-27b` | ok |


## Known Limits

- **Synthesized user voice:** User turns come from Deepgram Aura-2 (`aura-2-apollo-en`) rather than live human microphones; pacing, acoustics, and disfluencies differ from real callers.
- **Free-tier Groq queue variance:** Groq free-tier rate limits and load produce queue times from `~50 ms` up to `>10 s`, which can trigger the `2,000 ms` `llm_first_token` failover.
- **Tool turns wait behind the ack clip:** On tool turns, the server plays the pre-rendered `"One moment"` clip (`~746 ms`) before streaming the reply audio, so client-perceived time to the real reply reflects both the follow-up LLM call and ack clip playback.

