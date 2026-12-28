# Call record

## Goal

The call record is an optional local audio record of each agent-mode call. It is the server part of the call inspector (roadmap Phase 2).

When the record is on, the server writes the mic audio and the agent audio of each call to WAV files. A JSON file gives the offsets of each turn in the two files.

The files contain the voice of the caller. Keep them only as long as you need them. Delete them when you do not need them. See [Delete the records](#delete-the-records).

## Config values

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `CALL_RECORD` | `on` or `off` | `off` | When the value is `off`, the server writes no audio file and has no record route. |
| `CALL_RECORD_DIR` | A folder path | `apps/server/data/call-records` | The folder of the records. A relative path starts at the repo root. |

`.env.example` lists the two variables. An empty value gives the default. A `CALL_RECORD` value that is not `on` or `off` stops the server at start.

The default folder `apps/server/data/call-records` is below `apps/server/data/`, which is in `.gitignore`. Thus git does not track the records.

When the record is on, the server logs `call_record_on` with the folder at start. The server makes the folder when it writes the first file of a call.

## Files of a call

The session ID is the ID that `POST /sessions` gives. Each call has 3 files in the record folder:

| File | Content |
| --- | --- |
| `<session ID>.mic.wav` | The mic audio from the client: PCM16LE, mono, 16 kHz. |
| `<session ID>.agent.wav` | The agent audio that the server sent: PCM16LE, mono, 24 kHz. |
| `<session ID>.json` | The manifest: the state of the record and the offsets of each turn. |

The server writes the JSON file last. A record is complete when its JSON file is there.

Each WAV file starts with a header with a data length of 0. At the end of the call, the server writes the header again with the real data length. Then it writes the JSON file through a `.tmp` file and a rename.

The two WAV files still have separate time lines. The mic file has each 640 B mic frame that the server accepted, from the first frame after `session_ready`. The agent file has only the audio that the server sent, with no silence between turns. The field `agent_at_mic_ms` of each turn puts the start of the agent audio of the turn on the time line of the mic file.

## Fields of the JSON file

The zod schema `CallRecordManifestSchema` in `packages/protocol/src/events.ts` defines the JSON file. Its type is `CallRecordManifest`. The server and the web client use this one schema.

The recorder in `apps/server/src/record/call-recorder.ts` builds the JSON file from the type `CallRecordManifest`. The tests of the recorder parse each file that it writes with `CallRecordManifestSchema`. The inspector page reads the JSON file with `CallRecordManifestSchema.safeParse`.

| Field | Value |
| --- | --- |
| `version` | `1`. |
| `session_id` | The session ID of the call. |
| `status` | `complete`, or `truncated` when the record stopped before the end of the call. |
| `stop_reason` | `null`, `queue_overflow` or `write_error`. It is `null` when `status` is `complete`. |
| `end_reason` | The end reason of the call, `server_shutdown`, or `null` when the server has no end reason. |
| `mic` | The data of the mic file. |
| `agent` | The data of the agent file. |
| `turns` | One item for each turn, in the sequence of the turn IDs. |

The end reasons of a call are `user_end_call`, `silence_timeout`, `max_duration`, `ws_drop`, `protocol_error` and `internal_error`.

In the schema, `end_reason` is any string or `null`. Thus a file stays valid when a new end reason is added to the server.

The objects `mic` and `agent` have these fields:

| Field | Value |
| --- | --- |
| `file` | The file name, for example `<session ID>.mic.wav`. |
| `sample_rate` | `16000` for `mic` and `24000` for `agent`. |
| `channels` | `1`. |
| `bytes` | The count of PCM bytes in the file, without the 44 B header. |
| `duration_ms` | The duration of the audio in the file, in ms. |

Each item of `turns` has these fields:

| Field | Value |
| --- | --- |
| `turn_id` | The turn ID. |
| `mic` | `{ start_ms, end_ms }` in the mic file, or `null`. |
| `agent` | `{ start_ms, end_ms }` in the agent file, or `null`. |
| `played_ms` | The time in ms that the client played of the agent audio of the turn, or `null`. |
| `interrupted` | `true` when the client stopped the agent audio for a barge-in. |
| `agent_at_mic_ms` | The position in the mic file, in ms, when the recorder accepted the first agent frame of the turn. It is `null` for a turn with no agent audio. A file of an older server does not have this field. |

The field `agent_at_mic_ms` is optional in the schema. A file of version 1 without it stays valid.

When `agent_at_mic_ms` is a number, the inspector plays the caller audio and the agent audio of the turn on one time line. The agent audio starts when the caller audio reaches the position `agent_at_mic_ms`. The inspector shows this replay only when it has the 2 WAV files of the record. An old file has no `agent_at_mic_ms`, so the inspector keeps the present replay of one file at a time. When the value is `null`, the inspector also keeps the present replay. [call-inspector.md](call-inspector.md) gives the steps of this replay.

### Rules for the offsets

All offsets are in ms from the start of the audio data of the file. Each offset is between 0 and the `duration_ms` of its file.

- `mic.start_ms` is the mic frame number of the start of speech, multiplied by 20 ms. If the turn has more than one start of speech, the first one counts.
- `mic.end_ms` is the mic frame number of the end of speech plus 1, multiplied by 20 ms. If the turn has more than one end of speech, the last one counts.
- This rule also applies to a turn with no transcript, for example an echo, or a short sound while the agent thinks or speaks.
- If the turn has a start of speech but no end of speech, `mic.end_ms` is the end of the mic file.
- `mic` is `null` when the turn has no start of speech, for example a turn with only agent audio.
- `agent.start_ms` is the count of agent bytes before the first frame of the turn, divided by 48. The agent file has 48 bytes in each ms.
- `agent.end_ms` is the count of agent bytes through the last frame of the turn, divided by 48.
- `agent` is `null` when the server sent no agent audio for the turn.
- `agent_at_mic_ms` is the count of accepted mic bytes before the first accepted agent frame of the turn, divided by 32. The mic file has 32 bytes in each ms.
- `agent_at_mic_ms` is not more than the `duration_ms` of the mic file.
- `agent_at_mic_ms` is the send time on the server, not the play time at the client. The record does not add the playback delay of the client.
- `agent_at_mic_ms` is `null` when the server sent no agent audio for the turn. A turn that stops by a barge-in keeps the value of its first agent frame.

The mic frame number starts at 0 for the first frame after `session_ready`. Each mic frame is 20 ms of audio.

### Barge-in

The agent file has all audio that the server sent. After a barge-in, this is more than the audio that the client played.

The field `played_ms` is the time that the client played. The client gives this value at the end of playback or in its interrupt message. Only the first value of a turn counts. Thus the played part of a turn is from `agent.start_ms` to `agent.start_ms` plus `played_ms`.

`played_ms` is `null` when the client gave no value for the turn. It is also `null` for a turn with no agent audio.

The value counts all agent audio of the turn. The time of an ack is a part of it.

For a reply turn, the database and the API hold the same value as the record. The column `turns.played_ms` and the field `played_ms` of `GET /sessions/:id` hold it. This rule applies to an interrupted turn and to a turn that plays to its end. The test `apps/server/src/record/played-ms-rule.test.ts` examines the two cases.

There is one limit. The database stores a clip turn (a fallback clip or the goodbye clip) before playback. Thus its `played_ms` is `null` in the database, and only the record has the value.

## Write queue

The frame path does not wait for the disk. Each mic frame and each agent frame goes into a queue in memory. One async loop writes the queue to the files, one chunk at a time.

The queue has a bound of 4 MiB for each call. The bound is the count of bytes in the queue that the loop did not write yet.

If a frame makes the queue larger than the bound, the record of that call stops. These things occur:

1. The server logs `call_record_queue_overflow` one time, at the error level.
2. The record accepts no more audio and no more turn data for that call.
3. The loop writes the chunks that are already in the queue.
4. At the end of the call, the server writes the files with `status` `truncated` and `stop_reason` `queue_overflow`.

The call continues with no change.

If a file write fails, the record of that call also stops. The server logs `call_record_write_failed`, and `stop_reason` is `write_error`.

The bound is the option `maxQueueBytes` of the recorder, with a default of 4 MiB. It is not an environment variable.

## Ends of a call

The files of a call are complete after each of these ends:

- User end: the caller ends the call.
- Timeout: the silence timeout or the maximum duration of a call.
- WebSocket drop: the WebSocket connection closes before the end of the call.
- Server shutdown: the server stops while the call is open.

At a server shutdown, the server waits until the files of each open call are complete. Then it stops. At a shutdown, the server also closes the WebSocket connection of each open call. Thus the `end_reason` of such a call is `ws_drop` or `server_shutdown`. The value is `server_shutdown` only when the call did not end before the server closes its record.

If the server process stops without a shutdown, the files of an open call stay incomplete. In this case, the call can have WAV files but no JSON file. The automatic delete rule never deletes such files. A person removes an incomplete record by hand.

## Routes

The server has 3 read-only routes for the record:

| Route | Response |
| --- | --- |
| `GET /sessions/:id/record` | The JSON file, as `application/json`. |
| `GET /sessions/:id/record/mic.wav` | The mic file, as `audio/wav`. |
| `GET /sessions/:id/record/agent.wav` | The agent file, as `audio/wav`. |

The routes have these rules:

- If `:id` is not a UUID, the route gives 400 with the error `bad_request`.
- If the server has a token secret and the request has no valid token, the route gives 401 with the error `invalid_session_token`.
- If the JSON file of the session is not there, each route gives 404 with the error `not_found`. This is true for an unknown ID and for a call that is open.
- If the WAV file is not there, the WAV route gives 404.
- A different file name after `/record/` gives 404.

Each route makes the file path only from the session ID and the record folder. Thus a request cannot read a file outside the record folder.

The routes exist only when `CALL_RECORD` is `on`. When the record is off, the server does not register them, and a request gets 404.

With a value in `SESSION_TOKEN_SECRET`, each route needs the session token of `POST /sessions` in the query: `?token=<token>`. A read is possible only in the life of the token. See [abuse-protection.md](abuse-protection.md).

The token check comes after the 400 check of the ID form and before each read of the disk. It also comes before the check of the file name. Thus a 401 does not show if a record exists.

When the server has no token secret, the routes have no authentication. Then each client that can connect to the server can read the voice of the caller. Do not open the server port to a network that you do not trust.

## Limits

- Only agent-mode calls get a record. Echo-mode calls get no record.
- The server deletes old records only when `DATA_RETENTION_DAYS` is more than 0. The default is 0. See [Delete the records](#delete-the-records).
- The record has no database table, and `GET /sessions/:id` does not show it.
- The inspector page in `apps/web` is not part of this work. [call-inspector.md](call-inspector.md) describes that page.

## Delete the records

### Automatic delete rule

The config value `DATA_RETENTION_DAYS` gives the count of days that the server keeps the data of a call. The default is 0, and 0 is off. With 0, the server deletes nothing.

The value must be an integer of 0 or more, written with digits only. An empty value gives the default. A wrong value stops the server start with a config error. `.env.example` lists the variable.

When the value is more than 0, the server runs the first sweep after the server is ready. Then it runs one sweep each hour (3600000 ms) after the end of the sweep before.

A sweep runs on the main thread of the server, also during a live call. A delete transaction of SQLite is synchronous, so it stops the event loop for its full time. Thus the sweep deletes the rows in short batches of 10 sessions (`RETENTION_DELETE_BATCH_SIZE`). Before each batch, the sweep gives one turn to the event loop.

While a voice call is open on `/ws/voice`, the sweep deletes no more rows. Its summary line then has the field `rows_postponed: true`. The next sweep deletes these rows. If a call is open at each sweep, the expired rows stay until a sweep finds no open call. The file deletes continue during a call, because they do not stop the event loop.

The batch time was measured on the development laptop, with a file database in WAL mode and 500 calls of 20 turns in each sweep:

- The median batch time was 5.3 ms (n = 150 batches in 3 sweeps).
- 25 batches took more than 20 ms, with a maximum of 149.6 ms (n = 150 batches). These batches also ran the automatic WAL checkpoint of SQLite.
- A test run without the automatic checkpoint gave a maximum batch time of 18.1 ms (n = 150 batches in 3 sweeps).
- A full sweep took 750 to 822 ms (n = 3 sweeps).
- Before the batches, one transaction deleted the 500 sessions and took 505 to 579 ms (n = 3 sweeps).

At a server shutdown, the server stops the timer of the sweep. It also stops a sweep that runs: that sweep deletes no more rows or files after its current batch. The server waits for the end of that sweep for a maximum of 2000 ms (`RETENTION_STOP_TIMEOUT_MS`). Then it closes the call records and the database.

If the sweep does not end in 2000 ms, for example because of a slow disk, the server logs one warning line `data_retention_stop_timeout`. Then it continues the close. A stopped sweep makes no more database calls, so it does not use the closed database.

The limit of a sweep is the wall time of the sweep minus `DATA_RETENTION_DAYS` multiplied by 86400000 ms. An item is expired when its time is older than the limit. An item with a time exactly at the limit is not expired.

The sweep uses these rules:

- A `sessions` row with a value in `ended_at` is expired when `ended_at` is older than the limit.
- A `sessions` row with no value in `ended_at` is expired when `started_at` is older than the limit and the session is not open.
- An open session stays. A session is open when it is a live session of the server, or when its record is not complete.
- The record files of one session ID are expired when the newest modification time of these files is older than the limit. The files of an open session stay.
- A record with no `sessions` row follows the same rules as a record with a row.
- A record with no JSON file (`<session ID>.json`) is incomplete. The sweep never deletes the files of an incomplete record, also when they are old. A `.json.tmp` file is not the JSON file.
- The rule of the `sessions` row and the rule of the record files are separate. Thus one sweep can delete the row of a session and keep its files, or the reverse.

The sweep deletes only plain files at the top level of the record folder. The name of each file must be one of these names:

- `<session ID>.mic.wav`, `<session ID>.agent.wav` or `<session ID>.json`;
- one of these 3 names with `.tmp` at the end.

The session ID in the name must be a UUID in lower case. The sweep never deletes a folder, a symbolic link or a file with a different name. It does not read the subfolders of the record folder.

When `CALL_RECORD` is off, the sweep deletes no file and deletes only database rows. When the record folder is not there, the sweep also deletes only database rows and gives no error.

The sweep deletes the expired `sessions` rows in batches, with one transaction for each batch. One sweep deletes a maximum of 500 sessions, the oldest first. The select of the expired rows has a LIMIT of 500 plus the count of open sessions. The next sweep deletes the rest. This maximum does not apply to the files.

The child tables `turns`, `tool_calls`, `turn_metrics`, `errors`, `turn_usage` and `call_summaries` lose the rows of a deleted session. Their foreign keys have `ON DELETE CASCADE`. The table `daily_call_counts` has no reference to `sessions`, so it keeps its rows.

After the delete, `GET /sessions/:id` gives 404 for a deleted session. The cost script `apps/server/scripts/call-cost.ts` cannot read a deleted session. It prints `Session not found` and the session ID. The record routes give 404 when the JSON file is deleted.

At start, the server logs `data_retention_on` with the count of days. Each sweep logs one info line `data_retention_sweep` with the fields `deleted_sessions` and `deleted_files`. This line has no session ID and no transcript text.

An error of the folder read or of one file delete gives one error line `data_retention_file_failed`. An error of the database gives one error line `data_retention_db_failed`, and the sweep deletes no more rows. Then the sweep and the server continue. A delete batch does not wait for the lock of another database connection. A locked database gives this error line at once, and the next sweep tries again. A file that is already gone gives no error line.

The read of the modification time of a record file can fail with an error other than `ENOENT`. Then the age of the record is not known, so the sweep keeps all files of that record. For each such record, it logs one warning line `data_retention_record_kept` with the fields `sessionId` and `code`. This line has no file content and no transcript text. The next sweep examines the record again.

When a sweep keeps old incomplete records, it logs one warning line `data_retention_incomplete_kept` with the field `incomplete_records`. This field gives the count of these records. An open record is not in the count. A person removes these records by hand.

The rule adds no npm dependency and no paid service. It uses only Node.js and SQLite through the present database code. Node.js has the MIT licence, and SQLite is in the public domain.

No production value is selected yet. Vipin selects the production value of `DATA_RETENTION_DAYS` for the public demo. This is a human step. Until then, the default 0 stays.

### Manual delete

The commands below use the default folder `apps/server/data/call-records` and run from the repo root. If you set `CALL_RECORD_DIR`, use that folder.

Do not delete the files of an open call. The server can still write to them.

To delete the record of one call, delete its 3 files: `<session ID>.mic.wav`, `<session ID>.agent.wav` and `<session ID>.json`. Replace `SESSION_ID` with the session ID of the call.

In a POSIX shell:

```sh
rm apps/server/data/call-records/SESSION_ID.mic.wav apps/server/data/call-records/SESSION_ID.agent.wav apps/server/data/call-records/SESSION_ID.json
```

In PowerShell:

```powershell
Remove-Item apps/server/data/call-records/SESSION_ID.mic.wav, apps/server/data/call-records/SESSION_ID.agent.wav, apps/server/data/call-records/SESSION_ID.json
```

To delete all records, delete the folder. The server makes the folder again at the next record.

In a POSIX shell:

```sh
rm -r apps/server/data/call-records
```

In PowerShell:

```powershell
Remove-Item -Recurse apps/server/data/call-records
```

A manual deletion of the files does not change the database. The database keeps the session and the turns of the call.

## Decisions (2026-12-26)

These 3 decisions apply to the shared schema and to the field `agent_at_mic_ms`. The IDs come from the list of human steps of the inspector work.

- H4 (item inspect-4): Vipin approved the shared schema `CallRecordManifestSchema` in `packages/protocol`. This is a change of a human-owned contract. The approval does not apply to other changes of `packages/protocol`.
- H3 (item inspect-3): `agent_at_mic_ms` is an optional field of version 1. A file of version 1 without this field stays valid. The version stays 1. The coordinator made this decision.
- H5 (item inspect-5): The present behaviour stays. With a value in `SESSION_TOKEN_SECRET` on the server, a page link `?session=<id>` shows the error state that names the session token. No token goes into a URL or into the browser storage. The coordinator made this decision.
