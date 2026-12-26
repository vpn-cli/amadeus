// Smoke check of the Silero worker pool (VAD_WORKERS). Run from apps/server:
//   pnpm smoke:vad-pool [--workers=<n>]
// The CI job "container" runs it in the image with node --import tsx.
// 1. A pool of n workers gets 2 x n sessions. Each session gets 60 windows of a computed signal.
//    Each probability must be equal to the probability of a main-thread session.
// 2. buildApp starts the pool with VAD_WORKERS=n, and app.close() stops it.
// 3. One stdout line: vad-pool-smoke: ok workers=<n>
// The script does not call process.exit: if a worker stays alive, the script does not exit.
import { buildApp } from "../src/app.js";
import type { VadSession } from "../src/adapters/types.js";
import { SILERO_WINDOW_SAMPLES, SileroVadAdapter } from "../src/adapters/vad/silero.js";
import { MAX_SILERO_WORKERS, SileroWorkerPool } from "../src/adapters/vad/silero-pool.js";

const WINDOWS_PER_SESSION = 60;
const SAMPLE_RATE = 16_000;
const USAGE = `Usage: tsx scripts/vad-pool-smoke.ts [--workers=<n>]
  --workers=<n>  The number of Silero worker threads, an integer from 1 to ${MAX_SILERO_WORKERS}. Default: 1.`;

/** Returns the number of workers, or null for a wrong argument. */
function parseWorkers(args: readonly string[]): number | null {
  let workers = 1;
  for (const arg of args) {
    const match = /^--workers=(\d+)$/.exec(arg);
    if (match === null) {
      return null;
    }
    workers = Number(match[1]);
  }
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_SILERO_WORKERS) {
    return null;
  }
  return workers;
}

/**
 * A computed signal for one session: tones with a slow envelope (speech-like parts and pauses)
 * and a small pseudo-random noise. Each session has a different signal, so their states differ.
 */
function sessionWindows(sessionIndex: number): Float32Array[] {
  let seed = 0x9e3779b9 ^ (sessionIndex + 1);
  const noise = (): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 0x1_0000_0000 - 0.5;
  };
  const baseHz = 140 + 35 * sessionIndex;
  const windows: Float32Array[] = [];
  for (let w = 0; w < WINDOWS_PER_SESSION; w += 1) {
    const window = new Float32Array(SILERO_WINDOW_SAMPLES);
    for (let i = 0; i < SILERO_WINDOW_SAMPLES; i += 1) {
      const t = (w * SILERO_WINDOW_SAMPLES + i) / SAMPLE_RATE;
      const envelope = Math.max(0, Math.sin(2 * Math.PI * (0.7 + 0.1 * sessionIndex) * t));
      const voiced =
        0.5 * Math.sin(2 * Math.PI * baseHz * t) +
        0.25 * Math.sin(2 * Math.PI * 2 * baseHz * t) +
        0.12 * Math.sin(2 * Math.PI * 3 * baseHz * t);
      window[i] = 0.6 * envelope * voiced + 0.02 * noise();
    }
    windows.push(window);
  }
  return windows;
}

/** Step 1: the probabilities of the pool are equal to the probabilities of the main thread. */
async function comparePool(workers: number): Promise<string[]> {
  const failures: string[] = [];
  const sessionCount = 2 * workers;
  const pool = new SileroWorkerPool({ size: workers });
  const reference = new SileroVadAdapter();
  const poolSessions: VadSession[] = [];
  const mainSessions: VadSession[] = [];
  try {
    for (let s = 0; s < sessionCount; s += 1) {
      poolSessions.push(await pool.open());
      mainSessions.push(await reference.open());
    }
    const signals = Array.from({ length: sessionCount }, (_, s) => sessionWindows(s));
    for (let w = 0; w < WINDOWS_PER_SESSION; w += 1) {
      // All sessions send this window at the same time, so 2 sessions share each worker concurrently.
      const results = await Promise.all(
        signals.map(async (windows, s) => {
          const window = windows[w] as Float32Array;
          const [fromPool, fromMain] = await Promise.all([
            (poolSessions[s] as VadSession).probability(window),
            (mainSessions[s] as VadSession).probability(window),
          ]);
          return { s, fromPool, fromMain };
        }),
      );
      for (const { s, fromPool, fromMain } of results) {
        if (!Object.is(fromPool, fromMain)) {
          failures.push(`session ${s} window ${w}: pool ${fromPool} main thread ${fromMain}`);
        }
      }
    }

    // Each worker holds the states of 2 sessions (the pool gives a new session to the worker with the fewest).
    const used = await pool.stats();
    for (const slot of used) {
      if (!slot.alive || slot.openSessions !== 2 || slot.workerSessions !== 2) {
        failures.push(
          `worker ${slot.index}: alive=${slot.alive} openSessions=${slot.openSessions} workerSessions=${String(slot.workerSessions)}, expected 2`,
        );
      }
    }

    // close() of a session releases its state in the worker.
    for (const session of [...poolSessions, ...mainSessions]) {
      await session.close();
    }
    const closed = await pool.stats();
    for (const slot of closed) {
      if (slot.openSessions !== 0 || slot.workerSessions !== 0) {
        failures.push(
          `worker ${slot.index}: openSessions=${slot.openSessions} workerSessions=${String(slot.workerSessions)} after close, expected 0`,
        );
      }
    }
  } finally {
    await pool.close();
  }
  return failures;
}

/** Step 2: buildApp starts the pool with VAD_WORKERS, and app.close() stops it. */
async function startAndCloseApp(workers: number): Promise<void> {
  const app = await buildApp({
    voiceMode: "agent",
    databasePath: ":memory:",
    logger: false,
    agentOptions: {
      env: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", VAD_WORKERS: String(workers) },
    },
  });
  await app.close();
}

async function main(args: readonly string[]): Promise<void> {
  const workers = parseWorkers(args);
  if (workers === null) {
    console.error(`vad-pool-smoke: wrong arguments: ${args.join(" ")}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    const failures = await comparePool(workers);
    if (failures.length > 0) {
      console.error(`vad-pool-smoke: fail workers=${workers}: ${failures.length} differences`);
      for (const failure of failures.slice(0, 20)) {
        console.error(`  ${failure}`);
      }
      process.exitCode = 1;
      return;
    }
    await startAndCloseApp(workers);
    console.log(`vad-pool-smoke: ok workers=${workers}`);
  } catch (err) {
    console.error(`vad-pool-smoke: fail workers=${workers}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
