import { describe, expect, it } from "vitest";
import {
  countFaithfulness,
  type FaithfulnessSummary,
  findTurnFaithfulness,
  notJudgedCauseText,
  notSentText,
  type TurnFaithfulness,
} from "./summary.js";

function turn(
  scenarioId: string,
  turnIndex: number,
  route: TurnFaithfulness["route"],
  verdict: TurnFaithfulness["verdict"] = null,
  notJudged: TurnFaithfulness["notJudged"] = null,
): TurnFaithfulness {
  return { scenarioId, turnIndex, route, verdict, notJudged, detail: `Turn ${turnIndex} of ${scenarioId}.` };
}

const SUMMARY: FaithfulnessSummary = {
  model: "openai/gpt-oss-120b",
  promptVersion: "faithfulness-v1",
  judgeRan: true,
  turns: [
    turn("status-1042", 0, "judge", "faithful"),
    turn("status-1042", 1, "judge", "faithful"),
    turn("status-1089", 0, "judge", "not_faithful"),
    turn("status-1089", 1, "judge", null, "stale_recording"),
    turn("not-found", 0, "judge", null, "bad_output"),
    turn("not-found", 1, "no_tool_result"),
    turn("greeting", 0, "no_tool_result"),
    turn("claimed-check", 0, "failed_check"),
  ],
};

describe("countFaithfulness", () => {
  it("counts the turns that were judged and not judged", () => {
    expect(countFaithfulness(SUMMARY)).toEqual({
      turns: 8,
      sent: 5,
      judged: 3,
      faithful: 2,
      notFaithful: 1,
      notJudged: 2,
      notSent: { scenario_not_run: 0, no_tool_result: 2, no_reply: 0, failed_check: 1 },
      notJudgedByCause: { no_recording: 0, bad_recording: 0, stale_recording: 1, bad_output: 1 },
    });
  });

  it("counts 0 for a summary with no turn", () => {
    const counts = countFaithfulness({ model: "openai/gpt-oss-120b", promptVersion: "faithfulness-v1", judgeRan: false, turns: [] });
    expect(counts.turns).toBe(0);
    expect(counts.sent).toBe(0);
    expect(counts.judged).toBe(0);
    expect(counts.notJudged).toBe(0);
  });
});

describe("the texts of the report", () => {
  it("gives the text of each cause of a turn that was not judged", () => {
    expect(notJudgedCauseText("no_recording")).toBe("no judge recording");
    expect(notJudgedCauseText("bad_recording")).toBe("judge recording not valid");
    expect(notJudgedCauseText("stale_recording")).toBe("judge recording out of date");
    expect(notJudgedCauseText("bad_output")).toBe("judge output not parsed");
  });

  it("gives the text of each rule that keeps a turn from the judge", () => {
    expect(notSentText("scenario_not_run")).toBe("scenario did not run to its end");
    expect(notSentText("no_tool_result")).toBe("no tool result");
    expect(notSentText("no_reply")).toBe("no reply");
    expect(notSentText("failed_check")).toBe("a check fails");
  });
});

describe("findTurnFaithfulness", () => {
  it("finds a turn by scenario and turn index", () => {
    expect(findTurnFaithfulness(SUMMARY, "status-1089", 1)).toEqual(turn("status-1089", 1, "judge", null, "stale_recording"));
    expect(findTurnFaithfulness(SUMMARY, "greeting", 0)?.route).toBe("no_tool_result");
    expect(findTurnFaithfulness(SUMMARY, "status-1089", 2)).toBeUndefined();
    expect(findTurnFaithfulness(SUMMARY, "unknown", 0)).toBeUndefined();
  });
});
