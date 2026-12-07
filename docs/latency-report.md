# Voice Agent Latency Report

## Method and fixture

- **Harness:** Headless Chromium runs `apps/web/e2e/bench.e2e.ts` with `--use-file-for-fake-audio-capture=<wav>%noloop` against the real server (`VOICE_ADAPTERS=real`, Silero VAD v6.3, Deepgram Nova-3 STT, Groq LLM chain, and Deepgram Aura-2 TTS `aura-2-phoebe-en`).
- **Synthesized user turns:** Deepgram Aura-2 (`aura-2-apollo-en`) synthesized all 20 user lines. `apps/server/scripts/gen-bench-fixture.ts` saved the 20 trimmed `16000 Hz` mono `PCM16LE` clips and `manifest.json` in `fixtures/audio/bench-20turns/`.
- **Turn mix and gaps:** The fixture contains 16 plain turns (`12 s` trailing silence) and 4 `get_order_status` tool turns (`15 s` trailing silence, order IDs `1042`, `1089`, `451289`, and `1042`), after `2 s` lead silence. The report classifies each turn from `tool_calls` in `GET /sessions/:id`.
- **Metric definitions (`DESIGN.md` §5.1–§5.2):**
  - `total_ms` (server): `t1_server - t0_server` to the first real-reply `agent_audio` frame (`audio_start { kind: "reply" }`), which excludes the `"One moment"` ack clip.
  - `total_client_ms` (client): `t1_client - t0_client` with `AudioContext.outputLatency` (or `baseLatency`), measured on the client clock from `t0_seq`.
  - `ack_audio_ms`: reported as a separate column on tool turns (`t_ack_clip_sent - t0_server`).
  - `tool_ms`: tool execution plus the follow-up LLM first token (`t_followup_llm_ready - t_tool_call_complete`, while local `t_exec` is in `tool_calls[].duration_ms`).
  - `groq_queue_time_ms`: read from server `llm_request_summary` logs (`groq_timings.queue_time`).

## Live runs (`n = 20` per run, pooled `n = 60`)

Pending live execution. Run the commands below, then pool the 3 run files to populate the per-run and pooled tables in this file:

```powershell
pnpm --filter @amadeus/server gen:bench
pnpm bench
pnpm bench:pool
```

## Known limits

- **Synthesized user voice:** User audio comes from Deepgram Aura-2 (`aura-2-apollo-en`) instead of live human microphones, so pacing and acoustics differ from real callers.
- **Free-tier Groq queue variance:** Groq free-tier limits (`30 RPM`, `8000 TPM` per model) cause queue delays from `~50 ms` to `>10 s`, which can trigger the `2000 ms` `llm_first_token` failover.
- **Tool turns wait behind the ack clip:** On tool turns, the server plays the `"One moment"` clip (`~746 ms`) before reply audio, so client perception reflects both the ack clip and the follow-up LLM call.
