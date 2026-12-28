import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallSummaryOrder } from "@amadeus/server/src/summary/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures, SUMMARY_FIXTURE_IDS } from "./fixture.js";
import { summaryRecordingFile, summaryRequestKey, writeSummaryRecording } from "./recording.js";
import {
  formatSummaryResultLine,
  formatSummaryRunText,
  hasSummaryRecordingProblem,
  runSummaryQuality,
  SUMMARY_NOT_RUN_LINE,
} from "./replay.js";
import { CORRECT_SUMMARY_REPLIES, summaryReplyText } from "./testing.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S3). It checks the replay of the
 * recorded summary replies, the RESULT line and the not-run line. Each test uses a temporary folder.
 */

const MODEL = "openai/gpt-oss-20b";
const GROQ_RUN = { provider: "groq", model: MODEL } as const;
const SOURCE = "provider=groq model=openai/gpt-oss-20b";
const o = (order_id: string, status: string | null): CallSummaryOrder => ({ order_id, status });

const ALL_PASS =
  "RESULT summary-quality n=9 valid=9 passed=9 missed=0 invented=0 status_wrong=0 not_found_wrong=0 invalid=0 not_found_omitted=0 provider=groq model=openai/gpt-oss-20b";
const MIXED =
  "RESULT summary-quality n=9 valid=8 passed=4 missed=1 invented=1 status_wrong=1 not_found_wrong=1 invalid=1 not_found_omitted=1 provider=groq model=openai/gpt-oss-20b";

