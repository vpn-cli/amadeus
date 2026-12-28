import { describe, expect, it } from "vitest";
import type { FaithfulnessSummary, NotJudgedCause, TurnFaithfulness } from "../judge/summary.js";
import {
  type Baseline,
  baselineJudgeOf,
  buildBaseline,
  checkGate,
  judgeMismatchLine,
  parseBaseline,
  serializeBaseline,
} from "./baseline.js";
import { scenarioSummary, suiteOf } from "./testing.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S3. The baseline records the judge provider and the
 * judge model of its faithfulness verdicts (key "judge"). The gate does not compare the verdicts of
 * a run with another judge: it gives 1 mismatch line. A baseline with no key "judge" counts as groq
 * with the default judge model openai/gpt-oss-120b.
 */

const GROQ_MODEL = "openai/gpt-oss-120b";
const OTHER_GROQ_MODEL = "openai/gpt-oss-20b";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";

function turn(
  turnIndex: number,
  verdict: TurnFaithfulness["verdict"],
  notJudged: NotJudgedCause | null,
  detail: string,
  route: TurnFaithfulness["route"] = "judge",
): TurnFaithfulness {
  return { scenarioId: "alpha", turnIndex, route, verdict, notJudged, detail };
}

function summaryOf(
  verdict: "faithful" | "not_faithful",
  judge: { readonly provider?: "groq" | "local"; readonly model?: string } = {},
  judgeRan = true,
): FaithfulnessSummary {
  return {
    model: judge.model ?? GROQ_MODEL,
    ...(judge.provider === undefined ? {} : { provider: judge.provider }),
    promptVersion: "faithfulness-v1",
    judgeRan,
    turns: [
      turn(0, verdict, null, verdict === "faithful" ? "The reply gives the status of the tool result." : "The reply says delivered, but the tool result says in_transit."),
      turn(1, null, null, "The turn has no tool result.", "no_tool_result"),
    ],
  };
}

const SUITE = suiteOf(scenarioSummary("alpha", [[["tool_call", true]], [["no_markdown", true]]]));
const FAITHFUL = summaryOf("faithful");
const NOT_FAITHFUL = summaryOf("not_faithful");
const NOT_FAITHFUL_NOW_LINE =
  "alpha, turn 1: the reply was faithful in the baseline and is not faithful now. The reply says delivered, but the tool result says in_transit.";

function mismatch(run: { readonly provider: string; readonly model: string }, base: { readonly provider: string; readonly model: string }): string {
  return `The judge of this run is provider ${run.provider}, model ${run.model}, but the judge of the baseline is provider ${base.provider}, model ${base.model}. The gate did not compare the faithfulness verdicts.`;
}

/** The baseline with no key judge: the format before this change. */
function withoutJudge(baseline: Baseline): Baseline {
  return Object.fromEntries(Object.entries(baseline).filter(([key]) => key !== "judge")) as unknown as Baseline;
}

