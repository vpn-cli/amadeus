import { describe, expect, it } from "vitest";
import { ECHO_SAMPLE_RATE, SampleHistory } from "../audio/echo-reference.js";
import { EchoFinder, FIND_STEPS, MAX_WAIT_STEPS, type FinderResult } from "./echo-finder.js";
import { ECHO_REFERENCE_SAMPLES, ECHO_WINDOW_SAMPLES, detectEcho } from "./echo-guard.js";

// The rules of the finder on noise: the agent is one noise, and the caller is a different noise.

const BLOCK = ECHO_SAMPLE_RATE / 50; // 20 ms
const DELAY_FRAMES = 33; // 660 ms

function noise(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return 0.3 * (state / 1073741823 - 1);
  };
}

/** The mic gets the echo with a level, and the caller with a level. */
interface Mix {
  readonly echo?: number;
  readonly caller?: number;
}

class Line {
  readonly finder: EchoFinder;
  readonly #mic = new SampleHistory(ECHO_WINDOW_SAMPLES);
  readonly #played = new SampleHistory(ECHO_REFERENCE_SAMPLES);
  readonly #blocks: number[][] = [];
  readonly #agent = noise(11);
  readonly #caller = noise(97);

  constructor(hintMs: number | null = null) {
    this.finder = new EchoFinder(hintMs);
  }

  /** Up to `count` frames of 20 ms. Stops at the first result and gives it with its frame. */
  run(count: number, mix: Mix = {}): { result: FinderResult; frame: number } | null {
    for (let f = 1; f <= count; f += 1) {
      const block = Array.from({ length: BLOCK }, () => this.#agent());
      const echo = this.#blocks[this.#blocks.length - DELAY_FRAMES] ?? [];
      this.#blocks.push(block);
      this.#played.push(block);
      this.#mic.push(
        Array.from(
          { length: BLOCK },
          (_, k) => (mix.echo ?? 0) * (echo[k] ?? 0) + (mix.caller ?? 0) * this.#caller(),
        ),
      );
      const result = this.finder.push(this.#mic, this.#played);
      if (result !== null) {
        return { result, frame: f };
      }
    }
    return null;
  }

  openSpeechStart(): boolean {
    const match = detectEcho(
      this.#mic.tail(ECHO_WINDOW_SAMPLES),
      this.#played.tail(ECHO_REFERENCE_SAMPLES),
    );
    return this.finder.openSpeechStart(match, this.#mic, this.#played);
  }
}

/** A line on which the agent played for 800 ms and the mic was silent. */
function lineAfterSilence(hintMs: number | null = null): Line {
  const line = new Line(hintMs);
  expect(line.run(40)).toBeNull();
  return line;
}

describe("EchoFinder", () => {
  it("finds the delay of an echo with no speech start of the VAD", () => {
    const found = lineAfterSilence().run(50, { echo: 0.4 });
    expect(found?.result).toMatchObject({ kind: "echo", isConfirmed: true });
    expect((found!.result as { delayMs: number }).delayMs).toBeCloseTo(660, 0);
    // FIND_STEPS tests of 40 ms, and the time until the first test is clear.
    expect(found!.frame).toBeLessThanOrEqual(2 * FIND_STEPS + 6);
  });

  it("finds an echo that is quieter than the noise of the mic", () => {
    const found = lineAfterSilence().run(80, { echo: 0.4, caller: 0.4 });
    expect(found?.result).toMatchObject({ kind: "echo", isConfirmed: true });
  });

  it("finds nothing in the voice of the caller and in a silent mic", () => {
    const line = lineAfterSilence();
    expect(line.run(200, { caller: 1 })).toBeNull();
    expect(line.run(100)).toBeNull();
  });

  it("needs more than one short sound that agrees with the agent", () => {
    for (const frames of [2, 3, 4]) {
      const line = lineAfterSilence();
      expect(line.run(frames, { echo: 0.4 })).toBeNull();
      // The sound stays in the window of the next tests.
      expect(line.run(40, { caller: 0.05 }), `${frames}`).toBeNull();
    }
  });

  describe("at a speech start", () => {
    it("does not wait for a sound with no match", () => {
      const line = lineAfterSilence();
      line.run(8, { caller: 1 });
      expect(line.openSpeechStart()).toBe(false);
    });

    it("gives an echo that has too little evidence at the speech start", () => {
      const line = lineAfterSilence();
      expect(line.run(8, { echo: 0.4, caller: 0.45 })).toBeNull();
      expect(line.openSpeechStart()).toBe(true);
      const found = line.run(2 * MAX_WAIT_STEPS + 1, { echo: 0.4, caller: 0.45 });
      expect(found?.result.kind).toBe("echo");
    });

    it("gives the caller after one test with no match, and at the latest after the maximum wait", () => {
      const line = lineAfterSilence();
      expect(line.run(6, { echo: 0.4 })).toBeNull();
      expect(line.openSpeechStart()).toBe(true);
      const found = line.run(2 * MAX_WAIT_STEPS + 1, { caller: 2 });
      expect(found?.result).toEqual({ kind: "caller" });
      expect(found!.frame).toBeLessThanOrEqual(2 * MAX_WAIT_STEPS);
    });
  });

  describe("with the delay of an earlier call", () => {
    it("finds the echo sooner", () => {
      const first = lineAfterSilence().run(50, { echo: 0.4 })!;
      const next = lineAfterSilence(640).run(50, { echo: 0.4 })!;
      expect(next.result).toMatchObject({ kind: "echo", isConfirmed: true });
      expect(next.frame).toBeLessThanOrEqual(first.frame - 6);
    });

    it("finds nothing with no echo", () => {
      const line = lineAfterSilence(660);
      expect(line.run(200, { caller: 1 })).toBeNull();
      expect(line.openSpeechStart()).toBe(false);
    });

    it("gives the caller when the hint has only weak matches", () => {
      for (const hintMs of [null, 660]) {
        const line = lineAfterSilence(hintMs);
        line.run(12, { echo: 0.21, caller: 0.4 });
        const isOpen = line.openSpeechStart();
        const found = isOpen ? line.run(2 * MAX_WAIT_STEPS + 1, { echo: 0.21, caller: 0.4 }) : null;
        expect(found?.result.kind ?? "caller", `${hintMs}`).toBe("caller");
      }
    });

    it("finds the true delay when the hint is wrong", () => {
      const found = lineAfterSilence(200).run(50, { echo: 0.4 });
      expect((found!.result as { delayMs: number }).delayMs).toBeCloseTo(660, 0);
    });

    it("gives no result for an open speech start after a change of the output", () => {
      const line = lineAfterSilence();
      line.run(8, { echo: 0.4, caller: 0.45 });
      expect(line.openSpeechStart()).toBe(true);
      line.finder.forget();
      expect(line.run(2 * MAX_WAIT_STEPS, {})).toBeNull();
    });

    it("forgets the hint after a change of the output", () => {
      const line = lineAfterSilence(660);
      line.finder.forget();
      expect(line.finder.hintMs).toBeNull();
      const first = lineAfterSilence().run(50, { echo: 0.4 })!;
      expect(line.run(50, { echo: 0.4 })!.frame).toBe(first.frame);
    });
  });
});
