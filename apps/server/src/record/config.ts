import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// This file is apps/server/src/record/config.ts, so the repo root is 4 folders up.
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

/** The default folder of the call records, from the repo root (in .gitignore). */
export const DEFAULT_CALL_RECORD_DIR = "apps/server/data/call-records";

export interface CallRecordConfig {
  /** True when CALL_RECORD is `on`. */
  readonly enabled: boolean;
  /** The absolute path of the record folder. */
  readonly dir: string;
}

const CallRecordEnvSchema = z.object({
  CALL_RECORD: z.enum(["on", "off"]).default("off"),
  CALL_RECORD_DIR: z.string().min(1).default(DEFAULT_CALL_RECORD_DIR),
});

/** Gives undefined for no value or an empty value, else the trimmed value. */
function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Reads CALL_RECORD (`on` | `off`, default `off`) and CALL_RECORD_DIR.
 * A relative CALL_RECORD_DIR resolves from the repo root, as DATABASE_PATH does.
 * A CALL_RECORD value that is not `on` or `off` throws a ZodError.
 */
export function loadCallRecordConfig(
  env: Record<string, string | undefined> = process.env,
): CallRecordConfig {
  const parsed = CallRecordEnvSchema.parse({
    CALL_RECORD: nonEmpty(env.CALL_RECORD),
    CALL_RECORD_DIR: nonEmpty(env.CALL_RECORD_DIR),
  });
  const dir = path.isAbsolute(parsed.CALL_RECORD_DIR)
    ? parsed.CALL_RECORD_DIR
    : path.resolve(REPO_ROOT, parsed.CALL_RECORD_DIR);
  return { enabled: parsed.CALL_RECORD === "on", dir };
}
