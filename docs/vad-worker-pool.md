# Silero VAD worker pool

## 1. Purpose

Without the pool, the Silero VAD runs each model inference on the main thread of the server ([silero.ts](../apps/server/src/adapters/vad/silero.ts)).
The main thread also handles the WebSocket traffic of all calls.
The worker pool runs the Silero inference in worker threads of Node.js.
The goal is more concurrent calls on a machine with 2 or more logical processors.
The [capacity report](capacity-report.md) gives the measured result, and section 6 gives a summary.

## 2. Config

- `VAD_WORKERS` gives the number of worker threads for the Silero inference. The value is an integer from 0 to 16 ([pool-config.ts](../apps/server/src/adapters/vad/pool-config.ts)).
- The default is 0. With 0 or no value, the inference runs on the main thread, as before this task.
- With 1 or more, the inference runs in that number of worker threads.
- The server uses the value only with `VAD_PROVIDER=silero`. With a different VAD provider, the server ignores the value and logs the warning `vad_workers_need_silero`.
- A wrong value stops the server start. A wrong value is not an integer from 0 to 16, or it has characters other than digits.
- [pool-config.test.ts](../apps/server/src/adapters/vad/pool-config.test.ts) and [factory.vad-pool.test.ts](../apps/server/src/adapters/factory.vad-pool.test.ts) have the tests of these rules.
- `.env.example` lists the variable ([.env.example](../.env.example)).
- `ORT_DISABLE_TELEMETRY` with the value 1 turns off the telemetry of ONNX Runtime. If the variable has no value, the server sets 1 (see section 4).
- This task did not change the default. The decision about the default is of Vipin (see section 8).

## 3. Design

The pool has 3 files in `apps/server/src/adapters/vad`:

- [silero-worker.ts](../apps/server/src/adapters/vad/silero-worker.ts) is the code of one worker thread. It loads the Silero model and keeps one model state for each session.
- [silero-pool.ts](../apps/server/src/adapters/vad/silero-pool.ts) is the pool in the main thread. `SileroWorkerPool` starts the workers and sends the windows of each session to its worker.
- [pool-config.ts](../apps/server/src/adapters/vad/pool-config.ts) reads `VAD_WORKERS`.

The pool has these rules:

- The model state of a session is in its worker. The main thread sends each window of 512 samples and gets the probability back.
- A session stays on one worker from its open to its close. The pool does not move a session to a different worker.
- A new session goes to the worker with the fewest open sessions.
- `SileroPoolVadSegmenterAdapter` gives the pool behind the `VadSegmenterAdapter` interface. It uses the same segmenter as the main-thread path, so only the source of the probability is different.
- The `VadSegmenterAdapter` interface ([types.ts](../apps/server/src/adapters/types.ts)), the pipeline and the session code did not change in this task.

[silero-pool.test.ts](../apps/server/src/adapters/vad/silero-pool.test.ts) has the tests of these rules.
For each of the 26 fixture WAV files of [fixtures/audio](../fixtures/audio), it compares the probability of each window from the pool and from the main-thread path.
The values are equal for each file.
A second test sends the windows of 3 sessions to one worker in turn, and the states of the sessions do not mix.

## 4. Failure and shutdown

- If a worker stops, each open session of that worker gets an `AdapterError` of the stage `vad` with the code `vad_error`.
- This error rejects each pending request and each later request of such a session. The server process continues.
- The sessions of the other workers continue. The next new session starts a new worker in the empty place of the pool.
- `close()` of a session sends a close message to its worker, and the worker releases the state of that session.
- The close of the app closes the pool ([app.ts](../apps/server/src/app.ts)). The pool sends a shutdown message to each worker and waits for its exit.
- If a worker does not exit in 2000 ms after the shutdown message, the pool calls `terminate()`. Then the process can exit.

[silero-pool.test.ts](../apps/server/src/adapters/vad/silero-pool.test.ts) and [factory.vad-pool.test.ts](../apps/server/src/adapters/factory.vad-pool.test.ts) have the tests of these rules.

