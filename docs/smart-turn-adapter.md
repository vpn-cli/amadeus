# Smart Turn adapter

This doc describes the Smart Turn v3.2 turn detector in the server runtime. It is part of roadmap Phase 3 (turn-taking). The policy and the other detectors are in [turn-policy.md](turn-policy.md).

## Status

- The Smart Turn v3.2 detector is in the server runtime: `apps/server/src/adapters/turn-detector/smart-turn.ts`.
- It implements `TurnDetectorAdapter` of `apps/server/src/adapters/types.ts` with the name `smart-turn`. The contract did not change.
- Its `capabilities.audio` is true. Thus the runtime gives it the pre-roll frames and the mic frames of each user turn.
- The default of `TURN_DETECTOR` stays `off`. Then the end of a user turn is the fixed wait of 550 ms.
- The detector is on only with `TURN_DETECTOR=smart-turn` and the Silero VAD.
- No production value is selected. The values of the policy are decision eot-3, and only Vipin can make it.
- The default policy has 3 waits of 550 ms. Thus with the default policy, each score gives the same end of turn as the fixed wait.
- 1 worker serves a maximum of 3 sessions that score at the same time, not 4. See [Capacity of 1 worker](#capacity-of-1-worker).
- The tests use a fake ONNX runner or a fake worker, and they need no API key. CI runs them with no model file.
- The tests that need the real model file skip if the file is absent. The skip reason names the path and the download command.

## Config

Set `TURN_DETECTOR=smart-turn` in the environment of the server. Use the Silero VAD, the default with `VOICE_ADAPTERS=real` and `VOICE_ADAPTERS=demo`.

| Variable | Value | Default |
|---|---|---|
| `TURN_DETECTOR` | `off`, `text-rule` or `smart-turn`. The value `smart-turn` selects this detector. | `off` |
| `SMART_TURN_MODEL_PATH` | The path of the model file. A relative path resolves from the repo root. | `apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx` |

Rules of the config:

- Only `apps/server/src/adapters/factory.ts` reads `SMART_TURN_MODEL_PATH`. No value, an empty value or spaces only give the default.
- A relative value of `SMART_TURN_MODEL_PATH` resolves from the repo root, not from `apps/server`.
- The factory reads the path only for `smart-turn` with the Silero VAD.
- `.gitignore` and `.dockerignore` list `apps/server/models/`. Thus git and the build context of the image get no model file.
- The 4 policy variables and `TURN_DETECTOR_TIMEOUT_MS` apply as for `text-rule`. The section "Config" of [turn-policy.md](turn-policy.md#config) gives them.
- With `TURN_DETECTOR=off`, the server reads no Smart Turn file and starts no worker.
- With a VAD that is not Silero, the server writes the warn line `turn_detector_needs_silero`. Then no detector is on.
- With the Silero VAD, the info line `turn_detector_on` has `detector: "smart-turn"`, the policy values and the field `model_path`.
- The factory result field `turnDetector` is `"smart-turn"`.

## Download

Run this command from the repo root:

- `pnpm -C apps/server model:smart-turn`

Rules of the download:

- The script downloads 1 file from huggingface.co at the pinned revision. It needs no account and no API key.
- It writes the file to the default path of `SMART_TURN_MODEL_PATH`. The option `--path=<file>` gives a different path.
- The script does not read `SMART_TURN_MODEL_PATH`. If the variable has a different path, give the same path with the option.
- If the file at the path has the pinned size and SHA-256, the script downloads nothing and exits 0.
- A wrong size or a wrong SHA-256 gives exit 1 and a message with the expected and the actual value. Then the wrong file is not at the path.
- A refused HTTP request gives exit 1.
- The script uses `ensureModelFile` of `apps/server/scripts/download-embeddings-model.ts`. This is the same check as for the embeddings model.
- The Docker build argument `TURN_DETECTOR_MODEL=smart-turn` runs the same script in the image. See [container.md](container.md#build-argument-turn_detector_model).
- Do not commit the model file.
- After a download, restart the server. The adapter examines the file 1 time for each process.

## Worker

- The audio preparation and the inference run in 1 worker thread of `node:worker_threads`. They do not run on the main event loop.
- The worker file is `apps/server/src/adapters/turn-detector/smart-turn-worker.ts`. It follows the pattern of `apps/server/src/adapters/vad/silero-worker.ts`.
- The host `SmartTurnWorkerHost` (`apps/server/src/adapters/turn-detector/smart-turn-host.ts`) is on the main thread. The factory makes 1 host for the process.
- The first worker starts at the first `open`, not at the server start. The calls share the worker.
- Before the first start, the host examines the size and the SHA-256 of the model file 1 time. It keeps the result.
- The host calls `disableOrtTelemetry` before each worker start. Each worker loads the model 1 time.
- The worker uses the session options of the reference code: sequential execution, 1 inter-op thread, 1 intra-op thread and the graph optimization level `all`.
- The worker does a maximum of 1 run at a time. The queue keeps the sequence of arrival.
- Each session has a maximum of 1 queued request. A new request of a session replaces its older queued request, which rejects as aborted.
- A request whose signal aborts before its run starts leaves the queue and does not run.
- After an abort, `score` rejects at once with the code `aborted`. It does not wait for the run in the worker.
- The host keeps a reference to the worker only while the worker loads the model or does a run. Thus an idle worker does not keep the process alive.
- The close of the app stops the worker, and the process exits.

The time limit of `open`:

- `open` waits for a maximum of 5000 ms. The limit is the constant `SMART_TURN_OPEN_TIMEOUT_MS` in `apps/server/src/adapters/turn-detector/smart-turn.ts`.
- The limit is not an environment variable.
- The limit includes the check of the model file and the model load.
- At the limit, `open` rejects with `turn_detector_error`. Then the call has no detector and uses the fixed wait.
- Thus the detector does not hold `session_ready` longer than the limit.
- The limit does not stop the load. If the load ends later with no error, a later `open` uses the same worker.

An exit of the worker below the restart limit:

- An exit during a run rejects only the running request, with the code `turn_detector_error`.
- An exit during the model load rejects each `open` that waits for this load, also with `turn_detector_error`.
- The queued requests stay in the queue. The host starts a new worker for them at once.
- If no request is in the queue, the next `open` or `score` starts the new worker.
- A kept request can reach the time limit of 300 ms while the new worker loads the model. This abort is not an error.

The restart limit:

- A restart is each worker start after the first one. The host permits a maximum of 3 restarts in 60 s.
- If the last 60 s had 3 restarts and the worker stops again, the host starts no new worker. The queued requests then reject with `turn_detector_error`.
- After this limit, `open` and `score` reject with `turn_detector_error`. A new start is possible when the oldest of the 3 restarts is 60 s old.
- If a worker cannot start, the calls that wait at the same time share this 1 failure. It counts as 1 start.
- A load error of the model gives no restart. After it, `open` and `score` reject with `turn_detector_error`.

The close of the host:

- A close rejects the running request and the queued requests. After a close, no new worker starts.
- A close during the model load waits for the end of the load, for a maximum of 2000 ms. Then the worker stops.
- After 2000 ms with no exit, the host calls `terminate()` to stop the worker.

The session of a call:

- It keeps the last 128000 samples (8 s at 16 kHz) in a ring, from the pre-roll frames of `startTurn` and from `push`.
- Each `startTurn` clears the samples. At a second speech start of the same turn, the runtime does not call `startTurn`, so the samples stay. See [Audio of a turn with a pause](#audio-of-a-turn-with-a-pause).
- At a second speech start of the same turn, the runtime gives only the pre-roll frames that the session does not have. Thus the model input has no repeated frames.
- This is only for a turn that started in `LISTENING`. If the speech started during the agent audio, the earlier part can be the echo of the agent. Then each speech start calls `startTurn`.
- After the end of a speech part, the session gets no frames until the pre-roll of the next speech start. Thus a part of a long pause is not in the model input.
- `push` only copies samples. It does no feature work and no inference.
- `score` gives element 0 of the output `logits` for the samples in the ring at the time of the call. It does not read the transcript or `silenceMs`.
- The features are a pure port of the spike, `apps/server/src/adapters/turn-detector/smart-turn-features.ts`. A test compares them with the reference features of the spike within 1e-4.

## Capacity of 1 worker

The worker does 1 run at a time. Thus a score request waits for the end of the runs before it. A maximum of 3 sessions that score at the same time get a result inside 300 ms (n = 1 run for each row).

| Sessions at the same time | Results inside 300 ms | Time of each result (ms) |
|---|---|---|
| 1 | 1 of 1 | 94 |
| 2 | 2 of 2 | 94, 188 |
| 3 | 3 of 3 | 94, 188, 282 |
| 4 | 3 of 4 | 94, 188, 282, none |

The basis of the table:

- Each score is a fake run of 94 ms in virtual time (n = 1 run for each row). The real model did not run.
- The value 94 ms comes from the median score call of 94.3 ms (n = 140 score calls) in the section [Time](#time).
- Each session makes its first score call at the same virtual time.
- The limit of 300 ms is the default of `TURN_DETECTOR_TIMEOUT_MS`.
- The test is `apps/server/src/runtime/smart-turn-capacity.test.ts`. The host, the sessions and the controllers of the test are the server code.

The result for 4 sessions:

- 4 runs of 94 ms need 376 ms (n = 1 run with a time limit of 400 ms). Thus the target of 4 sessions is not met with 1 worker.
- The score call of the fourth session has no result at 300 ms, and it aborts. This abort is not an error.
- The policy then uses no score. With no score, the user turn ends after the fixed wait.
- In a silence of 1056 ms, the first 3 of 4 sessions each got 2 results from 4 score calls (n = 1 run).
- In the same silence, the fourth session got 0 results from 4 score calls (n = 1 run).

The margin for 3 sessions:

- 3 score calls at the p90 time of 100.3 ms (n = 140 score calls) need 300.9 ms. This is more than the limit of 300 ms.
- Thus 3 sessions have no margin at the p90 time.

## Fallbacks

These failures give a rejected `open` or `score` with the code `turn_detector_error`:

- an absent model file;
- a wrong size or a wrong SHA-256 of the model file;
- other tensor names than `input_features` and `logits`;
- an `open` that does not end in 5000 ms;
- an inference error;
- a worker that does not start;
- an exit of the worker, for the running request or for each `open` that waits for the model load;
- a stop of the worker at the limit of 3 restarts in 60 s, also for the queued requests and for later calls.

The runtime then uses the present fallback of [turn-policy.md](turn-policy.md#fallbacks):

- The call stores 1 error with the stage `vad` and the code `turn_detector_error`. The server writes 1 warn line `turn_detector_error`.
- The call continues with the fixed wait. The call does not stop.
- Below the restart limit, an exit of the worker during a run stops the detector of a maximum of 1 call. The queued requests of the other calls stay for the new worker.
- With `TURN_DETECTOR=smart-turn` and no model file, the server starts. It writes 1 warn line `smart_turn_model_missing` with the path and the download command.
- Then each call gets 1 `turn_detector_error` and uses the fixed wait.
- The time limit `TURN_DETECTOR_TIMEOUT_MS` (default 300 ms) aborts a score call. Then the policy uses no score, and the abort is not an error.

## Model source and licence

| Item | Value |
|---|---|
| Model | Smart Turn v3.2, CPU file `smart-turn-v3.2-cpu.onnx` |
| Source | huggingface.co, repository `pipecat-ai/smart-turn-v3` |
| Revision | `f766f81d3cfdf7737ac64aad813d91bbfd56bf93` |
| Size | 8679182 bytes |
| SHA-256 | `2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f` |
| Licence | BSD-2-Clause |
| Input | `input_features`, float32, [1, 80, 800]: the log-mel features of the last 8 s |
| Output | `logits`, float32, [1, 1]: element 0 is the probability that the turn is complete |
| Runtime | `onnxruntime-node` of `apps/server`. The change adds no npm dependency. |

The pins are in `apps/server/src/adapters/turn-detector/smart-turn-files.ts`. A test compares each pin with `spikes/smart-turn/model.ts`. The model and the runtime are free and open source.

The time limits and the restarts of the worker add no dependency, no model and no paid service.

## Measurement

The measurement uses the adapter, its host and its worker, not the code of the spike. It needs no key and no network. The results come from 1 run (n = 1 run) of this command from the repo root:

- `pnpm -C apps/server measure:smart-turn`

The run also had the flag `--scores-out=<file>`. That flag writes the frame scores as a scores file of version 1. The committed file is `docs/data/smart-turn-adapter-scores.json`.

The 7 labeled points come from `packages/evals/turn-taking/clips.json` and the `.labels.txt` files of `fixtures/audio/`. The set has 6 turn ends and 1 labeled pause.

### Load of the machine

Before the measurement, 1 load reading gave these values (n = 1 reading):

- 1 other live run of the orchestrate workflow was on the machine. A live run is another run folder with a file write in the last 30 minutes.
- The CPU load was 37 % of 16 logical CPUs.
- The free memory was 1.42 GiB of 15.26 GiB.

The measurement ran with the exclusive lock of the heavy checks. The eval ran with the shared lock.

### Parity

The host scored the exact samples of the spike window pre100-tail0 (pre-roll 100 ms, tail 0 ms) at each point. The spike scores are in [spikes/smart-turn/README.md](../spikes/smart-turn/README.md), section "Scores".

| Clip | Point | At (ms) | Spike score | Adapter score | Difference |
|---|---|---:|---:|---:|---:|
| speech-normal | end of turn 1 | 3950 | 0.9730 | 0.9730 | 0.0000 |
| speech-normal | end of turn 2 | 6629 | 0.9809 | 0.9809 | 0.0000 |
| speech-normal | end of turn 3 | 9180 | 0.9619 | 0.9619 | 0.0000 |
| speech-normal | end of turn 4 | 11147 | 0.9647 | 0.9647 | 0.0000 |
| mid-pause | end of turn 1 | 2713 | 0.6614 | 0.6614 | 0.0000 |
| mid-pause | pause 2 to 3 | 8586 | 0.0327 | 0.0327 | 0.0000 |
| mid-pause | end of turn 2 | 10972 | 0.9228 | 0.9228 | 0.0000 |

```text
PARITY points=7 max_difference=0.0000 limit=0.01 result=pass
```

The limit of each difference is 0.01. The maximum difference was 0.0000 (n = 7 points). Thus the port of the features and the worker give the scores of the spike.

### Frame scores

Each point had 1 adapter session. The session got the window pre100-tail0 as 640 B frames (`startTurn`, then `push`), then 1 score call. Thus the window bounds round to whole 20 ms frames. These scores have no tolerance.

| Clip | Point | At (ms) | Frame score |
|---|---|---:|---:|
| speech-normal | end of turn 1 | 3950 | 0.9759 |
| speech-normal | end of turn 2 | 6629 | 0.9540 |
| speech-normal | end of turn 3 | 9180 | 0.9523 |
| speech-normal | end of turn 4 | 11147 | 0.9381 |
| mid-pause | end of turn 1 | 2713 | 0.0992 |
| mid-pause | pause 2 to 3 | 8586 | 0.0157 |
| mid-pause | end of turn 2 | 10972 | 0.9308 |

| Clip | Point | Frames (ms) |
|---|---|---|
| speech-normal | end of turn 1 | 1500 to 3960 |
| speech-normal | end of turn 2 | 5320 to 6640 |
| speech-normal | end of turn 3 | 7740 to 9180 |
| speech-normal | end of turn 4 | 10260 to 11160 |
| mid-pause | end of turn 1 | 1020 to 2720 |
| mid-pause | pause 2 to 3 | 6840 to 8600 |
| mid-pause | end of turn 2 | 6840 to 10980 |

The frame score of mid-pause end of turn 1 is 0.0992, but its parity score is 0.6614 (n = 1 point). The 2 windows differ only because the frame bounds round to whole 20 ms frames. Thus a few ms of audio can change the score much at this point. This task did not examine the cause. In a live call, the runtime gives whole frames. Thus the frame scores are nearer to the runtime than the parity scores.

### Time

The run did 1 warm-up call, then 20 score calls at each of the 7 points (n = 140 score calls). The audio preparation and the inference are the times in the worker. The score call is the time of `score` on the main thread.

| Stage | Median (ms) | p90 (ms) | n |
|---|---:|---:|---:|
| Audio preparation | 10.5 | 11.9 | 140 |
| Inference | 83.5 | 86.2 | 140 |
| Score call | 94.3 | 100.3 | 140 |

- Score calls of more than 300 ms: 0 of 140.
- Event-loop delay: max 32.0 ms, p99 21.5 ms (n = 844 samples).

The times, with the times of the spike for comparison:

- The audio preparation had a median of 10.5 ms and a p90 of 11.9 ms (n = 140 score calls). The spike gave a median of 98.6 ms and a p90 of 153.2 ms (n = 140 runs).
- The inference had a median of 83.5 ms and a p90 of 86.2 ms (n = 140 score calls). The spike gave a median of 86.2 ms and a p90 of 114.5 ms (n = 140 runs).
- The full score call had a median of 94.3 ms and a p90 of 100.3 ms (n = 140 score calls).
- 0 of 140 score calls took more than 300 ms, the default time limit of 1 score call.
- The maximum event-loop delay of the main thread was 32.0 ms, and the p99 was 21.5 ms (n = 844 samples).
- The spike times are in [spikes/smart-turn/README.md](../spikes/smart-turn/README.md), section "Time". The spike ran its audio preparation on the main thread.
- The port of the features uses a mixed-radix FFT. The spike times and the adapter times come from different runs and different code.

### Audio of a turn with a pause

A user can speak again in the same turn after a pause. A local measurement of 2026-12-29 compared 2 model inputs at the same points:

- "After the pause": only the audio from 100 ms before the last speech start.
- "Full turn": the audio of the turn from its first speech start, with a maximum of 8 s.

The points come from the mic audio of local recorded calls and from `mid-pause.wav`. The recordings are private, so the repo does not have them. A point is 256 ms after the end of a speech part, or at the next speech start if that is earlier. A pause has 192 ms or more with no speech.

| Point | n | Median score, after the pause | Median score, full turn | Correct at 0.5, after the pause | Correct at 0.5, full turn |
|---|---:|---:|---:|---|---|
| Pause in the turn (a low score is correct) | 18 | 0.875 | 0.282 | 4 of 18 | 13 of 18 |
| End of the turn (a high score is correct) | 26 | 0.955 | 0.924 | 21 of 26 | 19 of 26 |

- With the full turn, 32 of 44 points were correct. With only the audio after the pause, 25 of 44 points were correct.
- A wrong high score at a pause can cut the caller. A wrong low score at the end only gives a longer wait. Thus the runtime keeps the full turn.
- Only 6 of the 44 points had a pause of 576 ms or more, the wait of the default policy. For these 6 points, the 2 inputs gave the same result at 0.5.
- A person did not label the points. The VAD found the pauses, and the last speech part of a turn is its end.

### Eval

This command from the repo root reads the committed scores file. It runs no model:

- `pnpm eval:turn-taking --detector-scores docs/data/smart-turn-adapter-scores.json`

The warning lines of n of the output:

- Policy sweep: labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.
- Policy sweep: turns (turns cut, wait): Warning: n = 6. Do not use this rate for a decision.

The detector table of the output:

| Clip | Point | Score |
|---|---|---:|
| speech-normal | end of turn 1 | 0.976 |
| speech-normal | end of turn 2 | 0.954 |
| speech-normal | end of turn 3 | 0.952 |
| speech-normal | end of turn 4 | 0.938 |
| mid-pause | end of turn 1 | 0.099 |
| mid-pause | pause 2 to 3 | 0.016 |
| mid-pause | end of turn 2 | 0.931 |

The policy sweep table of the output:

| Detector | completeSilenceMs | incompleteSilenceMs | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends |
|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|
| none (fixed wait) | 550 | 550 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 616 | 690 | 6 | 0 | 0 |
| text rule | 256 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 256 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 256 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 384 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 384 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 384 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 384 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 448 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| text rule | 448 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| text rule | 448 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| text rule | 448 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| smart_turn_adapter (scores file) | 256 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 296 | 871 | 6 | -320 | 0 |
| smart_turn_adapter (scores file) | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 296 | 1127 | 6 | -320 | 0 |
| smart_turn_adapter (scores file) | 256 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 296 | 1639 | 6 | -320 | 0 |
| smart_turn_adapter (scores file) | 256 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 296 | 2151 | 6 | -320 | 0 |
| smart_turn_adapter (scores file) | 384 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 424 | 871 | 6 | -192 | 0 |
| smart_turn_adapter (scores file) | 384 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 424 | 1127 | 6 | -192 | 0 |
| smart_turn_adapter (scores file) | 384 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 424 | 1639 | 6 | -192 | 0 |
| smart_turn_adapter (scores file) | 384 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 424 | 2151 | 6 | -192 | 0 |
| smart_turn_adapter (scores file) | 448 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 488 | 871 | 6 | -128 | 0 |
| smart_turn_adapter (scores file) | 448 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 488 | 1127 | 6 | -128 | 0 |
| smart_turn_adapter (scores file) | 448 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 488 | 1639 | 6 | -128 | 0 |
| smart_turn_adapter (scores file) | 448 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 488 | 2151 | 6 | -128 | 0 |

The result of the sweep for the scores file:

- With `completeSilenceMs` 256 and `incompleteSilenceMs` 1024, the scores of the file cut 0/1 labeled pauses and 0/6 turns.
- In that row, the wait had a median of 296 ms and a p90 of 1127 ms (n = 6 turns).
- The fixed wait had a median of 616 ms and a p90 of 690 ms (n = 6 turns).
- The text rule with the same 2 waits had a median of 342.5 ms and a p90 of 679 ms (n = 6 turns).
- The p90 of the scores file is longer, because the score 0.099 of mid-pause turn end 1 (n = 1 point) gives the incomplete wait.
- These rates have no value for a decision, because n is small.

## Limits

- The set is small: 5 clips with 6 turn ends and 1 labeled pause. No rate of this set can support a decision.
- The load of the machine changes the times. 1 other live run of the orchestrate workflow was on the machine at the start (n = 1 reading).
- No live call with `TURN_DETECTOR=smart-turn` was done. The measurement used WAV files, no live STT and no live network.
- No production value is selected. The sweep values are examples, not proposals.
- The first `open` of the process starts the worker and loads the model. The VAD segmenter of that call waits for this `open`, for a maximum of 5000 ms. The time of the model load is not measured.
- A worker that never ends its model load stays until the close of the host. Each later call then waits 5000 ms for its `open`.
- The capacity numbers come from fake runs in virtual time, not from the real model.
- No test of this change closed a host during the load of the real model. The close tests use a fake model load.
- `onnxruntime-node` cannot stop a started run. After an abort, a run in the worker continues to its end, and the next request waits for it.
- The adapter examines the model file 1 time for each process and keeps the result. Thus a server restart is necessary after a download.
- The measured windows have a pre-roll of 100 ms and a tail of 0 ms. In a live call, the model input starts at the pre-roll of the first speech start of the turn. It has a maximum of 8 s.

## Human steps

1. Select the production values of the policy and of the time limit (decision eot-3). Only Vipin can make this decision.
2. Decide about the capacity of 1 worker: accept 3 sessions, select a longer `TURN_DETECTOR_TIMEOUT_MS` in decision eot-3, or approve a task with more workers. The section [Capacity of 1 worker](#capacity-of-1-worker) gives the numbers.
3. Record and label about 30 labeled turns for decision eot-3. The present set has 6 turn ends and 1 labeled pause.
4. Do a live call with `TURN_DETECTOR=smart-turn` and real keys. Only Vipin can do this call.
5. Build the image with `TURN_DETECTOR_MODEL=smart-turn`. The Docker engine did not run on this machine on 2026-12-28. Run this command from the repo root: `docker build --build-arg TURN_DETECTOR_MODEL=smart-turn --tag amadeus:smart-turn .`

## Check

Run these commands from the repo root:

1. `pnpm -C apps/server model:smart-turn`
2. `pnpm -C apps/server measure:smart-turn`
3. `pnpm eval:turn-taking --detector-scores docs/data/smart-turn-adapter-scores.json`
4. `pnpm -C apps/server exec vitest run src/adapters/turn-detector src/runtime/smart-turn.int.test.ts src/adapters/factory.smart-turn.test.ts src/runtime/smart-turn-capacity.test.ts src/runtime/turn-detector-controller.smart-turn.test.ts src/runtime/turn-detection.test.ts`
5. `pnpm -C apps/server exec tsx scripts/smart-turn-exit-check.ts --mode=close`
6. `pnpm -C apps/server exec tsx scripts/smart-turn-exit-check.ts --mode=no-close`

Command 2 writes no file. Command 5 and command 6 show that the process exits with and without a close of the host. They exit 3 if the model file is absent.

Command 4 includes these tests of the limits:

- `apps/server/src/adapters/turn-detector/smart-turn.open-limit.locked.test.ts`: the time limit of `open`.
- `apps/server/src/runtime/turn-detection.test.ts`: `session_ready` with a worker that never loads.
- `apps/server/src/adapters/turn-detector/smart-turn-host.restart.test.ts`: the kept requests and the restart limit.
- `apps/server/src/adapters/turn-detector/smart-turn-host.close.test.ts`: the close during the model load.
- `apps/server/src/runtime/turn-detector-controller.smart-turn.test.ts`: the model input after a second speech start of the same turn.
- `apps/server/src/runtime/smart-turn-capacity.test.ts`: the capacity of 1 worker.

To see the detector in the server, set `TURN_DETECTOR=smart-turn` and start the server. Then find the info line `turn_detector_on` with `detector: "smart-turn"` and `model_path`.
