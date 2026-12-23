import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildClipTruth,
  DEFAULT_TURN_TAKING_MANIFEST,
  loadTurnTakingSet,
  REPO_ROOT,
  TurnTakingManifestSchema,
  TurnTakingSetError,
  type TurnTakingClipEntry,
} from "./manifest.js";

function label(index: number, startMs: number, endMs: number, text = `label_${index}`): VadLabel {
  return { index, startMs, endMs, text };
}

const THREE_LABELS: readonly VadLabel[] = [label(1, 1000, 2000), label(2, 3000, 4000), label(3, 5000, 6000)];

function problemsOf(
  entry: Pick<TurnTakingClipEntry, "turns" | "acks">,
  labels: readonly VadLabel[],
  events: readonly VadLabel[] = [],
): readonly string[] {
  try {
    buildClipTruth(entry, labels, events);
  } catch (err) {
    if (err instanceof TurnTakingSetError) {
      return err.problems;
    }
    throw err;
  }
  return [];
}

describe("the committed manifest", () => {
  it("parses, and gives the 5 fixture clips with their turns", async () => {
    const set = await loadTurnTakingSet();

    expect(set.map((clip) => [clip.id, clip.background])).toEqual([
      ["speech-normal", "room"],
      ["mid-pause", "room"],
      ["cough", "cough"],
      ["noise-only", "noise"],
      ["echo-speakers", "echo"],
    ]);
    expect(path.relative(REPO_ROOT, DEFAULT_TURN_TAKING_MANIFEST).split(path.sep).join("/")).toBe(
      "packages/evals/turn-taking/clips.json",
    );
    expect(set[0]?.wavPath).toBe(path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav"));
  });

  it("gives one turn for each label when turns is absent (speech-normal)", async () => {
    const speechNormal = (await loadTurnTakingSet()).find((clip) => clip.id === "speech-normal");

    expect(speechNormal?.truth.turns.map((turn) => turn.labels)).toEqual([[1], [2], [3], [4]]);
    expect(speechNormal?.truth.pauses).toEqual([]);
    expect(speechNormal?.truth.acks).toEqual([]);
    expect(speechNormal?.truth.events).toEqual([]);
  });

  it("gives 2 turns and 1 labeled pause of 1372 ms for mid-pause [[1], [2, 3]]", async () => {
    const midPause = (await loadTurnTakingSet()).find((clip) => clip.id === "mid-pause");

    expect(midPause?.truth.turns).toEqual([
      { index: 1, labels: [1], startMs: 1122, endMs: 2713 },
      { index: 2, labels: [2, 3], startMs: 6941, endMs: 10972 },
    ]);
    expect(midPause?.truth.pauses).toEqual([
      { turn: 2, beforeLabel: 2, afterLabel: 3, startMs: 8586, endMs: 9958, lengthMs: 1372 },
    ]);
  });

  it("gives no label, no turn and no pause for the empty labels file of cough", async () => {
    const cough = (await loadTurnTakingSet()).find((clip) => clip.id === "cough");

    expect(cough?.truth).toEqual({ labels: [], turns: [], pauses: [], acks: [], events: [] });
  });
});

describe("buildClipTruth", () => {
  it("makes one turn for each label that is not an ack when turns is absent", () => {
    const truth = buildClipTruth({ acks: [2] }, THREE_LABELS, []);

    expect(truth.turns.map((turn) => turn.labels)).toEqual([[1], [3]]);
    expect(truth.acks).toEqual([{ label: 2, text: "label_2", startMs: 3000, endMs: 4000 }]);
    expect(truth.pauses).toEqual([]);
  });

  it("gives one pause for each gap inside a turn, and keeps the event kinds", () => {
    const truth = buildClipTruth({ turns: [[1, 2, 3]] }, THREE_LABELS, [label(1, 500, 600, "cough"), label(2, 7000, 7400, "echo")]);

    expect(truth.turns).toEqual([{ index: 1, labels: [1, 2, 3], startMs: 1000, endMs: 6000 }]);
    expect(truth.pauses.map((pause) => [pause.beforeLabel, pause.afterLabel, pause.lengthMs])).toEqual([
      [1, 2, 1000],
      [2, 3, 1000],
    ]);
    expect(truth.events).toEqual([
      { index: 1, kind: "cough", startMs: 500, endMs: 600 },
      { index: 2, kind: "echo", startMs: 7000, endMs: 7400 },
    ]);
  });

  it.each<[string, Pick<TurnTakingClipEntry, "turns" | "acks">, readonly VadLabel[], readonly VadLabel[], string]>([
    [
      "a turn index out of range",
      { turns: [[1], [2, 3]] },
      THREE_LABELS.slice(0, 2),
      [],
      "turns[1][1]: label 3 is out of range (the clip has 2 labels)",
    ],
    ["an ack index out of range", { acks: [4] }, THREE_LABELS, [], "acks[0]: label 4 is out of range (the clip has 3 labels)"],
    [
      "a turn that is not ascending and consecutive",
      { turns: [[1, 3], [2]] },
      THREE_LABELS,
      [],
      "turns[0]: the labels of a turn must be consecutive and ascending, got [1, 3]",
    ],
    ["turns out of sequence", { turns: [[2, 3], [1]] }, THREE_LABELS, [], "turns[1]: the turns must be in the sequence of the labels"],
    ["a label in two turns", { turns: [[1, 2], [2, 3]] }, THREE_LABELS, [], "turns[1]: label 2 is also in turns[0]"],
    ["a label in a turn and in acks", { turns: [[1], [2], [3]], acks: [2] }, THREE_LABELS, [], "turns[1]: label 2 is also in acks"],
    ["an ack listed two times", { acks: [2, 2] }, THREE_LABELS, [], "acks[1]: label 2 is in acks two times"],
    ["a label in no turn that is not an ack", { turns: [[1], [2]] }, THREE_LABELS, [], "label 3 is in no turn and is not an ack"],
    [
      "labels that overlap",
      {},
      [label(1, 1000, 2000), label(2, 1900, 3000)],
      [],
      "labels: label 2 starts at 1900 ms, before the end of label 1 at 2000 ms",
    ],
    [
      "labels that are not sorted",
      {},
      [label(1, 5000, 6000), label(2, 1000, 2000)],
      [],
      "labels: label 2 starts at 1000 ms, before the end of label 1 at 6000 ms",
    ],
    [
      "an unknown event kind",
      {},
      THREE_LABELS,
      [label(1, 100, 200, "sneeze")],
      'events: event 1 has the unknown kind "sneeze" (use one of: cough, throat, breath, laugh, echo, noise)',
    ],
  ])("gives one problem line for %s", (_name, entry, labels, events, expected) => {
    expect(problemsOf(entry, labels, events)).toEqual([expected]);
  });

  it("collects all problems before it throws", () => {
    const problems = problemsOf({ turns: [[1], [3, 2]], acks: [9] }, THREE_LABELS, [label(1, 0, 10, "label_1")]);

    expect(problems).toEqual([
      "acks[0]: label 9 is out of range (the clip has 3 labels)",
      "turns[1]: the labels of a turn must be consecutive and ascending, got [3, 2]",
      'events: event 1 has the unknown kind "label_1" (use one of: cough, throat, breath, laugh, echo, noise)',
    ]);
  });

  it("accepts labels that touch (a pause of 0 ms)", () => {
    const truth = buildClipTruth({ turns: [[1, 2]] }, [label(1, 0, 1000), label(2, 1000, 2000)], []);

    expect(truth.pauses.map((pause) => pause.lengthMs)).toEqual([0]);
  });
});

describe("TurnTakingManifestSchema", () => {
  it.each(["/abs/a.wav", "C:/a.wav", "fixtures\\audio\\a.wav", "fixtures/../a.wav", "fixtures/a.mp3", "fixtures//a.wav"])(
    "rejects the wav path %s",
    (wav) => {
      expect(TurnTakingManifestSchema.safeParse({ version: 1, clips: [{ wav, background: "room" }] }).success).toBe(false);
    },
  );

  it("rejects an unknown key, an unknown background and a label index of 0", () => {
    const result = TurnTakingManifestSchema.safeParse({
      version: 1,
      clips: [{ wav: "a.wav", background: "street", turns: [[0]], extra: true }],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining(["clips.0.background", "clips.0.turns.0.0", "clips.0"]),
    );
  });
});

describe("loadTurnTakingSet with a temporary repo", () => {
  let root: string;

  async function put(file: string, text: string): Promise<void> {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }

  async function problemsOfSet(): Promise<readonly string[]> {
    try {
      await loadTurnTakingSet(path.join(root, "clips.json"), root);
    } catch (err) {
      if (err instanceof TurnTakingSetError) {
        return err.problems;
      }
      throw err;
    }
    return [];
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "amadeus-evals-turn-taking-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads the optional events file", async () => {
    await put("clips.json", JSON.stringify({ version: 1, clips: [{ wav: "audio/a.wav", background: "cough" }] }));
    await put("audio/a.wav", "");
    await put("audio/a.labels.txt", "1.0\t2.0\thello\n");
    await put("audio/a.events.txt", "3.0\t3.4\tcough\n4.0\t4.2\tthroat\n");

    const set = await loadTurnTakingSet(path.join(root, "clips.json"), root);

    expect(set).toHaveLength(1);
    expect(set[0]?.truth.events.map((event) => [event.kind, event.startMs, event.endMs])).toEqual([
      ["cough", 3000, 3400],
      ["throat", 4000, 4200],
    ]);
  });

  it("gives each problem of each clip, with the clip id", async () => {
    await put(
      "clips.json",
      JSON.stringify({
        version: 1,
        clips: [
          { wav: "audio/a.wav", background: "room" },
          { wav: "audio/b.wav", background: "room" },
          { wav: "other/a.wav", background: "room" },
          { wav: "audio/c.wav", background: "room" },
        ],
      }),
    );
    await put("audio/a.wav", "");
    await put("audio/a.labels.txt", "1.0\t2.0\n");
    await put("audio/a.events.txt", "3.0\t3.4\n");
    await put("audio/b.labels.txt", "1.0\t2.0\n");
    await put("audio/c.wav", "");

    const problems = await problemsOfSet();

    expect(problems).toHaveLength(4);
    expect(problems[0]).toBe(
      'a: events: event 1 has the unknown kind "label_1" (use one of: cough, throat, breath, laugh, echo, noise)',
    );
    expect(problems[1]).toMatch(/^b: cannot read audio\/b\.wav \(/);
    expect(problems[2]).toBe("a: duplicate clip id (two wav paths have the file name a.wav)");
    expect(problems[3]).toMatch(/^c: cannot read audio\/c\.labels\.txt \(/);
  });

  it("gives a problem for text that is not JSON, and for a schema issue", async () => {
    await put("clips.json", "{ not json");
    expect(await problemsOfSet()).toEqual([expect.stringMatching(/^clips\.json: cannot read the manifest \(/)]);

    await put("clips.json", JSON.stringify({ version: 2, clips: [] }));
    expect(await problemsOfSet()).toEqual([
      "clips.json: version: Invalid input: expected 1",
      "clips.json: clips: Too small: expected array to have >=1 items",
    ]);
  });

  it("gives a problem for a label line that is not valid", async () => {
    await put("clips.json", JSON.stringify({ version: 1, clips: [{ wav: "a.wav", background: "room" }] }));
    await put("a.wav", "");
    await put("a.labels.txt", "2.0\t1.0\n");

    expect(await problemsOfSet()).toEqual(['a: a.labels.txt: Invalid Audacity timestamps on line 1: "2.0\t1.0"']);
  });
});
