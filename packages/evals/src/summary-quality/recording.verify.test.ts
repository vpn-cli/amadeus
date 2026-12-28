import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildLlmRequest, llmRequestKey } from "../replay/request-key.js";
import { DEFAULT_SUMMARY_FIXTURES_DIR, loadSummaryFixtures, type SummaryFixture } from "./fixture.js";
import {
  DEFAULT_SUMMARY_RECORDINGS_DIR,
  readSummaryRecording,
  SUMMARY_RECORDING_VERSION,
  type SummaryRecording,
  SummaryRecordingSchema,
  summaryRecordingFile,
  summaryRequestKey,
  writeSummaryRecording,
} from "./recording.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S3). It checks the recording
 * file of a summary reply against the interfaces text of S3. Each test uses a temporary folder.
 */

const MODEL = "openai/gpt-oss-20b";

async function fixtureOf(id: string): Promise<SummaryFixture> {
  const fixture = (await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR)).find(({ fixture: f }) => f.id === id)?.fixture;
  if (fixture === undefined) {
    throw new Error(`No fixture ${id}`);
  }
  return fixture;
}

function recordingOf(fixture: SummaryFixture, model: string = MODEL): SummaryRecording {
  return {
    version: 1,
    fixture_id: fixture.id,
    provider: "groq",
    model,
    prompt_version: "summary-v1",
    request_key: summaryRequestKey(fixture, model),
    recorded_at: "2026-12-28T10:00:00.000Z",
    reply: '{"intent":"x","orders":[],"result":"y","follow_up":null}',
  };
}

describe("the summary recording", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-summary-recording-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("has version 1 and the default folder of the package", () => {
    expect(SUMMARY_RECORDING_VERSION).toBe(1);
    expect(DEFAULT_SUMMARY_RECORDINGS_DIR.replace(/\\/g, "/")).toMatch(/\/packages\/evals\/summary-quality\/recordings\/?$/);
  });

  it("summaryRequestKey is the request key of the summary request, and it changes with the model and the transcript", async () => {
    const fixture = await fixtureOf("one-found-order");
    const key = summaryRequestKey(fixture, MODEL);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(summaryRequestKey(fixture, MODEL)).toBe(key);
    const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
    expect(key).toBe(llmRequestKey(buildLlmRequest(MODEL, request.messages, request.tools)));
    expect(summaryRequestKey(fixture, "qwen3-4b-instruct-2507")).not.toBe(key);

    const first = fixture.transcript[0];
    if (first === undefined) {
      throw new Error("The fixture has no item.");
    }
    const changed: SummaryFixture = {
      ...fixture,
      transcript: [{ ...first, text: `${first.text} Please hurry.` }, ...fixture.transcript.slice(1)],
    };
    expect(summaryRequestKey(changed, MODEL)).not.toBe(key);
  });

  it("summaryRecordingFile gives <dir>/<fixture id>.json", () => {
    expect(summaryRecordingFile(dir, "one-found-order")).toBe(path.join(dir, "one-found-order.json"));
  });

  it("writes a file that reads back as ok and deep-equals the input", async () => {
    const fixture = await fixtureOf("one-found-order");
    const recording = recordingOf(fixture);
    const nested = path.join(dir, "a", "b");

    const file = await writeSummaryRecording(nested, recording);

    expect(file).toBe(summaryRecordingFile(nested, "one-found-order"));
    expect(await readFile(file, "utf8")).toBe(JSON.stringify(recording, null, 2) + "\n");
    expect(await readSummaryRecording(nested, fixture)).toEqual({ status: "ok", recording });
  });

  it("reads a recording of any model if its request key fits that model", async () => {
    const fixture = await fixtureOf("two-found-orders");
    const recording = { ...recordingOf(fixture, "mock-summary-model"), provider: "local" as const };
    await writeSummaryRecording(dir, recording);
    expect(await readSummaryRecording(dir, fixture)).toEqual({ status: "ok", recording });
  });

  it("gives absent for no file and for no folder", async () => {
    const fixture = await fixtureOf("one-found-order");
    expect(await readSummaryRecording(dir, fixture)).toEqual({ status: "absent" });
    expect(await readSummaryRecording(path.join(dir, "absent"), fixture)).toEqual({ status: "absent" });
  });

  it("gives bad for a file that is not valid JSON, a schema failure and a wrong fixture_id", async () => {
    const fixture = await fixtureOf("one-found-order");
    const file = summaryRecordingFile(dir, fixture.id);

    await writeFile(file, "{ not json", "utf8");
    const notJson = await readSummaryRecording(dir, fixture);
    expect(notJson.status).toBe("bad");

    await writeFile(file, JSON.stringify({ ...recordingOf(fixture), notes: "extra" }), "utf8");
    expect((await readSummaryRecording(dir, fixture)).status).toBe("bad");

    await writeFile(file, JSON.stringify({ ...recordingOf(fixture), provider: "openai" }), "utf8");
    expect((await readSummaryRecording(dir, fixture)).status).toBe("bad");

    await writeFile(file, JSON.stringify({ ...recordingOf(fixture), fixture_id: "two-found-orders" }), "utf8");
    const wrongId = await readSummaryRecording(dir, fixture);
    expect(wrongId.status).toBe("bad");
    if (wrongId.status === "bad") {
      expect(wrongId.problem.length).toBeGreaterThan(0);
    }
  });

  it("gives out_of_date for a changed request key and for the prompt version summary-v0", async () => {
    const fixture = await fixtureOf("one-found-order");
    const file = summaryRecordingFile(dir, fixture.id);

    await writeFile(file, JSON.stringify({ ...recordingOf(fixture), request_key: "0".repeat(64) }), "utf8");
    const changedKey = await readSummaryRecording(dir, fixture);
    expect(changedKey.status).toBe("out_of_date");
    if (changedKey.status === "out_of_date") {
      expect(changedKey.problem.length).toBeGreaterThan(0);
    }

    await writeFile(file, JSON.stringify({ ...recordingOf(fixture), prompt_version: "summary-v0" }), "utf8");
    expect((await readSummaryRecording(dir, fixture)).status).toBe("out_of_date");

    await writeFile(file, JSON.stringify(recordingOf(fixture, "other-model")), "utf8");
    expect((await readSummaryRecording(dir, fixture)).status).toBe("ok");
    await writeFile(file, JSON.stringify({ ...recordingOf(fixture, "other-model"), model: MODEL }), "utf8");
    expect((await readSummaryRecording(dir, fixture)).status).toBe("out_of_date");
  });

  it("the schema is strict and accepts the providers groq and local", async () => {
    const fixture = await fixtureOf("one-found-order");
    expect(SummaryRecordingSchema.safeParse(recordingOf(fixture)).success).toBe(true);
    expect(SummaryRecordingSchema.safeParse({ ...recordingOf(fixture), provider: "local" }).success).toBe(true);
    expect(SummaryRecordingSchema.safeParse({ ...recordingOf(fixture), extra: 1 }).success).toBe(false);
    expect(SummaryRecordingSchema.safeParse({ ...recordingOf(fixture), request_key: "ABC" }).success).toBe(false);
    expect(SummaryRecordingSchema.safeParse({ ...recordingOf(fixture), reply: "" }).success).toBe(true);
  });
});
