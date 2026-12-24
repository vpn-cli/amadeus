import { decodeAgentAudioFrame, type ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import type {
  CallRecordEndReason,
  CallRecordPort,
} from "../record/call-recorder.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { VirtualClock } from "./clock.js";
import { SessionRuntime, type SessionTransport } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

interface LogEntry {
  readonly level: string;
  readonly obj: unknown;
  readonly msg?: string | undefined;
}

function createTestLogger(): {
  readonly logger: FastifyBaseLogger;
  readonly entries: LogEntry[];
} {
  const entries: LogEntry[] = [];
  const make = (): FastifyBaseLogger =>
    ({
      level: "debug",
      debug: (obj: unknown, msg?: string) =>
        entries.push({ level: "debug", obj, msg }),
      info: (obj: unknown, msg?: string) =>
        entries.push({ level: "info", obj, msg }),
      warn: (obj: unknown, msg?: string) =>
        entries.push({ level: "warn", obj, msg }),
      error: (obj: unknown, msg?: string) =>
        entries.push({ level: "error", obj, msg }),
      fatal: (obj: unknown, msg?: string) =>
        entries.push({ level: "fatal", obj, msg }),
      trace: () => {},
      silent: () => {},
      child: () => make(),
    }) as unknown as FastifyBaseLogger;
  return { logger: make(), entries };
}

/** A fake record port: it keeps a copy of each call. */
class FakeCallRecordPort implements CallRecordPort {
  readonly mic: Array<{ readonly seq: number; readonly bytes: Uint8Array }> = [];
  readonly agent: Array<{ readonly turnId: number; readonly bytes: Uint8Array }> =
    [];
  readonly speechStarts: Array<readonly [number, number]> = [];
  readonly speechEnds: Array<readonly [number, number]> = [];
  readonly playbacks: Array<readonly [number, number, boolean]> = [];
  readonly ends: Array<CallRecordEndReason | null> = [];
  micFrameThrows = false;

  micFrame(seq: number, pcm16k: Uint8Array): void {
    if (this.micFrameThrows) {
      throw new Error("disk full");
    }
    this.mic.push({ seq, bytes: pcm16k.slice() });
  }

  agentFrame(turnId: number, pcm24k: Uint8Array): void {
    this.agent.push({ turnId, bytes: pcm24k.slice() });
  }

  userSpeechStart(turnId: number, startSeq: number): void {
    this.speechStarts.push([turnId, startSeq]);
  }

  userSpeechEnd(turnId: number, t0Seq: number): void {
    this.speechEnds.push([turnId, t0Seq]);
  }

  playback(turnId: number, playedMs: number, interrupted: boolean): void {
    this.playbacks.push([turnId, playedMs, interrupted]);
  }

  end(reason: CallRecordEndReason | null): void {
    this.ends.push(reason);
  }
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function advanceVirtual(
  scheduler: VirtualTimerScheduler,
  totalMs: number,
  stepMs = 10,
): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    scheduler.advanceBy(step);
    await flushMicrotasks();
    remaining -= step;
  }
  await flushMicrotasks();
}

/**
 * Makes a SessionRuntime with the fake adapters, the virtual clock and the
 * default PacedAudioSink, and gives it the fake record port.
 */
function createHarness(port: FakeCallRecordPort) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const { logger, entries } = createTestLogger();
  const sentJson: ServerJsonEvent[] = [];
  const sentBinary: Uint8Array[] = [];
  const closedWith: Array<{ code: number; reason: string }> = [];

  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: (buf) => sentBinary.push(buf.slice()),
    close: (code, reason) => closedWith.push({ code, reason }),
    ping: () => {},
    getBufferedAmount: () => 0,
  };

  const config = DEFAULT_SESSION_CONFIG;
  const runtime = new SessionRuntime({
    sessionId: "sess-rec",
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: new FakeVadAdapter({
      labels: [{ index: 1, startMs: 100, endMs: 500, text: "hi" }],
    }),
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [{ text: "hello", latencyMs: 40 }],
    }),
    llmAdapters: [
      new FakeLlmAdapter({
        scheduler,
        responses: [{ kind: "reply", text: "Hi there!", latencyMs: 20 }],
      }),
    ],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 300, firstAudioLatencyMs: 20, chunkBytes: 1001 }],
    }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore: new InMemoryTurnStore(),
    turnTimer: new TurnTimer(),
    transport,
    callRecord: port,
  });

  return { clock, scheduler, entries, sentJson, sentBinary, closedWith, runtime };
}

type Harness = ReturnType<typeof createHarness>;

/** Gives mic frames of 640 B with 20 ms of virtual time for each frame. */
function feedMicFrames(h: Harness, count: number): void {
  for (let i = 0; i < count; i += 1) {
    h.clock.advance(20);
    h.runtime.handleMicFrame(new Uint8Array(640).fill(i % 251));
  }
}

/** Starts the call and runs turn 1 until its turn_metrics event. */
async function runOneTurn(h: Harness): Promise<void> {
  h.runtime.startSession("UTC", 1);
  await flushMicrotasks();
  expect(h.sentJson[0]).toMatchObject({ type: "session_ready" });
  feedMicFrames(h, 60);
  await advanceVirtual(h.scheduler, 1500);
}

