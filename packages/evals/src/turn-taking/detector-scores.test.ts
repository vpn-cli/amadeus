// Locked test of subtask S4 (run 20261224-1855-smturn). The verifier wrote it before the code existed.
// Hand-made data only: no model file and no file of the spike.
import { describe, expect, it } from "vitest";
import {
  detectorScoreAt,
  detectorScoreProblems,
  DetectorScoresError,
  DETECTOR_SCORES_VERSION,
  parseDetectorScores,
  RESERVED_DETECTOR_NAMES,
  type DetectorScorePoint,
  type DetectorScores,
  type ExpectedScorePoint,
} from "./detector-scores.js";

function point(clipId: string, turn: number, kind: "pause" | "turn_end", atMs: number, score: number | null = 0.5): DetectorScorePoint {
  return { clipId, turn, kind, atMs, score };
}

function expected(clipId: string, turn: number, kind: "pause" | "turn_end", atMs: number): ExpectedScorePoint {
  return { clipId, turn, kind, atMs };
}

const VALID = {
  version: 1,
  detector: "smart_turn",
  points: [
    { clipId: "talk", turn: 1, kind: "pause", atMs: 2016, score: 0.1 },
    { clipId: "talk", turn: 1, kind: "turn_end", atMs: 3808, score: 0.9 },
  ],
};

/** The problems of a DetectorScoresError, or a failure if `run` does not throw one. */
function problemsOf(run: () => unknown): readonly string[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DetectorScoresError);
    const scoresError = error as DetectorScoresError;
    expect(scoresError.name).toBe("DetectorScoresError");
    expect(scoresError.message).toBe(
      [`Detector scores problems (${scoresError.problems.length}):`, ...scoresError.problems.map((problem) => `- ${problem}`)].join("\n"),
    );
    return scoresError.problems;
  }
  throw new Error("parseDetectorScores did not throw.");
}

const HAND: DetectorScores = { detector: "hand", points: [point("talk", 1, "pause", 2016, 0.1), point("talk", 1, "turn_end", 3808, 0.9)] };

describe("parseDetectorScores", () => {
  it("parses a valid file and ignores unknown keys", () => {
    expect(DETECTOR_SCORES_VERSION).toBe(1);
    expect([...RESERVED_DETECTOR_NAMES].sort()).toEqual(["none", "text_rule"]);

    const withUnknownKeys = {
      ...VALID,
      model: { file: "smart-turn-v3.2-cpu.onnx" },
      window: { id: "pre0-tail0" },
      points: [
        { ...VALID.points[0], beforeLabel: 1, audioStartMs: 1024 },
        { ...VALID.points[1], score: null, audioEndMs: 3808 },
      ],
    };
    const scores = parseDetectorScores(JSON.stringify(withUnknownKeys, null, 2));

    expect(scores.detector).toBe("smart_turn");
    expect(scores.points).toEqual([point("talk", 1, "pause", 2016, 0.1), point("talk", 1, "turn_end", 3808, null)]);
    expect(parseDetectorScores(JSON.stringify({ version: 1, detector: "hand", points: [] })).points).toEqual([]);
    expect(parseDetectorScores(JSON.stringify({ ...VALID, detector: `a${"b".repeat(39)}` })).detector).toHaveLength(40);
    expect(parseDetectorScores(JSON.stringify({ ...VALID, points: [{ ...VALID.points[0], score: 0 }, { ...VALID.points[1], score: 1 }] })).points.map((p) => p.score)).toEqual([0, 1]);
  });

  it("rejects a wrong version, a reserved name, a score out of range and a wrong kind", () => {
    const cases: readonly [unknown, string][] = [
      [{ ...VALID, version: 2 }, "version: "],
      [{ ...VALID, detector: "none" }, "detector: "],
      [{ ...VALID, detector: "text_rule" }, "detector: "],
      [{ ...VALID, detector: "Smart Turn" }, "detector: "],
      [{ ...VALID, detector: `a${"b".repeat(40)}` }, "detector: "],
      [{ ...VALID, points: [{ ...VALID.points[0], score: 1.5 }] }, "points[0].score: "],
      [{ ...VALID, points: [VALID.points[0], { ...VALID.points[1], score: -0.1 }] }, "points[1].score: "],
      [{ ...VALID, points: [{ ...VALID.points[0], kind: "end" }] }, "points[0].kind: "],
      [{ ...VALID, points: [{ ...VALID.points[0], turn: 0 }] }, "points[0].turn: "],
      [{ ...VALID, points: [{ ...VALID.points[0], atMs: 20.5 }] }, "points[0].atMs: "],
      [{ ...VALID, points: [{ ...VALID.points[0], clipId: "" }] }, "points[0].clipId: "],
      [{ version: 1, detector: "hand" }, "points: "],
    ];
    for (const [value, prefix] of cases) {
      const problems = problemsOf(() => parseDetectorScores(JSON.stringify(value)));

      expect(problems.length).toBeGreaterThanOrEqual(1);
      expect(problems.some((problem) => problem.startsWith(prefix)), `${JSON.stringify(problems)} has a problem that starts with "${prefix}"`).toBe(true);
    }
  });

  it("gives one problem for text that is not JSON", () => {
    const problems = problemsOf(() => parseDetectorScores("{"));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^not valid JSON/);
  });
});

