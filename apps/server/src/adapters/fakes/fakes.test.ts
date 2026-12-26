import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_SESSION_CONFIG } from "../../session/config.js";
import { AdapterError, type AdapterScheduler, type LlmStreamEvent } from "../types.js";
import { ToneClipSource } from "./clip-source.js";
import { FakeLlmAdapter } from "./fake-llm.js";
import { FakeSttAdapter } from "./fake-stt.js";
import { FakeToolExecutor } from "./fake-tools.js";
import { FakeTtsAdapter } from "./fake-tts.js";
import { FakeVadAdapter, parseAudacityLabels } from "./fake-vad.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const SPEECH_NORMAL_LABELS = path.join(
  REPO_ROOT,
  "fixtures/audio/speech-normal.labels.txt",
);

class TestScheduler implements AdapterScheduler {
  #nowMs = 0;
  readonly #tasks: Array<{
    readonly at: number;
    readonly id: number;
    readonly cb: () => void;
    cancelled: boolean;
  }> = [];
  #nextId = 1;

  get nowMs(): number {
    return this.#nowMs;
  }

  get liveCount(): number {
    return this.#tasks.filter((t) => !t.cancelled).length;
  }

  schedule(delayMs: number, callback: () => void): () => void {
    const task = {
      at: this.#nowMs + Math.max(0, delayMs),
      id: this.#nextId++,
      cb: callback,
      cancelled: false,
    };
    this.#tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  }

  advanceBy(ms: number): void {
    const target = this.#nowMs + ms;
    while (true) {
      let nextIdx = -1;
      for (let i = 0; i < this.#tasks.length; i += 1) {
        const t = this.#tasks[i]!;
        if (t.cancelled || t.at > target) {
          continue;
        }
        if (
          nextIdx === -1 ||
          t.at < this.#tasks[nextIdx]!.at ||
          (t.at === this.#tasks[nextIdx]!.at && t.id < this.#tasks[nextIdx]!.id)
        ) {
          nextIdx = i;
        }
      }
      if (nextIdx === -1) {
        break;
      }
      const [task] = this.#tasks.splice(nextIdx, 1);
      if (task && !task.cancelled) {
        this.#nowMs = task.at;
        task.cb();
      }
    }
    this.#nowMs = target;
  }
}

describe("fake adapters", () => {
  it("FakeVad parses speech-normal.labels.txt and emits confirm/end events by seq", async () => {
    const adapter = new FakeVadAdapter({ labelFilePath: SPEECH_NORMAL_LABELS });
    const vad = await adapter.open();
    const frame = new Uint8Array(640);
    const emitted: Array<{
      seq: number;
      type: string;
      startSeq?: number;
      t0Seq?: number;
    }> = [];

    for (let seq = 0; seq < 665; seq += 1) {
      const events = await vad.feedFrame(frame, seq);
      for (const ev of events) {
        emitted.push({
          seq: ev.seq,
          type: ev.type,
          ...(ev.type === "speech_confirm" ? { startSeq: ev.startSeq } : {}),
          ...(ev.type === "speech_end" ? { t0Seq: ev.t0Seq } : {}),
        });
      }
    }

    expect(emitted).toEqual([
      { seq: 94, type: "speech_confirm", startSeq: 80 },
      { seq: 227, type: "speech_end", t0Seq: 197 },
      { seq: 285, type: "speech_confirm", startSeq: 271 },
      { seq: 361, type: "speech_end", t0Seq: 331 },
      { seq: 406, type: "speech_confirm", startSeq: 392 },
      { seq: 488, type: "speech_end", t0Seq: 458 },
      { seq: 532, type: "speech_confirm", startSeq: 518 },
      { seq: 587, type: "speech_end", t0Seq: 557 },
    ]);

    await vad.close();
  });

  it("parseAudacityLabels ignores comments and blank lines", () => {
    const parsed = parseAudacityLabels("# header\n\n1.0\t2.5\tHello world\n");
    expect(parsed).toEqual([
      { index: 1, startMs: 1000, endMs: 2500, text: "Hello world" },
    ]);
  });

  it("FakeStt counts frames, emits interim and final on finalize, and supports error injection", async () => {
    const scheduler = new TestScheduler();
    const adapter = new FakeSttAdapter({
      scheduler,
      turns: [
        {
          interimText: "What's the",
          interimDelayMs: 15,
          text: "What's the status?",
          latencyMs: 80,
        },
        {
          text: "",
          error: new AdapterError({
            stage: "stt",
            code: "stt_error",
            message: "bad stream",
            retryable: true,
          }),
          latencyMs: 30,
        },
      ],
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: unknown[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    session.startTurn(1);
    session.push(new Uint8Array(640));
    session.push(new Uint8Array(640));
    expect(session.startedTurnIds).toEqual([1]);
    expect(session.pushedFrames).toBe(2);

    await session.finalize(1);
    scheduler.advanceBy(20);
    await Promise.resolve();
    expect(received).toEqual([
      { type: "partial", turnId: 1, text: "What's the" },
    ]);

    scheduler.advanceBy(70);
    await Promise.resolve();
    expect(received).toEqual([
      { type: "partial", turnId: 1, text: "What's the" },
      {
        type: "final",
        turnId: 1,
        text: "What's the status?",
        fromFinalize: true,
      },
    ]);

    await session.finalize(2);
    scheduler.advanceBy(40);
    await Promise.resolve();
    expect(received).toHaveLength(3);
    expect(received[2]).toMatchObject({ type: "error" });

    await session.close();
    await reader;
    expect(scheduler.liveCount).toBe(0);
  });

  it("FakeLlm scripts replies, tool calls with preToolText, errors, and AbortSignal", async () => {
    const scheduler = new TestScheduler();
    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        { kind: "reply", text: "Hello there.", latencyMs: 25 },
        {
          kind: "tool_call",
          preToolText: "Let me check that for you.",
          calls: [
            {
              id: "call_1",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 30,
        },
        { kind: "reply", text: "This will abort.", latencyMs: 100 },
      ],
    });

    const ac1 = new AbortController();
    const events1: LlmStreamEvent[] = [];
    const p1 = (async () => {
      for await (const ev of llm.stream(
        [{ role: "user", content: "Hi" }],
        [],
        ac1.signal,
      )) {
        events1.push(ev);
      }
    })();
    scheduler.advanceBy(30);
    await p1;
    expect(events1).toEqual([
      { type: "token", text: "Hello there." },
      {
        type: "done",
        finishReason: "stop",
        usage: { promptTokens: 20, completionTokens: 10 },
      },
    ]);

    const ac2 = new AbortController();
    const events2: LlmStreamEvent[] = [];
    const p2 = (async () => {
      for await (const ev of llm.stream(
        [{ role: "user", content: "Order 1042?" }],
        [],
        ac2.signal,
      )) {
        events2.push(ev);
      }
    })();
    scheduler.advanceBy(35);
    await p2;
    expect(events2).toEqual([
      { type: "token", text: "Let me check that for you." },
      {
        type: "tool_call",
        id: "call_1",
        name: "get_order_status",
        argumentsJson: '{"order_id":"1042"}',
      },
      {
        type: "done",
        finishReason: "tool_calls",
        usage: { promptTokens: 25, completionTokens: 12 },
      },
    ]);

    const ac3 = new AbortController();
    const events3: LlmStreamEvent[] = [];
    const p3 = (async () => {
      for await (const ev of llm.stream([], [], ac3.signal)) {
        events3.push(ev);
      }
    })();
    scheduler.advanceBy(10);
    ac3.abort();
    await p3;
    expect(events3).toEqual([{ type: "done", finishReason: "abort" }]);
    expect(scheduler.liveCount).toBe(0);
  });

  it("FakeTts produces odd-sized 24 kHz sine chunks, flushed marker, and cancels on abort", async () => {
    const scheduler = new TestScheduler();
    const tts = new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 100, firstAudioLatencyMs: 20, chunkBytes: 1001 },
        { durationMs: 200, firstAudioLatencyMs: 50, chunkBytes: 1001 },
      ],
    });
    const session = await tts.open({
      sampleRate: 24000,
      channels: 1,
      encoding: "linear16",
    });

    const ac1 = new AbortController();
    const t1 = session.startTurn(1, ac1.signal);
    t1.push("Hello world.");
    t1.end();

    const chunks: number[] = [];
    let flushedChars = 0;
    const read1 = (async () => {
      for await (const item of t1.audio) {
        if (item.type === "audio" && item.pcm24k) {
          chunks.push(item.pcm24k.byteLength);
        } else if (item.type === "flushed") {
          flushedChars = item.flushedChars ?? 0;
        }
      }
    })();
    scheduler.advanceBy(25);
    await read1;
    expect(chunks.reduce((a, b) => a + b, 0)).toBe(4800);
    expect(chunks[0]).toBe(1001);
    expect(flushedChars).toBe(12);

    const ac2 = new AbortController();
    const t2 = session.startTurn(2, ac2.signal);
    t2.push("Aborted");
    t2.end();
    const chunks2: unknown[] = [];
    const read2 = (async () => {
      for await (const item of t2.audio) {
        chunks2.push(item);
      }
    })();
    scheduler.advanceBy(10);
    ac2.abort();
    await read2;
    expect(chunks2).toEqual([]);
    expect(session.clearedTurnIds).toEqual([2]);

    await session.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("FakeToolExecutor runs tools-v4 and respects AbortSignal", async () => {
    const scheduler = new TestScheduler();
    const tools = new FakeToolExecutor({ scheduler });
    expect(tools.definitions.map((d) => d.name)).toEqual(["get_order_status"]);

    const ac = new AbortController();
    const orderPromise = tools.execute(
      "get_order_status",
      '{"order_id":"1042"}',
      {
        sessionId: "s1",
        timezone: "Asia/Kolkata",
        signal: ac.signal,
      },
    );
    scheduler.advanceBy(15);

    expect(await orderPromise).toEqual({
      order_id: "1042",
      status: "shipped",
      eta: "tomorrow",
    });

    await expect(
      tools.execute("get_current_time", "{}", {
        sessionId: "s1",
        timezone: "Asia/Kolkata",
        signal: ac.signal,
      }),
    ).rejects.toThrow("Unknown tool: get_current_time");

    const acAbort = new AbortController();
    const abortedPromise = tools.execute(
      "get_order_status",
      '{"order_id":"1042"}',
      {
        sessionId: "s1",
        timezone: "UTC",
        signal: acAbort.signal,
      },
    );
    acAbort.abort();
    await expect(abortedPromise).rejects.toThrow("Tool execution aborted");
    expect(scheduler.liveCount).toBe(0);
  });

  it("ToneClipSource generates deterministic non-zero PCM16LE tone buffers", () => {
    const clips = new ToneClipSource(DEFAULT_SESSION_CONFIG.clips);
    const ack = clips.getClip("ack");
    const fallback = clips.getClip("fallback");
    const goodbye = clips.getClip("goodbye");

    expect(ack.byteLength).toBe(DEFAULT_SESSION_CONFIG.clips.ack.bytes);
    expect(fallback.byteLength).toBe(DEFAULT_SESSION_CONFIG.clips.fallback.bytes);
    expect(goodbye.byteLength).toBe(DEFAULT_SESSION_CONFIG.clips.goodbye.bytes);
    expect(ack.some((b) => b !== 0)).toBe(true);
    expect(fallback.some((b) => b !== 0)).toBe(true);
    expect(goodbye.some((b) => b !== 0)).toBe(true);
  });
});

describe("fake adapters: usage reports by option", () => {
  async function runSttTurn(
    turn: NonNullable<ConstructorParameters<typeof FakeSttAdapter>[0]["turns"]>[number],
  ): Promise<unknown[]> {
    const scheduler = new TestScheduler();
    const adapter = new FakeSttAdapter({ scheduler, turns: [turn] });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });
    const received: unknown[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();
    session.startTurn(1);
    session.push(new Uint8Array(640));
    await session.finalize(1);
    scheduler.advanceBy(40);
    await Promise.resolve();
    await session.close();
    await reader;
    expect(scheduler.liveCount).toBe(0);
    return received;
  }

  async function runTtsTurn(
    turn: NonNullable<ConstructorParameters<typeof FakeTtsAdapter>[0]["turns"]>[number],
  ): Promise<Array<{ readonly type: string; readonly [key: string]: unknown }>> {
    const scheduler = new TestScheduler();
    const tts = new FakeTtsAdapter({ scheduler, turns: [turn] });
    const session = await tts.open({
      sampleRate: 24000,
      channels: 1,
      encoding: "linear16",
    });
    const ttsTurn = session.startTurn(1, new AbortController().signal);
    ttsTurn.push("Hello world.");
    ttsTurn.end();
    const received: Array<{ readonly type: string; readonly [key: string]: unknown }> = [];
    const reader = (async () => {
      for await (const item of ttsTurn.audio) {
        received.push({ ...item });
      }
    })();
    scheduler.advanceBy(100);
    await reader;
    await session.close();
    return received;
  }

  it("FakeStt with usageAudioMs [300, 700, 10000] sends 3 final events", async () => {
    const received = await runSttTurn({
      text: "hello",
      latencyMs: 40,
      usageAudioMs: [300, 700, 10_000],
    });
    expect(received).toStrictEqual([
      { type: "final", turnId: 1, text: "", fromFinalize: false, usage: { audioMs: 300 } },
      { type: "final", turnId: 1, text: "", fromFinalize: false, usage: { audioMs: 700 } },
      {
        type: "final",
        turnId: 1,
        text: "hello",
        fromFinalize: true,
        usage: { audioMs: 10_000 },
      },
    ]);
  });

  it("FakeStt with no option or with [] sends one final event with no usage", async () => {
    const noOption = await runSttTurn({ text: "hello", latencyMs: 40 });
    const empty = await runSttTurn({ text: "hello", latencyMs: 40, usageAudioMs: [] });
    for (const received of [noOption, empty]) {
      expect(received).toStrictEqual([
        { type: "final", turnId: 1, text: "hello", fromFinalize: true },
      ]);
      expect(received[0]).not.toHaveProperty("usage");
    }
  });

  it("FakeTts with usageChars [5, 12, 40] sends 3 flushed chunks after the audio chunks", async () => {
    const received = await runTtsTurn({ usageChars: [5, 12, 40] });
    const firstFlushed = received.findIndex((c) => c.type === "flushed");
    expect(firstFlushed).toBeGreaterThan(0);
    const audio = received.slice(0, firstFlushed);
    expect(audio.every((c) => c.type === "audio")).toBe(true);
    expect(audio.some((c) => "usage" in c)).toBe(false);
    expect(received.slice(firstFlushed)).toStrictEqual([
      { type: "flushed", flushedChars: 12, usage: { chars: 5 } },
      { type: "flushed", flushedChars: 12, usage: { chars: 12 } },
      { type: "flushed", flushedChars: 12, usage: { chars: 40 } },
    ]);
  });

  it("FakeTts with no option sends one flushed chunk with no usage", async () => {
    const received = await runTtsTurn({});
    const flushed = received.filter((c) => c.type === "flushed");
    expect(flushed).toStrictEqual([{ type: "flushed", flushedChars: 12 }]);
    expect(flushed[0]).not.toHaveProperty("usage");
    expect(received.at(-1)).toStrictEqual({ type: "flushed", flushedChars: 12 });
  });

  it("FakeTts with omitFlushed and usageChars [5] sends no flushed chunk", async () => {
    const received = await runTtsTurn({ omitFlushed: true, usageChars: [5] });
    expect(received.length).toBeGreaterThan(0);
    expect(received.every((c) => c.type === "audio")).toBe(true);
    expect(received.filter((c) => c.type === "flushed")).toStrictEqual([]);
  });
});

describe("FakeLlm preToolTokens (G29)", () => {
  it("sends one token event for each preToolTokens entry before the tool call, and not preToolText", async () => {
    const scheduler = new TestScheduler();
    const llm = new FakeLlmAdapter({
      scheduler,
      defaultLatencyMs: 0,
      responses: [
        {
          kind: "tool_call",
          preToolTokens: ["No", " worries", "!", " Let", " me", " pull", " that", " up", " for", " you", ".", "\n\n"],
          preToolText: "This text is not sent.",
          calls: [{ id: "call_t3", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
        },
      ],
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of llm.stream([{ role: "user", content: "Where is my order?" }], [], new AbortController().signal)) {
      events.push(ev);
    }

    expect(events.filter((ev) => ev.type === "token")).toEqual(
      ["No", " worries", "!", " Let", " me", " pull", " that", " up", " for", " you", ".", "\n\n"].map((text) => ({
        type: "token",
        text,
      })),
    );
    expect(events.slice(12).map((ev) => ev.type)).toEqual(["tool_call", "done"]);
    expect(events[12]).toEqual({
      type: "tool_call",
      id: "call_t3",
      name: "get_order_status",
      argumentsJson: '{"order_id":"1042"}',
    });
  });
});
