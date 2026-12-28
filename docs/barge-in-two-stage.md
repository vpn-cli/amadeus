# Barge-in in two stages: the resume event (server part)

Date: 2026-12-25 (server part) and 2026-12-27 (client part). Status: the server part is done. The client part is done on the branch `feat/web-barge-in-two-stage`.

## 1. Scope

Barge-in in two stages is item 3 of roadmap Phase 3 ([ROADMAP.md](ROADMAP.md#7-phase-3-turn-taking)). At the speech onset, the client pauses the playback. The interrupt is committed only when the speech is long enough. After a false interrupt, the playback continues.

Sections 2 to 9 cover the server part: the client event `resume` and row 45 of the session reducer. Sections 10 to 14 cover the client part in `apps/web`. The client VAD keeps the barge-in authority ([ADR 0002](adr/0002-two-vads.md)). Thus the event goes from the client to the server.

The option of the client part is off by default. Then the web client stops the playback at the speech onset and sends `interrupt`, as before. It never sends `resume`.

## 2. The event

The event `resume` goes from the client to the server. The client sends it after a false interrupt, when it continues the playback of a turn. The schema is `ResumeEventSchema`, and the inferred type is `ResumeEvent`. Both are in `packages/protocol/src/events.ts`. The event is a member of `ClientJsonEventSchema`. `ServerJsonEventSchema` does not accept it.

| Field | Form | Description |
| --- | --- | --- |
| `type` | the literal `"resume"` | The name of the event. |
| `turn_id` | an integer, 1 or more | The turn whose playback continues. |
| `played_ms` | a number, 0 or more | The played audio of the turn at the pause, in ms. |
| `paused_ms` | a number, 0 or more | The time from the pause to the continuation, in ms. |

The fields `turn_id` and `played_ms` have the form of the same fields in `interrupt`. The event `interrupt` keeps its fields.

Vipin approved the event on 2026-12-24 (card contract-3). The approved text is in [contract proposal 3](contract-proposals.md#3-resume-event-for-false-interrupts).

The server file `apps/server/src/agent/handler.ts` gives each `resume` event to the session runtime. The runtime makes the reducer event `RESUME` with `turnId`, `playedMs` and `pausedMs`. The reducer events are in `apps/server/src/session/types.ts`.

## 3. Row 45 of the reducer

[DESIGN.md](DESIGN.md) section 3.3 has row 45 for the reducer event `RESUME`. The owner of the event is `playback`, as for row 26 (`PLAYBACK_DONE`) and row 27 (`INTERRUPT`). If the turn ID of the event is not the active turn, the event is stale.

| Case | Result of row 45 |
| --- | --- |
| `IDLE` | The state does not change. The reducer ignores the event and gives no effect. |
| `LISTENING` | The state does not change. No turn is active, so the event is stale. The reducer logs `stale_event`. |
| `ENDED` | The state does not change. The reducer ignores the event and gives no effect. |
| A clip turn in `SPEAKING` | The state does not change. The reducer ignores the event and gives no effect. This includes the goodbye clip. |
| A turn ID that is not the active turn, in `THINKING` or `SPEAKING` | The state does not change. The event is stale, and the reducer logs `stale_event`. |
| `THINKING` before the ack (`ackSentForTurn` is false) | The state does not change. The event is stale, and the reducer logs `stale_event`. |
| `THINKING` after the ack started | The turn continues, with no `abort_turn` effect. The server logs `false_interrupt` with `playedMs`, `pausedMs` and `pausedMsCapped`. |
| `SPEAKING` with a reply turn | The turn continues, with no `abort_turn` effect. The server logs `false_interrupt` with `playedMs`, `pausedMs` and `pausedMsCapped`. |

In each case, row 45 gives no `abort_turn`, `commit_agent_turn`, `flush_turn_metrics`, `send_turn_metrics`, `send_state`, `schedule_timeout` or `cancel_timeout` effect. The table test examines this rule for each `resume` event.

The log `false_interrupt` has the level info. The field `playedMs` is the value of the client. The field `pausedMs` is the value after the maximum of section 4. The field `pausedMsCapped` is true only when the value of the client is more than the maximum.

A capture from the playback can be open at the `resume` event. If its speech ended, the reducer discards the capture. If the capture holds a final text, the reducer also logs `held_final_discarded`. If its speech did not end, the capture stays.

While the ack plays (`ackPlaying`), the reducer adds `pausedMs` to `ackPausedMs`. The sum is 5000 ms at most. Then row 44 moves `ack_end` later. At `TIMEOUT(ack_end)`, if `ackPausedMs` is more than 0, the reducer schedules `ack_end` again with a delay of `ackPausedMs`. It sets `ackPausedMs` to 0, and `ackPlaying` stays true. Row 23 (`FIRST_AUDIO`) also sets `ackPausedMs` to 0. If the ack ended before the event, `ackPausedMs` stays 0.

## 4. The maximum of paused_ms

The client gives `paused_ms`, so the server does not trust the value. The constant `RESUME_PAUSED_MS_MAX` in `apps/server/src/session/reducer.ts` is 5000 ms. For each `resume` event, the reducer applies this maximum to `pausedMs`. A value of 5000 ms stays 5000 ms, and `pausedMsCapped` is false. A value of more than 5000 ms becomes 5000 ms, and `pausedMsCapped` is true.

The pause time that the reducer keeps for `ack_end` (`ackPausedMs`) is also 5000 ms at most. This limit applies after each `resume` event of the turn. Thus a wrong value of the client moves `ack_end` later by 5000 ms at most.

`RESUME_PAUSED_MS_MAX` is a constant of the code. It is not a config value, and no environment variable changes it. No measurement of real pause times selected the value.

## 5. What does not change

- Rows 8 (`VAD_SPEECH_CONFIRM`), 26 (`PLAYBACK_DONE`) and 27 (`INTERRUPT`) keep their effects. The text of these rows in `docs/DESIGN.md` does not change.
- After a `resume` event, rows 26 and 27 give the same effects and the same state as with no `resume` event. The table test shows this.
- The client of today sends `interrupt` at the speech onset, and the server aborts the turn as before.
- `TurnMetricsEventSchema` and `PROTOCOL_VERSION` do not change.
- The change adds no config value and no pipeline stage. Thus `apps/server/src/metrics/turn-timer.ts` gets no new mark.
- The echo mode (`apps/server/src/echo/handler.ts`) ignores `resume`, as it ignores `interrupt`. In the handler test, the echo call gets `resume`, has no error and ends with the code 1000.
- Row 45 uses only the state and the fields of the event. Thus the reducer stays pure.
- The change adds no async operation. The turn keeps its present `AbortSignal`.

## 6. Deploy sequence

The server change must be live before a client sends `resume`. An older server does not accept the event. It sends the error `bad_message` and closes the WebSocket with the code 1002 ([contract proposal 3](contract-proposals.md#3-resume-event-for-false-interrupts)).

The new server also refuses a `resume` event with a field that is not correct, for example a negative `paused_ms`. It sends `bad_message` and closes the WebSocket with the code 1002. The handler test shows this.

An old client with the new server is compatible, because the old client does not send `resume`. Deploy the server change first. Deploy the client change (section 10) after it.

## 7. Check with no UI

Run these 2 commands from the repo root. Each command exits with the code 0 when all of its tests pass.

1. `pnpm -C apps/server exec vitest run src/session/reducer.row-45.test.ts`
   This is the table test of row 45 in each state. It also tests the maximum of `pausedMs`, row 44 with `ackPausedMs`, and rows 26 and 27 after a `resume` event.
2. `pnpm -C apps/server exec vitest run src/agent/handler.resume.test.ts`
   This is the handler test. A call with the fake adapters gets speech in the playback and then `resume`. The turn ends with the `outcome` ok and `interrupted` false. The stored agent text is complete. The file also tests a `resume` with no active turn, a negative `paused_ms` and the echo mode.

The handler test uses the fake adapters. The table test calls the pure reducer and uses no adapter. No test needs an API key, and no test makes a live call to a provider.

## 8. Limits

- A capture from the playback whose speech is not ended at the `resume` event stays open.
- The reducer does not limit the number of `resume` events in a turn. Each `resume` event of the active reply turn gives one more `false_interrupt` log.
- The call record does not store a pause. Only the server log has the false interrupt.
- The value 5000 ms does not come from a measurement of real pause times.
- `PROTOCOL_VERSION` stays 1. Thus a client cannot know from `session_ready` if the server accepts `resume`.

## 9. Work that is not done

- The default of the option of the client part. It stays off until a human selects the default (section 14).
- The limit for a committed interrupt: the speech time after which the client sends `interrupt`. It is not selected.
- A count of false interrupts in `turn_metrics` or SQLite.
- A measurement of the false-interrupt rate.
- A measurement of real pause times for the maximum of 5000 ms.
- A voice test with a real microphone. It needs the client part, and only a human can do it.

## 10. The client part

The client part is in `apps/web/src/call/` and `apps/web/src/audio/`. It has 3 actions: pause, commit and continue. The server code does not change.

### 10.1 The decision function

The pure function `decideBargeIn` in `apps/web/src/call/barge-in.ts` gives the decision. It has no I/O, no clock and no timer.

Its inputs are the state, one event and the commit limit in ms. The state is `playing`, or `paused` with the time of the onset. Each event has a time in ms.

| Event | Source |
| --- | --- |
| `onset` | The speech onset of the client VAD (`onSpeechRealStart`). |
| `speech_end` | The speech end of the client VAD (`onSpeechEnd`). |
| `time` | The commit timer of the controller. It fires at the commit limit after the onset. |

The speech time is the time of the event minus the time of the onset. The outputs are `pause`, `commit`, `continue` and `none`.

| State | Event | Output | Next state |
| --- | --- | --- | --- |
| `playing` | `onset` | `pause` | `paused` |
| `playing` | `speech_end` or `time` | `none` | `playing` |
| `paused` | `onset` | `none` | `paused`, with the time of the first onset |
| `paused` | `speech_end`, speech time less than the limit | `continue` | `playing` |
| `paused` | `speech_end`, speech time equal to the limit or more | `commit` | `playing` |
| `paused` | `time`, speech time less than the limit | `none` | `paused` |
| `paused` | `time`, speech time equal to the limit or more | `commit` | `playing` |

### 10.2 Pause

At the speech onset, the controller first makes the echo test ([DESIGN.md](DESIGN.md), section 12, "Echo guard"). An echo gives no pause. For all other speech, it sets the playback gain to 0 and sends `pause` to the playback worklet. The worklet stops the playback and keeps the audio that it did not play. It replies `paused` with the played samples of the turn.

In the pause, the worklet gives silence. It counts no played samples and no underruns. Thus `played_ms` does not include the time of the pause.

Audio of the paused turn that arrives in the pause goes to the ring buffer of the worklet. The upper bound of the kept audio is the ring capacity. It is 48000 samples at 24 kHz, thus 2000 ms (`RING_CAPACITY_SAMPLES` in `apps/web/src/audio/jitter-buffer.ts`).

If a push in the pause does not fit in the free capacity, the ring refuses the full push and keeps its audio. The worklet then sends `pause_overflow`, one time for each pause. The controller commits the interrupt at once, before the commit limit.

A second onset in the pause changes nothing. The commit limit still counts from the first onset.

If the playback of the turn ends in the pause, the client does not send `playback_done` in the pause. It sends `playback_done` after a continue, when the playback ends. After a commit, it does not send `playback_done`.

### 10.3 Commit

The controller commits the interrupt in these 3 cases:

- The commit timer fires at the commit limit.
- A speech end comes at the commit limit or after it.
- The worklet sends `pause_overflow`.

At the commit, the controller sends `interrupt` to the worklet. The worklet removes the kept audio and replies `interrupted` with the played samples. The client then sends `interrupt` to the server, as the one-stage barge-in does.

The `played_ms` of this `interrupt` is the played audio at the pause. It does not include the time of the pause, because the worklet counts no samples in the pause.

`detect_to_stop_ms` keeps its definition: the time from the detection of the speech to the stop of the playback. With the option on, the stop of the playback is the pause. Thus the commit limit is not a part of `detect_to_stop_ms`.

### 10.4 Continue

If the speech ends before the commit limit, the controller continues the playback. It sends `resume` to the worklet. If the output is not muted, it sets the playback gain back to 1. The worklet starts again at the first sample that it did not play.

Then the client sends the event `resume` to the server. The event passes `ResumeEventSchema` of `packages/protocol`. It has these fields:

- `turn_id`: the paused turn.
- `played_ms`: the played audio of the turn at the pause, in ms. It does not include the time of the pause.
- `paused_ms`: the time from the pause to the continuation, in ms.

The server logs `false_interrupt`, and the turn continues (section 3).

### 10.5 Other cases

- If audio of a different turn arrives in the pause, the pause ends. The client sends no message for the paused turn.
- If the call ends, the socket closes or the page unmounts in the pause, the controller stops the commit timer. It sends no `interrupt` and no `resume`.
- The client VAD keeps the barge-in authority ([ADR 0002](adr/0002-two-vads.md)). The server makes no decision about the pause.

## 11. The option and the commit limit

The option and the commit limit are parameters of the page URL, as `?orb=webgl` is. This is an example with the value of the e2e: `?bargein=two-stage&bargein_commit_ms=800`.

- `bargein=two-stage` sets the option on. The short form in this doc is `?bargein=two-stage`.
- `bargein_commit_ms` is the commit limit: the speech time in ms that commits an interrupt. It must be an integer from 1 to 5000.

The maximum 5000 ms is equal to the maximum of `paused_ms` on the server (section 4). The function `resolveBargeInConfig` in `apps/web/src/call/barge-in.ts` reads the 2 parameters.

If `bargein_commit_ms` is absent or not valid, the client uses one stage. The code has no default commit limit.

The default of the option is off. Then the client stops the playback at the speech onset and sends `interrupt`, as before. It never sends `resume`. A test of the controller shows that each message and each time mark is equal to the one-stage barge-in.

No production value of the commit limit is selected. The e2e uses `bargein_commit_ms=800`. This value is for the e2e only, and no measurement of false interrupts selected it.

## 12. Measured numbers

Date: 2026-12-27. The barge-in e2e ran 4 times: 2 runs with the option off and 2 runs with the option on. Each run had the exclusive lock of the shared check tool. Thus no other check ran at the same time.

The e2e plays a reply turn in headless Chromium with the fake adapters of the server. A fake microphone file gives the speech of the caller.

- `onset_to_stop_ms` is the time from the speech onset in the microphone audio to the stop of the playback.
- With the option on, `onset_to_stop_ms` is the time from the onset to the pause. The e2e also gives this time as `onset_to_pause_ms`.
- `onset_to_commit_ms` is the time from the onset to the commit of the interrupt. Only the trials with a long speech have it.

With the option off, each run has 10 trials. With the option on, each run has 15 trials. 10 trials have a long speech (commit), and 5 trials have a short sound of 200 ms (continue).

| Run | Command | Median of `onset_to_stop_ms` (ms) | p90 of `onset_to_stop_ms` (ms) | n |
| --- | --- | --- | --- | --- |
| Option off, run 1 | `pnpm --filter @amadeus/web test:e2e:bargein` | 113.0 | 123.3 | n = 10 trials |
| Option off, run 2 | `pnpm --filter @amadeus/web test:e2e:bargein` | 113.2 | 122.9 | n = 10 trials |
| Option on, run 1 | `pnpm --filter @amadeus/web test:e2e:bargein --two-stage` | 112.9 | 123.1 | n = 15 trials |
| Option on, run 2 | `pnpm --filter @amadeus/web test:e2e:bargein --two-stage` | 112.7 | 122.9 | n = 15 trials |

With the option off, the median of `onset_to_stop_ms` is 113.0 ms in run 1 and 113.2 ms in run 2. Each run has n = 10 trials. The rule of the harness is a median of 300 ms or less. Both runs pass the rule.

With the option on, the e2e gives 2 times: from the onset to the pause, and from the onset to the commit.

| Run | Median of `onset_to_pause_ms` (ms) | p90 of `onset_to_pause_ms` (ms) | n | Median of `onset_to_commit_ms` (ms) | p90 of `onset_to_commit_ms` (ms) | n |
| --- | --- | --- | --- | --- | --- | --- |
| Option on, run 1 | 112.9 | 123.1 | n = 15 trials | 913.5 | 923.8 | n = 10 trials |
| Option on, run 2 | 112.7 | 122.9 | n = 15 trials | 911.9 | 924.3 | n = 10 trials |

The commit timer starts at the detection of the onset. Thus `onset_to_commit_ms` is near the time to the pause plus the commit limit of 800 ms.

| Run | `detect_to_stop_ms` median (ms) | `detect_to_stop_ms` p90 (ms) | n |
| --- | --- | --- | --- |
| Option off, run 1 | 0.2 | 0.3 | n = 10 trials |
| Option off, run 2 | 0.2 | 0.2 | n = 10 trials |
| Option on, run 1 (long speech only) | 0.2 | 0.3 | n = 10 trials |
| Option on, run 2 (long speech only) | 0.3 | 0.4 | n = 10 trials |

The trials with a short sound give the continue line of the e2e. In each option-on run, all 5 trials paused and sent `resume` (n = 5 trials in each run). No trial sent `interrupt`. Each turn had the outcome ok, and the server logged `false_interrupt`.

| Run | `paused_ms` median (ms) | `paused_ms` p90 (ms) | n |
| --- | --- | --- | --- |
| Option on, run 1 | 351.0 | 368.3 | n = 5 trials |
| Option on, run 2 | 350.9 | 369.1 | n = 5 trials |

In the trials with a long speech, each trial sent `interrupt` and no `resume` (n = 10 trials in each option-on run). Each turn had the outcome interrupted.

These runs do not select a commit limit. The e2e has one short sound and one long speech, and no labeled clips of real false interrupts.

## 13. Check of the client part

Run these commands from the repo root. Each command exits with the code 0 when all of its tests pass. No command needs an API key, and no command makes a live call to a provider.

1. `pnpm -C apps/web exec vitest run src/call/barge-in.test.ts`
   This is the table test of `decideBargeIn`, with the time as a parameter. It also tests the URL option.
2. `pnpm -C apps/web exec vitest run src/call/controller.two-stage.test.ts`
   These tests use a fake WebSocket, fake timers and a fake playback node. They cover a short sound, a long speech, a second onset in the pause and the end of the playback in the pause. They also cover `pause_overflow`, and the option off.
3. `pnpm -C apps/web exec vitest run src/audio/jitter-buffer.test.ts`
   These tests cover the pause and the continuation of the ring buffer, and the upper bound of the kept audio.
4. `pnpm -C apps/web exec vitest run src/audio/playback.worklet.test.ts`
   These tests cover the messages `pause`, `resume`, `paused` and `pause_overflow` of the playback worklet.
5. `pnpm --filter @amadeus/web test:e2e:bargein`
   This is the barge-in e2e with the option off. The median of `onset_to_stop_ms` must be 300 ms or less.
6. `pnpm --filter @amadeus/web test:e2e:bargein --two-stage`
   This is the barge-in e2e with the option on and `bargein_commit_ms=800`. A short sound continues the playback, and a long speech commits the interrupt.

The 2 e2e commands need Chromium from Playwright. CI does not run them.

## 14. Human steps

Only a human can do these 3 steps. Do them in this sequence.

1. Do a voice test in Chrome with the option on and a test value of `bargein_commit_ms`. Say a short acknowledgement, cough one time, and then interrupt the agent with real speech. Listen to each result. After the acknowledgement and the cough, the playback must continue. After the real interrupt, the playback must stop.
2. Select the production value of the commit limit `bargein_commit_ms`. It needs labeled clips of false interrupts and real interrupts. The e2e value 800 ms is not a production value.
3. Select the default of the option. The default is off (one stage) until this decision.
