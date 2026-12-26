# ADR 0001: WebSocket transport with raw PCM16 frames

Status: Accepted. Date: 2026-12-23. Decision date: 2026-11-28 (`docs/DESIGN.md`, line 3).

## Context

The browser sends mic audio to the server. The server sends agent audio and JSON events back. `docs/DESIGN.md` §2.3 maps the event table of the spec. That table has one endpoint, `WS /ws/voice`, for binary audio and JSON events in both directions. WebRTC is the usual alternative for real-time audio in a browser (judgement).

## Decision

- Each call uses one WebSocket: Fastify with `@fastify/websocket` at `/ws/voice?session_id=<uuid>`.
- The client sends raw `PCM16LE` mono 16 kHz frames of exactly 640 B (20 ms), with no header. It sends them only after `session_ready`. Client and server count the frames, so `seq` is implicit.
- The server sends `PCM16LE` mono 24 kHz audio after a 10 B little-endian header: `kind`, `version`, `turn_id`, `seq`. An `audio_start` event announces each audio segment, and `agent_audio_end` closes it.
- The client plays only the frames of the active `turn_id`. It drops the frames of older or interrupted turns.
- JSON events use the same socket. Zod schemas in `packages/protocol` validate them on the server and on the client.
- The browser does echo cancellation, noise suppression and gain control through the `getUserMedia` constraints. The transport does none of this work.
- A playback `AudioWorklet` holds a ring buffer of 2,000 ms. It starts a turn after a pre-buffer of 60 ms. This buffer does the work of a jitter buffer.

## Options not chosen

- **WebRTC media transport.** `docs/ROADMAP.md` §13 puts WebRTC transport out of scope. It also says that the spec excludes most items of that list. The repo has no WebRTC spike and no WebRTC measurement. `docs/ROADMAP.md` §10 plans a README section on this trade-off.
- **A 9 B header on server frames.** With the payload at byte offset 9, an `Int16Array` view has an odd `byteOffset` and throws. Thus the header has 10 B (`docs/DESIGN.md` §2.1).

## Consequences

Good:

- One protocol package (`packages/protocol`) serves the server, the web client and the bench (`docs/ARCHITECTURE.md` §2, line 39).
- TCP delivers the frames in sequence. Thus the client does not reorder frames (`docs/DESIGN.md` §12).
- The `turn_id` in each frame header lets the client drop stale audio at once after a barge-in (`docs/ARCHITECTURE.md` §3, principle 4).
- Protocol faults are fatal and visible. A frame before `session_ready`, or a frame that is not 640 B, closes the socket.

Bad:

- TCP has head-of-line blocking. If one packet is lost, all later audio waits for the retransmission. WebRTC over UDP does not have this problem (judgement, not measured).
- The transport has no jitter buffer and no echo cancellation. The playback ring buffer and the `getUserMedia` constraints of the browser do this work.
- Echo is not fully removed. One echo test gave one false Silero segment near the start of the second playback (`docs/ARCHITECTURE.md` §2).
- A gap of more than 500 ms between mic frames gives only a `mic_stall` log. There is no state change and no recovery (`docs/DESIGN.md` §2.1).
- All bench and barge-in runs used a browser and a server on `127.0.0.1`. Thus the repo has no measurement of this transport on a real network with loss or jitter.

## Evidence

- `docs/DESIGN.md` §2.1, line 55: mic frame 640 B (320 samples, 20 ms).
- `docs/DESIGN.md` §2.1, lines 62–63: header 10 B, not 9 B. Server frame 960 B (20 ms at 24 kHz). Client ring 2,000 ms. Server lead below 500 ms. TTS real-time factor about 4.7×.
- `docs/DESIGN.md` §2.1, line 59: `mic_stall` when the gap between mic frames is more than 500 ms.
- `docs/DESIGN.md` §12, lines 1271–1273: `getUserMedia` constraints. Pre-buffer 60 ms (1,440 samples). Ring 2,000 ms (48,000 samples). One WebSocket delivers frames in order.
- `docs/ARCHITECTURE.md` §2, Client row (line 41): the capture test used `?processing=on`. It gave 0 `seq` gaps and a drift of −1 frame over 86,840 ms (1 run, 4342 frames). This test measured the capture worklet, not the WebSocket.
- `docs/ARCHITECTURE.md` §2, Client VAD row (line 43): echo test (1 test, 2 playbacks) gave 1 Silero segment (10592–11648 ms). The mic capture had no audible playback.
- `docs/latency-report.md`, lines 28–29: `total_ms` median 1227.4 ms, p90 2019.1 ms (n = 60 turns). `total_client_ms` median 1301.8 ms, p90 2046.6 ms (n = 60 turns).
- `docs/latency-report.md`, line 10: `total_client_ms` includes `AudioContext.outputLatency`.
- `apps/web/e2e/bench.e2e.ts`, line 205, and `apps/web/e2e/bargein.e2e.ts`, line 621: the server URL is `http://127.0.0.1:<port>`.
- `docs/ROADMAP.md`, line 143 (§10) and line 165 (§13).
