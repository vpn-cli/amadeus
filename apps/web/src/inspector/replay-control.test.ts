import { describe, expect, it, vi } from "vitest";
import { seekAndPlay, type ReplayMedia } from "./replay-control.js";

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
