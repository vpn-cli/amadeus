import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePcm16Wav } from "@amadeus/audio";
import type { VadAdapter, VadSession } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurnTakingCommand, TURN_TAKING_EXIT_INVALID_SCORES, TURN_TAKING_USAGE, type TurnTakingDeps } from "./command.js";

/** A fake VAD: a window is speech (0.9) if its first sample is above 0.25, else 0.05. */
const FAKE_VAD: VadAdapter = {
  name: "fake",
  open: async (): Promise<VadSession> => ({
    probability: async (window512) => ((window512[0] ?? 0) > 0.25 ? 0.9 : 0.05),
    reset: () => {},
    close: async () => {},
  }),
};

/** 4 s of 16 kHz audio. Samples at 0.5 in [1024, 2016) ms and [2816, 3808) ms, else 0. */
function speechWav(sampleRate = 16_000): Uint8Array {
  const samples = new Int16Array(4 * sampleRate);
  for (let i = 0; i < samples.length; i += 1) {
    const ms = (i * 1000) / sampleRate;
    samples[i] = (ms >= 1024 && ms < 2016) || (ms >= 2816 && ms < 3808) ? 16_384 : 0;
  }
  return encodePcm16Wav(samples, sampleRate);
}

interface Run {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
  readonly writes: readonly { readonly file: string; readonly text: string }[];
}

