// Locked verifier test of run 20261227-0447-resumeweb, subtask S1.
// It loads the real playback worklet with a stub AudioWorkletProcessor and a stub registerProcessor, and tests the
// messages "pause", "resume", "push" in a pause and "interrupt" in a pause. Do not change this file.
import { beforeAll, describe, expect, it, vi } from "vitest";

const QUANTUM = 128;
const CAPACITY = 48000; // RING_CAPACITY_SAMPLES
const PREBUFFER = 1440; // PREBUFFER_SAMPLES

interface StubPort {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

interface ProcessorLike {
  port: StubPort;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

type ProcessorCtor = new (options?: unknown) => ProcessorLike;

const registered: Array<{ name: string; ctor: ProcessorCtor }> = [];

class StubAudioWorkletProcessor {
  readonly port: StubPort = { onmessage: null, postMessage: vi.fn() };
}

beforeAll(async () => {
  vi.stubGlobal("AudioWorkletProcessor", StubAudioWorkletProcessor);
  vi.stubGlobal(
    "registerProcessor",
    vi.fn((name: string, ctor: ProcessorCtor) => {
      registered.push({ name, ctor });
    }),
  );
  await import("./playback.worklet.js");
});

function makeProcessor(): ProcessorLike {
  const entry = registered.find((r) => r.name === "playback-processor");
  expect(entry).toBeDefined();
  return new entry!.ctor({});
}

function send(proc: ProcessorLike, data: unknown): void {
  proc.port.onmessage?.({ data });
}

function render(proc: ProcessorLike): Float32Array {
  const channel = new Float32Array(QUANTUM);
  channel.fill(0.5);
  expect(proc.process([], [[channel]])).toBe(true);
  return channel;
}

function posted(proc: ProcessorLike): Array<Record<string, unknown>> {
  return proc.port.postMessage.mock.calls.map((call) => call[0] as Record<string, unknown>);
}

function ramp(count: number): Float32Array {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = (i + 1) / 100_000;
  }
  return out;
}

describe("playback worklet pause messages (verifier S1)", () => {
  it("registers the playback-processor", () => {
    expect(registered.map((r) => r.name)).toContain("playback-processor");
  });

  it("posts paused with the played samples on pause, and process() gives zeros in the pause", () => {
    const proc = makeProcessor();
    send(proc, { type: "push", turnId: 3, samples: ramp(PREBUFFER * 2) });
    render(proc);
    render(proc);

    send(proc, { type: "pause", turnId: 3 });
    const pausedMsgs = posted(proc).filter((m) => m.type === "paused");
    expect(pausedMsgs).toEqual([{ type: "paused", turnId: 3, playedSamples: 2 * QUANTUM }]);

    for (let i = 0; i < 4; i += 1) {
      const out = render(proc);
      expect(out.every((v) => v === 0)).toBe(true);
    }
  });

  it("continues at the first unplayed sample after resume", () => {
    const proc = makeProcessor();
    const source = ramp(PREBUFFER * 2);
    send(proc, { type: "push", turnId: 1, samples: source });
    render(proc);
    render(proc);

    send(proc, { type: "pause", turnId: 1 });
    render(proc);
    render(proc);
    render(proc);

    const before = posted(proc).length;
    send(proc, { type: "resume", turnId: 1 });
    const afterResume = posted(proc).slice(before);
    expect(afterResume.some((m) => m.type === "stats")).toBe(true);

    const out = render(proc);
    expect(out[0]).toBe(source[2 * QUANTUM]);
    expect(out[QUANTUM - 1]).toBe(source[3 * QUANTUM - 1]);

    send(proc, { type: "pause", turnId: 1 });
    const pausedMsgs = posted(proc).filter((m) => m.type === "paused");
    expect(pausedMsgs[pausedMsgs.length - 1]).toEqual({
      type: "paused",
      turnId: 1,
      playedSamples: 3 * QUANTUM,
    });
  });

  it("posts exactly 1 pause_overflow for each pause when a push in the pause is above the upper bound", () => {
    const proc = makeProcessor();
    const source = ramp(PREBUFFER * 2);
    send(proc, { type: "push", turnId: 2, samples: source });
    render(proc);

    send(proc, { type: "pause", turnId: 2 });
    // A push that fits is kept with no overflow message.
    send(proc, { type: "push", turnId: 2, samples: new Float32Array(960) });
    expect(posted(proc).filter((m) => m.type === "pause_overflow")).toEqual([]);

    // Pushes that do not fit: exactly 1 message for this pause.
    send(proc, { type: "push", turnId: 2, samples: new Float32Array(CAPACITY) });
    send(proc, { type: "push", turnId: 2, samples: new Float32Array(CAPACITY) });
    send(proc, { type: "push", turnId: 2, samples: new Float32Array(CAPACITY) });
    expect(posted(proc).filter((m) => m.type === "pause_overflow")).toEqual([
      { type: "pause_overflow", turnId: 2 },
    ]);

    // The kept audio is not lost: the resume continues at the first unplayed sample.
    send(proc, { type: "resume", turnId: 2 });
    const out = render(proc);
    expect(out[0]).toBe(source[QUANTUM]);

    // A new pause permits 1 more message.
    send(proc, { type: "pause", turnId: 2 });
    send(proc, { type: "push", turnId: 2, samples: new Float32Array(CAPACITY) });
    send(proc, { type: "push", turnId: 2, samples: new Float32Array(CAPACITY) });
    expect(posted(proc).filter((m) => m.type === "pause_overflow")).toHaveLength(2);
  });

  it("posts no pause_overflow when the ring is not paused (overflow of today)", () => {
    const proc = makeProcessor();
    send(proc, { type: "push", turnId: 4, samples: new Float32Array(CAPACITY) });
    send(proc, { type: "push", turnId: 4, samples: new Float32Array(CAPACITY) });
    expect(posted(proc).filter((m) => m.type === "pause_overflow")).toEqual([]);
  });

  it("interrupt in the pause posts interrupted with the played samples and removes the kept audio", () => {
    const proc = makeProcessor();
    send(proc, { type: "push", turnId: 5, samples: ramp(PREBUFFER * 2) });
    render(proc);
    render(proc);
    send(proc, { type: "pause", turnId: 5 });
    send(proc, { type: "push", turnId: 5, samples: ramp(960) });
    render(proc);

    send(proc, { type: "interrupt", turnId: 5 });
    expect(posted(proc).filter((m) => m.type === "interrupted")).toEqual([
      { type: "interrupted", turnId: 5, playedSamples: 2 * QUANTUM },
    ]);
    const stats = posted(proc).filter((m) => m.type === "stats");
    expect(stats[stats.length - 1]).toMatchObject({ turnId: null, bufferedSamples: 0 });

    // The kept audio is removed: a later resume of the turn plays nothing.
    send(proc, { type: "resume", turnId: 5 });
    const out = render(proc);
    expect(out.every((v) => v === 0)).toBe(true);
  });
});