The pool does not call `terminate()` while a worker runs an inference.
The comment above `close()` in [silero-pool.ts](../apps/server/src/adapters/vad/silero-pool.ts) gives the reason: 4 facts of a prototype of 2026-12-25.
The prototype ran on Windows with Node.js v24.24.0 and `onnxruntime-node` 1.31.1.

- `terminate()` of a worker during an inference stopped the Node.js process in 1 of 1 tries (n = 1).
- `process.exit()` of the main thread during an inference of a worker gave a crash exit code in 1 of 2 tries (n = 2).
- A worker with `unref()` that ran an inference when the main thread ended gave a crash exit code in 1 of 2 tries (n = 2).
- The shutdown message stopped the worker in 10 of 10 tries, and the process continued (n = 10).

The telemetry of ONNX Runtime can stop the exit of the process.
The comment at the top of [ort-telemetry.ts](../apps/server/src/adapters/vad/ort-telemetry.ts) gives the facts of a prototype of 2026-12-26.
The prototype ran on Windows 11 with Node.js v24.24.0 and `onnxruntime-node` 1.31.1.

- On Windows, `onnxruntime-node` 1.31.1 starts a telemetry upload approximately 10 s after the first session.
- A process exit 9500 ms after the first session did not end: 0 of 3 tries gave an OS exit (n = 3 tries).
- In these tries, the JS exit event came, and the process stayed with 1 thread.
- The exit 8500 ms and 10500 ms after the first session gave exit code 0 in 3 of 3 tries (n = 3 tries each).
- The server sets `ORT_DISABLE_TELEMETRY=1` on the main thread before the first session, if the variable has no value.
- The pool also sets it before the start of a worker, because a worker gets a copy of the variables of the main thread.
- With the value 1 before the first session, the exit at 9500 ms gave exit code 0 in 3 of 3 tries (n = 3 tries).
- The server keeps a value that the environment gives. The value 0 keeps the telemetry on: 0 of 3 tries gave an OS exit (n = 3 tries).

[vad-exit-check.test.ts](../apps/server/scripts/vad-exit-check.test.ts) has the test of this rule.
It ends a process with 1 VAD worker after the model load, and it requires exit code 0.

## 5. Runtimes

- Vitest: [silero-pool.test.ts](../apps/server/src/adapters/vad/silero-pool.test.ts) starts real worker threads under Vitest. A worker thread does not get the module loader of Vitest. Thus the worker file has no relative import.
- The worker file imports only the built-in modules of Node.js and `onnxruntime-node`. Node.js v24.24.0 of `.nvmrc` ([.nvmrc](../.nvmrc)) strips the TypeScript types of the worker file.
- tsx: the command pnpm dev of the repo root runs the server under tsx. The smoke script [vad-pool-smoke.ts](../apps/server/scripts/vad-pool-smoke.ts) starts a pool and an app with `VAD_WORKERS` under tsx, and then it closes both.
- Run `pnpm -C apps/server smoke:vad-pool` from the repo root. On success, the script prints one ok line and exits with code 0.
- [vad-pool-smoke.test.ts](../apps/server/scripts/vad-pool-smoke.test.ts) runs the smoke script under tsx with 2 workers.
- The image: the job `container` of [ci.yml](../.github/workflows/ci.yml) has the step "Silero worker pool starts in the image". The step runs the smoke script with 2 workers in the image.
- [container.md](container.md) gives the command of that step.

## 6. Capacity result

The table copies the config table of section 4 of [capacity-report.md](capacity-report.md).
A config is the number of VAD workers and the number of logical processors of the core limit.
The result of a config is the minimum of the results of its runs, and n is the number of runs of the config.

| VAD workers | Logical processors | Runs (n) | Result (calls) | Result of each run (calls) |
| --- | --- | --- | --- | --- |
| 0 | 1 | 7 | 7 | 121, 122, 7, 55, 36, 109, 106 |
| 1 | 1 | 3 | 39 | 50, 39, 48 |
| 1 | 2 | 2 | 95 | 95, 97 |
| 2 | 3 | 2 | 224 | 229, 224 |

