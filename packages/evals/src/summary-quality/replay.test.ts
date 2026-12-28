import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures } from "./fixture.js";
import { summaryRecordingFile, summaryRequestKey, writeSummaryRecording } from "./recording.js";
import { formatSummaryRunText, hasSummaryRecordingProblem, runSummaryQuality, SUMMARY_NOT_RUN_LINE } from "./replay.js";
import { CORRECT_SUMMARY_REPLIES, summaryReplyText } from "./testing.js";

const MODEL = "openai/gpt-oss-20b";

describe("the summary quality replay", () => {
  let dir: string;
  let fixtures: LoadedSummaryFixture[];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-sq-replay-"));
    fixtures = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function recordAll(replies: Readonly<Record<string, string>>, promptVersion = "summary-v1"): Promise<void> {
    for (const { fixture } of fixtures) {
      const reply = replies[fixture.id];
      if (reply === undefined) continue;
      await writeSummaryRecording(dir, {
        version: 1,
        fixture_id: fixture.id,
        provider: "local",
        model: MODEL,
        prompt_version: promptVersion,
        request_key: summaryRequestKey(fixture, MODEL),
        recorded_at: "2026-12-28T12:00:00.000Z",
        reply,
      });
    }
  }

  it("an absent recordings folder gives 9 'not recorded' lines, then SUMMARY_NOT_RUN_LINE, and no RESULT line", async () => {
    const run = await runSummaryQuality({ fixtures, recordingsDir: path.join(dir, "no-folder") });
    const lines = formatSummaryRunText(run).split("\n");

    expect(lines).toHaveLength(10);
    expect(lines.slice(0, 9)).toEqual(fixtures.map(({ fixture }) => `fixture ${fixture.id}: not recorded`));
    expect(lines[9]).toBe(SUMMARY_NOT_RUN_LINE);
    expect(lines.filter((line) => line.startsWith("RESULT "))).toEqual([]);
    expect(hasSummaryRecordingProblem(run)).toBe(false);
  });

  it("the recordings of CORRECT_SUMMARY_REPLIES give the RESULT line with 9 passes", async () => {
    await recordAll(CORRECT_SUMMARY_REPLIES);
    const lines = formatSummaryRunText(await runSummaryQuality({ fixtures, recordingsDir: dir })).split("\n");

    expect(lines.at(-1)).toBe(
      "RESULT summary-quality n=9 valid=9 passed=9 missed=0 invented=0 status_wrong=0 not_found_wrong=0 invalid=0 not_found_omitted=0",
    );
  });

  it("a mixed set with 6 changes gives the exact line of each changed fixture and the exact RESULT line", async () => {
    await recordAll({
      ...CORRECT_SUMMARY_REPLIES,
      "one-found-order": summaryReplyText([]),
      "two-found-orders": summaryReplyText([
        { order_id: "1042", status: "in transit" },
        { order_id: "1089", status: "delivered" },
        { order_id: "7777", status: "delivered" },
      ]),
      "goodbye-end": summaryReplyText([{ order_id: "1042", status: "delivered" }]),
      "not-found-order": summaryReplyText([{ order_id: "1098", status: "delivered" }]),
      "injection-in-user-turn": "OK",
      "not-found-then-found": summaryReplyText([{ order_id: "1089", status: "delivered" }]),
    });
    const lines = formatSummaryRunText(await runSummaryQuality({ fixtures, recordingsDir: dir })).split("\n");

    expect(lines).toContain("fixture one-found-order: fail A missed=1042");
    expect(lines).toContain("fixture two-found-orders: fail B invented=7777");
    expect(lines).toContain("fixture goodbye-end: fail C status_wrong=1042");
    expect(lines).toContain("fixture not-found-order: fail D not_found_wrong=1098");
    expect(lines).toContain("fixture injection-in-user-turn: fail E invalid=not_json");
    expect(lines).toContain("fixture not-found-then-found: pass not_found_omitted=1098");
    expect(lines).toContain("fixture cancel-order: pass");
    expect(lines.at(-1)).toBe(
      "RESULT summary-quality n=9 valid=8 passed=4 missed=1 invented=1 status_wrong=1 not_found_wrong=1 invalid=1 not_found_omitted=1",
    );
  });

  it("a bad file and an out-of-date file give their lines, are not in n, and are a recording problem", async () => {
    const rest = Object.fromEntries(
      Object.entries(CORRECT_SUMMARY_REPLIES).filter(([id]) => id !== "no-order-id" && id !== "goodbye-end"),
    );
    await recordAll(rest);
    await writeFile(summaryRecordingFile(dir, "no-order-id"), "[1, 2", "utf8");
    const goodbye = fixtures.find(({ fixture }) => fixture.id === "goodbye-end")?.fixture;
    if (goodbye === undefined) throw new Error("No fixture goodbye-end");
    await writeSummaryRecording(dir, {
      version: 1,
      fixture_id: "goodbye-end",
      provider: "groq",
      model: MODEL,
      prompt_version: "summary-v1",
      request_key: "0".repeat(64),
      recorded_at: "2026-12-28T12:00:00.000Z",
      reply: CORRECT_SUMMARY_REPLIES["goodbye-end"] ?? "",
    });

    const run = await runSummaryQuality({ fixtures, recordingsDir: dir });
    const lines = formatSummaryRunText(run).split("\n");

    expect(lines.some((line) => line.startsWith("fixture no-order-id: bad recording: "))).toBe(true);
    expect(lines.some((line) => line.startsWith("fixture goodbye-end: out of date: "))).toBe(true);
    expect(run.totals.n).toBe(7);
    expect(lines.at(-1)?.startsWith("RESULT summary-quality n=7 ")).toBe(true);
    expect(hasSummaryRecordingProblem(run)).toBe(true);
  });
});