function turnMetricsOf(
  h: Harness,
  turnId: number,
): Extract<ServerJsonEvent, { type: "turn_metrics" }> | undefined {
  return h.sentJson.find(
    (e): e is Extract<ServerJsonEvent, { type: "turn_metrics" }> =>
      e.type === "turn_metrics" && e.turn_id === turnId,
  );
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe("SessionRuntime call record port", () => {
  it("gives each accepted mic frame with its seq to the port", async () => {
    const port = new FakeCallRecordPort();
    const h = createHarness(port);

    // State IDLE: the runtime does not accept the frame, so the port gets no call.
    h.runtime.handleMicFrame(new Uint8Array(640).fill(200));
    expect(port.mic).toHaveLength(0);

    const h2Port = new FakeCallRecordPort();
    const h2 = createHarness(h2Port);
    h2.runtime.startSession("UTC", 1);
    await flushMicrotasks();
    expect(h2.sentJson[0]).toMatchObject({ type: "session_ready" });

    const n = 8;
    const given: Uint8Array[] = [];
    for (let i = 0; i < n; i += 1) {
      const frame = new Uint8Array(640).map((_, j) => (i * 31 + j) % 256);
      given.push(frame);
      h2.clock.advance(20);
      h2.runtime.handleMicFrame(frame);
    }

    expect(h2Port.mic).toHaveLength(n);
    expect(h2Port.mic.map((c) => c.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    h2Port.mic.forEach((c, i) => {
      expect(Array.from(c.bytes)).toEqual(Array.from(given[i]!));
    });

    // A frame that is not 640 B gets no call.
    h2.clock.advance(20);
    h2.runtime.handleMicFrame(new Uint8Array(320));
    await flushMicrotasks();
    expect(h2Port.mic).toHaveLength(n);

    h.runtime.close();
    h2.runtime.close();
  });

  it("gives the speech start and the speech end of a turn to the port", async () => {
    const port = new FakeCallRecordPort();
    const h = createHarness(port);
    await runOneTurn(h);
    // The runtime sends turn_metrics after the playback_done report of the client.
    h.runtime.handlePlaybackDone(1, 300);
    await flushMicrotasks();

    const metrics = turnMetricsOf(h, 1);
    expect(metrics).toBeDefined();
    const t0Seq = metrics!.t0_seq;
    expect(t0Seq).not.toBeNull();

    expect(port.speechStarts).toHaveLength(1);
    expect(port.speechEnds).toEqual([[1, t0Seq]]);
    const [startTurnId, startSeq] = port.speechStarts[0]!;
    expect(startTurnId).toBe(1);
    // The speech of the turn starts before its end (t0Seq).
    expect(startSeq).toBeGreaterThanOrEqual(0);
    expect(startSeq).toBeLessThanOrEqual(t0Seq!);

    h.runtime.close();
  });

  it("gives each agent frame that the sink sent to the port", async () => {
    const port = new FakeCallRecordPort();
    const h = createHarness(port);
    await runOneTurn(h);
    expect(
      h.sentJson.some((e) => e.type === "agent_audio_end" && e.turn_id === 1),
    ).toBe(true);

    expect(h.sentBinary.length).toBeGreaterThan(0);
    expect(port.agent).toHaveLength(h.sentBinary.length);

    const decoded = h.sentBinary.map((frame) => decodeAgentAudioFrame(frame));
    decoded.forEach((frame, i) => {
      expect(port.agent[i]!.turnId).toBe(frame.header.turn_id);
    });
    const portBytes = concat(port.agent.map((c) => c.bytes));
    const wireBytes = concat(decoded.map((frame) => frame.pcm24k));
    expect(portBytes.byteLength).toBeGreaterThan(0);
    expect(Array.from(portBytes)).toEqual(Array.from(wireBytes));

    h.runtime.close();
  });

  it("gives the playback_done and interrupt reports to the port", async () => {
    const port = new FakeCallRecordPort();
    const h = createHarness(port);
    await runOneTurn(h);
    const t = 1;

    h.runtime.handlePlaybackDone(t, 100);
    expect(port.playbacks).toEqual([[t, 100, false]]);

    h.runtime.handleInterrupt(t, 120, 25);
    expect(port.playbacks).toEqual([
      [t, 100, false],
      [t, 120, true],
    ]);
    await flushMicrotasks();

    h.runtime.close();
  });

  it("ends the port one time with the end reason", async () => {
    const port = new FakeCallRecordPort();
    const h = createHarness(port);
    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();
    feedMicFrames(h, 3);

    h.runtime.handleEndCall();
    await flushMicrotasks();
    expect(h.runtime.isClosed).toBe(true);
    expect(h.closedWith).toEqual([{ code: 1000, reason: "user_end_call" }]);
    expect(port.ends).toEqual(["user_end_call"]);

    h.runtime.close();
    expect(port.ends).toHaveLength(1);
    expect(port.ends).toEqual(["user_end_call"]);

    // After the end, the runtime gives the port no more calls.
    h.runtime.handlePlaybackDone(1, 10);
    expect(port.playbacks).toHaveLength(0);
  });

  it("a port error does not stop the call", async () => {
    const port = new FakeCallRecordPort();
    port.micFrameThrows = true;
    const h = createHarness(port);
    await runOneTurn(h);
    h.runtime.handlePlaybackDone(1, 300);
    await flushMicrotasks();

    expect(
      h.sentJson.some(
        (e) =>
          e.type === "agent_text" && e.turn_id === 1 && e.text === "Hi there!",
      ),
    ).toBe(true);
    expect(turnMetricsOf(h, 1)).toBeDefined();
    expect(h.sentBinary.length).toBeGreaterThan(0);
    // The other port calls continue after the error.
    expect(port.agent).toHaveLength(h.sentBinary.length);
    expect(port.speechEnds).toHaveLength(1);

    const failures = h.entries.filter(
      (e) => e.level === "warn" && e.msg === "call_record_port_failed",
    );
    expect(failures).toHaveLength(1);

    h.runtime.handleEndCall();
    await flushMicrotasks();
    expect(port.ends).toEqual(["user_end_call"]);
    expect(
      h.entries.filter(
        (e) => e.level === "warn" && e.msg === "call_record_port_failed",
      ),
    ).toHaveLength(1);
  });
});
