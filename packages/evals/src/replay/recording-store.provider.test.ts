import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseRecording,
  readRecording,
  type Recording,
  RECORDING_VERSION,
  recordingProviderOf,
  serializeRecording,
  writeRecording,
} from "./recording-store.js";
import { buildLlmRequest, llmRequestKey } from "./request-key.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S2. A recording can name the provider of the LLM
 * that made it. A recording with no provider field counts as groq, and its text does not change.
 */

const REQUEST = buildLlmRequest(
  "qwen3-4b-instruct-2507",
  [
    { role: "system", content: "You are the judge." },
    { role: "user", content: '{"user":"Where is order 1042?","reply":"It has shipped."}' },
  ],
  [],
);

function recordingWith(provider?: "groq" | "local"): Recording {
  return {
    version: RECORDING_VERSION,
    scenarioId: "order-status-basic",
    recordedAt: "2026-12-28T10:00:00.000Z",
    ...(provider === undefined ? {} : { provider }),
    entries: [
      {
        key: llmRequestKey(REQUEST),
        request: REQUEST,
        events: [
          { type: "token", text: '{"reason":"It agrees.","verdict":"faithful"}' },
          { type: "done", finishReason: "stop" },
        ],
      },
    ],
  };
}

describe("the provider field of a recording", () => {
  it("a recording with the provider local round-trips through serializeRecording and parseRecording", () => {
    const recording = recordingWith("local");
    const text = serializeRecording(recording);
    expect(parseRecording(JSON.parse(text))).toEqual({ ok: true, recording });
  });

  it("writes the provider line directly after the recordedAt line", () => {
    const lines = serializeRecording(recordingWith("local")).split("\n");
    const at = lines.findIndex((line) => line.startsWith('  "recordedAt": '));
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe('  "provider": "local",');
    expect(lines.filter((line) => line.includes('"provider"'))).toHaveLength(1);
  });

  it("the text of a recording with no provider has no provider line", () => {
    const text = serializeRecording(recordingWith());
    expect(text.split("\n").filter((line) => line.includes('"provider"'))).toEqual([]);
    const parsed = parseRecording(JSON.parse(text));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.recording).not.toHaveProperty("provider");
    }
  });

  it("rejects a provider value that is not groq or local", () => {
    for (const value of ["openai", "", "Local", 1, null]) {
      const data = { ...(JSON.parse(serializeRecording(recordingWith())) as Record<string, unknown>), provider: value };
      const parsed = parseRecording(data);
      expect(parsed.ok, String(value)).toBe(false);
      if (!parsed.ok) {
        expect(parsed.issues.some((issue) => issue.startsWith("provider")), String(value)).toBe(true);
      }
    }
  });

  it("recordingProviderOf gives groq for no key, and the value of the key", () => {
    expect(recordingProviderOf({})).toBe("groq");
    expect(recordingProviderOf(recordingWith())).toBe("groq");
    expect(recordingProviderOf({ provider: "groq" })).toBe("groq");
    expect(recordingProviderOf({ provider: "local" })).toBe("local");
    expect(recordingProviderOf(recordingWith("local"))).toBe("local");
  });
});

describe("writeRecording and readRecording with the provider field", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-recording-provider-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the provider local in the file and in the read recording", async () => {
    const file = path.join(dir, "order-status-basic.json");
    await writeRecording(file, recordingWith("local"));
    expect(await readFile(file, "utf8")).toContain('\n  "provider": "local",\n');
    expect(await readRecording(file)).toEqual(recordingWith("local"));
  });

  it("writes a recording with no provider as before, and reads it with no provider", async () => {
    const file = path.join(dir, "order-status-basic.json");
    await writeRecording(file, recordingWith());
    expect(await readFile(file, "utf8")).toBe(serializeRecording(recordingWith()));
    expect(await readFile(file, "utf8")).not.toContain('"provider"');
    const read = await readRecording(file);
    expect(read).toEqual(recordingWith());
    expect(read).not.toHaveProperty("provider");
  });
});
