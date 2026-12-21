import { z } from "zod";
import type { TimerScheduler } from "../runtime/timers.js";
import type { DrainResult } from "./drain.js";

export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
export const MAX_SHUTDOWN_DRAIN_MS = 600_000;

const ShutdownEnvSchema = z.object({
  SHUTDOWN_DRAIN_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(MAX_SHUTDOWN_DRAIN_MS)
    .default(0),
});

/**
 * Parses SHUTDOWN_DRAIN_MS: the maximum wait in ms for open calls on shutdown.
 * Unset or empty means 0 (close the open calls at once, with the notice).
 */
export function loadShutdownDrainMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.SHUTDOWN_DRAIN_MS;
  return ShutdownEnvSchema.parse({
    SHUTDOWN_DRAIN_MS: raw === undefined || raw.trim() === "" ? undefined : raw,
  }).SHUTDOWN_DRAIN_MS;
}

export interface ShutdownDrainer {
  drain(maxDrainMs: number): Promise<DrainResult>;
  forceNow(): void;
}

export interface ShutdownLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface ShutdownHandlerOptions {
  readonly drainer: ShutdownDrainer;
  readonly maxDrainMs: number;
  /** Closes the app after the drain. Other modules (for example tracing) can extend it. */
  readonly closeApp: () => Promise<void>;
  readonly exit: (code: number) => void;
  readonly log: ShutdownLog;
  /**
   * Schedules the close limit. The default uses Node timers that keep the
   * event loop alive until the limit fires. Do not pass NodeTimerScheduler:
   * it unrefs its timers. Tests pass a VirtualTimerScheduler.
   */
  readonly scheduler?: Pick<TimerScheduler, "schedule">;
  readonly closeTimeoutMs?: number;
}

/**
 * The default scheduler of the close limit: Node timers that are not unref'd.
 * While closeApp() runs, the limit timer keeps the event loop alive. With an
 * unref'd timer, a closeApp() that waits on a promise and holds no open
 * handle lets Node exit with code 0 before the limit fires.
 */
const REF_TIMER_SCHEDULER: Pick<TimerScheduler, "schedule"> = {
  schedule(delayMs: number, callback: () => void): () => void {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    return () => {
      clearTimeout(handle);
    };
  },
};

type ShutdownPhase = "running" | "draining" | "closing";

/**
 * Returns the SIGTERM/SIGINT handler.
 *
 * First signal: drain the open calls (up to maxDrainMs), then closeApp() with
 * a hard limit of closeTimeoutMs, then exit(0), or exit(1) if the close fails
 * or is too slow. A second signal during the drain ends the wait at once.
 * Later signals do nothing. exit is called one time only. The returned
 * promise never rejects.
 */
export function createShutdownHandler(
  options: ShutdownHandlerOptions,
): (signal: string) => Promise<void> {
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const scheduler = options.scheduler ?? REF_TIMER_SCHEDULER;
  const { drainer, log } = options;
  let phase: ShutdownPhase = "running";
  let forced = false;
  let exited = false;

  const exitOnce = (code: number): void => {
    if (exited) {
      return;
    }
    exited = true;
    options.exit(code);
  };

  const closeWithLimit = (): Promise<number> =>
    new Promise<number>((resolve) => {
      let settled = false;
      const cancelTimer = scheduler.schedule(closeTimeoutMs, () => {
        if (settled) {
          return;
        }
        settled = true;
        log.error({ closeTimeoutMs }, "shutdown_close_timeout");
        resolve(1);
      });
      let closing: Promise<void>;
      try {
        closing = options.closeApp();
      } catch (err) {
        closing = Promise.reject(err);
      }
      closing.then(
        () => {
          if (settled) {
            return;
          }
          settled = true;
          cancelTimer();
          resolve(0);
        },
        (err: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          cancelTimer();
          log.error({ err }, "shutdown_close_failed");
          resolve(1);
        },
      );
    });

  return async (signal: string): Promise<void> => {
    try {
      if (phase === "draining") {
        if (!forced) {
          forced = true;
          log.warn({ signal }, "shutdown_forced");
          drainer.forceNow();
        }
        return;
      }
      if (phase !== "running") {
        return;
      }

      phase = "draining";
      log.info({ signal, maxDrainMs: options.maxDrainMs }, "shutdown_started");
      let drainFailed = false;
      try {
        const result = await drainer.drain(options.maxDrainMs);
        if (result.unclosed > 0) {
          log.warn({ ...result }, "shutdown_drained");
        } else {
          log.info({ ...result }, "shutdown_drained");
        }
      } catch (err) {
        drainFailed = true;
        log.error({ err, signal }, "shutdown_drain_failed");
      }
      phase = "closing";

      const closeCode = await closeWithLimit();
      exitOnce(drainFailed ? 1 : closeCode);
    } catch (err) {
      phase = "closing";
      try {
        log.error({ err, signal }, "shutdown_failed");
      } catch {
        // The log must not stop the exit.
      }
      exitOnce(1);
    }
  };
}
