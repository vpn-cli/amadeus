# Cost for each call

This document tells how the server measures the usage of each call. It also tells how to get the cost of a call.

## How the server measures the usage

The server measures the usage on the pipeline side. The code is in `apps/server/src/runtime/executors/audio.ts`, `llm.ts` and `tts.ts`.

- STT seconds: the runtime counts the mic frames that it sends to STT. Each frame is 640 B, which is 20 ms of audio.
  The runtime sends audio to STT only in a capture. A capture starts with the pre-roll burst at the speech confirm.
  Then the runtime sends each mic frame until the capture stops. The count goes to the turn that started the capture.
  KeepAlive messages have no audio, so they do not count.
- LLM tokens: the runtime reads the `usage` of the `done` event of each LLM request.
  Each request of a turn counts: the first request, the follow-up after a tool, a retry and a failover.
  The count is for each adapter and model.
- TTS characters: the runtime counts the Unicode code points of the text that the pipeline sends to TTS.
  This is the spoken form of the text. For example, "order 1042" becomes "order 1 0 4 2".
  If TTS speaks the ack text, the ack text also counts.

The runtime adds the counts in memory only. The server writes the counts to the SQLite table `turn_usage` at the end of each turn and at the end of the session.
The server does not write to the database for each audio frame. Thus the database stays off the hot path of the audio.

The table `turn_usage` has one row for each session, turn, stage, adapter and model. It has these counter columns:

- `stt_audio_ms`: the audio that the runtime sent to STT, in ms.
- `llm_prompt_tokens` and `llm_completion_tokens`: the tokens from the usage report of the LLM.
- `llm_requests`: the LLM requests that ended.
- `llm_requests_without_usage`: the LLM requests that ended with no usage report.
- `tts_chars`: the characters of the text that the pipeline sent to TTS.

A call summary adds one usage row with `turn_id` 0 after the end of the session. The row holds the tokens of the summary request, and the cost of the call includes them. See [call-summary.md](call-summary.md).

## Limits of the measurement

- The count is from the pipeline, not from the bill of the provider. A provider can bill a different quantity, for example after rounding or with a minimum length for each request.
- docs/ARCHITECTURE.md section 2 records a minimum of 10 s billed for each request of Groq Whisper. The cost calculation does not apply this minimum.
- An LLM request that ends with no usage report adds no tokens. Examples are an abort at a barge-in, an error and a timeout. The column `llm_requests_without_usage` counts these requests. The provider can bill their tokens.
- A capture that the runtime discards later (for example, echo) counts, because the runtime sent its audio to STT.
- Text that the pipeline sent to TTS before a barge-in counts in full.
- The ack clip, the fallback clip and the goodbye clip are recorded audio. They use no TTS characters.
- The prices are list prices on the date of the check. The accounts of the project use free plans with no payment card (the zero-cost rule of docs/ARCHITECTURE.md section 2). Thus the real bill is 0, and the command gives the cost at list prices.
- A call that the server stored before this change has no usage rows. For such a call, the command prints "No usage is stored for this call."
- The server writes the remaining counts one time, at the end of the session. Usage that arrives after the end of the session is not stored.
- docs/ROADMAP.md section 11 proposes usage fields on the STT and TTS results of `apps/server/src/adapters/types.ts`. This work did not make that change, because that file is a human-owned contract.

## Price table

The price table is the file `apps/server/config/price-table.json`. It is data, not code. It has one entry for each provider and model. Each entry has these fields:

- `stage`, `provider`, `model` and `adapter`. The calculation finds the entry of a usage row by stage and adapter. For the LLM, the model must also be the same.
- The price: `price` for STT and TTS, or `inputPrice` and `outputPrice` for the LLM.
- `unit`: `usd_per_audio_minute`, `usd_per_audio_hour`, `usd_per_million_tokens` or `usd_per_thousand_characters`.
- `sourceUrl`: the price page of the provider.
- `checkedOn`: the date of the check, in the form YYYY-MM-DD.
- `note`: optional text, for example a promo price or a minimum billed length.

