// Exit check of a process that used the Smart Turn worker thread. Run it from the repo root:
//   pnpm -C apps/server exec tsx scripts/smart-turn-exit-check.ts --mode=close
//   pnpm -C apps/server exec tsx scripts/smart-turn-exit-check.ts --mode=no-close
// The model path comes from SMART_TURN_MODEL_PATH (loadSmartTurnModelPath of src/adapters/factory.ts).
// With no file at the path, the script prints "smart-turn-exit-check: model absent <path>" and exits 3.
//
// The script starts itself again as a child process (node --import tsx <this file> --child) with no
// ORT_DISABLE_TELEMETRY variable: the host must set it before the worker starts (src/adapters/vad/ort-telemetry.ts).
// The child makes a SmartTurnWorkerHost, does ready() and 1 score call on fixtures/audio/speech-normal.wav.
// - --mode=close: the child then awaits host.close().
// - --mode=no-close: the child does not close the host. The idle worker is unref'd, so it must not keep the process alive.
// In both modes, the last action of the child is the line "smart-turn-exit-check: child end". It does not call process.exit.
//
// The parent measures exit_ms, the time from that line to the exit of the child. It stops a child that
// gives no end line in START_LIMIT_MS, or that does not exit in KILL_AFTER_MS after the end line.
// Exit codes: 0 when the child exits with code 0 and exit_ms < 5000 (last line
// "smart-turn-exit-check: ok mode=<mode> exit_ms=<n>"); 1 for a failure; 2 for a usage error; 3 with no model file.
// The parent writes each line of the child to stdout before its last line, so the last line is its result.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import { SmartTurnWorkerHost } from "../src/adapters/turn-detector/smart-turn-host.js";
import { SMART_TURN_REPO_ROOT } from "../src/adapters/turn-detector/smart-turn-files.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SERVER_DIR = path.resolve(path.dirname(SCRIPT_FILE), "..");
const PREFIX = "smart-turn-exit-check:";
export const SMART_TURN_EXIT_END_LINE = `${PREFIX} child end`;
/** exit_ms must be below this value, in ms. */
export const SMART_TURN_EXIT_LIMIT_MS = 5000;
/** The parent stops the child when it does not exit in this time after the end line, in ms. */
export const SMART_TURN_EXIT_KILL_AFTER_MS = 15_000;
/** The parent stops the child when no end line comes in this time after the start, in ms (start of tsx, load of the model). */
const START_LIMIT_MS = 120_000;

export const SMART_TURN_EXIT_OK = 0;
export const SMART_TURN_EXIT_FAILED = 1;
export const SMART_TURN_EXIT_USAGE = 2;
export const SMART_TURN_EXIT_MODEL_ABSENT = 3;

/** The window pre100-tail0 of speech-normal turn end 1, in samples at 16 kHz. */
const WINDOW_START = 24304;
const WINDOW_END = 63200;

const USAGE = `Usage: pnpm -C apps/server exec tsx scripts/smart-turn-exit-check.ts --mode=close|no-close
  --mode=close     The child closes the host after 1 score call.
  --mode=no-close  The child does not close the host.
  --help           Shows this text.
The model path comes from SMART_TURN_MODEL_PATH. Exit codes: 0 ok, 1 failure, 2 usage error, 3 no model file.
`;

export type SmartTurnExitMode = "close" | "no-close";

export interface SmartTurnExitCheckIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Default: process.env. */
  readonly env?: Record<string, string | undefined>;
}

type Parsed =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "parent"; readonly mode: SmartTurnExitMode }
  | { readonly kind: "child"; readonly mode: SmartTurnExitMode; readonly modelPath: string };

