# ADR 0004: Sentence chunks into a pre-warmed TTS socket, with provider hosts in India

Status: Accepted. Date: 2026-12-23. Decision date: 2026-11-28 (`docs/DESIGN.md`, line 3). `docs/DESIGN.md` §9 marks the provider lifecycle as `[DECIDED]`.

## Context

The spec sets a limit on the time from the end of user speech to the first agent audio. The median over 20 test turns must be 1.5 s or less (`docs/ARCHITECTURE.md` §1). The server runs in India. A round trip to a US host takes longer than a round trip to a host in India. A new connection adds TCP, TLS and WebSocket upgrade time. The LLM gives text token by token, and TTS can start only when it has text.

## Decision

- A pure sentence chunker, `apps/server/src/pipeline/chunker.ts`, gets the LLM tokens. It splits only at a sentence end (`.`, `?`, `!`). It does not split at abbreviations, decimals, commas, semicolons or colons.
- The server sends each sentence to one Deepgram Aura-2 WebSocket (`/v1/speak`) for the full call. The runtime opens it at `session_start`, before `session_ready`.
- Flush policy: the server flushes sentence 1 at once, and sends one final `Flush` at the end of the LLM turn. Sentences 2 to N go with `Speak` only.
- WebSocket `ping` frames about every 20 s keep the TTS socket open. The server never sends `{"type":"KeepAlive"}` on `/v1/speak`, because Deepgram then closes the socket with `1008 DATA-0000`.
- On barge-in, the server sends `Clear` and keeps the same TTS socket.
- STT also uses one pre-warmed socket for each call (`/v1/listen`), with `KeepAlive` about every 5 s between turns.
- All providers use hosts in India: `api.in.deepgram.com` for STT and TTS, and Groq inference in Mumbai (`x-groq-region: bom`). The LLM client uses one shared HTTP/2 `undici` `Agent`.

## Options not chosen

- **One TTS socket for each turn.** A fresh open costs 184.5 ms median, 295.2 ms p90 on the India host (n = 20 opens). The spike says that this cost removes the lead of WebSocket over REST.
- **REST `POST /v1/speak`.** On the India host, TTFB was 176.7 ms median for short text (n = 10). A warm WebSocket gave the first audio at 107.0 ms median (n = 10).
- **The default (US) Deepgram host.** A warm socket gave the first audio at 352.6 ms median (n = 10). This host also stopped for 13–23 s in a stream, and timed out once at 30 s.
- **A `Flush` after each sentence.** Deepgram allows 20 `Flush` messages in 60 s. At 2 flushes for each turn, one socket supports 10 turns each minute. More flushes for each turn would decrease this number.
- **Groq Whisper batch STT as the primary STT.** It had 100% accuracy and a 266.3 ms median turnaround (n = 20 turns). But it cannot send partial captions, so it stays as a swap adapter.
- **TTS after the full LLM reply.** Not measured. Judgement: the first audio would then wait for the last LLM token.

## Consequences

Good:

- In the bench, `tts_first_audio_ms` had a median of 102.0 ms and a p90 of 107.2 ms (n = 60 turns).
- The chunker adds almost no time: `first_sentence_ms` median 0.0 ms, p90 0.1 ms (n = 60 turns).
- The server end-to-end median was 1227.4 ms, below the 1500 ms limit (n = 60 turns, 3 runs, all PASS).

Bad:

- A failed pre-warm stops the call. The runtime tries again one time, then ends the call with `internal_error` and no audio (`docs/ARCHITECTURE.md` §8).
- Deepgram does not document if the `Flush` limit applies to one socket or to one key (`docs/DESIGN.md` §10).
- The India hosts help only when the server runs in India. All spike numbers were measured from India.
- The bench median (1227.4 ms) is above the Phase 0 budget of about 1,000 ms. The LLM first token is the largest difference. Its median was 394.1 ms in the bench (n = 60 turns). In the spike, it was 182–193 ms (n = 30 for each prompt).

## Evidence

- `spikes/deepgram-tts/README.md`, line 41: warm socket, India, `Flush` to first audio 107.0 ms median, 111.1 ms p90 (n = 10). Line 45: US warm, 352.6 ms median (n = 10).
- Same file, lines 56–57: two sentences on the India host, 107.9 ms and 110.1 ms median, 0/10 underruns (n = 10 each).
- Same file, line 65: `Clear` to `Cleared` 42.5 ms median; socket survival 10/10; next turn 101.3 ms median (n = 10).
- Same file, lines 72–73: fresh open 184.5 ms median, 295.2 ms p90 (India); 840.1 ms median, 1607.1 ms p90 (US) (n = 20 each). Line 75: 300.00 s idle with a `ping` every 20 s (n = 1).
- Same file, line 81: REST, India, short text, TTFB 176.7 ms median, 278.9 ms p90 (n = 10). Line 117: stalls of 13–23 s and one 30 s timeout on the US host.
- `spikes/deepgram-stt/README.md`, lines 55–56: warm `stt_final` 275.0 ms median (US) and 79.8 ms median, 119.0 ms p90 (India) (n = 20 turns each).
- Same file, lines 57–58: fresh open 829.4 ms (US) and 171.0 ms (India) (n = 10 each). Line 60: Whisper 266.3 ms median (n = 20 turns).
- `docs/ARCHITECTURE.md` §2, LLM row (line 46): Groq in Mumbai, about 90 ms network (n not given). HTTP/2 avoids a reconnect of 90–135 ms after an abort.
- `docs/ARCHITECTURE.md` §7, line 162: budget 576 + 80 + ~190 + ≤ 48 + 107 ≈ 1,000 ms (n = 30 for each prompt).
- `docs/latency-report.md`, lines 28, 33, 34 and 36: `total_ms` 1227.4 ms, `llm_first_token_ms` 394.1 ms, `first_sentence_ms` 0.0 ms, `tts_first_audio_ms` 102.0 ms (medians, n = 60 turns). Line 17: 3 PASS.
- `docs/DESIGN.md` §9, lines 1196–1201: `KeepAlive` about every 5 s on STT; `ping` about every 20 s on TTS; flush policy; `Clear`. §10, line 1224: 20 `Flush` messages in 60 s, 10 turns each minute.
- `apps/server/src/pipeline/chunker.test.ts`, lines 17 and 39: no split at abbreviations, decimals or ellipses; no split on long clauses (I12).
