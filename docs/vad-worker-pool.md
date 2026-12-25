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
For each of the 25 fixture WAV files of [fixtures/audio](../fixtures/audio), it compares the probability of each window from the pool and from the main-thread path.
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
| 0 | 1 | 5 | 7 | 121, 122, 7, 55, 36 |
| 1 | 1 | 3 | 39 | 50, 39, 48 |
| 1 | 2 | 3 | 0 | 0, 47, 31 |
| 2 | 3 | 3 | 15 | 59, 15, 160 |

The base is the config with 0 VAD workers on 1 logical processor, which is the path of today.
The base has the 2 runs of part 1 of 2026-12-24 and the 3 runs of part 2.
The next sentences compare the result of each config with VAD workers to the result of the base.

1 VAD worker, 1 logical processor (n = 3 runs): 32 calls (457.1 %) more than the base (n = 5 runs).
1 VAD worker, 2 logical processors (n = 3 runs): 7 calls (100.0 %) fewer than the base (n = 5 runs), so the pool gave no gain.
2 VAD workers, 3 logical processors (n = 3 runs): 8 calls (114.3 %) more than the base (n = 5 runs).

Other programs disturbed some runs, and the note file [conditions-part2.txt](capacity-runs/conditions-part2.txt) gives the conditions.
A step that failed `generator_late` had late mic frames from the load generator, so the machine and not only the server was slow.

- [part2-w0-p1-run-1](capacity-runs/part2-w0-p1-run-1.json) gave 7 calls (n = 1 run). The CPU load of the machine before the run was 80.1 % (n = 1 sample of 1 s).
- In that run, the step of 8 calls had a response time p95 of 2432.4 ms (n = 79 turns).
- [part2-w1-p2-run-1](capacity-runs/part2-w1-p2-run-1.json) gave 0 calls (n = 1 run). Each step from 8 calls to 1 call failed `generator_late`.
- In that run, the step of 1 call had a mic frame lateness p99 of 23.6 ms (n = 1500 frames).
- [part2-w2-p3-run-2](capacity-runs/part2-w2-p3-run-2.json) gave 15 calls (n = 1 run). Its step of 16 calls failed `generator_late`, with a mic frame lateness p99 of 12.9 ms (n = 24000 frames).
- In [part2-w2-p3-run-1](capacity-runs/part2-w2-p3-run-1.json), [part2-w0-p1-run-3](capacity-runs/part2-w0-p1-run-3.json) and [part2-w2-p3-run-3](capacity-runs/part2-w2-p3-run-3.json), one step failed `generator_late` too (64, 37, 162 calls).
- [part2-w1-p1-run-2](capacity-runs/part2-w1-p1-run-2.json) started after 40 tries with a mean CPU load of 30 % or more (n = 6 samples of 5 s for each try).

The result of the base, 7 calls (n = 1 run), comes from the disturbed run [part2-w0-p1-run-1](capacity-runs/part2-w0-p1-run-1.json).
The base runs gave 7 to 122 calls (n = 5 runs).
The runs with 2 VAD workers on 3 logical processors gave 15 to 160 calls (n = 3 runs).
Each of these 2 spreads is larger than each difference above.
Thus these runs do not show a gain or a loss of the pool.
A run on an idle machine or on the deploy host can give the data for the decision about the default.
Section 4 of the report gives the base result as its result line: 7 concurrent calls on one core (n = 5 runs).
The options of each run are in its Command row of the report.

## 7. Licences

- Node.js `worker_threads`: this module is part of Node.js, which has the [MIT licence](https://github.com/nodejs/node/blob/main/LICENSE).
- `onnxruntime-node` 1.31.1: the field `license` of its `package.json` gives MIT. The repo used this package before this task.
- The Silero VAD model: it has the [MIT licence](https://github.com/snakers4/silero-vad/blob/master/LICENSE). The repo used this model before this task.
- The task added no npm package, and it uses no paid service.

## 8. Limits and work that is not done

- The default of `VAD_WORKERS` stays 0. The decision about the default is of Vipin, with the data of section 6.
- The machine was not idle during the runs. The note file [conditions-part2.txt](capacity-runs/conditions-part2.txt) gives the conditions.
- The mapping of the logical processors 0, 2 and 4 to physical cores was not measured. Two of them can be on one core.
- No run used real adapters for STT, LLM and TTS.
- README.md does not list `VAD_WORKERS` in its table of variables yet.
- The pool does not join inferences into a batch. Each window is one inference.
- The pool does not move a session to a different worker, and it does not change the thread counts of onnxruntime.
