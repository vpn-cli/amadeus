# Speech eval set

This folder holds the label file of the speech eval set: `speech-set.json`. The code is in `packages/evals/src/speech/`. Only the live mode of the run command calls an STT or a TTS provider. No test needs an API key.

Do not move this folder below `packages/evals/scenarios/`. The scenario loader reads each `*.json` file in that folder as a scenario.

## Purpose

The speech set measures the STT part of the agent. For each clip and each audio condition, a live run gets one transcript. The code then gives two outcomes:

1. The transcript outcome: the word error rate (WER) and the order-ID outcome of the transcript. These numbers measure the STT.
2. The app outcome: the order IDs that the server code gets from the same transcript (`extractOrderIdsFromUserText`, rules G20, G27 and G33). This number measures what the agent can use.

The two outcomes can be different. For example, the transcript "I meant 1042" has the correct ID for the transcript outcome. It has no word "order", and it is not only a number (rule G33). Thus the server extractor gets no ID. The app outcome is then not correct.

The TTS round trip uses the same scores. The TTS speaks an agent reply, and the STT writes it again. A WER above 0 can come from the TTS or from the STT. The round trip cannot separate the two.

## Label format

The file has version 1. All paths are relative to the repo root and use `/`. A path has no `..` part and no drive letter, and it does not start with `/`. All ids are lower-case words with single hyphens, as scenario ids are. Ids are unique across `noise`, `clips` and `roundTrip`.

| Field | Type | Rule |
| --- | --- | --- |
| `version` | number | Always `1`. |
| `sampleRate` | number | Always `16000`. All WAV files are PCM16, mono, 16000 Hz. |
| `padMs` | integer | Silence before and after each clip, from 0 to 2000 ms. |
| `snrDb` | integer list | The SNR values of the noise conditions, from 0 to 60 dB, with no duplicates. |
| `noise[]` | object list | `{ id, kind: "white", seed }` or `{ id, kind: "clip", wav, segment }`. `note` is optional. |
| `clips[].id` | string | The clip id, for example `bench-01` or `human-speech-normal-1`. |
| `clips[].wav` | string | The WAV file. The path ends in `.wav`. |
| `clips[].segment` | object | Optional. `{ startMs, endMs }` in whole ms, with `endMs` more than `startMs`. No segment means the full file. |
| `clips[].text` | string | The reference transcript. Copy it from the source file. |
| `clips[].orderId` | string or null | The order ID that the speaker says, as digits, or `null`. |
| `clips[].speaker` | string | `human` or `synthetic`. |
| `clips[].source` | object | `{ kind: "bench", manifest, index }` or `{ kind: "audacity", labels, index }`. `index` starts at 1. |
| `roundTrip[].text` | string | An agent reply. The TTS gets its spoken form. |
| `roundTrip[].knownIds` | string list | The IDs that the spoken form speaks digit by digit. The list can be empty. |
| `roundTrip[].orderId` | string or null | The order ID of the reply, or `null`. |

The set has 27 clips (20 synthetic, 7 human), 198 reference words after normalization, 6 clips with an order ID (4 synthetic, 2 human), 2 noise sources and 7 round-trip rows.

### Keyless check

`loadSpeechSet` examines all rows before it throws. One `SpeechSetLoadError` lists all problems, one line for each problem. The function examines these items:

1. The file is JSON, and the schema accepts it.
2. Each WAV file is PCM16, mono, 16000 Hz.
3. Each segment ends at or before the end of its file.
4. A `bench` clip: the manifest has the clip `index`, and the manifest file is the `wav` of the row.
5. A `bench` clip: the manifest `text` and `expectedOrderId` are the `text` and the `orderId` of the row. The row has no segment.
6. An `audacity` clip: the label file of `<name>.wav` is `<name>.labels.txt` in the same folder, and it has the label `index`.
7. An `audacity` clip: the label start, end and text are the segment and the text of the row.
8. The text has 1 or more words after normalization. The IDs of the text are `[orderId]`, or none if `orderId` is `null`.
9. A noise segment has a power of more than 0. Each `knownIds` entry is in the text, and `orderId` is `null` or in `knownIds`.
10. The spoken form of a round-trip reply gives the same normalized words as the reply. Thus a perfect STT of the TTS input gives WER 0.

The `pnpm --filter @amadeus/evals test` command runs this check on the real file.

## Normalizer