describe("detectorScoreAt", () => {
  it("gives the score of the last point at or before t + 100 ms", () => {
    expect(detectorScoreAt(HAND, "talk", 1, 1916)).toBe(0.1);
    expect(detectorScoreAt(HAND, "talk", 1, 2016)).toBe(0.1);
    expect(detectorScoreAt(HAND, "talk", 1, 3707)).toBe(0.1);
    expect(detectorScoreAt(HAND, "talk", 1, 3708)).toBe(0.9);
    expect(detectorScoreAt(HAND, "talk", 1, 60_000)).toBe(0.9);

    // The sequence of the points in the file does not change the result.
    const reversed: DetectorScores = { detector: "hand", points: [...HAND.points].reverse() };
    expect([1916, 3707, 3708].map((atMs) => detectorScoreAt(reversed, "talk", 1, atMs))).toEqual([0.1, 0.1, 0.9]);

    // A null score of the last point gives null.
    const withNull: DetectorScores = { detector: "hand", points: [point("talk", 1, "pause", 2016, 0.1), point("talk", 1, "turn_end", 3808, null)] };
    expect(detectorScoreAt(withNull, "talk", 1, 3708)).toBeNull();
    expect(detectorScoreAt(withNull, "talk", 1, 3707)).toBe(0.1);
  });

  it("gives null before the first point and for a different clip or turn", () => {
    expect(detectorScoreAt(HAND, "talk", 1, 1915)).toBeNull();
    expect(detectorScoreAt(HAND, "talk", 1, 0)).toBeNull();
    expect(detectorScoreAt(HAND, "other", 1, 3808)).toBeNull();
    expect(detectorScoreAt(HAND, "talk", 2, 3808)).toBeNull();
    expect(detectorScoreAt({ detector: "hand", points: [] }, "talk", 1, 3808)).toBeNull();
  });
});

describe("detectorScoreProblems", () => {
  it("lists duplicate, unknown and missing points in sequence", () => {
    expect(
      detectorScoreProblems(
        { detector: "hand", points: [point("talk", 1, "pause", 2017, 0.1), point("talk", 1, "turn_end", 3808, 0.9)] },
        [expected("talk", 1, "pause", 2016), expected("talk", 1, "turn_end", 3808)],
      ),
    ).toEqual(["points[0]: talk turn 1 pause at 2017 ms is not a point of the set", "no score for talk turn 1 pause at 2016 ms"]);

    const a = point("talk", 1, "pause", 2016);
    const b = point("talk", 1, "turn_end", 3808);
    const unknown = point("talk", 2, "turn_end", 7008);
    expect(
      detectorScoreProblems({ detector: "hand", points: [a, b, { ...a, score: 0.7 }, unknown, unknown] }, [
        expected("talk", 1, "pause", 2016),
        expected("talk", 1, "turn_end", 3808),
        expected("other", 1, "turn_end", 900),
      ]),
    ).toEqual([
      "points[2]: talk turn 1 pause at 2016 ms is in the file two times",
      "points[3]: talk turn 2 turn_end at 7008 ms is not a point of the set",
      "points[4]: talk turn 2 turn_end at 7008 ms is in the file two times",
      "no score for other turn 1 turn_end at 900 ms",
    ]);

    expect(detectorScoreProblems(HAND, [expected("talk", 1, "pause", 2016), expected("talk", 1, "turn_end", 3808)])).toEqual([]);
    expect(detectorScoreProblems({ detector: "hand", points: [] }, [])).toEqual([]);
  });
});