function parseArgs(argv: readonly string[]): Parsed {
  let mode: SmartTurnExitMode | null = null;
  let child = false;
  let modelPath: string | null = null;
  for (const arg of argv) {
    if (arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--mode=close" || arg === "--mode=no-close") {
      mode = arg === "--mode=close" ? "close" : "no-close";
    } else if (arg === "--child") {
      child = true;
    } else if (arg.startsWith("--model-path=") && arg.length > "--model-path=".length) {
      modelPath = arg.slice("--model-path=".length);
    } else {
      return { kind: "error", message: `${PREFIX} wrong argument: ${arg}` };
    }
  }
  if (mode === null) {
    return { kind: "error", message: `${PREFIX} the option --mode=close or --mode=no-close is necessary` };
  }
  if (child) {
    return modelPath === null
      ? { kind: "error", message: `${PREFIX} the child needs --model-path=<file>` }
      : { kind: "child", mode, modelPath };
  }
  if (modelPath !== null) {
    return { kind: "error", message: `${PREFIX} --model-path is only for the child` };
  }
  return { kind: "parent", mode };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function speechWindow(): Int16Array {
  const file = path.join(SMART_TURN_REPO_ROOT, "fixtures", "audio", "speech-normal.wav");
  const wav = parseWav(new Uint8Array(readFileSync(file)));
  return (wav.samples as Int16Array).slice(WINDOW_START, WINDOW_END);
}

/** Child mode: 1 host, ready(), 1 score call, then close() in mode close. The last output is the end line. */
async function runChild(mode: SmartTurnExitMode, modelPath: string, io: SmartTurnExitCheckIo): Promise<number> {
  const host = new SmartTurnWorkerHost({ modelPath });
  let code = SMART_TURN_EXIT_OK;
  try {
    await host.ready();
    const result = await host.score({}, speechWindow(), new AbortController().signal);
    io.stdout(
      `${PREFIX} child score=${result.probability.toFixed(4)} preparation_ms=${result.preparationMs.toFixed(1)} inference_ms=${result.inferenceMs.toFixed(1)}\n`,
    );
    if (mode === "close") {
      await host.close();
      io.stdout(`${PREFIX} child closed the host (worker alive: ${String(host.stats.workerAlive)})\n`);
    }
  } catch (error) {
    io.stdout(`${PREFIX} child error: ${messageOf(error)}\n`);
    if (mode === "close") {
      await host.close();
    }
    code = SMART_TURN_EXIT_FAILED;
  }
  io.stdout(`${SMART_TURN_EXIT_END_LINE}\n`);
  return code;
}

interface ChildOutcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The time from the end line to the exit of the child, or null with no end line. */
  readonly exitMs: number | null;
  /** The reason why the parent stopped the child, or null. */
  readonly killed: string | null;
}

/** Parent mode: starts the child and measures the time from its end line to its exit. */
function runParent(
  mode: SmartTurnExitMode,
  modelPath: string,
  env: Record<string, string | undefined>,
  io: SmartTurnExitCheckIo,
): Promise<ChildOutcome> {
  const childEnv: Record<string, string | undefined> = { ...env };
  delete childEnv.ORT_DISABLE_TELEMETRY;
  const args = ["--import", "tsx", SCRIPT_FILE, "--child", `--mode=${mode}`, `--model-path=${modelPath}`];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: SERVER_DIR,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let endAt: number | null = null;
    let killed: string | null = null;
    const kill = (reason: string): void => {
      killed = reason;
      child.kill("SIGKILL");
    };
    const startTimer = setTimeout(() => kill(`no end line in ${START_LIMIT_MS} ms`), START_LIMIT_MS);
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const relay = (stream: NodeJS.ReadableStream, label: string, onLine: (line: string) => void): void => {
      let buffered = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buffered += chunk;
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const line = buffered.slice(0, newline).replace(/\r$/, "");
          buffered = buffered.slice(newline + 1);
          if (line.trim() !== "") io.stdout(`  ${label}: ${line}\n`);
          onLine(line);
          newline = buffered.indexOf("\n");
        }
      });
    };
    relay(child.stdout, "child", (line) => {
      if (endAt === null && line === SMART_TURN_EXIT_END_LINE) {
        endAt = performance.now();
        clearTimeout(startTimer);
        killTimer = setTimeout(
          () => kill(`no exit in ${SMART_TURN_EXIT_KILL_AFTER_MS} ms after the end line`),
          SMART_TURN_EXIT_KILL_AFTER_MS,
        );
      }
    });
    relay(child.stderr, "child stderr", () => undefined);
    child.once("error", (error) => {
      clearTimeout(startTimer);
      clearTimeout(killTimer);
      reject(error);
    });
    // "exit" can come before the last stdout data, so the result waits for "close" (the end of the
    // stdio streams). The exit time comes from "exit". An end line that is read after the exit gives 0 ms.
    let exitAt: number | null = null;
    child.once("exit", () => {
      exitAt = performance.now();
      clearTimeout(startTimer);
      clearTimeout(killTimer);
    });
    child.once("close", (code, signal) => {
      const exitedAt = exitAt ?? performance.now();
      const exitMs = endAt === null ? null : Math.max(0, exitedAt - endAt);
      clearTimeout(startTimer);
      clearTimeout(killTimer);
      resolve({ code, signal, exitMs, killed });
    });
  });
}

