# Audio Fixtures (`fixtures/audio/`)

Ground-truth recorded audio clips used to evaluate Silero VAD (`spikes/silero-vad`) and end-to-end replay tests.

## Format & Recording

- **Audio format:** `16,000 Hz`, mono, `PCM16LE` WAV (`.wav`).
- **How to record:** Use the `spikes/browser-capture` web app in Chrome, which captures microphone input at the native `AudioContext` rate and downsamples to 16 kHz mono PCM16LE.
- **Recommended clip set** (matches the `spikes/browser-capture` checklist):
  - `speech-normal.wav` — normal conversational speech
  - `noise-only.wav` — ~10 s of background noise (typing/fan), no speech
  - `cough.wav` — cough / throat clear, no speech
  - `mid-pause.wav` — single utterance with a mid-sentence pause (e.g. `"I want to... check my order"`)
  - `echo-speakers.wav` — speaking while a video plays through speakers

## Label Files (`<name>.labels.txt`)

- Every `<name>.wav` has a matching `<name>.labels.txt` exported from **Audacity** (`File → Export → Export Labels...`), with tab-separated lines:
  ```text
  <start_seconds>	<end_seconds>	<optional_transcript_or_note>
  ```
  (`#` comment lines and blank lines are ignored.)
- **Mark ONLY my speech.** Do not label background noise, keyboard typing, coughs/throat clears, speaker echo, or silence.
- **`noise-only.labels.txt` and `cough.labels.txt` are empty on purpose** (0 labels). On those clips, any detected VAD segment is counted as a false positive, and expected result is `0` segments / `0` false positives / `0` missed labels.

## Running VAD Across All Fixtures

From `spikes/silero-vad`:

```powershell
pnpm vad:all
```

This runs Silero VAD across every `fixtures/audio/*.wav` paired with its `<name>.labels.txt`, prints a combined summary table, and prints each file's per-segment error table.

## Recorded set (2026-11-29)

- **Capture path:** `spikes/browser-capture` at `?processing=on` in Chrome with a laptop mic (labeled in Audacity).
- **VAD parameters:** all detected segments use `onsetConfirmMs = 256` and `vadEndMs = 576`.
- **Expected `vad:all` results:**
  - `speech-normal.wav`: `4` segments, `0` splits, `0` false positives, `0` missed labels (`4 MATCH`; start delta `−9` to `+13 ms`, end delta `−60` to `+114 ms`).
  - `mid-pause.wav`: `3` segments, `0` splits, `0` false positives, `0` missed labels (`3 MATCH`; short hesitation stays in one segment, `1 s` pause splits the line; start delta `+26` to `+35 ms`, end delta `+4` to `+406 ms` — `+406 ms` on `"My order number is"`, likely a trailing breath).
  - `cough.wav`: `0` segments, `0` splits, `0` false positives, `0` missed labels.
  - `noise-only.wav`: `1` segment (`6592–7008 ms`, throat clear), `0` splits, `1` false positive, `0` missed labels (accepted false positive; handled by STT empty-final path).
  - `echo-speakers.wav`: `1` segment (`10592–11648 ms`, two speaker playbacks of `spikes/deepgram-tts/out/long-20w-in-ws.wav` with no audible playback), `0` splits, `1` false positive, `0` missed labels (open item: possible AEC residual at second playback start).

## Raw room clip (2026-12-26)

`room-quiet-then-typing.wav` is the only mic recording of this folder with the Chromium audio processing off. It is room noise for the room-noise agent e2e. The command `pnpm -C apps/web test:e2e:agent:noise:raw` plays it.

- **Recorded by:** Vipin, on 2026-12-26.
- **Capture path:** `spikes/browser-capture` at `?processing=off` in Chrome, with the same laptop mic as the other clips. The clip was saved with "Download WAV".
- **Processing:** off. The clip has no echo cancellation, no noise suppression and no gain control. Thus a test that sends it through the Chromium processing of the call gives it one processing pass, as from a real mic.
- **Format:** RIFF WAV, `PCM16LE`, mono, `16,000 Hz`, `1,219,840` data bytes (`609,920` samples, `38.12 s`).
- **Contents:** no speech. `room-quiet-then-typing.labels.txt` is empty on purpose (0 labels).

The peak level of each second of the clip (dBFS, n = 1 clip):

| Time in the clip | Sound | Peak level |
| --- | --- | --- |
| 0–2 s | button clicks at the start of the recording | −35 and −30 dBFS |
| 2–15 s | quiet room | −50 to −60 dBFS |
| 15–36 s | typing, with the fan on | −43 to −53 dBFS |
| 36–38.12 s | quiet room | −58 to −62 dBFS |

## Turn-taking eval labels

The turn-taking eval uses the clips of `packages/evals/turn-taking/clips.json`. The command `pnpm eval:turn-taking --write` runs Silero VAD on each clip and writes `docs/turn-taking-report.md`. The command needs no API key.

- In `mid-pause.wav`, labels 2 and 3 ("My order number is" and "1042", gap 1372 ms) are one user turn (decision of 2026-12-22). Thus the manifest gives `"turns": [[1], [2, 3]]` for this clip.
- The current set has 6 turns, 1 labeled pause, 0 acks and 0 labeled events. This is not sufficient for a decision. The report shows a warning for each rate with n < 20.
- Targets: 40 or more labeled pauses, 30 or more turns, 20 acks, 15 coughs and 10 echo events.

Rules for a new clip:

1. Record the clip with `spikes/browser-capture` at `?processing=on` in Chrome. Use the same laptop mic as the other clips.
2. Keep the clip at 16 kHz, mono, `PCM16LE`, and 60 s or shorter.
3. Leave 3 s or more of silence between two turns.
4. Put each piece of your speech in its own label in `<name>.labels.txt`. A pause is the gap between two labels of one turn.
5. Put coughs, throat clears, breaths, laughs, speaker echo and noise in `<name>.events.txt`. Use the kind as the label text: `cough`, `throat`, `breath`, `laugh`, `echo` or `noise`.
6. Add one entry for the clip to `packages/evals/turn-taking/clips.json`. The next list gives its fields.
7. Run `pnpm eval:turn-taking --write`. Commit the clip, its label files, the manifest and the report together.

The fields of a manifest entry:

- `wav`: the path from the repo root, with `/` separators. Example: `fixtures/audio/turn-pauses-a.wav`.
- `background`: the sound outside the labels and the events: `room`, `noise`, `cough` or `echo`.
- `turns` (optional): groups of consecutive 1-based label indexes. Example: `[[1], [2, 3]]`. If `turns` is absent, each label that is not an ack is one turn.
- `acks` (optional): the 1-based label indexes of acknowledgements, for example "mm-hm" or "okay". An ack is not a turn.

The labels file must exist, and it can be empty. The events file is optional. The command stops with exit code 1 if a label index is out of range, if two labels overlap, or if an event has an unknown kind.

## Synthesized 20-turn latency bench clips (`bench-20turns/`)

The `bench-20turns/` directory holds 20 trimmed `16000 Hz` mono `PCM16LE` user clips (`line-01.wav` to `line-20.wav`) and `manifest.json`. Deepgram Aura-2 (`aura-2-apollo-en`) synthesized these 20 lines (`16` plain turns and `4` tool turns) via `apps/server/scripts/gen-bench-fixture.ts`.
