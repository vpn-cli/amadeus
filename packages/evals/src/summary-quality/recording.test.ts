import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUMMARY_FIXTURES_DIR, loadSummaryFixtures, type SummaryFixture } from "./fixture.js";
import {
  readSummaryRecording,
  type SummaryRecording,
  summaryRecordingFile,
  summaryRequestKey,
  writeSummaryRecording,
} from "./recording.js";
import { CORRECT_SUMMARY_REPLIES } from "./testing.js";

const MODEL = "openai/gpt-oss-20b";

async function fixtureOf(id: string): Promise<SummaryFixture> {
  const loaded = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  const fixture = loaded.find((entry) => entry.fixture.id === id)?.fixture;
  if (fixture === undefined) throw new Error(`No fixture ${id}`);
  return fixture;
}

function recordingFor(fixture: SummaryFixture, model: string = MODEL): SummaryRecording {
  return {
    version: 1,
    fixture_id: fixture.id,
    provider: "groq",
    model,
    prompt_version: "summary-v1",
    request_key: summaryRequestKey(fixture, model),
    recorded_at: "2026-12-28T12:00:00.000Z",
    reply: CORRECT_SUMMARY_REPLIES[fixture.id] ?? "",
  };
}

describe("summaryRequestKey", () => {
  it("gives 64 hexadecimal characters, and 2 calls give the same value", async () => {
    const fixture = await fixtureOf("two-found-orders");
    const key = summaryRequestKey(fixture, MODEL);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(summaryRequestKey(fixture, MODEL)).toBe(key);
  });

  it("gives a different value for a different model", async () => {
    const fixture = await fixtureOf("two-found-orders");
    expect(summaryRequestKey(fixture, "qwen3-4b")).not.toBe(summaryRequestKey(fixture, MODEL));
  });

  it("gives a different value for a changed transcript text", async () => {
    const fixture = await fixtureOf("two-found-orders");
    const changed: SummaryFixture = {
      ...fixture,
      transcript: fixture.transcript.map((item, index) => (index === 0 ? { ...item, text: `${item.text} Thanks.` } : item)),
    };
    expect(summaryRequestKey(changed, MODEL)).not.toBe(summaryRequestKey(fixture, MODEL));
  });
});

describe("writeSummaryRecording and readSummaryRecording", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-sq-recording-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a written file reads back as ok and deep-equals the input", async () => {
    const fixture = await fixtureOf("cancel-order");
    const recording = recordingFor(fixture);
    const file = await writeSummaryRecording(path.join(dir, "new"), recording);
    expect(file).toBe(summaryRecordingFile(path.join(dir, "new"), "cancel-order"));
    expect(await readSummaryRecording(path.join(dir, "new"), fixture)).toEqual({ status: "ok", recording });
  });

  it("gives absent when there is no file", async () => {
    const fixture = await fixtureOf("cancel-order");
    expect(await readSummaryRecording(dir, fixture)).toEqual({ status: "absent" });
  });

  it("gives bad for a file that is not valid JSON", async () => {
    const fixture = await fixtureOf("cancel-order");
    await writeFile(summaryRecordingFile(dir, fixture.id), "not json at all", "utf8");
    const read = await readSummaryRecording(dir, fixture);
    expect(read.status).toBe("bad");
  });

  it("gives bad for a wrong fixture_id", async () => {
    const fixture = await fixtureOf("cancel-order");
    await writeFile(
      summaryRecordingFile(dir, fixture.id),
      JSON.stringify({ ...recordingFor(fixture), fixture_id: "goodbye-end" }),
      "utf8",
    );
    const read = await readSummaryRecording(dir, fixture);
    expect(read.status).toBe("bad");
  });

  it("gives out_of_date for a changed request_key", async () => {
    const fixture = await fixtureOf("cancel-order");
    await writeFile(
      summaryRecordingFile(dir, fixture.id),
      JSON.stringify({ ...recordingFor(fixture), request_key: "f".repeat(64) }),
      "utf8",
    );
    const read = await readSummaryRecording(dir, fixture);
    expect(read.status).toBe("out_of_date");
  });

  it("gives out_of_date for the prompt version summary-v0", async () => {
    const fixture = await fixtureOf("cancel-order");
    await writeFile(
      summaryRecordingFile(dir, fixture.id),
      JSON.stringify({ ...recordingFor(fixture), prompt_version: "summary-v0" }),
      "utf8",
    );
    const read = await readSummaryRecording(dir, fixture);
    expect(read.status).toBe("out_of_date");
  });
});
