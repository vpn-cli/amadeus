// Exit check of a process that loaded the Silero model. Run from apps/server:
//   node --import tsx scripts/vad-exit-check.ts [--workers=0|1] [--exit-after-ms=<n>] [--telemetry=on]
// The script starts itself again as a child process with no ORT_DISABLE_TELEMETRY variable
// (with --telemetry=on, the child gets the value 0: a control for a person, no test uses it).
// The child loads the model, waits --exit-after-ms after the load, prints one line and calls process.exit(0).
// - --workers=1: a SileroWorkerPool of 1 worker loads the model. The child stops the worker with
//   terminate(), waits for its exit event and closes the pool.
// - --workers=0: preloadSileroModel() loads the model on the main thread.
// The parent requires the OS exit of the child with code 0 in EXIT_LIMIT_MS or less after that line.
// It stops a child that hangs. Last stdout line: "vad-exit-check: ok ..." (exit code 0)
// or "vad-exit-check: FAIL ..." (exit code 1). The reason for the check is in src/adapters/vad/ort-telemetry.ts.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSileroWorker, SileroWorkerPool } from "../src/adapters/vad/silero-pool.js";
import { preloadSileroModel } from "../src/adapters/vad/silero.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SERVER_DIR = path.resolve(path.dirname(SCRIPT_FILE), "..");
const CHILD_FLAG = "--child";
const EXIT_LINE = "vad-exit-check: child exit";
/** The time from the exit line of the child to its OS exit. */
const EXIT_LIMIT_MS = 5000;
/** The time for the model load of the child, before the --exit-after-ms wait. */
const LOAD_LIMIT_MS = 40_000;
const USAGE = `Usage: node --import tsx scripts/vad-exit-check.ts [--workers=0|1] [--exit-after-ms=<n>] [--telemetry=on]
  --workers=0|1        0: the model loads on the main thread. 1: the model loads in 1 worker of a SileroWorkerPool. Default: 1.
  --exit-after-ms=<n>  The time from the model load to process.exit(0) in the child, in ms. Default: 9500.
  --telemetry=on       The child gets ORT_DISABLE_TELEMETRY=0. Default: the child gets no such variable.`;

interface Options {
  readonly workers: 0 | 1;
  readonly exitAfterMs: number;
  readonly telemetryOn: boolean;
  readonly child: boolean;
}

/** Returns the options, or null for a wrong argument. */
function parseOptions(args: readonly string[]): Options | null {
  let workers: 0 | 1 = 1;
  let exitAfterMs = 9500;
  let telemetryOn = false;
  let child = false;
  for (const arg of args) {
    const workersMatch = /^--workers=([01])$/.exec(arg);
    const exitMatch = /^--exit-after-ms=(\d+)$/.exec(arg);
    if (workersMatch !== null) {
      workers = workersMatch[1] === "1" ? 1 : 0;
    } else if (exitMatch !== null) {
      exitAfterMs = Number(exitMatch[1]);
    } else if (arg === "--telemetry=on") {
      telemetryOn = true;
    } else if (arg === CHILD_FLAG) {
      child = true;
    } else {
      return null;
    }
  }
  if (!Number.isSafeInteger(exitAfterMs)) {
    return null;
  }
  return { workers, exitAfterMs, telemetryOn, child };
}

function describeOptions(options: Options): string {
  return `workers=${options.workers} exit-after-ms=${options.exitAfterMs} telemetry=${options.telemetryOn ? "on" : "off"}`;
}

/** Child: loads the model with a pool of 1 worker, then stops the worker and closes the pool. */
async function loadInWorker(): Promise<void> {
  const workers: ReturnType<typeof createSileroWorker>[] = [];
  const pool = new SileroWorkerPool({
    size: 1,
    createWorker: (file, data) => {
      const worker = createSileroWorker(file, data);
      workers.push(worker);
      return worker;
    },
  });
  await pool.ready();
  const worker = workers[0];
  if (workers.length !== 1 || worker === undefined) {
    throw new Error(`expected 1 worker, got ${workers.length}`);
  }
  const exited = new Promise<number>((resolve) => {
    worker.once("exit", resolve);
  });
  await worker.terminate();
  await exited;
  await pool.close();
}

