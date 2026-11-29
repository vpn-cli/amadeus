# Amadeus Voice Agent MVP

Real-time voice agent that connects a browser microphone to Silero VAD, streaming STT, an LLM with tools, and sentence-level TTS.

## LLM choice

The server fails over through this ordered `llmModels` chain:

1. `groq` `qwen/qwen3.8-27b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
2. `groq` `openai/gpt-oss-120b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
3. `groq` `openai/gpt-oss-20b` (`reasoningEffort: "low"`, `reasoningFormat: "parsed"`)
4. `gemini` `models/gemini-3.5-flash-lite` (`reasoningEffort: "minimal"`, not tested on `tools-v3`)

`qwen/qwen3.8-27b` is first because of its measured accuracy and low latency (`n = 30` per prompt under `voice-v2` and `tools-v3`, run 2026-11-29):

- Tool correctness was `30/30` on `C-time` and `30/30` on `C-order`.
- `Plain`, `Near-miss 1`, and `Near-miss 2` each scored `30/30` with zero tool calls, zero unwanted calls, zero claimed checks, and zero `<think>` leaks.
- Median first content latency was `182–193 ms` (`192–218 ms` p90), compared to `~447 ms` TTFT on `openai/gpt-oss-120b`.
- Groq median queue time was `~57 ms` (`n = 10` audit run), compared to `318 ms` on `openai/gpt-oss-120b`.

Every entry in `llmModels` requires `reasoningEffort`. With `reasoning_effort: "none"` (`n = 10`), `qwen/qwen3.8-27b` dropped to `2/10` on `C-time` and `2/10` on `C-order`, and gave `3/10` `ClaimedCheckNoTool` errors with invented delivery status on `C-order`.

The Gemini entry (`models/gemini-3.5-flash-lite`, `reasoningEffort: "minimal"`) is not tested on `tools-v3`.

Run this spike command to check the chain again:

```powershell
pnpm --dir spikes/groq-llm task3d -- --models=qwen_low --n=30 --groq-key=<alias>
```
