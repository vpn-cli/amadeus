# ADR 0002: Two VADs: Silero on the server for turns, vad-web in the browser for barge-in

Status: Accepted. Date: 2026-12-23. Decision date: 2026-11-28 (`docs/DESIGN.md`, line 3).

## Context

The agent must detect two events. The first event is the end of a user turn. The second event is user speech while the agent speaks (barge-in). The spec asks that agent audio stops within about 300 ms after the user starts to speak (`docs/ARCHITECTURE.md` §1, criterion 4). The end of a turn controls the response time, because the agent waits for silence before it replies.

## Decision

- Silero VAD v6.3 runs on the server in `onnxruntime-node`. Only this VAD decides turns: speech start, speech end and the STT `Finalize`.
- The server segmenter uses 0.5 onset and 0.35 offset hysteresis, and 250 ms minimum speech. It ends a turn after 550 ms of silence (576 ms at 32 ms windows). The maximum utterance is 30 s.
- The server keeps a pre-roll ring of 500 ms. At speech confirm, it sends the audio from `start − 100 ms` to STT as one burst.
- `@ricky0123/vad-web` (model `v5`) runs in the browser on the same `MediaStream`. It has sole barge-in authority (`docs/DESIGN.md` §3.2).
- The client VAD is armed only while an `ack` or `reply` segment plays. It is never armed for a fallback clip or a goodbye clip.
- On a confirmed barge-in, the client ramps the gain to 0 in 5 ms and stops the playback worklet. Then it sends `interrupt { turn_id, played_ms, detect_to_stop_ms }`.
- The server uses `played_ms` to cut the agent text to the part that the user heard.
- During playback, a server VAD event opens a held capture. It does not stop the playback (`docs/DESIGN.md` §3.2).

## Options not chosen

- **The server VAD for barge-in too.** Playback would then stop only after a network round trip. A local VAD removes this wait (`docs/ARCHITECTURE.md` §2, Client VAD row).
- **The client VAD for turn decisions.** The repo records no reason against this option. Judgement: the server VAD also controls the STT audio and the pre-roll burst. Also, the keyless integration test runs the real Silero model on fixture WAVs (`.agents/rules/testing.md`, line 17).
- **The Deepgram `endpointing` feature.** The STT query sets `endpointing=false` (`docs/DESIGN.md` §9). The repo has no measurement for this choice.
- **Deepgram Flux or a semantic end-of-turn model.** Not measured. `docs/ROADMAP.md` §7 plans a spike for Pipecat Smart Turn, Deepgram Flux and a text rule.

## Consequences

Good:

- Barge-in stops the audio well below the 300 ms limit: `onset_to_stop_ms` median 104.3 ms, p90 123.8 ms (n = 40 trials).
- The local stop does not wait for the network: `detect_to_stop_ms` median 0.2 ms (n = 40 trials).
- Silero inference takes little time: p50 0.29 ms and p95 0.50 ms for each 32 ms window (n not given).

Bad:

- The fixed silence wait is the largest stage. `vad_end_ms` median 589.8 ms (n = 60 turns) is 48% of the median response time.
- The two VADs use different values: 0.65 / 0.40 and 96 ms in the client, 0.5 / 0.35 and 250 ms on the server. The repo has no measurement of how often they disagree.
- Echo can cause a false trigger. One echo test gave one false Silero segment, and `vad-web` can have the same fault. Double-talk is not tested.
- The barge-in test used a fake-mic WAV and fake server adapters, not live human speech.
- Silero runs on the Node event loop. `docs/DESIGN.md` §10 plans a worker thread at about 100 sessions. The repo has no load test for this number.

## Evidence

- `.agents/rules/audio.md`, line 16: 0.5 / 0.35 hysteresis, 250 ms minimum speech, 550 ms end silence (576 ms quantized), 30 s maximum.
- Same line: 500 ms pre-roll, burst from `start − 100 ms`, `onsetConfirmMs` 256 ms.
- `docs/ARCHITECTURE.md` §2, Server VAD row (line 42): p50 0.29 ms, p95 0.50 ms for each 32 ms window, warm-up excluded.
- Same row: 5 fixture clips (2026-11-29). `speech-normal` 4/4 match. `mid-pause` 3/3 match, 0 splits. `cough` 0 segments. `noise-only` 1 false segment. `echo-speakers` 1 segment.
- `docs/ARCHITECTURE.md` §2, Client VAD row (line 43): echo test, 1 Silero segment near the second playback start. Double-talk is not tested.
- `docs/DESIGN.md` §12, line 1276: `vad-web@0.0.31`, `minSpeechMs: 96`, `positiveSpeechThreshold: 0.65`, `negativeSpeechThreshold: 0.40`, `redemptionMs: 256`, 5 ms gain ramp.
- `docs/bargein-report.md`, line 33 (4 runs of 10 trials on 2026-12-07, n = 40): `onset_to_stop_ms` median 104.3 ms, p90 123.8 ms, max 134.2 ms. 0 misfires. `onset_to_stop_acoustic_ms` median 144.3 ms. `detect_to_stop_ms` median 0.2 ms.
- `docs/bargein-report.md`, line 21: acceptance is a median of 300 ms or less over n ≥ 10. Line 5: the harness uses fake server adapters.
- `docs/latency-report.md`, line 31: `vad_end_ms` median 589.8 ms, p90 591.2 ms (n = 60 turns).
- `docs/ROADMAP.md`, line 13: `vad_end_ms` median 590 ms is 48% of the median response time (n = 60 turns).
- `spikes/deepgram-stt/README.md`, line 66: with the pre-roll burst, the first caption came at 403.2 ms median. With real-time pace, it came at 776.8 ms median (n = 20 turns each).
- `docs/DESIGN.md` §10, line 1227: worker thread at about 100 concurrent sessions.
