import { decodeAgentAudioFrame, type ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { PacedAudioSink } from "./audio-sink.js";
import { VirtualClock } from "./clock.js";
import type { SessionTransport } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";

function createTestLogger() {
  const warnings: Array<{ readonly obj: unknown; readonly msg?: string | undefined }> = [];
  const logger = {
    warn: (obj: unknown, msg?: string) => warnings.push({ obj, msg }),
    debug: () => {},
    info: () => {},
    error: () => {},
    child: () => logger,
  } as unknown as FastifyBaseLogger;
  return { logger, warnings };
}

function createSinkHarness(
  onFirstFrameSent: (
    turnId: number,
    kind: string,
    at: number,
  ) => void = vi.fn(),
) {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const { logger, warnings } = createTestLogger();
  const sentJson: ServerJsonEvent[] = [];
  const sentBinary: Uint8Array[] = [];
  const closed: Array<{ code: number; reason: string }> = [];

  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: (frame) => sentBinary.push(frame),
    close: (code, reason) => closed.push({ code, reason }),
    getBufferedAmount: () => 256,
  };

  const sink = new PacedAudioSink({
    clock,
    scheduler,
    transport,
    logger,
    callbacks: { onFirstFrameSent },
  });

  return {
    clock,
    scheduler,
    warnings,
    sentJson,
    sentBinary,
    closed,
    onFirstFrameSent,
    sink,
  };
}

