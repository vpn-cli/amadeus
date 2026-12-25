# Barge-in in two stages: the resume event (server part)

Date: 2026-12-25. Status: the server part is done. The client part (task `resumeweb`) is not done.

## 1. Scope

Barge-in in two stages is item 3 of roadmap Phase 3 ([ROADMAP.md](ROADMAP.md#7-phase-3-turn-taking)). At the speech onset, the client pauses the playback. The interrupt is committed only when the speech is long enough. After a false interrupt, the playback continues.

This doc covers the server part only: the client event `resume` and row 45 of the session reducer. The client VAD keeps the barge-in authority ([ADR 0002](adr/0002-two-vads.md)). Thus the event goes from the client to the server.

The web client of today does not send `resume`. Thus each call of today has the same result as before this change.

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

An old client with the new server is compatible, because the old client does not send `resume`. Deploy the server change first. Deploy the client change (task `resumeweb`) after it.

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

- The client part in `apps/web` (task `resumeweb`): pause, commit and continue. No client sends `resume` today.
- The limit for a committed interrupt: the speech time after which the client sends `interrupt`. It is not selected.
- A count of false interrupts in `turn_metrics` or SQLite.
- A measurement of the false-interrupt rate.
- A measurement of real pause times for the maximum of 5000 ms.
- A voice test with a real microphone. It needs the client part, and only a human can do it.
