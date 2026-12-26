import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The demo script is demo data in apps/server/config/demo-script.json.
 * It holds the user lines of the keyless demo, in sequence. This module only
 * reads and validates the file. It holds no script text.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEMO_SCRIPT_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "config",
  "demo-script.json",
);

export const DEMO_SCRIPT_MIN_LINES = 4;
export const DEMO_SCRIPT_MAX_LINES = 6;
const MAX_LINE_CHARS = 200;

export interface DemoScript {
  readonly version: 1;
  readonly lines: readonly string[];
}

function invalid(reason: string): Error {
  return new Error(`Invalid demo script: ${reason}`);
}

/**
 * Validates a parsed demo script. Gives the trimmed lines. Throws an Error
 * with a message that starts with "Invalid demo script: " for each other input.
 */
export function parseDemoScript(raw: unknown): DemoScript {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("the root must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    throw invalid("version must be the number 1");
  }
  const lines = record.lines;
  if (!Array.isArray(lines)) {
    throw invalid("lines must be an array");
  }
  if (lines.length < DEMO_SCRIPT_MIN_LINES || lines.length > DEMO_SCRIPT_MAX_LINES) {
    throw invalid(
      `lines must have ${DEMO_SCRIPT_MIN_LINES} to ${DEMO_SCRIPT_MAX_LINES} items, not ${lines.length}`,
    );
  }
  const trimmed = lines.map((line: unknown, index) => {
    if (typeof line !== "string") {
      throw invalid(`line ${index + 1} must be a string`);
    }
    const text = line.trim();
    if (text.length < 1 || text.length > MAX_LINE_CHARS) {
      throw invalid(`line ${index + 1} must have 1 to ${MAX_LINE_CHARS} characters after trim`);
    }
    return text;
  });
  return { version: 1, lines: trimmed };
}

/**
 * Reads and validates the demo script file. Throws an Error if the file is
 * absent, is not JSON or is not a valid script. The message names the file.
 */
export function loadDemoScript(filePath: string = DEMO_SCRIPT_PATH): DemoScript {
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parseDemoScript(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid demo script (${filePath}): ${reason}`, { cause: err });
  }
}