The prices are Pay As You Go list prices from the price pages, checked on 2026-12-24. The Deepgram page marks the STT price of Nova-3 as a promo price. Read the prices in the JSON file, not in this document.

The table is a JSON file because ESLint permits provider URLs in `.ts` files only below `apps/server/src/adapters`.

A null price, or no entry for a usage row, gives the cost `unknown`:

- If the price of the entry is null, the cost of the line is "unknown (price not confirmed)".
- If no entry matches the usage row, the cost of the line is "unknown (no price entry)". The fake adapters have no entry.
- If one line has an unknown cost, the total cost and the cost for each minute are also `unknown`.

The cost for each minute is the total cost divided by the minutes of the call. The minutes of the call come from `ended_at` - `started_at` of the session. If the call has no end time, the cost for each minute is `unknown`.

## How to get the cost of a call

The `cost` script of `apps/server` prints the usage and the cost of one call. It reads the SQLite database and the price table. It reads no `.env` file, makes no network call and does not make a database file.

To see the options, run `pnpm -C apps/server cost --help` from the repo root.

Run one of these commands from the repo root:

```
pnpm -C apps/server cost --last
pnpm -C apps/server cost <session-id>
pnpm -C apps/server cost --last --json
```

The options are:

- `--last`: use the call with the latest start time.
- `--db=<path>`: the SQLite file. The default is `DATABASE_PATH`, or `apps/server/data/amadeus.db` if `DATABASE_PATH` is not set.
- `--prices=<path>`: the price table file. The default is `apps/server/config/price-table.json`.
- `--json`: print the report as JSON.
- `--help`: print the usage text.

If `.env` sets `DATABASE_PATH`, give the same path with `--db`, because the script does not read `.env`. A relative path starts from the directory of the command.

The exit code is 0 if the script prints the report. The exit code is 2 for a usage error or an input error.

This is an example of the text output. The call used the fake adapters, so each cost is `unknown`:

```
Session: 5f0c2a9e-1b7d-4c3e-9a61-2d8e4f7b0c15
Call duration: 74.500 s
STT fake-stt: 5.400 s of audio, cost unknown (no price entry)
LLM fake-llm fake-qwen: 1717 prompt tokens, 84 completion tokens, 4 requests, 1 requests with no usage, cost unknown (no price entry)
TTS fake-tts: 228 characters, cost unknown (no price entry)
Total usage: 5.400 s of STT audio, 1717 LLM prompt tokens, 84 LLM completion tokens, 228 TTS characters
Total cost: unknown
Cost for each minute: unknown
```

The report has one line for each stage, adapter and model. A call that used 2 LLM models has 2 `LLM` lines.
The line `Total usage:` gives the sums for the call: the STT audio, the LLM prompt tokens, the LLM completion tokens and the TTS characters.
If no usage is stored for the call, the report does not have the line `Total usage:`.
With `--json`, the field `usageTotals` of the report has the same sums and the 2 counts of the LLM requests.

If the price table has a number price for a line, the line gives a cost in USD. The value `unknown` means that the price table has no number price for a line.

## Real cost for each minute

The real cost for each minute is not measured. The measurement needs one live call with the real adapters, and a person must do the call. An agent must not make a live call.

Steps for Vipin:

1. Make sure that `.env` at the repo root has the keys of the providers.
2. From the repo root, run this line in PowerShell. It starts the server and the web client with the real adapters.

   ```powershell
   $env:VOICE_ADAPTERS="real"; $env:VOICE_MODE="agent"; pnpm dev
   ```

3. Open http://127.0.0.1:5173 in Chrome. Click Start Call.
4. Speak for 60 s or more, with 4 turns or more.
5. End the call.
6. In a second terminal, run this command from the repo root. If `.env` sets `DATABASE_PATH`, add `--db=` with that path.

   ```
   pnpm -C apps/server cost --last
   ```

7. Keep the output. The line `Cost for each minute:` gives the real cost for each minute at list prices.