describe("runTurnTakingCommand", () => {
  let root: string;

  async function put(file: string, content: string | Uint8Array): Promise<void> {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  async function run(argv: readonly string[], change: Partial<TurnTakingDeps> = {}): Promise<Run> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const writes: { file: string; text: string }[] = [];
    const code = await runTurnTakingCommand(
      argv,
      { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
      {
        vad: FAKE_VAD,
        modelPath: path.join(root, "model.onnx"),
        manifestPath: path.join(root, "clips.json"),
        repoRoot: root,
        reportPath: path.join(root, "docs", "turn-taking-report.md"),
        writeFile: async (file, text) => {
          writes.push({ file, text });
        },
        ...change,
      },
    );
    return { code, stdout, stderr, writes };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "amadeus-evals-turn-taking-cmd-"));
    await put("model.onnx", "model bytes");
    await put(
      "clips.json",
      JSON.stringify({ version: 1, clips: [{ wav: "audio/talk.wav", background: "room", turns: [[1, 2]] }] }),
    );
    await put("audio/talk.wav", speechWav());
    await put("audio/talk.labels.txt", "1.024\t2.016\tI want to\n2.816\t3.808\tcheck my order\n");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("prints the usage text and returns 0 for --help", async () => {
    expect(await run(["--help"])).toEqual({ code: 0, stdout: [TURN_TAKING_USAGE], stderr: [], writes: [] });
  });

  it("returns 2 with the usage text for an unknown option or an extra argument", async () => {
    expect(await run(["--tag=x"])).toEqual({
      code: 2,
      stdout: [],
      stderr: [`Unknown option "--tag=x".\n\n${TURN_TAKING_USAGE}`],
      writes: [],
    });
    expect(await run(["extra"])).toEqual({
      code: 2,
      stdout: [],
      stderr: [`Unexpected argument "extra".\n\n${TURN_TAKING_USAGE}`],
      writes: [],
    });
  });

  it("returns 1 and prints each problem for a bad manifest", async () => {
    await put("clips.json", JSON.stringify({ version: 1, clips: [{ wav: "audio/talk.wav", background: "street" }] }));

    const result = await run([]);

    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr[0]).toMatch(/^Turn-taking set problems \(1\):\n- clips\.json: clips\[0\]\.background: /);
  });

  it("returns 1 for a WAV file that is not 16 kHz mono pcm16", async () => {
    await put("audio/talk.wav", speechWav(48_000));

    const result = await run(["--write"]);

    expect(result.code).toBe(1);
    expect(result.writes).toEqual([]);
    expect(result.stderr[0]).toContain("- talk: audio/talk.wav: The WAV must be 16000 Hz mono pcm16, got 48000 Hz");
  });

  it("prints the Markdown report with no --write, and writes no file", async () => {
    const result = await run(["--"]);

    expect(result.code).toBe(0);
    expect(result.writes).toEqual([]);
    const report = result.stdout.join("\n");
    expect(report).toContain("# Turn-taking report");
    expect(report).toContain("| Clip | Background | Duration (s) | Speech labels | Turns | Labeled pauses | Acks | Events |");
    expect(report).toContain("| talk | room | 4.00 | 2 | 1 | 1 | 0 | 0 |");
    expect(report).toContain("| talk | 1 to 2 | 800 | yes | 896 |");
    expect(report).toContain(
      `\`model.onnx\` (Silero VAD v6.3). SHA-256 prefix: \`${createHash("sha256").update("model bytes").digest("hex").slice(0, 16)}\`.`,
    );
  });

  it("prints the section of the policy with the text rule, with the label text as the transcript", async () => {
    const result = await run([]);

    expect(result.code).toBe(0);
    const report = result.stdout.join("\n");
    expect(report).toContain("## End of turn: policy with the text rule");
    expect(report).toContain("| talk | pause 1 to 2 | I want to | dangling_word | 0 |");
    expect(report).toContain("| talk | end of turn 1 | I want to check my order | no_rule | 0.5 |");
    expect(report).toContain(
      "| text rule | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0 | 576 | 576 | 1 | 0 | 0 |",
    );
  });

  it("calls the writer with the report path for --write, and prints one summary line", async () => {
    const printed = await run([]);
    const result = await run(["--write"]);

    expect(result.code).toBe(0);
    expect(result.writes).toEqual([
      { file: path.join(root, "docs", "turn-taking-report.md"), text: `${printed.stdout.join("\n")}\n` },
    ]);
    expect(result.stdout).toEqual([
      "Wrote docs/turn-taking-report.md. Clips: 1. Turns: 1. Labeled pauses: 1. Acks: 0. Events: 0.",
    ]);
  });

  // ---- The option --detector-scores (locked tests of subtask S5, run 20261224-1855-smturn; the verifier wrote them before the code) ----

  const SCORES_FILE = "scores/hand.json";
  type HandPoint = readonly [string, number, "pause" | "turn_end", number, number | null];
  const MATCHING: readonly HandPoint[] = [
    ["talk", 1, "pause", 2016, 0.1],
    ["talk", 1, "turn_end", 3808, 0.9],
  ];

  function scoresJson(points: readonly HandPoint[], detector = "smart_turn"): string {
    const list = points.map(([clipId, turn, kind, atMs, score]) => ({ clipId, turn, kind, atMs, score }));
    return `${JSON.stringify({ version: 1, detector, points: list }, null, 2)}\n`;
  }

  function usageError(problem: string): Run {
    return { code: 2, stdout: [], stderr: [`${problem}\n\n${TURN_TAKING_USAGE}`], writes: [] };
  }

  const linesOf = (result: Run): string[] => result.stdout.join("\n").split("\n");
  const countOf = (lines: readonly string[], prefix: string): number => lines.filter((line) => line.startsWith(prefix)).length;

  const DETECTOR_LINE =
    "- Detector `smart_turn`: the scores come from the file `scores/hand.json`. This command does not run the detector.";
  const RULE_LINE =
    "- The detector score at the time `t` is the score of the last point of the turn at or before `t + 100` ms. Before the first point of a turn, there is no score.";
  const DETECTOR_HEADING = "### Detector smart_turn at each labeled pause and each turn end";

  it("adds the detector of a scores file to the policy sweep", async () => {
    await put(SCORES_FILE, scoresJson(MATCHING));

    const result = await run(["--detector-scores", SCORES_FILE]);

    expect(result.code).toBe(0);
    expect(result.writes).toEqual([]);
    expect(result.stderr).toEqual([]);
    const lines = linesOf(result);
    for (const line of [
      DETECTOR_HEADING,
      "| Clip | Point | Score |",
      "| talk | pause 1 to 2 | 0.100 |",
      "| talk | end of turn 1 | 0.900 |",
      "| smart_turn (scores file) | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0 | 256 | 256 | 1 | -320 | 0 |",
      "| smart_turn (scores file) | 256 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 0 | 256 | 256 | 1 | -320 | 0 |",
      "| text rule | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0 | 576 | 576 | 1 | 0 | 0 |",
    ]) {
      expect(lines).toContain(line);
    }
    expect(countOf(lines, "| smart_turn (scores file) | ")).toBe(12);
    expect(countOf(lines, "| text rule | ")).toBe(12);
    expect(countOf(lines, "| none (fixed wait) | ")).toBe(1);

    const at = lines.indexOf(DETECTOR_LINE);
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 3)).toEqual([RULE_LINE, "- This sweep selects no production value."]);

    const textRule = lines.indexOf("### Text rule at each labeled pause and each turn end");
    const detector = lines.indexOf(DETECTOR_HEADING);
    const sweep = lines.indexOf("### Policy sweep");
    expect(textRule).toBeGreaterThan(at);
    expect(detector).toBeGreaterThan(textRule);
    expect(sweep).toBeGreaterThan(detector);
    expect(lines.slice(detector, sweep)).toEqual([
      DETECTOR_HEADING,
      "",
      "| Clip | Point | Score |",
      "|---|---|---:|",
      "| talk | pause 1 to 2 | 0.100 |",
      "| talk | end of turn 1 | 0.900 |",
      "",
    ]);
    const lastTextRuleRow = lines.length - 1 - [...lines].reverse().findIndex((line) => line.startsWith("| text rule | "));
    expect(lines.findIndex((line) => line.startsWith("| smart_turn (scores file) | "))).toBe(lastTextRuleRow + 1);
  });

  it("accepts the form --detector-scores=<file> and an absolute path", async () => {
    await put(SCORES_FILE, scoresJson(MATCHING));

    const twoArguments = await run(["--detector-scores", SCORES_FILE]);
    const oneArgument = await run([`--detector-scores=${SCORES_FILE}`]);
    const absolute = await run(["--detector-scores", path.join(root, "scores", "hand.json")]);

    expect(twoArguments.code).toBe(0);
    expect(oneArgument).toEqual(twoArguments);
    expect(absolute).toEqual(twoArguments);

    // An absolute path outside the repo root is shown as it is.
    const outside = await mkdtemp(path.join(tmpdir(), "amadeus-evals-turn-taking-scores-"));
    try {
      const file = path.join(outside, "hand.json");
      await writeFile(file, scoresJson(MATCHING));
      const result = await run([`--detector-scores=${file}`]);

      expect(result.code).toBe(0);
      expect(result.stdout.join("\n")).toContain(`the scores come from the file \`${file}\``);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("returns 3 and lists each problem for a scores file that does not match the set", async () => {
    expect(TURN_TAKING_EXIT_INVALID_SCORES).toBe(3);
    await put(
      SCORES_FILE,
      scoresJson([
        ["talk", 1, "pause", 2017, 0.1],
        ["talk", 1, "turn_end", 3808, 0.9],
      ]),
    );

    const moved = await run(["--detector-scores", SCORES_FILE]);

    expect(moved.code).toBe(3);
    expect(moved.stdout).toEqual([]);
    expect(moved.writes).toEqual([]);
    expect(moved.stderr[0]).toBe(
      [
        "Detector scores problems (2):",
        "- scores/hand.json: points[0]: talk turn 1 pause at 2017 ms is not a point of the set",
        "- scores/hand.json: no score for talk turn 1 pause at 2016 ms",
      ].join("\n"),
    );

    await put(SCORES_FILE, scoresJson([...MATCHING, ["talk", 1, "pause", 2016, 0.4]]));
    const twice = await run(["--detector-scores", SCORES_FILE]);
    expect(twice).toMatchObject({ code: 3, stdout: [], writes: [] });
    expect(twice.stderr[0]).toBe(
      "Detector scores problems (1):\n- scores/hand.json: points[2]: talk turn 1 pause at 2016 ms is in the file two times",
    );

    await put(SCORES_FILE, scoresJson(MATCHING, "text_rule"));
    const reserved = await run(["--detector-scores", SCORES_FILE]);
    expect(reserved).toMatchObject({ code: 3, stdout: [], writes: [] });
    expect(reserved.stderr[0]).toMatch(/^Detector scores problems \(1\):\n- scores\/hand\.json: detector: /);
  });

  it("returns 3 for a scores file that is absent or is not valid JSON", async () => {
    const absent = await run(["--detector-scores", "scores/absent.json"]);

    expect(absent).toMatchObject({ code: 3, stdout: [], writes: [] });
    expect(absent.stderr[0]).toMatch(/^Detector scores problems \(1\):\n- scores\/absent\.json: cannot read the file \(/);

    await put(SCORES_FILE, "{");
    const broken = await run(["--detector-scores", SCORES_FILE]);

    expect(broken).toMatchObject({ code: 3, stdout: [], writes: [] });
    expect(broken.stderr[0]).toMatch(/^Detector scores problems \(1\):\n- scores\/hand\.json: not valid JSON/);

    // The set is examined before the scores file.
    await put("clips.json", JSON.stringify({ version: 1, clips: [{ wav: "audio/talk.wav", background: "street" }] }));
    const badSet = await run(["--detector-scores", "scores/absent.json"]);
    expect(badSet.code).toBe(1);
    expect(badSet.stderr[0]).toMatch(/^Turn-taking set problems \(1\):/);
  });

  it("returns 2 for --detector-scores with no file, two times, or with --write", async () => {
    const needsFile = 'Option "--detector-scores" needs a file path.';
    const twoTimes = 'Option "--detector-scores" is given two times.';
    const withWrite = 'Do not use "--write" with "--detector-scores".';
    await put(SCORES_FILE, scoresJson(MATCHING));

    expect(await run(["--detector-scores"])).toEqual(usageError(needsFile));
    expect(await run(["--detector-scores="])).toEqual(usageError(needsFile));
    expect(await run(["--detector-scores", "--write"])).toEqual(usageError(needsFile));
    expect(await run(["--detector-scores", "a.json", "--detector-scores=b.json"])).toEqual(usageError(twoTimes));
    expect(await run(["--write", "--detector-scores", SCORES_FILE])).toEqual(usageError(withWrite));
    expect(await run(["--detector-scores", SCORES_FILE, "--write"])).toEqual(usageError(withWrite));
    expect(await run(["--help", "--detector-scores"])).toEqual({ code: 0, stdout: [TURN_TAKING_USAGE], stderr: [], writes: [] });

    const optionLines = TURN_TAKING_USAGE.split("\n").filter((line) => line.includes("--detector-scores <file>"));
    expect(optionLines).toHaveLength(1);
    expect(optionLines[0]).toContain("Not with --write.");
  });

  it("prints the same report as before with no scores file", async () => {
    const plain = await run([]);

    expect(plain.code).toBe(0);
    const lines = linesOf(plain);
    expect(lines.filter((line) => line.includes("scores file"))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("### Detector") || line.startsWith("- Detector "))).toEqual([]);
    expect(countOf(lines, "| text rule | ")).toBe(12);
    expect(countOf(lines, "| none (fixed wait) | ")).toBe(1);

    // The option only adds lines: without them, the report is the report with no scores file.
    await put(SCORES_FILE, scoresJson(MATCHING));
    const withScores = linesOf(await run(["--detector-scores", SCORES_FILE]));
    const detector = withScores.indexOf(DETECTOR_HEADING);
    const sweep = withScores.indexOf("### Policy sweep");
    expect(detector).toBeGreaterThan(0);
    const kept = withScores.filter(
      (line, i) =>
        !(i >= detector && i < sweep) &&
        line !== DETECTOR_LINE &&
        line !== RULE_LINE &&
        !line.startsWith("| smart_turn (scores file) | "),
    );
    expect(kept).toEqual(lines);
  });
});
