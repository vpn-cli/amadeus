import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScenarioCheckType } from "../scenario.js";
import {
  type Baseline,
  BASELINE_VERSION,
  BaselineBuildError,
  BaselineFileError,
  buildBaseline,
  checkGate,
  DEFAULT_BASELINE_FILE,
  parseBaseline,
  readBaseline,
  serializeBaseline,
  statusText,
  writeBaseline,
} from "./baseline.js";
import { runSuite, type ScenarioStatus, type ScenarioSummary, type SuiteSummary } from "./run-suite.js";
import { CLAIMED_CHECK_RESPONSES, GOOD_RESPONSES, recordToDir } from "./testing.js";

type CheckSpec = readonly [type: ScenarioCheckType, pass: boolean];

function scenario(
  id: string,
  turns: readonly (readonly CheckSpec[])[],
  status?: ScenarioStatus,
  problems: readonly string[] = [],
): ScenarioSummary {
  const allPass = turns.every((turn) => turn.every(([, pass]) => pass));
  return {
    id,
    file: `conversation/${id}.json`,
    title: `Title of ${id}`,
    tags: ["test"],
    status: status ?? (allPass ? "pass" : "fail"),
    turns: turns.map((turn, index) => ({
      user: `User text ${index + 1}`,
      reply: `Reply ${index + 1}`,
      toolCalls: [],
      checks: turn.map(([type, pass]) => ({ type, pass, detail: pass ? `Detail of ${type}.` : `Reason of ${type}.` })),
    })),
    problems,
    models: ["model-a"],
    recordedAt: "2026-12-22T10:00:00.000Z",
  };
}

function suite(...scenarios: ScenarioSummary[]): SuiteSummary {
  return { scenarios };
}

const ALPHA = scenario("alpha", [
  [
    ["tool_call", true],
    ["includes", true],
  ],
  [["no_tool_call", true]],
]);
const BETA = scenario("beta", [[["max_words", true]]]);
const BASE_SUITE = suite(ALPHA, BETA);
const BASE = buildBaseline(BASE_SUITE);

