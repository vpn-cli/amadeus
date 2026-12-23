# Speech eval set

This folder holds the label file of the speech eval set: `speech-set.json`. The code is in `packages/evals/src/speech/`. No function of that code calls an STT or a TTS provider, and no test needs an API key.

Do not move this folder below `packages/evals/scenarios/`. The scenario loader reads each `*.json` file in that folder as a scenario.

## Purpose

The speech set measures the STT part of the agent. For each clip and each audio condition, a live run gets one transcript. The code then gives two outcomes:

1. The transcript outcome: the word error rate (WER) and the order-ID outcome of the transcript. These numbers measure the STT.
2. The app outcome: the order IDs that the server code gets from the same transcript (`extractOrderIdsFromUserText`, rules G20 and G21). This number measures what the agent can use.

The two outcomes can be different. For example, the transcript "order 1 0 4 2" has the correct ID for the transcript outcome. The server extractor gets only `"1"` from it, so the app outcome is not correct.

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

## Live steps

These steps need API keys. No command of this package does them now.

1. A later live task wraps the STT adapter in `ClipTranscriber` and the TTS adapter in `TextSynthesizer`.
2. Run Deepgram Nova-3 on 27 clips and 7 conditions: 189 transcriptions, about 10.1 min of audio with the pads.
3. Run the TTS round trip: 7 TTS requests with the agent voice `aura-2-phoebe-en`, then 7 STT transcriptions.
4. Optional: run Groq Whisper on the same 189 items. First send 1 probe request to read its daily limit.
5. Optional: record 10 to 20 more human clips with order IDs. Record 30 s of steady noise to replace the `room` window.