`normalizeTranscript` changes the reference and the transcript in the same way. It does these steps in this sequence:

1. It applies Unicode NFKC.
2. It changes curly apostrophes to straight ones.
3. It changes the text to lower case.
4. It deletes all apostrophes. "what's" becomes "whats".
5. It deletes a period or a comma that has a letter or a digit on each side. "p.m." becomes "pm". "451,289" becomes "451289".
6. It replaces each other run of characters that are not letters or digits with one space.
7. It divides the text into tokens at spaces.
8. It replaces the words "zero" to "nine" with the digits "0" to "9".
9. It replaces "oh" or "o" with "0" when a neighbor token has only digits. It repeats this step until no token changes.
10. It joins each run of adjacent tokens that have only digits into one token.

Thus "1042", "1 0 4 2" and "one oh four two" all give the token "1042". A wrong ID is one error.

Known limits:

- A brand name in two words counts as 2 errors. "BlueDart" against "Blue Dart" is 1 substitution and 1 insertion.
- Contractions stay as they are. "whats" against "what is" counts as 2 errors.
- "3.5" becomes "35". "1042 2" becomes "10422". "9:39" becomes "939".
- "oh" next to a digit becomes "0". "oh one" becomes "01".
- Compound number words do not change. "ten forty two" can mean 1042 or 10 42. The 27 references have no compound number words.

The WER is `(S + D + I) / N`. N is the count of reference tokens, so the WER can be more than 1. The corpus WER of a group is `sum(S + D + I) / sum(N)`. It is the main number of each condition.

An order ID is a token with only digits and 3 or more digits. The transcript outcome is `correct` only if the IDs of the transcript are exactly the label ID. A transcript with the label ID and one more ID is `wrong`, because two IDs make the tool call ambiguous.

## Conditions and noise

`listSpeechConditions` gives `clean` first. Then it gives one condition for each noise source and each SNR, in the sequence of the file. The current file gives 7 conditions: `clean`, `white-20db`, `white-10db`, `white-5db`, `room-20db`, `room-10db` and `room-5db`.

`renderSpeechClip` adds `padMs` of silence before and after the speech. For a noise condition, it adds the noise at the SNR of the condition (`mixAtSnr` in `packages/audio`).

The SNR rule:

- The speech power is the mean power of the clip without the pads. Thus the pads do not change the SNR.
- The noise gain is `sqrt(speechPower / (noisePower * 10^(snrDb / 10)))`. The noise covers the full padded clip.
- If the peak of the mix is more than 0.99, all samples are multiplied by one factor. This keeps the SNR, and the PCM16 conversion clamps no sample.
- The SNR uses the power of the whole clip, not the active-speech level of ITU-T P.56. Short pauses in a human clip thus make the SNR on active speech a little higher than the nominal value.

The noise sources:

- `white`: uniform white noise from a seeded mulberry32 source (seed 20261222), 10000 ms. The samples are the same on each machine.
- `room`: the window from 0 to 5000 ms of `fixtures/audio/noise-only.wav` (fan and keyboard noise). The window stops before the loud part and before the throat clear at 6.59 s. The level of this file changes over time, so this noise is not stationary.

## Add a clip

1. Record the clip with `spikes/browser-capture` (16 kHz, mono, PCM16).
2. Put the WAV file in `fixtures/audio/`.
3. Label each utterance in Audacity. Export the labels of `<name>.wav` to `<name>.labels.txt` in the same folder. Write the transcript as the label text.
4. Add one row for each label to `clips` in `speech-set.json`. Copy `startMs`, `endMs` and `text` from the label file. Do not type the text again.
5. Set `orderId` to the ID that the speaker says, or `null`.
6. Run `pnpm --filter @amadeus/evals test`. If the keyless check reports a problem, correct the row.

Note: in `fixtures/audio/mid-pause.wav`, labels 2 and 3 ("My order number is", "1042") are one user turn for the turn-taking evals. The speech set keeps them as two clips, because each clip is one STT input. The app outcome of the clip "1042" alone is thus not the app outcome of the full turn.

## Run command

The root script `eval:speech` starts the command. Run it from the repo root. These 3 forms need no API key:

- `pnpm eval:speech` replays the transcripts from the cache, scores them and prints the speech report as Markdown.
- `pnpm eval:speech --plan` prints the plan of a live run and stops.
- `pnpm eval:speech --write` writes the report to `docs/speech-report.md` and prints one line.