describe("buildBaseline", () => {
  it("keeps the type and the result of each check, with the scenarios sorted by ID", () => {
    const baseline = buildBaseline(suite(BETA, scenario("alpha", [[["tool_call", true], ["includes", false]]])));

    expect(baseline).toEqual({
      version: BASELINE_VERSION,
      checks: { total: 3, passed: 2 },
      scenarios: [
        {
          id: "alpha",
          turns: [
            [
              { type: "tool_call", pass: true },
              { type: "includes", pass: false },
            ],
          ],
        },
        { id: "beta", turns: [[{ type: "max_words", pass: true }]] },
      ],
    });
  });

  it("throws BaselineBuildError with the ID of each scenario that did not run to its end", () => {
    const notRun = suite(
      ALPHA,
      scenario("beta", [[["max_words", false]]], "not_recorded", ["The scenario has no recording file."]),
      scenario("gamma", [[["max_words", false]]], "bad_recording", ["Out of date."]),
      scenario("delta", [[["max_words", false]]], "problem", ["Turn 1: a problem."]),
    );

    let thrown: unknown;
    try {
      buildBaseline(notRun);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(BaselineBuildError);
    expect((thrown as BaselineBuildError).scenarioIds).toEqual(["beta", "gamma", "delta"]);
    expect((thrown as BaselineBuildError).message).toBe(
      "A baseline needs a result for each scenario. These scenarios did not run to their end: beta, gamma, delta.",
    );
  });

  it("makes a baseline with no scenarios from an empty run", () => {
    expect(buildBaseline(suite())).toEqual({ version: 1, checks: { total: 0, passed: 0 }, scenarios: [] });
  });
});

describe("serializeBaseline and parseBaseline", () => {
  it("writes one line for each turn", () => {
    expect(serializeBaseline(BASE)).toBe(
      [
        "{",
        '  "version": 1,',
        '  "checks": { "total": 4, "passed": 4 },',
        '  "scenarios": [',
        "    {",
        '      "id": "alpha",',
        '      "turns": [',
        '        [{ "type": "tool_call", "pass": true }, { "type": "includes", "pass": true }],',
        '        [{ "type": "no_tool_call", "pass": true }]',
        "      ]",
        "    },",
        "    {",
        '      "id": "beta",',
        '      "turns": [',
        '        [{ "type": "max_words", "pass": true }]',
        "      ]",
        "    }",
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("writes an empty baseline as valid JSON", () => {
    const text = serializeBaseline(buildBaseline(suite()));

    expect(parseBaseline(JSON.parse(text))).toEqual({ ok: true, baseline: buildBaseline(suite()) });
  });

  it("gives the equal baseline after a parse of its text", () => {
    expect(parseBaseline(JSON.parse(serializeBaseline(BASE)))).toEqual({ ok: true, baseline: BASE });
  });

  it("gives equal text for the scenarios in a different sequence", () => {
    const reversed: Baseline = { ...BASE, scenarios: [...BASE.scenarios].reverse() };

    expect(serializeBaseline(reversed)).toBe(serializeBaseline(BASE));
  });

  it.each([
    ["a different version", { ...BASE, version: 2 }, "version: "],
    ["a key that is not known", { ...BASE, extra: true }, "(root): "],
    [
      "a check type that is not known",
      { ...BASE, scenarios: [{ id: "alpha", turns: [[{ type: "sounds_nice", pass: true }]] }], checks: { total: 1, passed: 1 } },
      "scenarios[0].turns[0][0].type: ",
    ],
    [
      "a scenario with no turns",
      { ...BASE, scenarios: [{ id: "alpha", turns: [] }], checks: { total: 0, passed: 0 } },
      "scenarios[0].turns: ",
    ],
    ["a pass value that is not a boolean", { ...BASE, scenarios: [{ id: "alpha", turns: [[{ type: "includes", pass: "yes" }]] }] }, "scenarios[0].turns[0][0].pass: "],
  ])("rejects %s", (_name, input, issueStart) => {
    const result = parseBaseline(input);

    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.issues.filter((issue) => issue.startsWith(issueStart))).toHaveLength(1);
  });

  it("rejects a scenario ID that is in the file two times", () => {
    const first = BASE.scenarios[0];
    const input = { ...BASE, scenarios: [first, first], checks: { total: 6, passed: 6 } };

    expect(parseBaseline(input)).toEqual({
      ok: false,
      issues: ['scenarios[1].id: The scenario ID "alpha" is in the file more than one time'],
    });
  });

  it("rejects counts that do not agree with the scenarios", () => {
    expect(parseBaseline({ ...BASE, checks: { total: 4, passed: 3 } })).toEqual({
      ok: false,
      issues: ["checks: The counts do not agree with the scenarios, which have 4 passed checks of 4"],
    });
  });
});

describe("readBaseline and writeBaseline", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-baseline-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("has a default file in the package directory", () => {
    expect(path.basename(DEFAULT_BASELINE_FILE)).toBe("baseline.json");
    expect(path.basename(path.dirname(DEFAULT_BASELINE_FILE))).toBe("evals");
  });

  it("gives null for a file that does not exist", async () => {
    expect(await readBaseline(path.join(dir, "baseline.json"))).toBeNull();
  });

  it("writes the file, with its directory, and reads the equal baseline", async () => {
    const file = path.join(dir, "nested", "baseline.json");

    await writeBaseline(file, BASE);

    expect(await readFile(file, "utf8")).toBe(serializeBaseline(BASE));
    expect(await readBaseline(file)).toEqual(BASE);
  });

  it("throws BaselineFileError for text that is not JSON", async () => {
    const file = path.join(dir, "baseline.json");
    await writeFile(file, "{ not json", "utf8");

    await expect(readBaseline(file)).rejects.toThrow(BaselineFileError);
    await expect(readBaseline(file)).rejects.toThrow(/not valid JSON/);
  });

  it("throws BaselineFileError with each problem of a file that is not valid", async () => {
    const file = path.join(dir, "baseline.json");
    await writeFile(file, JSON.stringify({ ...BASE, checks: { total: 9, passed: 9 } }), "utf8");

    let thrown: unknown;
    try {
      await readBaseline(file);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(BaselineFileError);
    expect((thrown as BaselineFileError).file).toBe(file);
    expect((thrown as BaselineFileError).problems).toEqual([
      "checks: The counts do not agree with the scenarios, which have 4 passed checks of 4",
    ]);
  });

  it("does not write a baseline that is not valid", async () => {
    const file = path.join(dir, "baseline.json");

    await expect(writeBaseline(file, { ...BASE, checks: { total: 4, passed: 1 } })).rejects.toThrow(BaselineFileError);
    await expect(stat(file)).rejects.toThrow();
  });
});

describe("checkGate", () => {
  it("passes for a run that is equal to the baseline", () => {
    expect(checkGate(BASE_SUITE, BASE)).toEqual({
      pass: true,
      recordingProblems: [],
      failures: [],
      improvements: [],
      notInBaseline: [],
      runCounts: { total: 4, passed: 4 },
      baselineCounts: { total: 4, passed: 4 },
    });
  });

  it("fails for a run with no baseline", () => {
    const gate = checkGate(BASE_SUITE, null);

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual(["There is no baseline. The gate cannot compare the run."]);
    expect(gate.baselineCounts).toBeNull();
    expect(gate.runCounts).toEqual({ total: 4, passed: 4 });
  });

  it("fails for a check that passed in the baseline and fails now, and gives the reason", () => {
    const run = suite(
      scenario("alpha", [
        [
          ["tool_call", true],
          ["includes", false],
        ],
        [["no_tool_call", true]],
      ]),
      BETA,
    );

    const gate = checkGate(run, BASE);

    expect(gate.pass).toBe(false);
    expect(gate.recordingProblems).toEqual([]);
    expect(gate.failures).toEqual([
      "alpha, turn 1, check 2 (includes): the check passed in the baseline and fails now. Reason of includes.",
      "The pass rate is lower than the baseline: 3 of 4 checks pass now, and 4 of 4 passed in the baseline.",
    ]);
  });

  it("passes for a check that failed in the baseline and fails now", () => {
    const withKnownFailure = suite(scenario("alpha", [[["tool_call", true], ["includes", false]]]), BETA);

    const gate = checkGate(withKnownFailure, buildBaseline(withKnownFailure));

    expect(gate.pass).toBe(true);
    expect(gate.failures).toEqual([]);
    expect(gate.improvements).toEqual([]);
    expect(gate.runCounts).toEqual({ total: 3, passed: 2 });
  });

  it("passes for a check that failed in the baseline and passes now, and reports it", () => {
    const before = suite(scenario("alpha", [[["tool_call", true], ["includes", false]]]), BETA);
    const after = suite(scenario("alpha", [[["tool_call", true], ["includes", true]]]), BETA);

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(true);
    expect(gate.improvements).toEqual(["alpha, turn 1, check 2 (includes): the check failed in the baseline and passes now."]);
  });

  it("fails for one regression also if another check became better", () => {
    const before = suite(scenario("alpha", [[["tool_call", true], ["includes", false]]]));
    const after = suite(scenario("alpha", [[["tool_call", false], ["includes", true]]]));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      "alpha, turn 1, check 1 (tool_call): the check passed in the baseline and fails now. Reason of tool_call.",
    ]);
    expect(gate.improvements).toHaveLength(1);
  });

  it("fails for a scenario that is in the baseline, but not in the run", () => {
    const gate = checkGate(suite(ALPHA), BASE);

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual(["beta: the scenario is in the baseline, but not in the run."]);
  });

  it("fails for a turn that is in the baseline, but not in the run", () => {
    const run = suite(scenario("alpha", [[["tool_call", true], ["includes", true]]]), BETA);

    expect(checkGate(run, BASE).failures).toEqual(["alpha, turn 2: the turn is in the baseline, but not in the run."]);
  });

  it("fails for a check that is in the baseline, but not in the run", () => {
    const run = suite(scenario("alpha", [[["tool_call", true]], [["no_tool_call", true]]]), BETA);

    expect(checkGate(run, BASE).failures).toEqual([
      "alpha, turn 1, check 2 (includes): the check is in the baseline, but not in the run.",
    ]);
  });

  it("fails for a check with a different type at the position of a baseline check", () => {
    const run = suite(
      scenario("alpha", [
        [
          ["tool_call", true],
          ["excludes", true],
        ],
        [["no_tool_call", true]],
      ]),
      BETA,
    );

    expect(checkGate(run, BASE).failures).toEqual([
      "alpha, turn 1, check 2 (includes): the check is in the baseline, but not in the run.",
    ]);
  });

  it("passes for a new scenario and a new check that pass, and lists the new scenario", () => {
    const run = suite(
      scenario("alpha", [
        [
          ["tool_call", true],
          ["includes", true],
          ["no_markdown", true],
        ],
        [["no_tool_call", true]],
      ]),
      BETA,
      scenario("gamma", [[["max_words", true]]]),
    );

    const gate = checkGate(run, BASE);

    expect(gate.pass).toBe(true);
    expect(gate.notInBaseline).toEqual(["gamma"]);
    expect(gate.runCounts).toEqual({ total: 6, passed: 6 });
  });

  it("fails for a lower pass rate from a new scenario, with no tolerance", () => {
    const many = Array.from({ length: 99 }, (): CheckSpec => ["no_markdown", true]);
    const baseSuite = suite(scenario("alpha", [many]));
    const run = suite(scenario("alpha", [many]), scenario("gamma", [[["max_words", false]]]));

    const gate = checkGate(run, buildBaseline(baseSuite));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      "The pass rate is lower than the baseline: 99 of 100 checks pass now, and 99 of 99 passed in the baseline.",
    ]);
    expect(gate.notInBaseline).toEqual(["gamma"]);
  });

  it("passes for an equal pass rate with a different number of checks", () => {
    const before = suite(scenario("alpha", [[["tool_call", true], ["includes", false]]]));
    const after = suite(
      scenario("alpha", [[["tool_call", true], ["includes", false]]]),
      scenario("gamma", [[["max_words", true], ["no_markdown", false]]]),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(true);
    expect(gate.runCounts).toEqual({ total: 4, passed: 2 });
    expect(gate.baselineCounts).toEqual({ total: 2, passed: 1 });
  });

  it("reports a recording that is absent or out of date as a recording problem, and does not compare its checks", () => {
    const run = suite(
      scenario("alpha", [[["tool_call", false], ["includes", false]], [["no_tool_call", false]]], "not_recorded", [
        "The scenario has no recording file.",
      ]),
      scenario("beta", [[["max_words", false]]], "bad_recording", [
        "LLM request 1 (model-a) has no recorded response. The first difference from recorded request 1 is message 0 (system).",
      ]),
    );

    const gate = checkGate(run, BASE);

    expect(gate.pass).toBe(false);
    expect(gate.recordingProblems).toEqual([
      "alpha: not recorded. The scenario has no recording file.",
      "beta: bad recording. LLM request 1 (model-a) has no recorded response. The first difference from recorded request 1 is message 0 (system).",
    ]);
    expect(gate.failures).toEqual([
      "The pass rate is lower than the baseline: 0 of 4 checks pass now, and 4 of 4 passed in the baseline.",
    ]);
  });

  it("fails for a scenario with a session problem", () => {
    const run = suite(
      ALPHA,
      scenario("beta", [[["max_words", true]]], "problem", ["Turn 1: The turn did not end in 30000 ms of virtual time."]),
    );

    const gate = checkGate(run, BASE);

    expect(gate.pass).toBe(false);
    expect(gate.recordingProblems).toEqual([]);
    expect(gate.failures).toEqual([
      "beta: the session had a problem. Turn 1: The turn did not end in 30000 ms of virtual time.",
      "The pass rate is lower than the baseline: 3 of 4 checks pass now, and 4 of 4 passed in the baseline.",
    ]);
  });

  it("reports a recording problem also if there is no baseline", () => {
    const run = suite(scenario("alpha", [[["tool_call", false]]], "not_recorded", ["The scenario has no recording file."]));

    const gate = checkGate(run, null);

    expect(gate.recordingProblems).toHaveLength(1);
    expect(gate.failures).toEqual(["There is no baseline. The gate cannot compare the run."]);
  });

  it("gives the text of each status", () => {
    expect((["pass", "fail", "problem", "bad_recording", "not_recorded"] as const).map(statusText)).toEqual([
      "pass",
      "fail",
      "problem",
      "bad recording",
      "not recorded",
    ]);
  });
});

describe("checkGate with a real replay run", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-gate-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("passes for the recordings of the baseline, and fails after a reply became worse", async () => {
    const goodDir = path.join(dir, "good");
    const worseDir = path.join(dir, "worse");
    await recordToDir({ recordingsDir: goodDir, responses: GOOD_RESPONSES });
    await recordToDir({
      recordingsDir: worseDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });
    const file = path.join(dir, "baseline.json");
    await writeBaseline(file, buildBaseline(await runSuite({ recordingsDir: goodDir })));
    const baseline = await readBaseline(file);

    const same = checkGate(await runSuite({ recordingsDir: goodDir }), baseline);
    const worse = checkGate(await runSuite({ recordingsDir: worseDir }), baseline);

    expect(baseline?.checks).toEqual({ total: 18, passed: 18 });
    expect(same.pass).toBe(true);
    expect(worse.pass).toBe(false);
    expect(worse.recordingProblems).toEqual([]);
    expect(worse.failures).toEqual([
      "claimed-check-first-order, turn 4, check 1 (no_claimed_check): the check passed in the baseline and fails now. The reply claims a check, but the turn has no tool call.",
      "claimed-check-first-order, turn 4, check 2 (reply_class): the check passed in the baseline and fails now. Class CLAIMED_CHECK. Allowed: TOOL_CALL, ANSWERED.",
      expect.stringMatching(
        /^claimed-check-first-order, turn 4, check 3 \(includes\): the check passed in the baseline and fails now\. Found none of/,
      ),
      "The pass rate is lower than the baseline: 15 of 18 checks pass now, and 18 of 18 passed in the baseline.",
    ]);
  });
});
