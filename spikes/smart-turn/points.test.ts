// Locked test of subtask S3 (run 20261224-1855-smturn). The verifier wrote it before the code existed.
// The rules are the rules of packages/evals (parseAudacityLabels and buildClipTruth). No model file.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseLabels, pointsOfSet } from "./points.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("parseLabels", () => {
  it("parses the labels as the eval does", () => {
    const text = [
      "# A comment line.",
      "",
      "1.619057\t3.950159\tWhat's the status of order 1042?",
      "   ",
      "5.433588\t6.628808\tWhat time is it right now?\r",
      "# 6.59-7.01 s: a second comment line.",
      "10.375526\t11.146909\tThanks, that's all.",
      "",
    ].join("\n");

    expect(parseLabels(text)).toEqual([
      { index: 1, startMs: 1619, endMs: 3950, text: "What's the status of order 1042?" },
      { index: 2, startMs: 5434, endMs: 6629, text: "What time is it right now?" },
      { index: 3, startMs: 10376, endMs: 11147, text: "Thanks, that's all." },
    ]);
    expect(parseLabels("# only a comment\n\n")).toEqual([]);
  });
});

describe("pointsOfSet", () => {
  it("gives the pauses and the turn end of each turn", () => {
    const manifest = JSON.stringify({
      version: 1,
      clips: [
        { wav: "audio/talk.wav", background: "room", turns: [[1, 2, 3], [4]] },
        { wav: "audio/acks.wav", background: "room", acks: [2] },
        { wav: "audio/empty.wav", background: "noise" },
      ],
    });
    const labels: Record<string, string> = {
      "audio/talk.wav": "1.0\t2.0\tI want to\n2.5\t3.0\tcheck\n3.75\t4.5\tmy order\n6.0\t7.25\tThanks.\n",
      "audio/acks.wav": "0.5\t1.5\tHello there.\n2.0\t2.25\tmhm\n3.0\t4.0\tGoodbye.\n",
      "audio/empty.wav": "# no speech\n",
    };
    const asked: string[] = [];
    const points = pointsOfSet(manifest, (wav) => {
      asked.push(wav);
      const text = labels[wav];
      if (text === undefined) throw new Error(`no labels for ${wav}`);
      return text;
    });

    expect([...new Set(asked)]).toEqual(["audio/talk.wav", "audio/acks.wav", "audio/empty.wav"]);
    expect(points).toMatchObject([
      { clipId: "talk", wav: "audio/talk.wav", turn: 1, kind: "pause", beforeLabel: 1, afterLabel: 2, atMs: 2000, turnStartMs: 1000, limitMs: 2500 },
      { clipId: "talk", wav: "audio/talk.wav", turn: 1, kind: "pause", beforeLabel: 2, afterLabel: 3, atMs: 3000, turnStartMs: 1000, limitMs: 3750 },
      { clipId: "talk", wav: "audio/talk.wav", turn: 1, kind: "turn_end", beforeLabel: null, afterLabel: null, atMs: 4500, turnStartMs: 1000, limitMs: null },
      { clipId: "talk", wav: "audio/talk.wav", turn: 2, kind: "turn_end", beforeLabel: null, afterLabel: null, atMs: 7250, turnStartMs: 6000, limitMs: null },
      { clipId: "acks", wav: "audio/acks.wav", turn: 1, kind: "turn_end", beforeLabel: null, afterLabel: null, atMs: 1500, turnStartMs: 500, limitMs: null },
      { clipId: "acks", wav: "audio/acks.wav", turn: 2, kind: "turn_end", beforeLabel: null, afterLabel: null, atMs: 4000, turnStartMs: 3000, limitMs: null },
    ]);
  });

  it("gives the 7 points of speech-normal and mid-pause from the repo files", () => {
    const manifest = readFileSync(path.join(REPO_ROOT, "packages/evals/turn-taking/clips.json"), "utf8");
    const points = pointsOfSet(manifest, (wav) => readFileSync(path.join(REPO_ROOT, wav.replace(/\.wav$/, ".labels.txt")), "utf8"));
    const selected = points.filter((point) => point.clipId === "speech-normal" || point.clipId === "mid-pause");

    expect(
      selected.map((point) => [
        point.clipId,
        point.turn,
        point.kind,
        point.beforeLabel,
        point.afterLabel,
        point.atMs,
        point.turnStartMs,
        point.limitMs,
      ]),
    ).toEqual([
      ["speech-normal", 1, "turn_end", null, null, 3950, 1619, null],
      ["speech-normal", 2, "turn_end", null, null, 6629, 5434, null],
      ["speech-normal", 3, "turn_end", null, null, 9180, 7849, null],
      ["speech-normal", 4, "turn_end", null, null, 11147, 10376, null],
      ["mid-pause", 1, "turn_end", null, null, 2713, 1122, null],
      ["mid-pause", 2, "pause", 2, 3, 8586, 6941, 9958],
      ["mid-pause", 2, "turn_end", null, null, 10972, 6941, null],
    ]);
    expect(selected.every((point) => point.wav === `fixtures/audio/${point.clipId}.wav`)).toBe(true);
  });
});
