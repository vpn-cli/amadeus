# Amadeus Voice Agent MVP

Real-time voice agent that connects a browser microphone to Silero VAD, streaming STT, an LLM with tools, and sentence-level TTS.

## LLM choice

The ordered failover chain is configured in `SessionConfig.llmModels` (`apps/server/src/session/config.ts`):

1. `groq` `qwen/qwen3.8-27b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
2. `groq` `openai/gpt-oss-120b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
3. `groq` `openai/gpt-oss-20b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
4. `gemini` `models/gemini-3.5-flash-lite` (`reasoningEffort: "minimal"`, not tested on `tools-v3`)

`qwen/qwen3.8-27b` is first because of its measured accuracy and low latency (`n = 30` per prompt under `voice-v2` and `tools-v3`, run 2026-11-29):

- Tool correctness was `30/30` on `C-time` and `30/30` on `C-order`.
- `Plain`, `Near-miss 1`, and `Near-miss 2` each scored `30/30` with zero tool calls, zero unwanted calls, zero claimed checks, and zero `<think>` leaks.
- Tool turns (first request, tool call, follow-up first token) took `434–553 ms` median end-to-end (`478–653 ms` p90).
- Median first content latency was `182–193 ms` (`192–218 ms` p90), compared to about `447 ms` TTFT on `openai/gpt-oss-120b` in an earlier spike run, where Groq queue time was about `318 ms` of that.
- Groq queue time for `qwen/qwen3.8-27b` was about `57 ms` median (`n = 10`). Queue time changes with Groq load.

Every entry in `llmModels` requires `reasoningEffort`. With `reasoning_effort: "none"` (`n = 10`), `qwen/qwen3.8-27b` dropped to `2/10` on `C-time` and `2/10` on `C-order`, and gave `3/10` `ClaimedCheckNoTool` errors with invented delivery status on `C-order`.

The Gemini entry (`models/gemini-3.5-flash-lite`, `reasoningEffort: "minimal"`) is not tested on `tools-v3`.

Run this spike command to check the chain again:

```powershell
pnpm --dir spikes/groq-llm task3d -- --models=qwen_low --n=30 --groq-key=1
```

Alias `1` reads `GROQ_API_KEY`. Alias `N` reads `GROQ_API_KEY_N`.

## Latency bench

The 20-turn latency bench uses synthesized user turns generated with Deepgram Aura-2 (`aura-2-apollo-en`), not recorded human speech. The generator stores 20 trimmed `16000 Hz` mono `PCM16LE` clips (`16` plain turns and `4` `get_order_status` tool turns) and `manifest.json` under `fixtures/audio/bench-20turns/`.

See [docs/latency-report.md](docs/latency-report.md) for the method, stage definitions, and known limits. Run these commands in PowerShell:

```powershell
# 1. Generate the 20 synthesized user clips and manifest.json
pnpm --filter @amadeus/server gen:bench

# 2. Run one 20-turn live Chrome fake-mic bench (run 3 times at different times)
pnpm bench

# 3. Pool the 3 runs into docs/latency-report.md
pnpm bench:pool
```
