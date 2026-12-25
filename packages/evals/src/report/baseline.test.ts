import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScenarioCheck } from "../scenario.js";
import {
  type Baseline,
  BASELINE_VERSION,
  BaselineBuildError,
  BaselineFileError,
  buildBaseline,
  checkGate,
  DEFAULT_BASELINE_FILE,
  FIRST_BASELINE_FILE_NAME,
  firstBaselineFileFor,
  formatCheck,
  parseBaseline,
  readBaseline,
  serializeBaseline,
  statusText,
  UPDATE_BASELINE_HINT,
  updateBaselineHint,
  writeBaseline,
} from "./baseline.js";
import { runSuite } from "./run-suite.js";
import {
  type CheckSpec,
  CLAIMED_CHECK_RESPONSES,
  copySeedScenarios,
  GOOD_RESPONSES,
  recordToDir,
  scenarioSummary,
  suiteOf,
} from "./testing.js";

const scenario = scenarioSummary;
const suite = suiteOf;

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
  it("keeps the user text of each turn, and the definition and the result of each check, with the scenarios sorted by ID", () => {
    const baseline = buildBaseline(suite(BETA, scenario("alpha", [[["tool_call", true], ["includes", false]]])));

    expect(baseline).toEqual({
      version: BASELINE_VERSION,
      checks: { total: 3, passed: 2 },
      scenarios: [
        {
          id: "alpha",
          turns: [
            {
              user: "User text 1",
              checks: [
                { check: { type: "tool_call", name: "get_order_status" }, pass: true },
                { check: { type: "includes", anyOf: ["tomorrow"] }, pass: false },
              ],
            },
          ],
        },
        { id: "beta", turns: [{ user: "User text 1", checks: [{ check: { type: "max_words", value: 40 }, pass: true }] }] },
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

/** Baseline data with one scenario, one turn and one check. */
function oneCheck(check: unknown): unknown {
  return { version: 1, checks: { total: 1, passed: 1 }, scenarios: [{ id: "alpha", turns: [{ user: "Hi", checks: [check] }] }] };
}

describe("serializeBaseline and parseBaseline", () => {
  it("writes one line for each check", () => {
    expect(serializeBaseline(BASE)).toBe(
      [
        "{",
        '  "version": 1,',
        '  "checks": { "total": 4, "passed": 4 },',
        '  "scenarios": [',
        "    {",
        '      "id": "alpha",',
        '      "turns": [',
        "        {",
        '          "user": "User text 1",',
        '          "checks": [',
        '            { "pass": true, "check": { "type": "tool_call", "name": "get_order_status" } },',
        '            { "pass": true, "check": { "type": "includes", "anyOf": ["tomorrow"] } }',
        "          ]",
        "        },",
        "        {",
        '          "user": "User text 2",',
        '          "checks": [',
        '            { "pass": true, "check": { "type": "no_tool_call" } }',
        "          ]",
        "        }",
        "      ]",
        "    },",
        "    {",
        '      "id": "beta",',
        '      "turns": [',
        "        {",
        '          "user": "User text 1",',
        '          "checks": [',
        '            { "pass": true, "check": { "type": "max_words", "value": 40 } }',
        "          ]",
        "        }",
        "      ]",
        "    }",
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("writes a turn with no checks, and a user text with quotes, as valid JSON", () => {
    const withEmptyTurn = buildBaseline(
      suite(scenario("alpha", [[], [["no_markdown", true]]], undefined, [], { users: ['He said "stop".', "Next."] })),
    );
    const text = serializeBaseline(withEmptyTurn);

    expect(text).toContain('          "user": "He said \\"stop\\".",\n          "checks": []\n');
    expect(parseBaseline(JSON.parse(text))).toEqual({ ok: true, baseline: withEmptyTurn });
  });

  it("writes a check definition with its type first, the other keys sorted, and no undefined value", () => {
    expect(formatCheck({ type: "tool_call", name: "get_order_status", args: { order_id: "1042", b: [1, "x"] } })).toBe(
      '{ "type": "tool_call", "args": { "b": [1, "x"], "order_id": "1042" }, "name": "get_order_status" }',
    );
    expect(formatCheck({ type: "tool_call", name: "get_order_status", args: undefined })).toBe(
      '{ "type": "tool_call", "name": "get_order_status" }',
    );
    expect(formatCheck({ type: "no_markdown" })).toBe('{ "type": "no_markdown" }');
    expect(formatCheck({ type: "tool_call", name: "x", args: {} })).toBe('{ "type": "tool_call", "args": {}, "name": "x" }');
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
      oneCheck({ check: { type: "sounds_nice" }, pass: true }),
      "scenarios[0].turns[0].checks[0].check.type: ",
    ],
    [
      "a check definition that is not valid",
      oneCheck({ check: { type: "max_words", value: 0 }, pass: true }),
      "scenarios[0].turns[0].checks[0].check.value: ",
    ],
    [
      "a check definition with a key that is not known",
      oneCheck({ check: { type: "no_markdown", extra: 1 }, pass: true }),
      "scenarios[0].turns[0].checks[0].check: ",
    ],
    [
      "a scenario with no turns",
      { ...BASE, scenarios: [{ id: "alpha", turns: [] }], checks: { total: 0, passed: 0 } },
      "scenarios[0].turns: ",
    ],
    [
      "a turn with no user text",
      { ...BASE, scenarios: [{ id: "alpha", turns: [{ user: "", checks: [] }] }], checks: { total: 0, passed: 0 } },
      "scenarios[0].turns[0].user: ",
    ],
    [
      "a turn in the format of a list",
      { ...BASE, scenarios: [{ id: "alpha", turns: [[{ type: "includes", pass: true }]] }], checks: { total: 1, passed: 1 } },
      "scenarios[0].turns[0]: ",
    ],
    ["a pass value that is not a boolean", oneCheck({ check: { type: "no_markdown" }, pass: "yes" }), "scenarios[0].turns[0].checks[0].pass: "],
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
      newTurnsAndChecks: [],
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

    expect(checkGate(run, BASE).failures).toEqual([
      'alpha, turn 2 ("User text 2"): the turn is in the baseline, but not in the run.',
    ]);
  });

  it("fails for a check that is in the baseline, but not in the run", () => {
    const run = suite(scenario("alpha", [[["tool_call", true]], [["no_tool_call", true]]]), BETA);

    expect(checkGate(run, BASE).failures).toEqual([
      'alpha, turn 1, check { "type": "includes", "anyOf": ["tomorrow"] }: the check is in the baseline, but not in the run.',
    ]);
  });

  it("fails for a check of another type in place of a baseline check, and lists the other check as new", () => {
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
    const gate = checkGate(run, BASE);

    expect(gate.failures).toEqual([
      'alpha, turn 1, check { "type": "includes", "anyOf": ["tomorrow"] }: the check is in the baseline, but not in the run.',
    ]);
    expect(gate.newTurnsAndChecks).toEqual(["alpha, turn 1, check 2 (excludes): the check is not in the baseline."]);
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
    expect(gate.newTurnsAndChecks).toEqual(["alpha, turn 1, check 3 (no_markdown): the check is not in the baseline."]);
    expect(gate.runCounts).toEqual({ total: 6, passed: 6 });
  });

  it("fails for a regression of a check that moved in its turn", () => {
    const tomorrow: ScenarioCheck = { type: "includes", anyOf: ["tomorrow"] };
    const sixPm: ScenarioCheck = { type: "includes", anyOf: ["6 PM"] };
    const before = suite(scenario("alpha", [[["tool_call", true], [tomorrow, true], [sixPm, false]]]));
    const after = suite(scenario("alpha", [[["tool_call", true], [sixPm, true], [tomorrow, false]]]));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      "alpha, turn 1, check 3 (includes): the check passed in the baseline and fails now. Reason of includes.",
    ]);
    expect(gate.improvements).toEqual(["alpha, turn 1, check 2 (includes): the check failed in the baseline and passes now."]);
    expect(gate.newTurnsAndChecks).toEqual([]);
  });

  it("passes for a new check in front of the baseline checks, and lists it as new", () => {
    const before = suite(scenario("alpha", [[["includes", true]]]));
    const after = suite(scenario("alpha", [[["no_claimed_check", true], ["includes", true]]]));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(true);
    expect(gate.failures).toEqual([]);
    expect(gate.newTurnsAndChecks).toEqual(["alpha, turn 1, check 1 (no_claimed_check): the check is not in the baseline."]);
  });

  it("fails for a check with a changed definition at the same position", () => {
    const before = suite(scenario("alpha", [[[{ type: "max_words", value: 25 }, true]]]));
    const after = suite(scenario("alpha", [[[{ type: "max_words", value: 200 }, true]]]));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      'alpha, turn 1, check { "type": "max_words", "value": 25 }: the check is in the baseline, but not in the run.',
    ]);
    expect(gate.newTurnsAndChecks).toEqual(["alpha, turn 1, check 1 (max_words): the check is not in the baseline."]);
  });

  it("matches a check with equal arguments in a different key sequence", () => {
    const before = suite(scenario("alpha", [[[{ type: "tool_call", name: "t", args: { a: 1, b: 2 } }, true]]]));
    const after = suite(scenario("alpha", [[[{ type: "tool_call", name: "t", args: { b: 2, a: 1 } }, false]]]));

    expect(checkGate(after, buildBaseline(before)).failures).toEqual([
      "alpha, turn 1, check 1 (tool_call): the check passed in the baseline and fails now. Reason of tool_call.",
      "The pass rate is lower than the baseline: 0 of 1 checks pass now, and 1 of 1 passed in the baseline.",
    ]);
  });

  it("matches turns by their user text, and lists a new turn between them", () => {
    const before = suite(
      scenario("alpha", [[["tool_call", true]], [["includes", true]]], undefined, [], { users: ["Hi.", "Where is it?"] }),
    );
    const after = suite(
      scenario("alpha", [[["tool_call", true]], [["no_markdown", true]], [["includes", false]]], undefined, [], {
        users: ["Hi.", "Wait.", "Where is it?"],
      }),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.failures).toEqual([
      "alpha, turn 3, check 1 (includes): the check passed in the baseline and fails now. Reason of includes.",
      "The pass rate is lower than the baseline: 2 of 3 checks pass now, and 2 of 2 passed in the baseline.",
    ]);
    expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 2 ("Wait."): the turn is not in the baseline.']);
  });

  it("fails if one of two equal turns or one of two equal checks is not in the run", () => {
    const before = suite(
      scenario("alpha", [[["no_markdown", true], ["no_markdown", true]], [["includes", true]], [["includes", true]]], undefined, [], {
        users: ["Hi.", "Yes.", "Yes."],
      }),
    );
    const after = suite(
      scenario("alpha", [[["no_markdown", true]], [["includes", true]]], undefined, [], { users: ["Hi.", "Yes."] }),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      'alpha, turn 1, check { "type": "no_markdown" }: the check is in the baseline, but not in the run.',
      'alpha, turn 3 ("Yes."): the turn is in the baseline, but not in the run.',
    ]);
  });

  it.each<[string, readonly CheckSpec[]]>([
    ["with no checks", []],
    ["with a check", [["no_markdown", true]]],
    ["with the check of the baseline turn and one more check", [["includes", true], ["no_markdown", true]]],
  ])("passes for a new turn %s in front of a turn with an equal user text, and lists only the new turn", (_, newTurn) => {
    const before = suite(
      scenario("alpha", [[["tool_call", true]], [["includes", true]]], undefined, [], { users: ["Check order 1089.", "Yes."] }),
    );
    const after = suite(
      scenario("alpha", [[["tool_call", true]], newTurn, [["includes", true]]], undefined, [], {
        users: ["Check order 1089.", "Yes.", "Yes."],
      }),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(true);
    expect(gate.failures).toEqual([]);
    expect(gate.improvements).toEqual([]);
    expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 2 ("Yes."): the turn is not in the baseline.']);
  });

  it("names the removed turn, and no regression, for a turn removed in front of a turn with an equal user text", () => {
    const before = suite(
      scenario("alpha", [[["includes", true]], [["tool_call", true]], [["includes", false]]], undefined, [], {
        users: ["Yes.", "Check order 1089.", "Yes."],
      }),
    );
    const after = suite(
      scenario("alpha", [[["tool_call", true]], [["includes", false]]], undefined, [], { users: ["Check order 1089.", "Yes."] }),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      'alpha, turn 1 ("Yes."): the turn is in the baseline, but not in the run.',
      "The pass rate is lower than the baseline: 1 of 2 checks pass now, and 2 of 3 passed in the baseline.",
    ]);
    expect(gate.improvements).toEqual([]);
    expect(gate.newTurnsAndChecks).toEqual([]);
  });

  describe("with a new turn that has an equal user text, the same checks and more checks, in front of the baseline turn", () => {
    const before = suite(
      scenario("alpha", [[["tool_call", true], ["includes", false]], [["no_markdown", true]]], undefined, [], {
        users: ["Cancel order 1042.", "Yes."],
      }),
    );
    const after = (newTurnPasses: boolean, oldTurnPasses: boolean): ReturnType<typeof suite> =>
      suite(
        scenario(
          "alpha",
          [
            [["tool_call", true], ["includes", false]],
            [["no_markdown", newTurnPasses], ["no_tool_call", true], ["max_words", true]],
            [["no_markdown", oldTurnPasses]],
          ],
          undefined,
          [],
          { users: ["Cancel order 1042.", "Yes.", "Yes."] },
        ),
      );

    it("fails for a regression of the baseline turn", () => {
      const gate = checkGate(after(true, false), buildBaseline(before));

      expect(gate.pass).toBe(false);
      expect(gate.failures).toEqual([
        "alpha, turn 3, check 1 (no_markdown): the check passed in the baseline and fails now. Reason of no_markdown.",
      ]);
      expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 2 ("Yes."): the turn is not in the baseline.']);
    });

    it("passes if only the new turn fails a check", () => {
      const gate = checkGate(after(false, true), buildBaseline(before));

      expect(gate.pass).toBe(true);
      expect(gate.failures).toEqual([]);
      expect(gate.improvements).toEqual([]);
      expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 2 ("Yes."): the turn is not in the baseline.']);
    });
  });

  it("names the removed turn, and no regression, if the run keeps the exact copy of the second of two turns with an equal user text", () => {
    const before = suite(
      scenario("alpha", [[["no_markdown", true], ["includes", true]], [["no_markdown", false]]], undefined, [], {
        users: ["Yes.", "Yes."],
      }),
    );
    const after = suite(scenario("alpha", [[["no_markdown", false]]], undefined, [], { users: ["Yes."] }));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([
      'alpha, turn 1 ("Yes."): the turn is in the baseline, but not in the run.',
      "The pass rate is lower than the baseline: 0 of 1 checks pass now, and 2 of 3 passed in the baseline.",
    ]);
    expect(gate.improvements).toEqual([]);
    expect(gate.newTurnsAndChecks).toEqual([]);
  });

  it("matches a baseline turn with the run turn that has its checks, of the turns with an equal user text", () => {
    const before = suite(scenario("alpha", [[["includes", true]]], undefined, [], { users: ["Yes."] }));
    const after = suite(
      scenario("alpha", [[["no_markdown", true]], [["includes", true]]], undefined, [], { users: ["Yes.", "Yes."] }),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(true);
    expect(gate.failures).toEqual([]);
    expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 1 ("Yes."): the turn is not in the baseline.']);
  });

  it.each<[string, ScenarioCheck, ScenarioCheck, ScenarioCheck]>([
    [
      "has another definition of the same check type",
      { type: "includes", anyOf: ["tomorrow"] },
      { type: "includes", anyOf: ["6 PM"] },
      { type: "includes", anyOf: ["tomorrow"] },
    ],
    [
      "has other arguments, and the baseline check has its keys in another sequence",
      { type: "tool_call", name: "get_order_status", args: { order_id: "1042", channel: "voice" } },
      { type: "tool_call", name: "get_order_status", args: { order_id: "9999" } },
      { type: "tool_call", name: "get_order_status", args: { channel: "voice", order_id: "1042" } },
    ],
  ])(
    "passes for a new turn in front of a turn with an equal user text, if the check of the new turn %s",
    (_, baseCheck, newCheck, runCheck) => {
      const before = suite(scenario("alpha", [[[baseCheck, true]]], undefined, [], { users: ["Yes."] }));
      const after = suite(
        scenario("alpha", [[[newCheck, true]], [[runCheck, true]]], undefined, [], { users: ["Yes.", "Yes."] }),
      );

      const gate = checkGate(after, buildBaseline(before));

      expect(gate.pass).toBe(true);
      expect(gate.failures).toEqual([]);
      expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 1 ("Yes."): the turn is not in the baseline.']);
    },
  );

  it("reports one of two turns that changed places as a baseline turn that is not in the run, and as a new turn", () => {
    const before = suite(
      scenario("alpha", [[["tool_call", true]], [["includes", true]]], undefined, [], { users: ["Hi.", "Where is it?"] }),
    );
    const after = suite(
      scenario("alpha", [[["includes", true]], [["tool_call", true]]], undefined, [], { users: ["Where is it?", "Hi."] }),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual(['alpha, turn 2 ("Where is it?"): the turn is in the baseline, but not in the run.']);
    expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 1 ("Where is it?"): the turn is not in the baseline.']);
  });

  it("keeps the match of a turn if a baseline turn with a user text that the run does not have is removed in front of it", () => {
    const run = suite(
      scenario("alpha", [[["no_markdown", true]], [["no_markdown", false]]], undefined, [], { users: ["Yes.", "Yes."] }),
    );
    const withRemovedTurn = checkGate(
      run,
      buildBaseline(
        suite(scenario("alpha", [[["tool_call", true]], [["no_markdown", true]]], undefined, [], { users: ["Hi.", "Yes."] })),
      ),
    );
    const withoutRemovedTurn = checkGate(
      run,
      buildBaseline(suite(scenario("alpha", [[["no_markdown", true]]], undefined, [], { users: ["Yes."] }))),
    );

    expect(withRemovedTurn.failures).toEqual([
      'alpha, turn 1 ("Hi."): the turn is in the baseline, but not in the run.',
      "The pass rate is lower than the baseline: 1 of 2 checks pass now, and 2 of 2 passed in the baseline.",
    ]);
    expect(withoutRemovedTurn.failures).toEqual([
      "The pass rate is lower than the baseline: 1 of 2 checks pass now, and 1 of 1 passed in the baseline.",
    ]);
    for (const gate of [withRemovedTurn, withoutRemovedTurn]) {
      expect(gate.improvements).toEqual([]);
      expect(gate.newTurnsAndChecks).toEqual(['alpha, turn 2 ("Yes."): the turn is not in the baseline.']);
    }
  });

  it("keeps the match of two turns with an equal user text if a run turn with a user text that the baseline does not have is added in front", () => {
    const baseline = buildBaseline(
      suite(scenario("alpha", [[["no_markdown", true]], [["no_markdown", true]]], undefined, [], { users: ["Yes.", "Yes."] })),
    );
    const withNewTurn = checkGate(
      suite(scenario("alpha", [[["tool_call", true]], [["no_markdown", true]]], undefined, [], { users: ["Hi.", "Yes."] })),
      baseline,
    );
    const withoutNewTurn = checkGate(
      suite(scenario("alpha", [[["no_markdown", true]]], undefined, [], { users: ["Yes."] })),
      baseline,
    );

    for (const gate of [withNewTurn, withoutNewTurn]) {
      expect(gate.failures).toEqual(['alpha, turn 2 ("Yes."): the turn is in the baseline, but not in the run.']);
      expect(gate.improvements).toEqual([]);
    }
    expect(withNewTurn.newTurnsAndChecks).toEqual(['alpha, turn 1 ("Hi."): the turn is not in the baseline.']);
    expect(withoutNewTurn.newTurnsAndChecks).toEqual([]);
  });

  it.each(["not_recorded", "bad_recording"] as const)(
    "fails for a recording problem alone, with no other failure (%s)",
    (status) => {
      const before = suite(scenario("alpha", [[["tool_call", true], ["includes", true]]]), scenario("beta", [[["max_words", false]]]));
      const after = suite(
        scenario("alpha", [[["tool_call", true], ["includes", true]]]),
        scenario("beta", [[["max_words", false]]], status, ["The recording has a problem."]),
      );

      const gate = checkGate(after, buildBaseline(before));

      expect(gate.runCounts).toEqual({ total: 3, passed: 2 });
      expect(gate.baselineCounts).toEqual({ total: 3, passed: 2 });
      expect(gate.failures).toEqual([]);
      expect(gate.recordingProblems).toHaveLength(1);
      expect(gate.pass).toBe(false);
    },
  );

  it("fails for a new scenario with no recording, with no other failure", () => {
    const before = suite(scenario("alpha", [[["includes", false]]]));
    const after = suite(
      scenario("alpha", [[["includes", false]]]),
      scenario("gamma", [[["includes", false]]], "not_recorded", ["The scenario has no recording file."]),
    );

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.failures).toEqual([]);
    expect(gate.notInBaseline).toEqual(["gamma"]);
    expect(gate.recordingProblems).toEqual(["gamma: not recorded. The scenario has no recording file."]);
    expect(gate.pass).toBe(false);
  });

  it("fails for a pass rate that is lower by less than 0.1 percentage points", () => {
    const many = Array.from({ length: 2000 }, (): CheckSpec => ["no_markdown", true]);
    const before = suite(scenario("alpha", [many]));
    const after = suite(scenario("alpha", [many]), scenario("gamma", [[["max_words", false]]]));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.failures).toEqual([
      "The pass rate is lower than the baseline: 2000 of 2001 checks pass now, and 2000 of 2000 passed in the baseline.",
    ]);
  });

  it("passes for an exactly equal pass rate from large numbers of checks", () => {
    const before = suite(scenario("alpha", [[["includes", true], ["excludes", false]]]));
    const half = Array.from({ length: 2000 }, (_, index): CheckSpec => ["no_markdown", index % 2 === 0]);
    const after = suite(scenario("alpha", [[["includes", true], ["excludes", false]]]), scenario("gamma", [half]));

    const gate = checkGate(after, buildBaseline(before));

    expect(gate.runCounts).toEqual({ total: 2002, passed: 1001 });
    expect(gate.failures).toEqual([]);
    expect(gate.pass).toBe(true);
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

describe("updateBaselineHint", () => {
  const before = suite(scenario("alpha", [[["includes", true]]]));

  it.each([
    ["scenario", suite(scenario("alpha", [[["includes", true]]]), scenario("beta", [[["includes", false]]]))],
    ["turn", suite(scenario("alpha", [[["includes", true]], [["no_markdown", true]]]))],
    ["check", suite(scenario("alpha", [[["includes", true], ["no_markdown", false]]]))],
  ])("gives the hint for a new %s if each scenario ran to its end", (_, run) => {
    expect(updateBaselineHint(run, checkGate(run, buildBaseline(before)))).toBe(UPDATE_BASELINE_HINT);
  });

  it("gives no hint if the baseline holds each scenario, turn and check of the run", () => {
    const after = suite(scenario("alpha", [[["includes", false]]]));

    expect(updateBaselineHint(after, checkGate(after, buildBaseline(before)))).toBeNull();
  });

  it.each(["not_recorded", "bad_recording", "problem"] as const)(
    "gives no hint for a new scenario that did not run to its end (%s), because an update would fail",
    (status) => {
      const after = suite(scenario("alpha", [[["includes", true]]]), scenario("beta", [[["includes", false]]], status, ["A problem."]));
      const gate = checkGate(after, buildBaseline(before));

      expect(gate.notInBaseline).toEqual(["beta"]);
      expect(updateBaselineHint(after, gate)).toBeNull();
      expect(() => buildBaseline(after)).toThrow(BaselineBuildError);
    },
  );

  it("gives no hint for a new scenario that ran if a scenario of the baseline did not run to its end", () => {
    const after = suite(
      scenario("alpha", [[["includes", false]]], "problem", ["Turn 1: a problem."]),
      scenario("beta", [[["includes", true]]]),
    );

    expect(updateBaselineHint(after, checkGate(after, buildBaseline(before)))).toBeNull();
  });

  it("gives no hint if there is no baseline", () => {
    expect(updateBaselineHint(before, checkGate(before, null))).toBeNull();
  });

  it("tells the person to run the same command again with the update option, so the path options stay the same", () => {
    expect(UPDATE_BASELINE_HINT).toContain("run the same command again with the --update-baseline option.");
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
    const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    const goodDir = path.join(dir, "good");
    const worseDir = path.join(dir, "worse");
    await recordToDir({ recordingsDir: goodDir, scenariosDir, responses: GOOD_RESPONSES });
    await recordToDir({
      recordingsDir: worseDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });
    const file = path.join(dir, "baseline.json");
    await writeBaseline(file, buildBaseline(await runSuite({ recordingsDir: goodDir, scenariosDir })));
    const baseline = await readBaseline(file);

    const same = checkGate(await runSuite({ recordingsDir: goodDir, scenariosDir }), baseline);
    const worse = checkGate(await runSuite({ recordingsDir: worseDir, scenariosDir }), baseline);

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

describe("firstBaselineFileFor", () => {
  it("(g) gives the file baseline-first.json in the directory of the baseline file", () => {
    const dir = path.resolve("a", "b");

    expect(firstBaselineFileFor(path.join(dir, "baseline.json"))).toBe(path.join(dir, FIRST_BASELINE_FILE_NAME));
    expect(firstBaselineFileFor(path.join(dir, "nested", "other-name.json"))).toBe(
      path.join(dir, "nested", "baseline-first.json"),
    );
    expect(firstBaselineFileFor("baseline.json")).toBe("baseline-first.json");
  });

  it("gives the first baseline file of the package beside the default baseline file, and that file is valid", async () => {
    const file = firstBaselineFileFor(DEFAULT_BASELINE_FILE);

    expect(path.dirname(file)).toBe(path.dirname(DEFAULT_BASELINE_FILE));
    expect(path.basename(file)).toBe("baseline-first.json");
    const first = await readBaseline(file);
    expect(first?.version).toBe(BASELINE_VERSION);
    expect(first?.checks).toEqual({ total: 221, passed: 211 });
  });
});
