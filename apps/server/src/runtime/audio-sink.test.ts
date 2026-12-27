import {
  decodeAgentAudioFrame,
  type AudioStartKind,
  type ServerJsonEvent,
} from "@amadeus/protocol";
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
  onFrameSent?: (turnId: number, kind: AudioStartKind, pcm24k: Uint8Array) => void,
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
    callbacks: {
      onFirstFrameSent,
      ...(onFrameSent !== undefined ? { onFrameSent } : {}),
    },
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

  it("keeps seq unique and the order correct when onFirstFrameSent calls endTurn", () => {
    // A tool turn: the reply comes after the ack clip, and the runtime ends
    // the turn from inside the first-frame callback of the reply segment.
    let sinkRef: PacedAudioSink | null = null;
    const h = createSinkHarness((turnId, kind) => {
      if (turnId === 3 && kind === "reply") {
        sinkRef?.endTurn(3);
      }
    });
    sinkRef = h.sink;

    h.sink.enqueuePcm(3, "ack", new Uint8Array(960));
    h.sink.enqueuePcm(3, "reply", new Uint8Array(1920));

    const decoded = h.sentBinary.map((b) => decodeAgentAudioFrame(b));
    expect(decoded.map((d) => d.header.seq)).toEqual([0, 1, 2]);
    expect(h.sentJson).toEqual([
      { type: "audio_start", turn_id: 3, kind: "ack", seq: 0 },
      { type: "audio_start", turn_id: 3, kind: "reply", seq: 1 },
      { type: "agent_audio_end", turn_id: 3, total_bytes: 2880 },
    ]);
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("sends each frame and agent_audio_end before the close when onFirstFrameSent drains the sink", () => {
    // close_ws calls drainUnpaced, then closes the socket. All audio of the
    // turn must go out in the drain, before the close.
    let sinkRef: PacedAudioSink | null = null;
    let atClose: { binary: number; json: number } | null = null;
    const h = createSinkHarness((turnId, kind) => {
      if (turnId === 4 && kind === "reply") {
        sinkRef?.endTurn(4);
        sinkRef?.drainUnpaced();
        atClose = { binary: h.sentBinary.length, json: h.sentJson.length };
      }
    });
    sinkRef = h.sink;

    h.sink.enqueuePcm(4, "ack", new Uint8Array(960));
    h.sink.enqueuePcm(4, "reply", new Uint8Array(2880));

    expect(atClose).toEqual({ binary: 4, json: 3 });
    expect(h.sentBinary).toHaveLength(4);
    const decoded = h.sentBinary.map((b) => decodeAgentAudioFrame(b));
    expect(decoded.map((d) => d.header.seq)).toEqual([0, 1, 2, 3]);
    expect(h.sentJson).toEqual([
      { type: "audio_start", turn_id: 4, kind: "ack", seq: 0 },
      { type: "audio_start", turn_id: 4, kind: "reply", seq: 1 },
      { type: "agent_audio_end", turn_id: 4, total_bytes: 3840 },
    ]);
    expect(h.scheduler.liveCount).toBe(0);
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

  it("calls onFrameSent one time for each frame with the PCM payload", () => {
    const calls: Array<{
      readonly turnId: number;
      readonly kind: AudioStartKind;
      readonly pcm24k: Uint8Array;
    }> = [];
    const h = createSinkHarness(vi.fn(), (turnId, kind, pcm24k) => {
      calls.push({ turnId, kind, pcm24k: pcm24k.slice() });
    });

    // Turn 1: 2 ack frames + 82 B, then 1 reply frame + 41 B.
    const ack = new Uint8Array(2002).map((_, i) => i % 251);
    const reply = new Uint8Array(1001).map((_, i) => (i * 7) % 253);
    h.sink.enqueuePcm(1, "ack", ack);
    h.sink.enqueuePcm(1, "reply", reply);
    h.sink.endTurn(1);

    // One call for each binary frame that the transport got, with the PCM and no header.
    expect(calls).toHaveLength(h.sentBinary.length);
    expect(calls).toHaveLength(5);
    h.sentBinary.forEach((frame, i) => {
      const decoded = decodeAgentAudioFrame(frame);
      expect(calls[i]!.turnId).toBe(decoded.header.turn_id);
      expect(Array.from(calls[i]!.pcm24k)).toEqual(Array.from(decoded.pcm24k));
    });
    expect(calls.map((c) => [c.turnId, c.kind, c.pcm24k.byteLength])).toEqual([
      [1, "ack", 960],
      [1, "ack", 960],
      [1, "ack", 82],
      [1, "reply", 960],
      [1, "reply", 40],
    ]);
    const sent = new Uint8Array(calls.reduce((n, c) => n + c.pcm24k.byteLength, 0));
    let offset = 0;
    for (const c of calls) {
      sent.set(c.pcm24k, offset);
      offset += c.pcm24k.byteLength;
    }
    expect(Array.from(sent.subarray(0, 2002))).toEqual(Array.from(ack));
    expect(Array.from(sent.subarray(2002))).toEqual(Array.from(reply.subarray(0, 1000)));

    // Turn 2: 50 frames; 25 go out at once, the abort drops the other 25: no call for them.
    h.clock.advance(1000);
    h.sink.enqueuePcm(2, "reply", new Uint8Array(48_000));
    expect(calls).toHaveLength(5 + 25);
    h.sink.abortTurn(2);
    h.scheduler.advanceBy(2000);
    expect(calls).toHaveLength(5 + 25);

    // Turn 3: dropAll drops the queued frames: no call for them.
    h.clock.advance(2000);
    h.sink.enqueuePcm(3, "clip", new Uint8Array(48_000));
    expect(calls).toHaveLength(5 + 25 + 25);
    h.sink.dropAll();
    h.scheduler.advanceBy(2000);
    expect(calls).toHaveLength(5 + 25 + 25);
    expect(calls).toHaveLength(h.sentBinary.length);
    expect(calls.slice(5, 30).every((c) => c.turnId === 2 && c.pcm24k.byteLength === 960)).toBe(true);
    expect(calls.slice(30).every((c) => c.turnId === 3 && c.kind === "clip")).toBe(true);
  });

  it("openTurn lets an aborted turn send audio again with a new audio_start and the next seq", () => {
    const h = createSinkHarness();

    h.sink.enqueuePcm(7, "reply", new Uint8Array(960));
    expect(h.sentBinary).toHaveLength(1);
    expect(decodeAgentAudioFrame(h.sentBinary[0]!).header.seq).toBe(0);

    // The reducer aborts the turn. The sink drops the audio of the turn.
    h.sink.abortTurn(7);
    h.sink.enqueuePcm(7, "reply", new Uint8Array(960));
    expect(h.sentBinary).toHaveLength(1);

    // The reducer starts the turn again with the same turn id.
    h.sink.openTurn(7);
    h.sink.enqueuePcm(7, "reply", new Uint8Array(960));
    expect(h.sentJson).toEqual([
      { type: "audio_start", turn_id: 7, kind: "reply", seq: 0 },
      { type: "audio_start", turn_id: 7, kind: "reply", seq: 1 },
    ]);
    expect(h.sentBinary).toHaveLength(2);
    const second = decodeAgentAudioFrame(h.sentBinary[1]!);
    expect(second.header.turn_id).toBe(7);
    expect(second.header.seq).toBe(1);
    expect(h.onFirstFrameSent).toHaveBeenCalledTimes(2);
    expect(h.sink.getSentBytes(7)).toBe(1920);

    h.sink.endTurn(7);
    expect(h.sentJson.at(-1)).toEqual({
      type: "agent_audio_end",
      turn_id: 7,
      total_bytes: 1920,
    });
  });

  it("openTurn changes nothing for a turn that was not aborted", () => {
    const h = createSinkHarness();

    h.sink.enqueuePcm(7, "reply", new Uint8Array(960));
    h.sink.openTurn(7);
    h.sink.enqueuePcm(7, "reply", new Uint8Array(960));

    expect(h.sentJson.filter((e) => e.type === "audio_start")).toEqual([
      { type: "audio_start", turn_id: 7, kind: "reply", seq: 0 },
    ]);
    expect(h.onFirstFrameSent).toHaveBeenCalledTimes(1);
    expect(h.sentBinary.map((b) => decodeAgentAudioFrame(b).header.seq)).toEqual([0, 1]);
  });
});
