# Findings of live call 1

This document gives the findings of live call 1. The call was on 2026-12-24, in the session `6c7ebd54-3570-4e5f-9a9b-935bca170206`. It used the real adapters: Deepgram Nova-3 STT, Groq `qwen/qwen3.8-27b` LLM and Deepgram Aura-2 TTS.

- Finding A: after a pause in a sentence, the audio sink dropped the audio of the turn, and the turn got a TTS timeout.
- Finding B: after a TTS failure, the caller heard a clip that said that the agent did not hear the caller.
- Finding C: for one interrupted turn, the call record and the database had two different values of `played_ms`.

## Finding A: TTS timeout after a pause in a sentence

The symptom: turn 5 got the error code `tts_timeout` with the message `tts_first_audio`. The caller heard no reply for turn 5. The turn had a tool call (`get_order_status`, 272 ms) and an LLM first token after 292 ms (n = 1 turn).

The cause:

1. The caller made a pause in a sentence, and the reducer started the reply turn.
2. Then the caller spoke again. The reducer aborted the turn and started it again with the same turn id (Row 8, abort and merge).
3. At the abort, `PacedAudioSink.abortTurn` put the turn id in the set of aborted turns of the sink. The sink kept the id there after the new start.
4. Thus the sink dropped the ack clip and the reply of the turn. The client got no audio of turn 5.
5. The runtime sends the event `FIRST_AUDIO` only when the sink sends the first reply frame. Thus the timer `tts_first_audio` stopped the turn.

The evidence (the server log and `GET /sessions/:id` of the call, n = 1 turn):

- The LLM requests of turn 5 have the numbers 8 and 9 (`reqGen`). The request of turn 4 has the number 5. The gap agrees with an abort and a new start of turn 5.
- `ack_audio_ms` of turn 5 is `null`. The two other turns with a tool call (turns 2 and 7) have a value.
- The TTS adapter gave first audio after 120.6 ms. Thus the TTS adapter gave its audio in time.

The fix: the sink has a new method `openTurn`. It removes the turn id from the set of aborted turns, and the audio of the turn goes to the client again. The runtime calls `openTurn` at the effect `create_turn_abort`, when the turn starts again.

The test: `apps/server/src/runtime/turn-merge-audio.test.ts`. It aborts and merges a turn with a tool call and a turn with no tool call. It makes sure that the client gets the audio of the turn, and that no error occurs. The test uses the fake adapters and needs no API key.

## Finding B: fallback clip by the stage of the error

After the error of finding A, the caller heard the present fallback clip (`FALLBACK_CLIP_TEXT`). That clip says that the agent did not hear the caller. But the STT had the correct text of the caller.

Now the stage of the error selects the cause of the fallback clip. The function `fallbackCauseForStage` gives the cause. The function `selectFallbackClipVariant` selects the clip from the cause.

| Stage of the error | Cause | Clip |
| --- | --- | --- |
| `stt`, and each failure in the state LISTENING | `not_heard` | The present clip (`FALLBACK_CLIP_TEXT`) |
| `llm`, `tool` or `tts` | `agent_error` | The agent error clip (`AGENT_ERROR_CLIP_TEXT`) |

The text of `AGENT_ERROR_CLIP_TEXT` is "Sorry, I had a problem on my side. Could you say that again?". The audio of the agent error clip is the file `apps/server/src/assets/clips/fallback-error.pcm`.

That file is not in the repo. Until the file is there, the present clip and its text play for each cause. The stored text of a clip turn agrees with the audio that plays.

The fake adapters always use the present clip. The factory loads the agent error audio (`loadAgentErrorClip`) only when the TTS provider is Deepgram.

The tests:

- `apps/server/src/session/reducer.fallback-cause.test.ts` gives the cause for each stage of the error.
- `apps/server/src/runtime/fallback-clip.test.ts` gives the audio and the text of the clip for each cause. It also examines a runtime with no agent error audio.

## Finding C: one rule for played_ms

For the interrupted turn 2 of live call 1, the record had `played_ms` 2864 ms. The database had 2117.83 ms (n = 1 turn). The difference is the ack clip of 746.17 ms.

The cause: for an interrupt in the state SPEAKING, the reducer stored the reply time of a turn with an ack clip. The reply time is the client value minus the time of the ack clip. For an interrupt in the state THINKING, the reducer stored 0. The call record stored the client value.

The rule: `played_ms` is the value that the client gave, and the time of the ack is a part of it. The record, the column `turns.played_ms` and `GET /sessions/:id` hold the same value. This rule applies to an interrupted reply turn and to a reply turn that plays to its end.

The limit: the database stores a clip turn (a fallback clip or the goodbye clip) before playback. Thus its `played_ms` is `null` in the database, and only the record has the value.

The test: `apps/server/src/record/played-ms-rule.test.ts`. For more data, see [call-record.md](call-record.md), section `Barge-in`.

## Human steps

These steps need Vipin. They need a key or a person who listens.

1. Make the audio file of the agent error clip. Run the script `apps/server/scripts/gen-clips.ts` with tsx from the folder `apps/server`. Give the arguments `--only fallback_error`. Before the run, put the variable `DEEPGRAM_API_KEY` in the shell. The run makes one live TTS request.
2. Listen to the new clip. If the clip is correct, commit the file.
3. Make a second live call. Say a sentence with a pause in the middle. Interrupt a reply that has an ack. Then compare `played_ms` in the record and in `GET /sessions/:id`.

## Not done

- The audio file `apps/server/src/assets/clips/fallback-error.pcm` of the agent error clip. It needs a live TTS request.
- The second live call. It needs a person and the keys.
- `played_ms` of a clip turn in the database. It stays `null`.