The default mode is a replay from the transcript cache. It reads no API key and makes no provider call.

| Option | Effect |
| --- | --- |
| `--live` | Prints the plan first. Then gets each transcript that is not in the cache from the provider and adds it to the cache. Needs `DEEPGRAM_API_KEY`. |
| `--plan` | Prints the plan of a live run: the transcriptions, the minutes of audio and the TTS characters. Cannot be used with a different option. |
| `--write` | Writes the report to `docs/speech-report.md`, not to stdout. |
| `--pace=<n>` | Only with `--live`. The pace of the audio to the STT. `1` is real time, and `0` is no wait. The default is `--pace=1`. |
| `--limit=<n>` | Only with `--live`. Stops the live run after n new transcripts. n is an integer of 1 or more. |
| `--help` | Prints the usage text with the options and the exit codes. |

The live mode calls the provider only for a transcript that is not in the cache. If the cache has all transcripts, the live mode makes no provider call.

The live mode uses the Deepgram adapters of `apps/server/src/adapters/`. The STT model is `nova-3`, and the TTS model is the agent voice `aura-2-phoebe-en`. The STT client sends the audio of each clip at the pace of `--pace`. The STT client sends KeepAlive to the STT only, between two clips. The TTS client never sends KeepAlive.

The live run goes through the conditions in their sequence, and through all clips of each condition. Then it goes through the round-trip rows. For each row, it does one TTS request and one STT transcription.

## Transcript cache

The cache file of an STT provider and an STT model is `packages/evals/speech/transcripts/<provider>--<model>.json`. The present file name is `deepgram--nova-3.json`. This file is not present now, because no live run was done.

The cache has one entry for each clip or round-trip row, each condition, each provider and each model. The key of an entry is a SHA-256 hash. The hash includes the cache version, the item, the condition, the STT provider, the STT model and the STT input.

For a clip, the STT input is the SHA-256 of the rendered audio. Thus the key changes when the rendered audio changes. A change of the clip file, the segment, `padMs`, the noise or the SNR makes the entry out of date.

For a round-trip row, the key uses the TTS provider, the TTS model and the TTS text. The TTS audio is not a part of the key, because the run gets it only from the TTS.

A replay uses only an entry with the same key. A transcript that is not in the cache gets no score. An entry that is out of date gets no score. In the report, the condition of such a transcript shows `not complete`, and the command gives exit code 4.

The live mode writes the cache file after each new transcript. Thus a live run that stops keeps the transcripts that it got before the stop.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The report has all transcripts. |
| 1 | The speech set is not valid. |
| 2 | The command line is not correct. |
| 3 | The live run cannot start, or a provider call failed. |
| 4 | One or more transcripts are not in the cache, or the cache entry is out of date. |
| 5 | The cache file is not valid. |

Code 4 is the present result of `pnpm eval:speech` and of `pnpm eval:speech --write`, because no cache file is present. With code 4, the command also prints or writes the report. `pnpm eval:speech --plan` and `pnpm eval:speech --help` give code 0.

## Live steps

These steps need the API key `DEEPGRAM_API_KEY` in the `.env` file at the repo root. Vipin does them. An agent does not do them, because they make live provider calls.

Run these 3 commands from the repo root, in this sequence:

```
pnpm eval:speech --plan
pnpm eval:speech --live --limit=2
pnpm eval:speech --live --write
```

1. The first command prints the plan and makes no provider call. With no cache file, it printed these numbers: `Transcriptions: 196 (189 clips, 7 round-trip rows)`, `Audio of the clips: 10.08 min` and `TTS characters: 495`.
2. The second command is a probe. It gets 2 new transcripts, adds them to the cache file and stops. It gives exit code 4, because the cache does not have the other transcripts.
3. Read the 2 new transcripts of the probe. If they are not correct, stop and examine the STT client.
4. The third command gets the other 194 transcripts and writes the report to `docs/speech-report.md`. If it gives exit code 3, run it again. The cache keeps the transcripts of the first run.
5. If the third command gives exit code 0, put the cache file `packages/evals/speech/transcripts/deepgram--nova-3.json` and `docs/speech-report.md` into a commit.

These 2 optional items are not done:

- Groq Whisper on the same 189 items. The run command has no Groq provider now. Before a run, send 1 probe request to read the daily limit of Groq.
- 10 to 20 more human clips with order IDs, and 30 s of steady noise in place of the `room` window.
