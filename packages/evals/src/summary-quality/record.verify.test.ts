import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LlmAdapter, LlmMessage, LlmStreamEvent, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures, SUMMARY_FIXTURE_IDS } from "./fixture.js";
import { recordSummaryReplies, SUMMARY_EVAL_TIMEOUT_MS, SUMMARY_REQUEST_DELAY_MS } from "./record.js";
import { readSummaryRecording, summaryRecordingFile, summaryRequestKey } from "./recording.js";
import { CORRECT_SUMMARY_REPLIES } from "./testing.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S3). It checks the record function
 * of the summary replies with hand-written adapter objects. No test sends a request to a provider.
 */

const MODEL = "openai/gpt-oss-20b";
const RECORDED_AT = "2026-12-28T10:00:00.000Z";

interface StreamCall {
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
}

/** The fixture ID of a request, from the user message of buildSummaryRequest. */
function idOfRequest(fixtures: readonly LoadedSummaryFixture[], messages: readonly LlmMessage[]): string {
  const user = messages.find((message) => message.role === "user")?.content;
  const match = fixtures.find(({ fixture }) => {
    const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
    return request.messages[1]?.content === user;
  });
  if (match === undefined) {
    throw new Error("The request is not the summary request of a fixture.");
  }
  return match.fixture.id;
}

/** A hand-written adapter: it gives the reply of `answer` in 2 token events, then a done event. */
function scriptedAdapter(
  fixtures: readonly LoadedSummaryFixture[],
  log: string[],
  answer: (id: string, signal: AbortSignal) => Promise<string | null> | string | null,
  doneReason: "stop" | "abort" = "stop",
): LlmAdapter & { readonly calls: StreamCall[] } {
  const calls: StreamCall[] = [];
  return {
    name: "scripted-summary",
    model: MODEL,
    calls,
    stream(messages: readonly LlmMessage[], tools: readonly ToolDefinition[], signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
      calls.push({ messages, tools });
      const id = idOfRequest(fixtures, messages);
      log.push(`stream ${id}`);
      return (async function* (): AsyncGenerator<LlmStreamEvent> {
        const text = await answer(id, signal);
        if (text === null) {
          return;
        }
        const cut = Math.max(1, Math.floor(text.length / 2));
        yield { type: "token", text: text.slice(0, cut) };
        yield { type: "tool_call", id: "c1", name: "ignored", argumentsJson: "{}" };
        yield { type: "token", text: text.slice(cut) };
        yield { type: "done", finishReason: id === "two-found-orders" ? doneReason : "stop" };
      })();
    },
  };
}

