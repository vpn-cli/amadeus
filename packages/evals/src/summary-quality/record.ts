import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SUMMARY_TIMEOUT_MS } from "@amadeus/server/src/summary/config.js";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import type { EvalLlmProvider } from "../llm-provider.js";
import type { LoadedSummaryFixture } from "./fixture.js";
import { summaryRequestKey, writeSummaryRecording } from "./recording.js";

/**
 * The record step of the summary quality eval: one summary request for each fixture through an
 * injected LlmAdapter, and one recording file for each complete reply. This module makes no
 * adapter and reads no environment variable. The caller gives the adapter.
 */

/** The wait between 2 summary requests of a live run, in ms. */
export const SUMMARY_REQUEST_DELAY_MS = 8000;

/** The time limit of one summary request, in ms. It is the time limit of the server summary. */
export const SUMMARY_EVAL_TIMEOUT_MS = DEFAULT_SUMMARY_TIMEOUT_MS;

export interface RecordSummaryOptions {
  readonly fixtures: readonly LoadedSummaryFixture[];
  readonly adapter: LlmAdapter;
  readonly provider: EvalLlmProvider;
  readonly model: string;
  readonly recordingsDir: string;
  readonly recordedAt: string;
  readonly delayMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly timeoutMs: number;
}

export interface RecordSummaryResult {
  readonly requestsSent: number;
  readonly filesWritten: readonly string[];
  readonly problems: readonly string[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type StreamOutcome = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

async function streamReply(
  adapter: LlmAdapter,
  request: ReturnType<typeof buildSummaryRequest>,
  timeoutMs: number,
): Promise<StreamOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`the request did not end in ${timeoutMs} ms`));
  }, timeoutMs);
  try {
    let text = "";
    let badFinish: "abort" | "length" | null = null;
    for await (const event of adapter.stream(request.messages, request.tools, controller.signal)) {
      if (event.type === "token") {
        text += event.text;
      } else if (event.type === "done" && (event.finishReason === "abort" || event.finishReason === "length")) {
        badFinish = event.finishReason;
      }
    }
    if (controller.signal.aborted) {
      return { ok: false, error: errorText(controller.signal.reason) };
    }
    if (badFinish !== null) {
      return { ok: false, error: `the stream ended with the finish reason "${badFinish}"` };
    }
    return { ok: true, text };
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, error: errorText(controller.signal.reason) };
    }
    return { ok: false, error: errorText(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends one summary request for each fixture, in sequence, and writes one recording for each
 * complete reply. Between 2 requests it waits `delayMs` with `sleep` (never if delayMs is 0). A
 * throw, a timeout or a "done" event with the finish reason "abort" or "length" (the token limit
 * cut the reply) gives one problem and no file,
 * and the run continues with the next fixture.
 */
export async function recordSummaryReplies(options: RecordSummaryOptions): Promise<RecordSummaryResult> {
  const filesWritten: string[] = [];
  const problems: string[] = [];
  let requestsSent = 0;

  for (const [index, { fixture }] of options.fixtures.entries()) {
    if (index > 0 && options.delayMs > 0) {
      await options.sleep(options.delayMs);
    }
    const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
    requestsSent += 1;
    const outcome = await streamReply(options.adapter, request, options.timeoutMs);
    if (!outcome.ok) {
      problems.push(`fixture ${fixture.id}: no complete reply: ${outcome.error}`);
      continue;
    }
    const file = await writeSummaryRecording(options.recordingsDir, {
      version: 1,
      fixture_id: fixture.id,
      provider: options.provider,
      model: options.model,
      prompt_version: request.promptVersion,
      request_key: summaryRequestKey(fixture, options.model),
      recorded_at: options.recordedAt,
      reply: outcome.text,
    });
    filesWritten.push(file);
  }

  return { requestsSent, filesWritten, problems };
}
