import { describe, expect, it } from "vitest";
import { AbsoluteFramePacer, inferStageMixStep } from "./smoke-live.js";

describe("AbsoluteFramePacer", () => {
  it("sends 50 frames by start + 1,000 ms ± 20 ms under a 31 ms Windows timer tick", async () => {
    const start = 10_000;
    let now = start;
    const sentAt: Array<{ readonly index: number; readonly at: number }> = [];
    const frames = Array.from({ length: 50 }, (_, i) => new Uint8Array([i]));

    const pacer = new AbsoluteFramePacer({
      intervalMs: 20,
      now: () => now,
      sleep: async () => {
        now += 31;
      },
    });

    await pacer.sendAll(frames, (_frame, index) => {
      sentAt.push({ index, at: now });
    });

    expect(sentAt).toHaveLength(50);
    expect(sentAt[0]).toEqual({ index: 0, at: start });
    const lastSentAt = sentAt.at(-1)!.at;
    expect(lastSentAt).toBeGreaterThanOrEqual(start + 980);
    expect(lastSentAt).toBeLessThanOrEqual(start + 1020);
    // Verify catch-up tick sends multiple due frames (e.g. at +62 ms: frames 2 and 3)
    const sentAt62 = sentAt.filter((entry) => entry.at === start + 62);
    expect(sentAt62.map((entry) => entry.index)).toEqual([2, 3]);
  });
});

describe("inferStageMixStep", () => {
  it("assigns step 5 to VOICE_ADAPTERS=real with STT_PROVIDER=groq-whisper (K6)", () => {
    expect(
      inferStageMixStep({
        VOICE_ADAPTERS: "real",
      }),
    ).toBe(4);
    expect(
      inferStageMixStep({
        VOICE_ADAPTERS: "real",
        STT_PROVIDER: "groq-whisper",
      }),
    ).toBe(5);
  });
});