describe("recordSummaryReplies", () => {
  let dir: string;
  let fixtures: LoadedSummaryFixture[];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-summary-record-"));
    fixtures = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function sleeper(log: string[]): { readonly calls: number[]; readonly sleep: (ms: number) => Promise<void> } {
    const calls: number[] = [];
    return {
      calls,
      sleep: (ms) => {
        calls.push(ms);
        log.push(`sleep ${ms}`);
        return Promise.resolve();
      },
    };
  }

  it("has a wait of 8000 ms and a time limit of 15000 ms", () => {
    expect(SUMMARY_REQUEST_DELAY_MS).toBe(8000);
    expect(SUMMARY_EVAL_TIMEOUT_MS).toBe(15000);
  });

  it("sends 1 request for each fixture, waits 8000 ms between 2 requests, and writes 9 recordings", async () => {
    const log: string[] = [];
    const adapter = scriptedAdapter(fixtures, log, (id) => CORRECT_SUMMARY_REPLIES[id] ?? "");
    const wait = sleeper(log);

    const result = await recordSummaryReplies({
      fixtures,
      adapter,
      provider: "groq",
      model: MODEL,
      recordingsDir: dir,
      recordedAt: RECORDED_AT,
      delayMs: SUMMARY_REQUEST_DELAY_MS,
      sleep: wait.sleep,
      timeoutMs: SUMMARY_EVAL_TIMEOUT_MS,
    });

    expect(result.requestsSent).toBe(9);
    expect(result.problems).toEqual([]);
    expect(result.filesWritten).toEqual(SUMMARY_FIXTURE_IDS.map((id) => summaryRecordingFile(dir, id)));
    expect(wait.calls).toEqual(Array.from({ length: 8 }, () => 8000));
    expect(log).toEqual(SUMMARY_FIXTURE_IDS.flatMap((id, index) => (index === 0 ? [`stream ${id}`] : ["sleep 8000", `stream ${id}`])));
    expect(adapter.calls).toHaveLength(9);
    for (const [index, { fixture }] of fixtures.entries()) {
      const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
      expect(adapter.calls[index]?.messages).toEqual(request.messages);
      expect(adapter.calls[index]?.tools).toEqual([]);
    }
    expect((await readdir(dir)).sort()).toEqual(SUMMARY_FIXTURE_IDS.map((id) => `${id}.json`));
    for (const { fixture } of fixtures) {
      const read = await readSummaryRecording(dir, fixture);
      expect(read).toEqual({
        status: "ok",
        recording: {
          version: 1,
          fixture_id: fixture.id,
          provider: "groq",
          model: MODEL,
          prompt_version: "summary-v1",
          request_key: summaryRequestKey(fixture, MODEL),
          recorded_at: RECORDED_AT,
          reply: CORRECT_SUMMARY_REPLIES[fixture.id],
        },
      });
    }
  });

  it("never calls sleep with delayMs 0, and records each reply text as it is", async () => {
    const log: string[] = [];
    const adapter = scriptedAdapter(fixtures, log, (id) => (id === "no-order-id" ? "I am sorry. I cannot write the summary." : (CORRECT_SUMMARY_REPLIES[id] ?? "")));
    const wait = sleeper(log);

    const result = await recordSummaryReplies({
      fixtures,
      adapter,
      provider: "local",
      model: "mock-summary-model",
      recordingsDir: dir,
      recordedAt: RECORDED_AT,
      delayMs: 0,
      sleep: wait.sleep,
      timeoutMs: SUMMARY_EVAL_TIMEOUT_MS,
    });

    expect(wait.calls).toEqual([]);
    expect(result.requestsSent).toBe(9);
    expect(result.filesWritten).toHaveLength(9);
    expect(result.problems).toEqual([]);
    const noOrder = fixtures.find(({ fixture }) => fixture.id === "no-order-id")?.fixture;
    if (noOrder === undefined) {
      throw new Error("No fixture no-order-id");
    }
    const read = await readSummaryRecording(dir, noOrder);
    expect(read.status).toBe("ok");
    if (read.status === "ok") {
      expect(read.recording.reply).toBe("I am sorry. I cannot write the summary.");
      expect(read.recording.provider).toBe("local");
      expect(read.recording.model).toBe("mock-summary-model");
    }
  });

  it("gives 1 problem and no file for an adapter that throws for one fixture, and continues with the next fixture", async () => {
    const log: string[] = [];
    const adapter = scriptedAdapter(fixtures, log, (id) => {
      if (id === "goodbye-end") {
        throw new Error("socket hang up");
      }
      return CORRECT_SUMMARY_REPLIES[id] ?? "";
    });

    const result = await recordSummaryReplies({
      fixtures,
      adapter,
      provider: "groq",
      model: MODEL,
      recordingsDir: dir,
      recordedAt: RECORDED_AT,
      delayMs: 0,
      sleep: () => Promise.resolve(),
      timeoutMs: SUMMARY_EVAL_TIMEOUT_MS,
    });

    expect(result.requestsSent).toBe(9);
    expect(result.filesWritten).toHaveLength(8);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.startsWith("fixture goodbye-end: no complete reply")).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(SUMMARY_FIXTURE_IDS.filter((id) => id !== "goodbye-end").map((id) => `${id}.json`));
    for (const { fixture } of fixtures.filter(({ fixture: f }) => f.id !== "goodbye-end")) {
      expect((await readSummaryRecording(dir, fixture)).status).toBe("ok");
    }
  });

  it("gives 1 problem and no file for a done event with the finish reason abort", async () => {
    const adapter = scriptedAdapter(fixtures, [], (id) => CORRECT_SUMMARY_REPLIES[id] ?? "", "abort");

    const result = await recordSummaryReplies({
      fixtures,
      adapter,
      provider: "groq",
      model: MODEL,
      recordingsDir: dir,
      recordedAt: RECORDED_AT,
      delayMs: 0,
      sleep: () => Promise.resolve(),
      timeoutMs: SUMMARY_EVAL_TIMEOUT_MS,
    });

    expect(result.requestsSent).toBe(9);
    expect(result.filesWritten).toHaveLength(8);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.startsWith("fixture two-found-orders: no complete reply")).toBe(true);
  });

  it("aborts the signal after timeoutMs: an adapter that waits until abort gives a problem and no file", async () => {
    const adapter = scriptedAdapter(fixtures, [], async (id, signal) => {
      if (id !== "not-found-order") {
        return CORRECT_SUMMARY_REPLIES[id] ?? "";
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return null;
    });

    const two = fixtures.filter(({ fixture }) => fixture.id === "not-found-order" || fixture.id === "one-found-order");
    expect(two).toHaveLength(2);
    const started = Date.now();
    const result = await recordSummaryReplies({
      fixtures: two,
      adapter,
      provider: "local",
      model: "mock-summary-model",
      recordingsDir: dir,
      recordedAt: RECORDED_AT,
      delayMs: 0,
      sleep: () => Promise.resolve(),
      timeoutMs: 20,
    });

    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.requestsSent).toBe(2);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.startsWith("fixture not-found-order: no complete reply")).toBe(true);
    expect(result.filesWritten).toEqual([summaryRecordingFile(dir, "one-found-order")]);
    expect(await readdir(dir)).toEqual(["one-found-order.json"]);
  });
});
