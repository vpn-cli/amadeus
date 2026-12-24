import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePcm16Wav } from "@amadeus/audio";
import type { VadAdapter, VadSession } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurnTakingCommand, TURN_TAKING_USAGE, type TurnTakingDeps } from "./command.js";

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
});
