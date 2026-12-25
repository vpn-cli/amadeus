import { describe, expect, it } from "vitest";
import { FakeTurnDetectorAdapter } from "../fakes/fake-turn-detector.js";
import { AdapterError, type TurnDetectorAdapter } from "../types.js";
import { TextRuleTurnDetectorAdapter } from "./text-rule.js";

const noTimers = {
  schedule(): () => void {
    throw new Error("no timer is expected in this test");
  },
};

const detectors: ReadonlyArray<{ readonly label: string; readonly make: () => TurnDetectorAdapter }> = [
  { label: "fake", make: () => new FakeTurnDetectorAdapter({ scheduler: noTimers, scores: [1] }) },
  { label: "text-rule", make: () => new TextRuleTurnDetectorAdapter() },
];

describe.each(detectors)("TurnDetectorAdapter contract: $label detector", ({ make }) => {
  it("gives a score from 0 to 1, or null, for a turn", async () => {
    const session = await make().open();
    session.startTurn(1);
    const score = await session.score(
      { turnId: 1, transcript: "What time is it right now?", silenceMs: 256 },
      new AbortController().signal,
    );
    expect(score === null || (score >= 0 && score <= 1)).toBe(true);
    await session.close();
  });

  it("gives a detector failure as an AdapterError of the stage vad and the code turn_detector_error", async () => {
    const session = await make().open();
    await session.close();
    const err = await session
      .score({ turnId: 1, transcript: "Thanks.", silenceMs: 600 }, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).stage).toBe("vad");
    expect((err as AdapterError).code).toBe("turn_detector_error");
  });

  it("stops a score call with an aborted signal, with the code aborted", async () => {
    const session = await make().open();
    const controller = new AbortController();
    controller.abort();
    await expect(
      session.score({ turnId: 1, transcript: "Thanks.", silenceMs: 600 }, controller.signal),
    ).rejects.toMatchObject({ stage: "vad", code: "aborted" });
    await session.close();
  });
});
