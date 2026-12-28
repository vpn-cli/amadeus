// The playback worklet gives the audio that it played (4 kHz) for the echo test of the barge-in.
import { beforeAll, describe, expect, it, vi } from "vitest";

const QUANTUM = 128;

interface ProcessorLike {
  port: {
    onmessage: ((event: { data: unknown }) => void) | null;
    postMessage: ReturnType<typeof vi.fn>;
  };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

let Processor: new (options?: unknown) => ProcessorLike;

beforeAll(async () => {
  vi.stubGlobal(
    "AudioWorkletProcessor",
    class {
      readonly port = { onmessage: null, postMessage: vi.fn() };
    },
  );
  vi.stubGlobal("registerProcessor", (_name: string, ctor: typeof Processor) => {
    Processor = ctor;
  });
  await import("./playback.worklet.js");
});

function playedAudio(proc: ProcessorLike): number[] {
  return proc.port.postMessage.mock.calls
    .map((call) => call[0] as { type: string; samples?: Float32Array })
    .filter((msg) => msg.type === "played_audio")
    .flatMap((msg) => {
      expect(msg.samples).toHaveLength(80);
      return [...msg.samples!];
    });
}

function render(proc: ProcessorLike, quanta: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < quanta; i += 1) {
    const channel = new Float32Array(QUANTUM);
    proc.process([], [[channel]]);
    out.push(...channel);
  }
  return out;
}

describe("playback worklet played_audio", () => {
  it("gives the mean of each 6 output samples, also for the silence before and in a pause", () => {
    const proc = new Processor({});
    const output = render(proc, 10);
    const samples = Float32Array.from({ length: 4800 }, (_, i) => Math.sin(i / 20));
    proc.port.onmessage?.({ data: { type: "push", turnId: 1, samples } });
    output.push(...render(proc, 15));
    proc.port.onmessage?.({ data: { type: "pause", turnId: 1 } });
    output.push(...render(proc, 10));

    const played = playedAudio(proc);
    // 35 quanta = 4480 samples = 746 full groups = 9 full blocks of 80.
    expect(played).toHaveLength(720);
    for (let i = 0; i < played.length; i += 1) {
      const group = output.slice(i * 6, i * 6 + 6);
      expect(played[i]).toBeCloseTo(group.reduce((a, b) => a + b, 0) / 6, 5);
    }
    expect(Math.max(...played)).toBeGreaterThan(0.9);
  });
});
