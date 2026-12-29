import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { judgeOutput, scriptedJudge } from "../judge/testing.js";
import { runFinetuneCli } from "./cli.js";
import type { FinetuneIo } from "./io.js";
import { type DialogRecord, dialogId } from "./record.js";
import { statusMessages, testPersona, testRecord } from "./testing.js";

let dir = "";
let out: string[] = [];
let err: string[] = [];
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "finetune-build-"));
  out = [];
  err = [];
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ARGS = ["build", "--in=records", "--out=dataset", "--personas=personas"];
const run = (args: readonly string[], extra: Partial<FinetuneIo> = {}): Promise<number> =>
  runFinetuneCli(args, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: dir, env: {}, ...extra });

async function write(personaId: string, change: Partial<DialogRecord> = {}): Promise<void> {
  const record = testRecord({ personaId, id: dialogId(personaId, change.sample ?? 1), ...change });
  await mkdir(path.join(dir, "records"), { recursive: true });
  await mkdir(path.join(dir, "personas/order-status"), { recursive: true });
  await writeFile(path.join(dir, "records", `${record.id}.json`), JSON.stringify(record));
  await writeFile(
    path.join(dir, "personas/order-status", `${personaId}.json`),
    JSON.stringify(testPersona({ id: personaId, title: `Title ${personaId}`, goal: `Goal ${personaId}` })),
  );
}

async function goodRecords(): Promise<void> {
  for (const [index, id] of ["train-a", "train-b", "train-c"].entries()) {
    await write(id, { messages: statusMessages(`Hello, person ${index} asks where order 7301 is.`) });
  }
}

describe("finetune build", () => {
  it("writes the 2 parts and the card, and the validator accepts them", async () => {
    await goodRecords();
    await write("train-d", { source: "fixture" });
    expect(await run(ARGS)).toBe(0);
    expect(err).toEqual([]);
    expect((await readdir(path.join(dir, "dataset"))).sort()).toEqual(["dataset-card.md", "train.jsonl", "validation.jsonl"]);
    expect(out).toContain(
      "dropped train-d-s1.json: The source is fixture: the terms of coding assistants limit the use of their output to train models.",
    );
    expect(out).toContain("Dialogs: 3 kept, 1 dropped");
    expect(out.at(-1)).toContain("Wrote 2 train rows and 1 validation rows");
    expect(await run(["validate", "dataset/train.jsonl"])).toBe(0);
    expect(out.at(-1)).toBe("dataset/train.jsonl: 2 rows, no fault");

    const card = await readFile(path.join(dir, "dataset/dataset-card.md"), "utf8");
    expect(card).toContain("- Dialogs: 3 kept, 1 dropped.");
    expect(card).toContain("| order-status | 2 | 1 |");
    expect(card).toContain("| The source is fixture | 1 |");
    expect(card).toContain("| A user text of an eval scenario | 0 |");
    expect(card).toContain("| Teacher | groq | openai/gpt-oss-120b | Apache-2.0 | 3 | 2026-12-29 | 2026-12-29 |");
    expect(card).toContain("| Caller | local | qwen3-4b-instruct-2507 | Apache-2.0 | 3 | 2026-12-29 | 2026-12-29 |");
    expect(card).toContain("- LLM judge: not used.");
  });

  it("drops a dialog with a user text of a real eval scenario, and counts it in the card", async () => {
    await goodRecords();
    await write("train-e", { messages: statusMessages("Hi. Can you check the status of order 1042?") });
    expect(await run(ARGS)).toBe(0);
    const card = await readFile(path.join(dir, "dataset/dataset-card.md"), "utf8");
    expect(card).toContain("| A user text of an eval scenario | 1 |");
  });

  it("writes no file if there is no validation part", async () => {
    await write("train-a");
    expect(await run(ARGS)).toBe(1);
    expect(err).toEqual(["The dataset needs good dialogs of 2 or more personas. No file was written."]);
    expect(await readdir(dir)).not.toContain("dataset");
  });

  it("names an absent record folder", async () => {
    expect(await run(ARGS)).toBe(2);
    expect(err[0]).toContain("does not exist. Run finetune generate first.");
  });

  it("uses the judge only with --judge", async () => {
    await goodRecords();
    const judge = scriptedJudge(
      ({ user }) => judgeOutput(user.includes("person 1") ? "not_faithful" : "faithful"),
      "judge-model",
    );
    const io = { env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:1" }, createAdapter: () => judge };
    expect(await run([...ARGS, "--judge", "--judge-model=judge-model"], io)).toBe(0);
    expect(judge.recordedCalls).toHaveLength(3);
    expect(out).toContain("dropped train-b-s1.json: The reply gives a fact that is not in the tool results.");
    expect(await readFile(path.join(dir, "dataset/dataset-card.md"), "utf8")).toContain("- LLM judge: local judge-model.");
  });

  it("refuses a judge with no model, and a judge that is the teacher", async () => {
    await goodRecords();
    expect(await run([...ARGS, "--judge"])).toBe(2);
    expect(await run([...ARGS, "--judge", "--judge-model=openai/gpt-oss-120b"])).toBe(2);
    expect(err[1]).toContain("is a teacher of these records");
  });
});

describe("finetune validate", () => {
  it("gives exit code 1 and the line number for the first fault", async () => {
    await writeFile(path.join(dir, "bad.jsonl"), "{}\n");
    expect(await run(["validate", "bad.jsonl"])).toBe(1);
    expect(err[0]).toMatch(/^bad\.jsonl:1: messages/);
  });

  it("needs one file", async () => {
    expect(await run(["validate"])).toBe(2);
  });
});