Section 4 of the report gives the base result as its result line: 7 concurrent calls on one core (n = 7 runs).
The base is the config with 0 VAD workers on 1 logical processor, which is the path of today.
The base has the 2 runs of part 1 of 2026-12-24, 3 runs of part 2 and 2 runs of part 2b.
The next lines are a copy of the comparison in section 4 of the report.

The next sentences compare each config that has VAD workers with the config that has 0 VAD workers and one logical processor.
The config with 1 VAD worker and 1 logical processor has a result of 39 calls (n = 3 runs).
That is 32 calls more than the 7 calls with 0 VAD workers (n = 7 runs): a gain.
The results of the runs of the two configs overlap, so the load of the machine can be the cause of the difference.
The config with 1 VAD worker and 2 logical processors has a result of 95 calls (n = 2 runs).
That is 88 calls more than the 7 calls with 0 VAD workers (n = 7 runs): a gain.
The results of the runs of the two configs overlap, so the load of the machine can be the cause of the difference.
The config with 2 VAD workers and 3 logical processors has a result of 224 calls (n = 2 runs).
That is 217 calls more than the 7 calls with 0 VAD workers (n = 7 runs): a gain.
The results of the runs of the two configs do not overlap.

The runs of part 2b give the core limit with the number form of `--cpus`, for example `--cpus=2`.
The base result comes from one run, [part2-w0-p1-run-1](capacity-runs/part2-w0-p1-run-1.json), which gave 7 calls (n = 1 run).
The base runs gave 7 to 122 calls (n = 7 runs).
The runs with 1 VAD worker on 2 logical processors gave 95 to 97 calls (n = 2 runs).
The runs with 2 VAD workers on 3 logical processors gave 224 to 229 calls (n = 2 runs).
A config with more logical processors gives more CPU time to all threads of the server process.
Thus a gain does not prove that the VAD workers are the cause.
No run has 0 VAD workers with 2 or 3 logical processors (see section 8).

Other programs ran on the machine during the runs.
The note files [conditions-part2.txt](capacity-runs/conditions-part2.txt) and [conditions-part2b.txt](capacity-runs/conditions-part2b.txt) give the conditions.
The options of each run are in its Command row of the report.

On 2026-12-25, 6 runs gave the core limit as a list of processor indexes.
Their files are in the folder list-form, and the report does not read them.
The file [about.txt](capacity-runs/list-form/about.txt) lists these runs.

## 7. Licences

- Node.js `worker_threads`: this module is part of Node.js, which has the [MIT licence](https://github.com/nodejs/node/blob/main/LICENSE).
- `onnxruntime-node` 1.31.1: the field `license` of its `package.json` gives MIT. The repo used this package before this task.
- The Silero VAD model: it has the [MIT licence](https://github.com/snakers4/silero-vad/blob/master/LICENSE). The repo used this model before this task.
- The task added no npm package, and it uses no paid service.

## 8. Limits and work that is not done

- Human step: the decision about the default of `VAD_WORKERS`. The default stays 0. The decision is of Vipin, with the data of section 6.
- Human step: a run with real adapters for STT, LLM and TTS. No run used real adapters, because such a run needs API keys.
- The machine was not idle during the runs. The note files [conditions-part2.txt](capacity-runs/conditions-part2.txt) and [conditions-part2b.txt](capacity-runs/conditions-part2b.txt) give the conditions.
- The option `--cpus=2` gives the logical processors 0 and 1, which can be the 2 hardware threads of one core. The mapping to physical cores was not measured.
- No run has 0 VAD workers with 2 or 3 logical processors. Thus the runs do not separate the effect of the VAD workers from the effect of more logical processors.
- README.md does not list `VAD_WORKERS` in its table of variables yet.
- The pool does not join inferences into a batch. Each window is one inference.
- The pool does not move a session to a different worker, and it does not change the thread counts of onnxruntime.