describe("PacedAudioSink", () => {
  it("frames odd chunks into 960 B payloads, carries remainders, and sends continuous seq across ack and reply", () => {
    const h = createSinkHarness();

    // Ack segment: 2 chunks of 1001 B = 2002 B -> 2 full 960 B frames + 82 B short frame
    h.sink.enqueuePcm(1, "ack", new Uint8Array(1001));
    h.sink.enqueuePcm(1, "ack", new Uint8Array(1001));
    // Reply segment starts on same turnId -> flushes ack's 82 B remainder cleanly before reply audio_start
    h.sink.enqueuePcm(1, "reply", new Uint8Array(1001));
    h.sink.enqueuePcm(1, "reply", new Uint8Array(1001));
    h.sink.endTurn(1);

    expect(h.sentJson).toEqual([
      { type: "audio_start", turn_id: 1, kind: "ack", seq: 0 },
      { type: "audio_start", turn_id: 1, kind: "reply", seq: 3 },
      { type: "agent_audio_end", turn_id: 1, total_bytes: 4004 },
    ]);

    const decoded = h.sentBinary.map((b) => decodeAgentAudioFrame(b));
    expect(decoded.map((d) => [d.header.seq, d.pcm24k.byteLength])).toEqual([
      [0, 960],
      [1, 960],
      [2, 82],
      [3, 960],
      [4, 960],
      [5, 82],
    ]);

    expect(h.onFirstFrameSent).toHaveBeenCalledTimes(2);
    expect(h.onFirstFrameSent).toHaveBeenNthCalledWith(1, 1, "ack", 1000);
    expect(h.onFirstFrameSent).toHaveBeenNthCalledWith(2, 1, "reply", 1000);
    expect(h.sink.getTelemetry()).toEqual({
      bufferedAmount: 256,
      maxBufferedAmount: 256,
    });
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("drops a trailing odd byte on endTurn and writes a warn log (H9)", () => {
    const h = createSinkHarness();
    h.sink.enqueuePcm(2, "reply", new Uint8Array(963));
    h.sink.endTurn(2);

    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]!.msg).toBe("dropped_trailing_odd_byte");
    expect(h.sentJson).toEqual([
      { type: "audio_start", turn_id: 2, kind: "reply", seq: 0 },
      { type: "agent_audio_end", turn_id: 2, total_bytes: 962 },
    ]);
    expect(decodeAgentAudioFrame(h.sentBinary[1]!).pcm24k.byteLength).toBe(2);
  });

  it("paces sending using G18 playEndAt (< 500 ms lead budget) across 20 ms ticks", () => {
    const h = createSinkHarness();
    // 1500 ms of audio = 75 frames of 960 B = 72000 B
    h.sink.enqueuePcm(3, "reply", new Uint8Array(72_000));
    h.sink.endTurn(3);

    // At t=1000, frames 0..24 (25 * 20 = 500 ms) are sent immediately; frame 25 sees leadMs=500 >= 500 and pauses.
    expect(h.sentBinary).toHaveLength(25);
    expect(h.sentJson.some((e) => e.type === "agent_audio_end")).toBe(false);
    expect(h.scheduler.liveCount).toBe(1);

    // Advance 20 ms -> one more 20 ms frame sent per 20 ms tick
    h.scheduler.advanceBy(20);
    expect(h.sentBinary).toHaveLength(26);

    // Advance remaining 1500 ms -> all 75 frames + agent_audio_end sent
    h.scheduler.advanceBy(1500);
    expect(h.sentBinary).toHaveLength(75);
    expect(h.sentJson.at(-1)).toEqual({
      type: "agent_audio_end",
      turn_id: 3,
      total_bytes: 72_000,
    });
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("drops unsent queued frames on abortTurn and keeps sent byte count accurate", () => {
    const h = createSinkHarness();
    h.sink.enqueuePcm(4, "reply", new Uint8Array(48_000)); // 50 frames (1000 ms)
    expect(h.sentBinary).toHaveLength(25);
    expect(h.sink.getQueuedCount()).toBe(25);

    h.sink.abortTurn(4);
    expect(h.sink.getQueuedCount()).toBe(0);
    expect(h.sink.getSentBytes(4)).toBe(25 * 960);
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("drains queued frames unpaced on drainUnpaced (H13 graceful close)", () => {
    const h = createSinkHarness();
    h.sink.enqueuePcm(5, "clip", new Uint8Array(72_000)); // 75 frames (1500 ms)
    h.sink.endTurn(5);
    expect(h.sentBinary).toHaveLength(25);

    h.sink.drainUnpaced();
    expect(h.sentBinary).toHaveLength(75);
    expect(h.sentJson.at(-1)).toEqual({
      type: "agent_audio_end",
      turn_id: 5,
      total_bytes: 72_000,
    });
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("drops all queued frames and remainders on dropAll (H13 silentEnd/WS_CLOSE)", () => {
    const h = createSinkHarness();
    h.sink.enqueuePcm(6, "clip", new Uint8Array(48_100));
    expect(h.sentBinary).toHaveLength(25);
    expect(h.sink.hasPending()).toBe(true);

    h.sink.dropAll();
    expect(h.sink.hasPending()).toBe(false);
    expect(h.sink.getQueuedCount()).toBe(0);
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("ignores enqueue/endTurn after abortTurn and handles abort during onFirstFrameSent", () => {
    let sinkRef: PacedAudioSink | null = null;
    const h = createSinkHarness((turnId) => {
      if (turnId === 8) {
        sinkRef?.abortTurn(8);
      }
    });
    sinkRef = h.sink;

    h.sink.abortTurn(7);
    h.sink.enqueuePcm(7, "reply", new Uint8Array(960));
    h.sink.endTurn(7);
    expect(h.sentBinary).toHaveLength(0);

    h.sink.enqueuePcm(8, "reply", new Uint8Array(1920));
    expect(h.sentBinary).toHaveLength(0);
  });

  it("resets playEndAt on abortTurn so a subsequent turn starts pacing immediately", () => {
    const h = createSinkHarness();
    // Enqueue 2000 ms (100 frames) -> bursts 25 (500 ms), queues 75 frames ahead
    h.sink.enqueuePcm(1, "reply", new Uint8Array(96_000));
    expect(h.sentBinary).toHaveLength(25);
    expect(h.sink.getQueuedCount()).toBe(75);

    // Abort turn 1 -> queue empties and pacing lead resets
    h.sink.abortTurn(1);
    expect(h.sink.getQueuedCount()).toBe(0);
    expect(h.scheduler.liveCount).toBe(0);

    // Advance only 20 ms (well inside old 2000 ms horizon); turn 2 frames burst immediately
    h.clock.advance(20);
    h.sink.enqueuePcm(2, "reply", new Uint8Array(9600)); // 10 frames (200 ms)
    expect(h.sentBinary).toHaveLength(35);
    expect(decodeAgentAudioFrame(h.sentBinary.at(-1)!).header.turn_id).toBe(2);
  });
});