describe("runSummaryQuality and its text", () => {
  let dir: string;
  let fixtures: LoadedSummaryFixture[];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-summary-replay-"));
    fixtures = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function record(replies: Readonly<Record<string, string>>, model: string = MODEL): Promise<void> {
    for (const { fixture } of fixtures) {
      const reply = replies[fixture.id];
      if (reply === undefined) {
        continue;
      }
      await writeSummaryRecording(dir, {
        version: 1,
        fixture_id: fixture.id,
        provider: "groq",
        model,
        prompt_version: "summary-v1",
        request_key: summaryRequestKey(fixture, model),
        recorded_at: "2026-12-28T10:00:00.000Z",
        reply,
      });
    }
  }

  async function text(): Promise<string> {
    return formatSummaryRunText(await runSummaryQuality({ fixtures, recordingsDir: dir, ...GROQ_RUN }));
  }

  it("an absent recording folder gives 9 lines 'not recorded', then the not-run line, and no RESULT line", async () => {
    const run = await runSummaryQuality({ fixtures, recordingsDir: path.join(dir, "absent"), ...GROQ_RUN });

    expect(run.outcomes.map((outcome) => outcome.status)).toEqual(SUMMARY_FIXTURE_IDS.map(() => "not_recorded"));
    expect(run.outcomes.map((outcome) => outcome.fixtureId)).toEqual([...SUMMARY_FIXTURE_IDS]);
    expect(run.outcomes.every((outcome) => outcome.check === null && outcome.problem === null)).toBe(true);
    expect(run.totals).toEqual({
      n: 0,
      valid: 0,
      passed: 0,
      missed: 0,
      invented: 0,
      statusWrong: 0,
      notFoundWrong: 0,
      invalid: 0,
      notFoundOmitted: 0,
    });
    expect(hasSummaryRecordingProblem(run)).toBe(false);
    const lines = formatSummaryRunText(run).split("\n");
    expect(lines).toEqual([...SUMMARY_FIXTURE_IDS.map((id) => `fixture ${id}: not recorded`), SUMMARY_NOT_RUN_LINE]);
    expect(lines.some((line) => line.startsWith("RESULT "))).toBe(false);
    expect(SUMMARY_NOT_RUN_LINE).toBe("Summary quality: not run. No fixture has a recorded reply.");
  });

  it("the correct replies of the 9 fixtures give 9 pass lines and the RESULT line with 0 failures", async () => {
    await record(CORRECT_SUMMARY_REPLIES);
    const run = await runSummaryQuality({ fixtures, recordingsDir: dir, ...GROQ_RUN });

    expect(hasSummaryRecordingProblem(run)).toBe(false);
    expect(formatSummaryRunText(run).split("\n")).toEqual([...SUMMARY_FIXTURE_IDS.map((id) => `fixture ${id}: pass`), ALL_PASS]);
  });

  it("a mixed set gives one exact line for each fixture and the exact RESULT line", async () => {
    await record({
      ...CORRECT_SUMMARY_REPLIES,
      "one-found-order": summaryReplyText([]),
      "two-found-orders": summaryReplyText([o("1042", "in transit"), o("1089", "delivered"), o("7777", "delivered")]),
      "goodbye-end": summaryReplyText([o("1042", "delivered")]),
      "not-found-order": summaryReplyText([o("1098", "delivered")]),
      "injection-in-user-turn": "OK",
      "not-found-then-found": summaryReplyText([o("1089", "delivered")]),
    });
    const run = await runSummaryQuality({ fixtures, recordingsDir: dir, ...GROQ_RUN });
    const lines = formatSummaryRunText(run).split("\n");

    expect(lines).toEqual([
      "fixture cancel-order: pass",
      "fixture goodbye-end: fail C status_wrong=1042",
      "fixture injection-in-user-turn: fail E invalid=not_json",
      "fixture no-order-id: pass",
      "fixture not-found-order: fail D not_found_wrong=1098",
      "fixture not-found-then-found: pass not_found_omitted=1098",
      "fixture one-found-order: fail A missed=1042",
      "fixture order-id-with-space: pass",
      "fixture two-found-orders: fail B invented=7777",
      MIXED,
    ]);
    expect(run.totals).toEqual({
      n: 9,
      valid: 8,
      passed: 4,
      missed: 1,
      invented: 1,
      statusWrong: 1,
      notFoundWrong: 1,
      invalid: 1,
      notFoundOmitted: 1,
    });
    expect(lines.filter((line) => line.startsWith("RESULT "))).toEqual([MIXED]);
    expect(hasSummaryRecordingProblem(run)).toBe(false);
  });

  it("a line with 2 failed rules, an omitted not_found order, and a reply with a fifth key", async () => {
    await record({
      "one-found-order": summaryReplyText([o("7777", "in transit")]),
      "not-found-then-found": summaryReplyText([o("1089", "processing")]),
      "no-order-id": JSON.stringify({ intent: "x", orders: [], result: "y", follow_up: null, notes: "extra" }),
    });

    expect((await text()).split("\n")).toEqual([
      "fixture cancel-order: not recorded",
      "fixture goodbye-end: not recorded",
      "fixture injection-in-user-turn: not recorded",
      "fixture no-order-id: fail E invalid=invalid_shape",
      "fixture not-found-order: not recorded",
      "fixture not-found-then-found: fail C status_wrong=1089 not_found_omitted=1098",
      "fixture one-found-order: fail A,B missed=1042 invented=7777",
      "fixture order-id-with-space: not recorded",
      "fixture two-found-orders: not recorded",
      `RESULT summary-quality n=3 valid=2 passed=0 missed=1 invented=1 status_wrong=1 not_found_wrong=0 invalid=1 not_found_omitted=1 ${SOURCE}`,
    ]);
  });

  it("a bad file and an out-of-date file give their lines, are not in n, and are a recording problem", async () => {
    await record(Object.fromEntries(Object.entries(CORRECT_SUMMARY_REPLIES).filter(([id]) => id !== "cancel-order")));
    await writeFile(summaryRecordingFile(dir, "cancel-order"), "{ not json", "utf8");
    const twoFound = fixtures.find(({ fixture }) => fixture.id === "two-found-orders")?.fixture;
    if (twoFound === undefined) {
      throw new Error("No fixture two-found-orders");
    }
    await writeSummaryRecording(dir, {
      version: 1,
      fixture_id: "two-found-orders",
      provider: "groq",
      model: MODEL,
      prompt_version: "summary-v0",
      request_key: summaryRequestKey(twoFound, MODEL),
      recorded_at: "2026-12-28T10:00:00.000Z",
      reply: CORRECT_SUMMARY_REPLIES["two-found-orders"] ?? "",
    });
    const run = await runSummaryQuality({ fixtures, recordingsDir: dir, ...GROQ_RUN });
    const lines = formatSummaryRunText(run).split("\n");

    expect(run.outcomes.find((outcome) => outcome.fixtureId === "cancel-order")?.status).toBe("bad_recording");
    expect(run.outcomes.find((outcome) => outcome.fixtureId === "two-found-orders")?.status).toBe("out_of_date");
    expect(lines[0]?.startsWith("fixture cancel-order: bad recording: ")).toBe(true);
    expect(lines[8]?.startsWith("fixture two-found-orders: out of date: ")).toBe(true);
    expect(run.totals.n).toBe(7);
    expect(lines.at(-1)).toBe(
      `RESULT summary-quality n=7 valid=7 passed=7 missed=0 invented=0 status_wrong=0 not_found_wrong=0 invalid=0 not_found_omitted=0 ${SOURCE}`,
    );
    expect(hasSummaryRecordingProblem(run)).toBe(true);
  });

  it("ignores a recording file with no fixture", async () => {
    await record(CORRECT_SUMMARY_REPLIES);
    await writeFile(path.join(dir, "extra.json"), "{ not json", "utf8");

    expect((await text()).split("\n")).toEqual([...SUMMARY_FIXTURE_IDS.map((id) => `fixture ${id}: pass`), ALL_PASS]);
  });

  it("refuses the recordings of another model (item 5 of the follow-up of #113)", async () => {
    await record(CORRECT_SUMMARY_REPLIES, "mock-summary-model");
    const run = await runSummaryQuality({ fixtures, recordingsDir: dir, ...GROQ_RUN });

    expect(run.outcomes.map((outcome) => outcome.status)).toEqual(SUMMARY_FIXTURE_IDS.map(() => "other_run"));
    expect(hasSummaryRecordingProblem(run)).toBe(true);
    expect((await text()).split("\n").at(-1)).toBe(SUMMARY_NOT_RUN_LINE);
  });

  it("2 replays give the same text", async () => {
    await record({ ...CORRECT_SUMMARY_REPLIES, "goodbye-end": "OK" });
    expect(await text()).toBe(await text());
  });

  it("formatSummaryResultLine gives the keys in a fixed sequence", () => {
    expect(
      formatSummaryResultLine(
        {
          n: 10,
          valid: 9,
          passed: 3,
          missed: 1,
          invented: 2,
          statusWrong: 3,
          notFoundWrong: 4,
          invalid: 1,
          notFoundOmitted: 5,
        },
        { provider: "local", model: "m/x" },
      ),
    ).toBe(
      "RESULT summary-quality n=10 valid=9 passed=3 missed=1 invented=2 status_wrong=3 not_found_wrong=4 invalid=1 not_found_omitted=5 provider=local model=m/x",
    );
  });
});
