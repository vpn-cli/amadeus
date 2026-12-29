import { describe, expect, it } from "vitest";
import { ECHO_SAMPLE_RATE, SampleHistory } from "../audio/echo-reference.js";
import { ECHO_REFERENCE_SAMPLES, ECHO_WINDOW_SAMPLES } from "./echo-guard.js";
import { CONFIRM_STEPS, EchoMask, HOLD_FRAMES, STANDBY_STEPS } from "./echo-mask.js";

// The rules of the echo mask on noise: the agent is one noise, and the caller is a different noise.

const BLOCK = ECHO_SAMPLE_RATE / 50; // 20 ms
const DELAY_FRAMES = 35; // 700 ms

function noise(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return 0.3 * (state / 1073741823 - 1);
  };
}

class Line {
  readonly mask = new EchoMask<number>();
  readonly sent: Array<{ frame: number; masked: boolean; waited: number }> = [];
  readonly #mic = new SampleHistory(ECHO_WINDOW_SAMPLES);
  readonly #played = new SampleHistory(ECHO_REFERENCE_SAMPLES);
  readonly #blocks: number[][] = [];
  readonly #agent = noise(11);
  readonly #caller = noise(97);
  frames = 0;

  /** `count` frames of 20 ms. Gives the number of the first frame. */
  run(count: number, mic: "echo" | "caller" | "silence", agentPlays = true): number {
    const first = this.frames;
    for (let i = 0; i < count; i += 1) {
      const block = Array.from({ length: BLOCK }, () => (agentPlays ? this.#agent() : 0));
      this.#blocks.push(block);
      this.#played.push(block);
      const echo = this.#blocks[this.frames - DELAY_FRAMES] ?? [];
      this.#mic.push(
        Array.from({ length: BLOCK }, (_, k) =>
          mic === "echo" ? 0.4 * (echo[k] ?? 0) : mic === "caller" ? this.#caller() : 0,
        ),
      );
      for (const next of this.mask.push(this.frames, this.#mic, this.#played)) {
        this.sent.push({ ...next, waited: this.frames - next.frame });
      }
      this.frames += 1;
    }
    return first;
  }

  maskedBetween(from: number, to: number): number {
    return this.sent.filter((s) => s.frame >= from && s.frame < to && s.masked).length;
  }

  /** A call with a confirmed echo at 700 ms, in the echo time. */
  static withEcho(): Line {
    const line = new Line();
    line.run(60, "echo");
    line.mask.observeEcho(700);
    line.run(2 * CONFIRM_STEPS + HOLD_FRAMES + 20, "echo");
    return line;
  }
}

describe("EchoMask", () => {
  it("sends each frame unchanged and at once in a call with no echo", () => {
    const line = new Line();
    line.run(50, "caller");
    line.run(50, "silence");
    line.run(50, "caller", false);
    expect(line.mask.delayMs).toBeNull();
    expect(line.sent).toHaveLength(150);
    expect(line.sent.every((s) => !s.masked && s.waited === 0)).toBe(true);
  });

  it("starts only after the tests confirm the echo of a speech start", () => {
    const line = new Line();
    line.run(60, "echo");
    expect(line.mask.delayMs).toBeNull();
    line.mask.observeEcho(700);
    line.run(2 * CONFIRM_STEPS + 2, "echo");
    expect(line.mask.delayMs).toBeCloseTo(700, 0);

    const chance = new Line();
    chance.run(60, "caller");
    chance.mask.observeEcho(700);
    chance.run(60, "caller");
    expect(chance.mask.delayMs).toBeNull();
    expect(chance.maskedBetween(0, 120)).toBe(0);
  });

  it("masks a confirmed echo at once, but not a caller after a barge-in", () => {
    const echo = new Line();
    echo.run(60, "echo");
    echo.mask.confirmEcho(700);
    expect(echo.mask.hasCallerNow).toBe(false);
    const from = echo.run(40, "echo");
    expect(echo.maskedBetween(from, from + 40 - HOLD_FRAMES)).toBe(40 - HOLD_FRAMES);

    const bargeIn = new Line();
    bargeIn.run(60, "caller");
    bargeIn.mask.observeCaller();
    bargeIn.run(10, "caller");
    bargeIn.mask.confirmEcho(700);
    expect(bargeIn.mask.hasCallerNow).toBe(true);
    bargeIn.run(60, "caller");
    expect(bargeIn.maskedBetween(0, 130)).toBe(0);
  });

  it("keeps the known delay when a speech start agrees with a different delay by chance", () => {
    const line = Line.withEcho();
    line.mask.observeEcho(1300);
    line.run(40, "echo");
    expect(line.mask.delayMs).toBeCloseTo(700, 0);
  });

  it("masks the echo and keeps the sequence and the number of the frames", () => {
    const line = Line.withEcho();
    const from = line.run(50, "echo");
    line.run(60, "silence", false);
    expect(line.maskedBetween(from, from + 50 - HOLD_FRAMES)).toBe(50 - HOLD_FRAMES);
    expect(line.sent.map((s) => s.frame)).toEqual(Array.from({ length: line.frames }, (_, i) => i));
    expect(Math.max(...line.sent.map((s) => s.waited))).toBe(HOLD_FRAMES);
  });

  it("sends all frames of a caller who starts to speak in the echo", () => {
    const line = Line.withEcho();
    expect(line.mask.hasCallerNow).toBe(false);
    const from = line.run(40, "caller");
    expect(line.mask.hasCallerNow).toBe(true);
    const back = line.run(60, "echo");
    expect(line.maskedBetween(from, from + 38)).toBe(0);
    // The echo after the caller is masked again, with a maximum of 100 ms of it sent.
    expect(line.maskedBetween(back, back + 40)).toBeGreaterThanOrEqual(35);
  });

  it("sends a quiet caller who stopped the agent, until a clear echo", () => {
    const line = Line.withEcho();
    const from = line.run(20, "silence");
    line.mask.observeCaller();
    line.run(20, "silence");
    expect(line.maskedBetween(from + 20 - HOLD_FRAMES + 1, from + 40)).toBe(0);
    const back = line.run(60, "echo");
    expect(line.maskedBetween(back, back + 40)).toBeGreaterThanOrEqual(35);
  });

  it("goes to standby when the echo stops, and starts again at one clear echo", () => {
    const line = Line.withEcho();
    line.run(2 * STANDBY_STEPS + 20, "silence");
    expect(line.mask.delayMs).toBeNull();
    const from = line.run(30, "caller");
    expect(line.maskedBetween(from, from + 30)).toBe(0);
    expect(line.sent.at(-1)!.waited).toBe(0);
    const back = line.run(60, "echo");
    expect(line.mask.delayMs).toBeCloseTo(700, 0);
    expect(line.maskedBetween(back, back + 40)).toBeGreaterThanOrEqual(25);
    expect(line.sent.map((s) => s.frame)).toEqual(
      Array.from({ length: line.sent.length }, (_, i) => i),
    );
  });

  it("sends the frames that wait and masks no more after the audio output changed", () => {
    const line = Line.withEcho();
    line.mask.forgetEcho();
    const from = line.run(30, "echo");
    expect(line.sent.map((s) => s.frame)).toEqual(Array.from({ length: line.frames }, (_, i) => i));
    expect(line.maskedBetween(from, from + 30)).toBe(0);
    expect(line.sent.at(-1)!.waited).toBe(0);
  });

  it("has no wait after the echo time", () => {
    const line = Line.withEcho();
    line.run(60, "silence", false);
    const from = line.run(30, "caller", false);
    const late = line.sent.filter((s) => s.frame >= from);
    expect(late).toHaveLength(30);
    expect(late.every((s) => s.waited === 0 && !s.masked)).toBe(true);
    expect(line.mask.hasCallerNow).toBe(false);
  });

  it("sends the start of a caller who begins to speak directly before the end of the echo time", () => {
    for (const early of [2, 4, 6, 9]) {
      const line = Line.withEcho();
      // The echo of the last played sound ends after DELAY_FRAMES, then the tail of 280 ms.
      line.run(DELAY_FRAMES, "echo", false);
      line.run(14 - early, "silence", false);
      const from = line.run(30, "caller", false);
      expect(line.maskedBetween(from, from + 30), `${early}`).toBe(0);
    }
  });

  it("gives the waiting frames at the end of the call", () => {
    const line = Line.withEcho();
    expect(line.mask.drain().map((s) => s.frame)).toHaveLength(HOLD_FRAMES);
    expect(line.mask.drain()).toEqual([]);
  });

  it("does not mask a caller who speaks before the echo time starts", () => {
    const line = Line.withEcho();
    line.run(60, "silence", false);
    const from = line.run(80, "caller");
    line.run(60, "silence", false);
    expect(line.maskedBetween(from, from + 80)).toBe(0);
  });
});
