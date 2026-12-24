import type { DrainResult } from "../lifecycle/drain.js";
import type { ShutdownDrainer } from "../lifecycle/shutdown.js";
import type { Clock } from "../runtime/clock.js";

/** The part of the call summarizer that the shutdown drain uses. */
export interface SummaryDrainTarget {
  drain(maxWaitMs: number): Promise<void>;
  stop(): void;
}

/**
 * Wraps the shutdown drainer of the open calls. After the calls drain, the summary
 * requests get the rest of the drain limit. At that limit, the summarizer aborts each
 * open request and stores "failed" / "shutdown". With no summarizer, it returns inner.
 */
export function withSummaryDrain(options: {
  readonly inner: ShutdownDrainer;
  readonly summarizer: SummaryDrainTarget | null;
  readonly clock: Pick<Clock, "now">;
}): ShutdownDrainer {
  const { inner, summarizer, clock } = options;
  if (summarizer === null) {
    return inner;
  }
  let forced = false;
  return {
    async drain(maxDrainMs: number): Promise<DrainResult> {
      const t0 = clock.now();
      let result: DrainResult;
      try {
        result = await inner.drain(maxDrainMs);
      } catch (err) {
        summarizer.stop();
        throw err;
      }
      const remaining = forced ? 0 : Math.max(0, maxDrainMs - (clock.now() - t0));
      await summarizer.drain(remaining);
      return result;
    },
    forceNow(): void {
      forced = true;
      inner.forceNow();
      summarizer.stop();
    },
  };
}
