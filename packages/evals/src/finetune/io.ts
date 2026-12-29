import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { RecordSleep } from "../record/request-pacing.js";
import type { EvalPacing } from "../runner/run-scenario.js";
import type { LiveAdapterOptions } from "./live-adapters.js";

/** The inputs and outputs of the `finetune` command. A test gives fakes, so no test sends a request. */
export interface FinetuneIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative path option starts from. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Default: `createDataRunAdapter` of ./live-adapters.ts. */
  readonly createAdapter?: (options: LiveAdapterOptions) => LlmAdapter;
  /** Default: the system time. */
  readonly now?: () => string;
  /** Default: `real`. */
  readonly pacing?: EvalPacing;
  readonly sleep?: RecordSleep;
  readonly clock?: () => number;
}

export const FINETUNE_EXIT_OK = 0;
/** The input data or a check is not good. */
export const FINETUNE_EXIT_FAILED = 1;
/** The command line or the environment is not correct. No request was sent. */
export const FINETUNE_EXIT_USAGE = 2;
/** The data run stopped before its last dialog. Run the same command again later. */
export const FINETUNE_EXIT_STOPPED = 3;

/** An error of the command line or of the environment. The message is for the person. */
export class FinetuneUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FinetuneUsageError";
  }
}

export function wholeNumber(name: string, value: string | undefined, fallback: number, min: number): number {
  if (value === undefined) {
    return fallback;
  }
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < min) {
    throw new FinetuneUsageError(`--${name} must be a whole number of ${min} or more, not "${value}".`);
  }
  return number;
}
