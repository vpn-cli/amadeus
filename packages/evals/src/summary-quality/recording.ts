import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSummaryRequest, SUMMARY_PROMPT_VERSION } from "@amadeus/server/src/summary/prompt.js";
import { z } from "zod";
import { EVAL_LLM_PROVIDERS } from "../llm-provider.js";
import { buildLlmRequest, llmRequestKey } from "../replay/request-key.js";
import type { SummaryFixture } from "./fixture.js";

/**
 * The recording of one summary reply: one JSON file for each fixture. The file holds the reply
 * text and the request key of the summary request. If the fixture or the summary prompt changes,
 * the key or the prompt version does not agree, and the replay reports the file as out of date.
 */

/** The version of the recording file form. */
export const SUMMARY_RECORDING_VERSION = 1;

/** The recording folder of this package: packages/evals/summary-quality/recordings. */
export const DEFAULT_SUMMARY_RECORDINGS_DIR: string = fileURLToPath(
  new URL("../../summary-quality/recordings", import.meta.url),
);

export const SummaryRecordingSchema = z
  .object({
    version: z.literal(1),
    fixture_id: z.string().min(1),
    provider: z.enum(EVAL_LLM_PROVIDERS),
    model: z.string().min(1),
    prompt_version: z.string().min(1),
    request_key: z.string().regex(/^[0-9a-f]{64}$/),
    recorded_at: z.string().min(1),
    reply: z.string(),
  })
  .strict();

export type SummaryRecording = z.infer<typeof SummaryRecordingSchema>;

/** The request key of the summary request of a fixture for one model (64 hexadecimal characters). */
export function summaryRequestKey(fixture: SummaryFixture, model: string): string {
  const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
  return llmRequestKey(buildLlmRequest(model, request.messages, request.tools));
}

/** The recording file of a fixture: `<dir>/<fixtureId>.json`. */
export function summaryRecordingFile(dir: string, fixtureId: string): string {
  return path.join(dir, `${fixtureId}.json`);
}

/** Writes one recording (JSON with 2 spaces and a newline at the end). Makes the folder if necessary. */
export async function writeSummaryRecording(dir: string, recording: SummaryRecording): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = summaryRecordingFile(dir, recording.fixture_id);
  await writeFile(file, JSON.stringify(recording, null, 2) + "\n", "utf8");
  return file;
}

export type SummaryRecordingRead =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly recording: SummaryRecording }
  | { readonly status: "bad"; readonly problem: string }
  | { readonly status: "out_of_date"; readonly problem: string };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

/**
 * Reads the recording of a fixture. No file (or no folder) gives absent. Text that is not JSON, a
 * schema failure or a different fixture_id gives bad. A different prompt version, or a request key
 * that is not the key of the current summary request for the recorded model, gives out_of_date.
 */
export async function readSummaryRecording(dir: string, fixture: SummaryFixture): Promise<SummaryRecordingRead> {
  const file = summaryRecordingFile(dir, fixture.id);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return { status: "absent" };
    return { status: "bad", problem: `cannot read the file (${errorText(err)})` };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { status: "bad", problem: `not valid JSON (${errorText(err)})` };
  }

  const parsed = SummaryRecordingSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.length === 0 ? "(root)" : issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    return { status: "bad", problem: `schema failure (${issues})` };
  }

  const recording = parsed.data;
  if (recording.fixture_id !== fixture.id) {
    return {
      status: "bad",
      problem: `the fixture_id "${recording.fixture_id}" is not the fixture id "${fixture.id}"`,
    };
  }
  if (recording.prompt_version !== SUMMARY_PROMPT_VERSION) {
    return {
      status: "out_of_date",
      problem: `the prompt version "${recording.prompt_version}" is not the current prompt version "${SUMMARY_PROMPT_VERSION}"`,
    };
  }
  if (recording.request_key !== summaryRequestKey(fixture, recording.model)) {
    return {
      status: "out_of_date",
      problem: `the request key is not the key of the current summary request for the model "${recording.model}"`,
    };
  }
  return { status: "ok", recording };
}