describe("the key judge of the baseline", () => {
  it("buildBaseline with verdicts of a local judge writes the provider and the model, directly after the checks line", () => {
    const baseline = buildBaseline(SUITE, summaryOf("faithful", { provider: "local", model: LOCAL_MODEL }));
    expect(baseline.judge).toEqual({ provider: "local", model: LOCAL_MODEL });

    const text = serializeBaseline(baseline);
    const lines = text.split("\n");
    const checksLine = lines.findIndex((line) => line.startsWith('  "checks": '));
    expect(checksLine).toBeGreaterThan(0);
    expect(lines[checksLine + 1]).toBe(`  "judge": { "provider": "local", "model": "${LOCAL_MODEL}" },`);
    expect(lines.filter((line) => line.includes('"judge"'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('"faithfulness"'))).toHaveLength(1);

    expect(parseBaseline(JSON.parse(text))).toEqual({ ok: true, baseline });
  });

  it("a summary with no provider gives the provider groq in the key judge", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    expect(baseline.judge).toEqual({ provider: "groq", model: GROQ_MODEL });
    const lines = serializeBaseline(baseline).split("\n");
    expect(lines).toContain(`  "judge": { "provider": "groq", "model": "${GROQ_MODEL}" },`);
    expect(parseBaseline(JSON.parse(serializeBaseline(baseline)))).toEqual({ ok: true, baseline });
  });

  it("buildBaseline with no verdict gives no key judge and the same text as with no summary", () => {
    const before = serializeBaseline(buildBaseline(SUITE));
    expect(buildBaseline(SUITE)).not.toHaveProperty("judge");
    expect(before).not.toContain('"judge"');
    const notRun = summaryOf("faithful", {}, false);
    expect(buildBaseline(SUITE, notRun)).not.toHaveProperty("judge");
    const notJudged: FaithfulnessSummary = {
      ...FAITHFUL,
      turns: [turn(0, null, "bad_output", "The output of the judge was not parsed.")],
    };
    expect(buildBaseline(SUITE, notJudged)).not.toHaveProperty("judge");
    expect(serializeBaseline(buildBaseline(SUITE, notJudged))).toBe(before);
  });

  it("parseBaseline rejects a key judge that is not valid", () => {
    const data = JSON.parse(serializeBaseline(buildBaseline(SUITE, FAITHFUL))) as Record<string, unknown>;
    for (const judge of [{ provider: "openai", model: GROQ_MODEL }, { provider: "groq" }, { provider: "groq", model: "" }, "groq"]) {
      const parsed = parseBaseline({ ...data, judge });
      expect(parsed.ok, JSON.stringify(judge)).toBe(false);
      if (!parsed.ok) {
        expect(parsed.issues.some((issue) => issue.startsWith("judge")), JSON.stringify(judge)).toBe(true);
      }
    }
  });

  it("baselineJudgeOf gives groq and openai/gpt-oss-120b for a baseline with no key judge", () => {
    const old = withoutJudge(buildBaseline(SUITE, FAITHFUL));
    expect(old).not.toHaveProperty("judge");
    expect(baselineJudgeOf(old)).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(baselineJudgeOf(buildBaseline(SUITE))).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(baselineJudgeOf({ ...old, judge: { model: OTHER_GROQ_MODEL } })).toEqual({ provider: "groq", model: OTHER_GROQ_MODEL });
    expect(baselineJudgeOf(buildBaseline(SUITE, summaryOf("faithful", { provider: "local", model: LOCAL_MODEL })))).toEqual({
      provider: "local",
      model: LOCAL_MODEL,
    });
  });
});

