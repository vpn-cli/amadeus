// Turns off the telemetry of ONNX Runtime before the first inference session of the process.
//
// Why: on Windows, onnxruntime-node starts a telemetry upload approximately 10 s after the first
// session. If the process exits at that time, the process can stay alive with 1 thread and not exit.
// The server then does not stop on SIGTERM. The variable ORT_DISABLE_TELEMETRY=1 stops the upload.
//
// Prototype of 2026-12-26 (Windows 11, Node.js v24.24.0, onnxruntime-node 1.31.1):
// - F-a: onnxruntime.dll holds the class name OneDsTelemetry, WinHttp functions and the name
//   ORT_DISABLE_TELEMETRY.
// - F-b: a script made 1 Silero session on the main thread and called process.exit(0) T ms after the
//   session (n = 3 tries each). T = 8500: 3 of 3 tries gave exit code 0. T = 9500: 0 of 3 tries gave
//   an OS exit; the JS exit event came, and the process stayed with 1 thread. T = 10500: 3 of 3 tries
//   gave exit code 0.
// - F-c: T = 9500 with the variable (n = 3 tries each):
//   - The main thread sets 1 before the first session: 3 of 3 tries gave exit code 0.
//   - The main thread sets 1 after the first session: 0 of 3 tries gave an OS exit.
//   - Session in a worker thread, the main thread sets 1 before the worker start: 3 of 3 tries gave exit code 0.
//   - Session in a worker thread, only the worker sets 1 in its process.env: 0 of 3 tries gave an OS exit.
//   - Session in a worker thread, no variable: 0 of 3 tries gave an OS exit.
// - F-d: values from the environment at T = 9500 (n = 3 tries each): 0 gave 0 of 3 exits; false gave
//   0 of 3 exits; true gave 3 of 3 exits with code 0; 1 gave 3 of 3 exits with code 0.
// - F-e: the server (src/main.ts with fake STT, LLM and TTS), SIGTERM at ready + 9.5 s (n = 3 tries each):
//   - VAD_WORKERS=0: 0 of 3 exits.
//   - VAD_WORKERS=0 with the variable 1: 3 of 3 exits with code 0.
//   - VAD_WORKERS=1 after terminate() of the worker: 0 of 3 exits.
//   - VAD_WORKERS=1 after terminate() of the worker, with the variable 1: 3 of 3 exits with code 0.
//   - VAD_WORKERS=0, no variable, SIGTERM at ready + 20.5 s: 2 of 2 exits with code 0 (n = 2 tries).
// - F-f: the server process loaded 9 network DLLs (for example webio.dll and schannel.dll) between
//   ready + 8.5 s and ready + 10.6 s (n = 1 run).
//
// Rules from these facts:
// - Set the variable on the main thread, before the first session and before the start of a worker.
//   A worker thread gets a copy of process.env, so a value that only the worker sets has no effect.
// - Keep a value that the environment gives. With the value 0, the telemetry stays on and the exit can hang.

/**
 * Sets ORT_DISABLE_TELEMETRY to "1" if the variable is undefined, empty or only spaces.
 * If the variable has a different value, the function changes nothing.
 */
export function disableOrtTelemetry(env: Record<string, string | undefined> = process.env): void {
  const value = env.ORT_DISABLE_TELEMETRY;
  if (value === undefined || value.trim() === "") {
    env.ORT_DISABLE_TELEMETRY = "1";
  }
}
