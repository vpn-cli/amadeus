import { describe, expect, it } from "vitest";
import type { FaithfulnessSummary, NotJudgedCause, TurnFaithfulness } from "../judge/summary.js";
import { buildBaseline, checkGate, parseBaseline, serializeBaseline, updateBaselineHint } from "./baseline.js";
import { scenarioSummary, suiteOf } from "./testing.js";

function turn(
  turnIndex: number,
  verdict: TurnFaithfulness["verdict"],
  notJudged: NotJudgedCause | null,
  detail: string,
  route: TurnFaithfulness["route"] = "judge",
): TurnFaithfulness {
  return { scenarioId: "alpha", turnIndex, route, verdict, notJudged, detail };
}

function summaryOf(turns: readonly TurnFaithfulness[], judgeRan = true): FaithfulnessSummary {
  return { model: "openai/gpt-oss-120b", promptVersion: "faithfulness-v1", judgeRan, turns };
}

const SUITE = suiteOf(scenarioSummary("alpha", [[["tool_call", true]], [["no_markdown", true]]]));
const FAITHFUL = summaryOf([
  turn(0, "faithful", null, "The reply gives the status of the tool result."),
  turn(1, null, null, "The turn has no tool result.", "no_tool_result"),
]);
const NOT_FAITHFUL = summaryOf([
  turn(0, "not_faithful", null, "The reply says delivered, but the tool result says in_transit."),
  turn(1, null, null, "The turn has no tool result.", "no_tool_result"),
]);
const NO_RECORDING = summaryOf(
  [turn(0, null, "no_recording", "No judge recording."), turn(1, null, "no_recording", "No judge recording.")],
  false,
);

describe("faithfulness in the baseline and the gate", () => {
  it("does not fail the gate if the judge was not run", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    const plain = checkGate(SUITE, baseline);
    const noRecording = checkGate(SUITE, baseline, NO_RECORDING);
    expect(plain.pass).toBe(true);
    expect(noRecording.pass).toBe(true);
    expect(noRecording).toEqual(plain);

    // A summary of a run that used the judge, with no judge recording for the turn, also gives no line.
    const noRecordingForTurn = summaryOf([turn(0, null, "no_recording", "No judge recording.")]);
    expect(checkGate(SUITE, baseline, noRecordingForTurn)).toEqual(plain);
  });

  it("fails the gate for a turn that was faithful in the baseline and is not faithful now", () => {
    const gate = checkGate(SUITE, buildBaseline(SUITE, FAITHFUL), NOT_FAITHFUL);
    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      "alpha, turn 1: the reply was faithful in the baseline and is not faithful now. The reply says delivered, but the tool result says in_transit.",
    ]);
  });

  it("fails the gate for a turn that was judged in the baseline and is not judged now", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    const cases: readonly (readonly [NotJudgedCause, string])[] = [
      ["bad_recording", "alpha, turn 1: the turn was judged in the baseline and is not judged now (judge recording not valid)."],
      [
        "stale_recording",
        "alpha, turn 1: the turn was judged in the baseline and is not judged now (judge recording out of date).",
      ],
      ["bad_output", "alpha, turn 1: the turn was judged in the baseline and is not judged now (judge output not parsed)."],
    ];
    for (const [cause, line] of cases) {
      const gate = checkGate(SUITE, baseline, summaryOf([turn(0, null, cause, "Not judged.")]));
      expect(gate.pass, cause).toBe(false);
      expect(gate.failures, cause).toEqual([line]);
    }
  });

  it("reports a turn that was not faithful in the baseline and is faithful now", () => {
    const gate = checkGate(SUITE, buildBaseline(SUITE, NOT_FAITHFUL), FAITHFUL);
    expect(gate.pass).toBe(true);
    expect(gate.failures).toEqual([]);
    expect(gate.improvements).toEqual(["alpha, turn 1: the reply was not faithful in the baseline and is faithful now."]);
  });

  it("lists a verdict that is not in the baseline", () => {
    const gate = checkGate(SUITE, buildBaseline(SUITE), FAITHFUL);
    expect(gate.pass).toBe(true);
    expect(gate.newTurnsAndChecks).toEqual(["alpha, turn 1: the faithfulness verdict is not in the baseline."]);
    expect(updateBaselineHint(SUITE, gate)).not.toBeNull();
  });

  it("writes the verdict of each judged turn in the baseline and reads it again", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    expect(baseline.scenarios[0]?.turns[0]?.faithfulness).toBe("faithful");
    expect(baseline.scenarios[0]?.turns[1]).not.toHaveProperty("faithfulness");

    const text = serializeBaseline(baseline);
    expect(text).toContain('"faithfulness": "faithful",');
    const lines = text.split("\n");
    const userLine = lines.findIndex((line) => line.trimStart().startsWith('"user": "User text 1"'));
    expect(lines[userLine + 1]).toBe('          "faithfulness": "faithful",');
    expect(lines.filter((line) => line.includes('"faithfulness"'))).toHaveLength(1);

    const parsed = parseBaseline(JSON.parse(text));
    expect(parsed).toEqual({ ok: true, baseline });

    expect(serializeBaseline(buildBaseline(SUITE, NOT_FAITHFUL))).toContain('"faithfulness": "not_faithful",');
  });

  it("gives the same baseline text as before for a run with no verdict", () => {
    const before = serializeBaseline(buildBaseline(SUITE));
    expect(before).not.toContain("faithfulness");
    expect(buildBaseline(SUITE, NO_RECORDING)).toEqual(buildBaseline(SUITE));
    expect(serializeBaseline(buildBaseline(SUITE, NO_RECORDING))).toBe(before);
    const notJudged = summaryOf([turn(0, null, "bad_output", "The output of the judge was not parsed.")]);
    expect(serializeBaseline(buildBaseline(SUITE, notJudged))).toBe(before);
  });

  it("rejects a baseline with a faithfulness value that is not a verdict", () => {
    for (const value of ["pass", null, true, ""]) {
      const data = JSON.parse(serializeBaseline(buildBaseline(SUITE, FAITHFUL))) as {
        scenarios: { turns: Record<string, unknown>[] }[];
      };
      const first = data.scenarios[0]?.turns[0];
      expect(first).toBeDefined();
      if (first !== undefined) {
        first["faithfulness"] = value;
      }
      const parsed = parseBaseline(data);
      expect(parsed.ok, String(value)).toBe(false);
      if (!parsed.ok) {
        expect(parsed.issues.some((issue) => issue.includes("faithfulness")), String(value)).toBe(true);
      }
    }
  });
});