/** Child mode: load the model, wait, print the exit line and exit. */
async function runChild(options: Options): Promise<void> {
  if (options.workers === 1) {
    await loadInWorker();
  } else {
    await preloadSileroModel();
  }
  setTimeout(() => {
    process.stdout.write(`${EXIT_LINE} ${describeOptions(options)}\n`, () => {
      process.exit(0);
    });
  }, options.exitAfterMs);
}

interface ChildOutcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The time from the exit line to the OS exit, or null if no exit line came. */
  readonly exitMs: number | null;
  /** The parent stopped the child, because it hung. */
  readonly killed: string | null;
}

/** Parent mode: starts the child and measures the time from its exit line to its OS exit. */
function runParent(options: Options): Promise<ChildOutcome> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ORT_DISABLE_TELEMETRY;
  if (options.telemetryOn) {
    env.ORT_DISABLE_TELEMETRY = "0";
  }
  const args = [
    "--import",
    "tsx",
    SCRIPT_FILE,
    CHILD_FLAG,
    `--workers=${options.workers}`,
    `--exit-after-ms=${options.exitAfterMs}`,
    // The child sets no variable for this flag: it only names the value in its exit line.
    ...(options.telemetryOn ? ["--telemetry=on"] : []),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: SERVER_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let lineAt: number | null = null;
    let killed: string | null = null;
    let buffered = "";
    const kill = (reason: string): void => {
      killed = reason;
      child.kill("SIGKILL");
    };
    const loadTimer = setTimeout(() => {
      kill(`no exit line in ${LOAD_LIMIT_MS + options.exitAfterMs} ms`);
    }, LOAD_LIMIT_MS + options.exitAfterMs);
    let exitTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).replace(/\r$/, "");
        buffered = buffered.slice(newline + 1);
        console.log(`  child: ${line}`);
        if (lineAt === null && line.startsWith(EXIT_LINE)) {
          lineAt = performance.now();
          clearTimeout(loadTimer);
          exitTimer = setTimeout(() => {
            kill(`no OS exit in ${EXIT_LIMIT_MS} ms after the exit line`);
          }, EXIT_LIMIT_MS);
        }
        newline = buffered.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      process.stderr.write(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(loadTimer);
      clearTimeout(exitTimer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      const exitMs = lineAt === null ? null : performance.now() - lineAt;
      clearTimeout(loadTimer);
      clearTimeout(exitTimer);
      resolve({ code, signal, exitMs, killed });
    });
  });
}

async function main(args: readonly string[]): Promise<void> {
  const options = parseOptions(args);
  if (options === null) {
    console.error(`vad-exit-check: wrong arguments: ${args.join(" ")}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.child) {
    await runChild(options);
    return;
  }
  const described = describeOptions(options);
  try {
    const outcome = await runParent(options);
    const exitText = outcome.exitMs === null ? "no exit line" : `OS exit ${Math.round(outcome.exitMs)} ms after the exit line`;
    if (outcome.killed !== null) {
      console.log(`vad-exit-check: FAIL ${described}: the child hung (${outcome.killed}), and the check stopped it`);
      process.exitCode = 1;
    } else if (outcome.exitMs === null || outcome.code !== 0 || outcome.exitMs > EXIT_LIMIT_MS) {
      console.log(
        `vad-exit-check: FAIL ${described}: exit code ${String(outcome.code)} signal ${String(outcome.signal)}, ${exitText} (expected exit code 0 in ${EXIT_LIMIT_MS} ms or less)`,
      );
      process.exitCode = 1;
    } else {
      console.log(`vad-exit-check: ok ${described}: exit code 0, ${exitText}`);
    }
  } catch (err) {
    console.log(`vad-exit-check: FAIL ${described}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