/** The command line of the exit check. It returns the exit code. */
export async function runSmartTurnExitCheckCli(argv: readonly string[], io: SmartTurnExitCheckIo): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") {
    io.stdout(USAGE);
    return SMART_TURN_EXIT_OK;
  }
  if (parsed.kind === "error") {
    io.stderr(`${parsed.message}\n${USAGE}`);
    return SMART_TURN_EXIT_USAGE;
  }
  if (parsed.kind === "child") {
    return runChild(parsed.mode, parsed.modelPath, io);
  }

  const env = io.env ?? process.env;
  const { loadSmartTurnModelPath } = await import("../src/adapters/factory.js");
  const modelPath = loadSmartTurnModelPath(env);
  if (!existsSync(modelPath)) {
    io.stdout(`${PREFIX} model absent ${modelPath}\n`);
    return SMART_TURN_EXIT_MODEL_ABSENT;
  }
  try {
    const outcome = await runParent(parsed.mode, modelPath, env, io);
    if (outcome.killed !== null) {
      io.stdout(`${PREFIX} FAIL mode=${parsed.mode}: the child hung (${outcome.killed}), and the check stopped it\n`);
      return SMART_TURN_EXIT_FAILED;
    }
    if (outcome.exitMs === null) {
      io.stdout(`${PREFIX} FAIL mode=${parsed.mode}: no end line, child exit code ${String(outcome.code)}\n`);
      return SMART_TURN_EXIT_FAILED;
    }
    const exitMs = Math.round(outcome.exitMs);
    if (outcome.code !== 0 || exitMs >= SMART_TURN_EXIT_LIMIT_MS) {
      io.stdout(
        `${PREFIX} FAIL mode=${parsed.mode} exit_ms=${exitMs}: child exit code ${String(outcome.code)} signal ${String(outcome.signal)} (expected code 0 and exit_ms < ${SMART_TURN_EXIT_LIMIT_MS})\n`,
      );
      return SMART_TURN_EXIT_FAILED;
    }
    io.stdout(`${PREFIX} ok mode=${parsed.mode} exit_ms=${exitMs}\n`);
    return SMART_TURN_EXIT_OK;
  } catch (error) {
    io.stdout(`${PREFIX} FAIL mode=${parsed.mode}: ${messageOf(error)}\n`);
    return SMART_TURN_EXIT_FAILED;
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isMain =
  process.platform === "win32" ? entryPath.toLowerCase() === SCRIPT_FILE.toLowerCase() : entryPath === SCRIPT_FILE;

if (isMain) {
  process.exitCode = await runSmartTurnExitCheckCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