describe("checkGate with the judge of the baseline", () => {
  it("the same judge compares the verdicts as before", () => {
    const gate = checkGate(SUITE, buildBaseline(SUITE, FAITHFUL), NOT_FAITHFUL);
    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([NOT_FAITHFUL_NOW_LINE]);
    expect(judgeMismatchLine(buildBaseline(SUITE, FAITHFUL), NOT_FAITHFUL)).toBeNull();

    const local = summaryOf("faithful", { provider: "local", model: LOCAL_MODEL });
    const localBad = summaryOf("not_faithful", { provider: "local", model: LOCAL_MODEL });
    expect(checkGate(SUITE, buildBaseline(SUITE, local), localBad).failures).toEqual([NOT_FAITHFUL_NOW_LINE]);
    expect(checkGate(SUITE, buildBaseline(SUITE, local), local).pass).toBe(true);
  });

  it("a different model gives exactly 1 mismatch line, and no comparison of the verdicts", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    const run = summaryOf("not_faithful", { model: OTHER_GROQ_MODEL });
    const line = mismatch({ provider: "groq", model: OTHER_GROQ_MODEL }, { provider: "groq", model: GROQ_MODEL });
    const gate = checkGate(SUITE, baseline, run);
    expect(gate.failures).toEqual([line]);
    expect(gate.failures.some((failure) => failure.includes("faithful in the baseline"))).toBe(false);
    expect(gate.pass).toBe(false);
    expect(judgeMismatchLine(baseline, run)).toBe(line);
  });

  it("a different provider gives exactly 1 mismatch line, and no comparison of the verdicts", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    const run = summaryOf("not_faithful", { provider: "local", model: GROQ_MODEL });
    const line = mismatch({ provider: "local", model: GROQ_MODEL }, { provider: "groq", model: GROQ_MODEL });
    const gate = checkGate(SUITE, baseline, run);
    expect(gate.failures).toEqual([line]);
    expect(gate.failures.some((failure) => failure.includes("faithful in the baseline"))).toBe(false);
    expect(gate.pass).toBe(false);
    expect(judgeMismatchLine(baseline, run)).toBe(line);
  });

  it("another judge gives no faithfulness improvement and no new verdict line", () => {
    const baseline = buildBaseline(SUITE, NOT_FAITHFUL);
    const run = summaryOf("faithful", { provider: "local", model: LOCAL_MODEL });
    const gate = checkGate(SUITE, baseline, run);
    expect(gate.failures).toEqual([mismatch({ provider: "local", model: LOCAL_MODEL }, { provider: "groq", model: GROQ_MODEL })]);
    expect(gate.improvements).toEqual([]);
    expect(gate.newTurnsAndChecks).toEqual([]);
    expect(gate.pass).toBe(false);
  });

  it("puts the mismatch line before the lines of the baseline comparison", () => {
    const baseline = buildBaseline(SUITE, FAITHFUL);
    const failing = suiteOf(scenarioSummary("alpha", [[["tool_call", false]], [["no_markdown", true]]]));
    const gate = checkGate(failing, baseline, summaryOf("faithful", { model: OTHER_GROQ_MODEL }));
    expect(gate.failures[0]).toBe(mismatch({ provider: "groq", model: OTHER_GROQ_MODEL }, { provider: "groq", model: GROQ_MODEL }));
    expect(gate.failures.length).toBeGreaterThan(1);
    expect(gate.failures.slice(1).some((failure) => failure.startsWith("alpha, turn 1, check 1 (tool_call): the check passed in the baseline and fails now."))).toBe(true);
  });

  it("an old baseline with no key judge and a run with groq and openai/gpt-oss-120b compares as before", () => {
    const old = withoutJudge(buildBaseline(SUITE, FAITHFUL));
    const gate = checkGate(SUITE, old, NOT_FAITHFUL);
    expect(gate.failures).toEqual([NOT_FAITHFUL_NOW_LINE]);
    expect(checkGate(SUITE, old, summaryOf("not_faithful", { provider: "groq" })).failures).toEqual([NOT_FAITHFUL_NOW_LINE]);
    expect(checkGate(SUITE, old, FAITHFUL).pass).toBe(true);
  });

  it("an old baseline with no key judge and a local run gives the mismatch line with groq and openai/gpt-oss-120b", () => {
    const old = withoutJudge(buildBaseline(SUITE, FAITHFUL));
    const gate = checkGate(SUITE, old, summaryOf("not_faithful", { provider: "local", model: LOCAL_MODEL }));
    expect(gate.failures).toEqual([mismatch({ provider: "local", model: LOCAL_MODEL }, { provider: "groq", model: GROQ_MODEL })]);
  });

  it("a baseline with no verdict, and a run with judgeRan false, give no mismatch line", () => {
    const noVerdict = buildBaseline(SUITE);
    const local = summaryOf("faithful", { provider: "local", model: LOCAL_MODEL });
    expect(judgeMismatchLine(noVerdict, local)).toBeNull();
    const gate = checkGate(SUITE, noVerdict, local);
    expect(gate.pass).toBe(true);
    expect(gate.failures).toEqual([]);

    const baseline = buildBaseline(SUITE, FAITHFUL);
    const notRun = summaryOf("not_faithful", { provider: "local", model: LOCAL_MODEL }, false);
    expect(judgeMismatchLine(baseline, notRun)).toBeNull();
    expect(judgeMismatchLine(baseline, undefined)).toBeNull();
    expect(checkGate(SUITE, baseline, notRun)).toEqual(checkGate(SUITE, baseline));
    expect(checkGate(SUITE, baseline).pass).toBe(true);
  });
});
