import { MAX_SILERO_WORKERS } from "./silero-pool.js";

const VAD_WORKERS_ERROR = `VAD_WORKERS must be an integer from 0 to ${MAX_SILERO_WORKERS}, written with digits only, or no value.`;

/**
 * Reads VAD_WORKERS: the number of worker threads for the Silero inference.
 * No value, an empty value or spaces only give 0 (the inference runs on the main thread).
 * A value that is not an integer from 0 to MAX_SILERO_WORKERS, written with digits only, throws.
 */
export function loadVadWorkers(
  env: Record<string, string | undefined> = process.env,
): number {
  const value = (env.VAD_WORKERS ?? "").trim();
  if (value.length === 0) {
    return 0;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(VAD_WORKERS_ERROR);
  }
  const workers = Number(value);
  if (workers > MAX_SILERO_WORKERS) {
    throw new Error(VAD_WORKERS_ERROR);
  }
  return workers;
}
