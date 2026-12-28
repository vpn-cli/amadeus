import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LlmAdapter, LlmMessage, LlmStreamEvent, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures } from "./fixture.js";
import { recordSummaryReplies, type RecordSummaryOptions } from "./record.js";
import { readSummaryRecording } from "./recording.js";
import { CORRECT_SUMMARY_REPLIES } from "./testing.js";

const MODEL = "mock-model";

/** The fixture of a request: the fixture with the same user message of buildSummaryRequest. */
function fixtureIdOf(fixtures: readonly LoadedSummaryFixture[], messages: readonly LlmMessage[]): string {
  const user = messages.find((message) => message.role === "user")?.content;
  for (const { fixture } of fixtures) {
    const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
    if (request.messages.find((message) => message.role === "user")?.content === user) return fixture.id;
  }
  throw new Error("unknown request");
}

interface HandAdapter extends LlmAdapter {
  readonly calls: { readonly messages: readonly LlmMessage[]; readonly tools: readonly ToolDefinition[] }[];
}

/** A hand-written LlmAdapter object. `behave` gives the reply text, throws, or waits for the abort. */
function handAdapter(
  fixtures: readonly LoadedSummaryFixture[],
  behave: (id: string, signal: AbortSignal) => Promise<string | null>,
  finishOf: (id: string) => "stop" | "length" = () => "stop",
): HandAdapter {
  const calls: HandAdapter["calls"] = [];
  return {
    name: "hand",
    model: MODEL,
    calls,
    stream(messages, tools, signal): AsyncIterable<LlmStreamEvent> {
      calls.push({ messages, tools });
      const id = fixtureIdOf(fixtures, messages);
      return (async function* (): AsyncGenerator<LlmStreamEvent> {
        const text = await behave(id, signal);
        if (text === null) return;
        yield { type: "token", text };
        yield { type: "done", finishReason: finishOf(id) };
      })();
    },
  };
}

describe("recordSummaryReplies", () => {
  let dir: string;
  let fixtures: LoadedSummaryFixture[];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-sq-record-"));
    fixtures = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function options(adapter: LlmAdapter, extra: Partial<RecordSummaryOptions>): RecordSummaryOptions {
    return {
      fixtures,
      adapter,
      provider: "local",
      model: MODEL,
      recordingsDir: dir,
      recordedAt: "2026-12-28T12:00:00.000Z",
      delayMs: 0,
      sleep: () => Promise.resolve(),
      timeoutMs: 15000,
      ...extra,
    };
  }

  it("with delayMs 8000, sends 9 requests, writes 9 files and sleeps 8 times for 8000 ms", async () => {
    const adapter = handAdapter(fixtures, (id) => Promise.resolve(CORRECT_SUMMARY_REPLIES[id] ?? ""));
    const sleeps: number[] = [];
    const result = await recordSummaryReplies(
      options(adapter, {
        delayMs: 8000,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }),
    );

    expect(result.requestsSent).toBe(9);
    expect(result.filesWritten).toHaveLength(9);
    expect(result.problems).toEqual([]);
    expect(sleeps).toEqual([8000, 8000, 8000, 8000, 8000, 8000, 8000, 8000]);
    expect(adapter.calls).toHaveLength(9);
    for (const [index, { fixture }] of fixtures.entries()) {
      const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
      expect(adapter.calls[index]?.messages).toEqual(request.messages);
      expect(adapter.calls[index]?.tools).toEqual([]);
      expect((await readSummaryRecording(dir, fixture)).status).toBe("ok");
    }
  });

  it("with delayMs 0, never calls sleep", async () => {
    const adapter = handAdapter(fixtures, (id) => Promise.resolve(CORRECT_SUMMARY_REPLIES[id] ?? ""));
    let sleepCalls = 0;
    const result = await recordSummaryReplies(
      options(adapter, {
        delayMs: 0,
        sleep: () => {
          sleepCalls += 1;
          return Promise.resolve();
        },
      }),
    );
    expect(sleepCalls).toBe(0);
    expect(result.filesWritten).toHaveLength(9);
  });

  it("an adapter that throws for one fixture gives 1 problem, 8 files and 9 requests", async () => {
    const adapter = handAdapter(fixtures, (id) =>
      id === "cancel-order" ? Promise.reject(new Error("connection reset")) : Promise.resolve(CORRECT_SUMMARY_REPLIES[id] ?? ""),
    );
    const result = await recordSummaryReplies(options(adapter, {}));

    expect(result.requestsSent).toBe(9);
    expect(result.filesWritten).toHaveLength(8);
    expect(result.problems).toEqual(["fixture cancel-order: no complete reply: connection reset"]);
    expect(await readdir(dir)).not.toContain("cancel-order.json");
    for (const { fixture } of fixtures.filter((entry) => entry.fixture.id !== "cancel-order")) {
      expect((await readSummaryRecording(dir, fixture)).status).toBe("ok");
    }
  });

  it("a done event with the finish reason length (token limit) gives a problem and no file", async () => {
    const adapter = handAdapter(
      fixtures,
      (id) => Promise.resolve(CORRECT_SUMMARY_REPLIES[id] ?? ""),
      (id) => (id === "one-found-order" ? "length" : "stop"),
    );
    const result = await recordSummaryReplies(options(adapter, {}));

    expect(result.requestsSent).toBe(9);
    expect(result.problems).toEqual(['fixture one-found-order: no complete reply: the stream ended with the finish reason "length"']);
    expect(result.filesWritten).toHaveLength(8);
    expect(await readdir(dir)).not.toContain("one-found-order.json");
  });

  it("with timeoutMs 20, an adapter that waits until abort gives a problem and no file", async () => {
    const adapter = handAdapter(fixtures, (id, signal) => {
      if (id !== "no-order-id") return Promise.resolve(CORRECT_SUMMARY_REPLIES[id] ?? "");
      return new Promise<string | null>((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
    });
    const result = await recordSummaryReplies(options(adapter, { timeoutMs: 20 }));

    expect(result.requestsSent).toBe(9);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.startsWith("fixture no-order-id: no complete reply")).toBe(true);
    expect(result.filesWritten).toHaveLength(8);
    expect(await readdir(dir)).not.toContain("no-order-id.json");
  });
});
