// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { playTurnTimeline, seekAndPlay, type ReplayMedia } from "./replay-control.js";
import type { TurnTimeline } from "./turn-timeline.js";

function media(log: string[], name: string, play: () => Promise<void> | void = () => Promise.resolve()): ReplayMedia {
  let time = 0;
  return {
    get currentTime() {
      return time;
    },
    set currentTime(value: number) {
      log.push(`${name}.currentTime=${value}`);
      time = value;
    },
    play: () => {
      log.push(`${name}.play`);
      return play();
    },
    pause: () => {
      log.push(`${name}.pause`);
    },
  };
}

describe("seekAndPlay", () => {
  it("pauses the other media, then sets currentTime, then plays the target", () => {
    const log: string[] = [];
    const target = media(log, "target");
    const other = media(log, "other");
    seekAndPlay(target, other, 10000);
    expect(log).toEqual(["other.pause", "target.currentTime=10", "target.play"]);
    expect(target.currentTime).toBe(10);
  });

  it("permits other null", () => {
    const log: string[] = [];
    const target = media(log, "target");
    seekAndPlay(target, null, 2600);
    expect(log).toEqual(["target.currentTime=2.6", "target.play"]);
  });

  it("gives currentTime 0 for startMs -5", () => {
    const target = media([], "target");
    seekAndPlay(target, null, -5);
    expect(target.currentTime).toBe(0);
  });

  it("gives currentTime 7.1 for startMs 7100", () => {
    const target = media([], "target");
    seekAndPlay(target, null, 7100);
    expect(target.currentTime).toBe(7.1);
  });

  it("accepts a play() that gives no promise", () => {
    const log: string[] = [];
    const target = media(log, "target", () => undefined);
    expect(() => seekAndPlay(target, null, 0)).not.toThrow();
    expect(log).toEqual(["target.currentTime=0", "target.play"]);
  });

  it("causes no unhandled rejection when the promise of play() rejects", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const target = media([], "target", () => Promise.reject(new DOMException("not allowed", "NotAllowedError")));
      expect(() => seekAndPlay(target, null, 1000)).not.toThrow();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

/** The time line of turn 3 of INSPECTOR_RECORD_TIMELINE (agent_at_mic_ms 20400, played_ms 1840). */
const TURN_3: TurnTimeline = {
  turnId: 3,
  micStartMs: 18000,
  agentAtMicMs: 20400,
  agentStartMs: 7100,
  agentStopMs: 8940,
  agentDelayMs: 2400,
};

function count(log: readonly string[], entry: string): number {
  return log.filter((item) => item === entry).length;
}

describe("playTurnTimeline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pauses both players, then plays the caller file from micStartMs at once", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const mic = media(log, "mic");
    const agent = media(log, "agent");
    playTurnTimeline(mic, agent, TURN_3);
    expect([...log.slice(0, 2)].sort()).toEqual(["agent.pause", "mic.pause"]);
    expect(log.slice(2)).toEqual(["mic.currentTime=18", "mic.play"]);
    expect(mic.currentTime).toBe(18);
    expect(count(log, "agent.play")).toBe(0);
  });

  it("starts the agent file at agentStartMs after agentDelayMs (2400 ms), not before", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const mic = media(log, "mic");
    const agent = media(log, "agent");
    playTurnTimeline(mic, agent, TURN_3);
    vi.advanceTimersByTime(2399);
    expect(count(log, "agent.play")).toBe(0);
    vi.advanceTimersByTime(1);
    expect(count(log, "agent.play")).toBe(1);
    expect(agent.currentTime).toBe(7.1);
    expect(log.slice(-2)).toEqual(["agent.currentTime=7.1", "agent.play"]);
    expect(count(log, "mic.play")).toBe(1);
  });

  it("pauses the agent file at the played end (2400 + 1840 = 4240 ms)", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const mic = media(log, "mic");
    const agent = media(log, "agent");
    playTurnTimeline(mic, agent, TURN_3);
    vi.advanceTimersByTime(4239);
    expect(count(log, "agent.pause")).toBe(1);
    vi.advanceTimersByTime(1);
    expect(count(log, "agent.pause")).toBe(2);
    expect(log[log.length - 1]).toBe("agent.pause");
    vi.advanceTimersByTime(60000);
    expect(count(log, "agent.pause")).toBe(2);
    expect(count(log, "agent.play")).toBe(1);
  });

  it("starts no agent audio after the cancel function, and the cancel pauses no player", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const mic = media(log, "mic");
    const agent = media(log, "agent");
    const cancel = playTurnTimeline(mic, agent, TURN_3);
    vi.advanceTimersByTime(1000);
    const before = log.length;
    cancel();
    expect(log.length).toBe(before);
    vi.advanceTimersByTime(60000);
    expect(count(log, "agent.play")).toBe(0);
    expect(log.length).toBe(before);
  });

  it("does not pause the agent file at the played end after the cancel function", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const mic = media(log, "mic");
    const agent = media(log, "agent");
    const cancel = playTurnTimeline(mic, agent, TURN_3);
    vi.advanceTimersByTime(3000);
    expect(count(log, "agent.play")).toBe(1);
    cancel();
    vi.advanceTimersByTime(60000);
    expect(count(log, "agent.pause")).toBe(1);
  });

  it("causes no unhandled rejection when the promise of play() rejects", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      vi.useFakeTimers();
      const reject = () => Promise.reject(new DOMException("not allowed", "NotAllowedError"));
      const mic = media([], "mic", reject);
      const agent = media([], "agent", reject);
      expect(() => playTurnTimeline(mic, agent, TURN_3)).not.toThrow();
      expect(() => vi.advanceTimersByTime(5000)).not.toThrow();
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
