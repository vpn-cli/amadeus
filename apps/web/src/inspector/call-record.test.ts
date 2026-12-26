// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildTurnReplay, parseCallRecordManifest, type CallRecordManifest } from "./call-record.js";
import { INSPECTOR_RECORD, INSPECTOR_RECORD_TRUNCATED, INSPECTOR_SESSION_ID, REAL_RECORD_SAMPLE } from "./fixtures.js";

function clone(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function withTurn(change: (turn: Record<string, unknown>) => void): Record<string, unknown> {
  const raw = clone(INSPECTOR_RECORD);
  const turns = raw.turns as Array<Record<string, unknown>>;
  change(turns[0] as Record<string, unknown>);
  return raw;
}

describe("fixtures of the audio record", () => {
  it("INSPECTOR_RECORD has the values of the plan", () => {
    expect(INSPECTOR_RECORD.version).toBe(1);
    expect(INSPECTOR_RECORD.session_id).toBe(INSPECTOR_SESSION_ID);
    expect(INSPECTOR_RECORD.status).toBe("complete");
    expect(INSPECTOR_RECORD.stop_reason).toBeNull();
    expect(INSPECTOR_RECORD.end_reason).toBe("user_end_call");
    expect(INSPECTOR_RECORD.mic).toEqual({
      file: `${INSPECTOR_SESSION_ID}.mic.wav`,
      sample_rate: 16000,
      channels: 1,
      bytes: 2080000,
      duration_ms: 65000,
    });
    expect(INSPECTOR_RECORD.agent).toEqual({
      file: `${INSPECTOR_SESSION_ID}.agent.wav`,
      sample_rate: 24000,
      channels: 1,
      bytes: 739200,
      duration_ms: 15400,
    });
    expect(INSPECTOR_RECORD.turns).toEqual([
      { turn_id: 1, mic: { start_ms: 3000, end_ms: 5000 }, agent: { start_ms: 0, end_ms: 2600 }, played_ms: 2600, interrupted: false },
      { turn_id: 2, mic: { start_ms: 10000, end_ms: 11900 }, agent: { start_ms: 2600, end_ms: 7100 }, played_ms: 4500, interrupted: false },
      { turn_id: 3, mic: { start_ms: 18000, end_ms: 19800 }, agent: { start_ms: 7100, end_ms: 12300 }, played_ms: 1840, interrupted: true },
      { turn_id: 4, mic: { start_ms: 38000, end_ms: 39200 }, agent: { start_ms: 12300, end_ms: 15400 }, played_ms: 3100, interrupted: false },
      { turn_id: 5, mic: { start_ms: 61240, end_ms: 65000 }, agent: null, played_ms: null, interrupted: false },
    ]);
  });

  it("INSPECTOR_RECORD_TRUNCATED differs only in status and stop_reason", () => {
    expect(INSPECTOR_RECORD_TRUNCATED).toEqual({ ...INSPECTOR_RECORD, status: "truncated", stop_reason: "queue_overflow" });
  });

  it("REAL_RECORD_SAMPLE is the real record of the plan", () => {
    const raw = REAL_RECORD_SAMPLE as { session_id: string; mic: { duration_ms: number }; agent: { duration_ms: number }; turns: unknown[] };
    expect(raw.session_id).toBe("0aba0d4c-4190-43e2-8b50-26c027300e6e");
    expect(raw.mic.duration_ms).toBe(20760);
    expect(raw.agent.duration_ms).toBe(640);
    expect(raw.turns).toHaveLength(4);
  });
});

describe("parseCallRecordManifest", () => {
  it.each([
    ["INSPECTOR_RECORD", INSPECTOR_RECORD],
    ["INSPECTOR_RECORD_TRUNCATED", INSPECTOR_RECORD_TRUNCATED],
    ["REAL_RECORD_SAMPLE", REAL_RECORD_SAMPLE],
  ] as const)("gives a value equal to the input for %s", (_name, input) => {
    expect(parseCallRecordManifest(clone(input))).toEqual(input);
  });

  it("accepts stop_reason write_error and end_reason null", () => {
    const raw = { ...clone(INSPECTOR_RECORD), status: "truncated", stop_reason: "write_error", end_reason: null };
    expect(parseCallRecordManifest(raw)).toEqual(raw);
  });

  it("drops an unknown key", () => {
    const raw = clone(INSPECTOR_RECORD);
    raw.extra = "x";
    (raw.mic as Record<string, unknown>).extra = 1;
    ((raw.turns as Array<Record<string, unknown>>)[0] as Record<string, unknown>).extra = true;
    const parsed = parseCallRecordManifest(raw);
    expect(parsed).toEqual(INSPECTOR_RECORD);
    expect(parsed !== null && "extra" in parsed).toBe(false);
    expect(parsed !== null && "extra" in parsed.mic).toBe(false);
    expect(parsed !== null && "extra" in (parsed.turns[0] as object)).toBe(false);
  });

  const rejected: Array<[string, unknown]> = [
    ["null", null],
    ["a string", "record"],
    ["an array", [clone(INSPECTOR_RECORD)]],
    ["version 2", { ...clone(INSPECTOR_RECORD), version: 2 }],
    ["no session_id", (() => { const r = clone(INSPECTOR_RECORD); delete r.session_id; return r; })()],
    ["status 'open'", { ...clone(INSPECTOR_RECORD), status: "open" }],
    ["stop_reason 'other'", { ...clone(INSPECTOR_RECORD), stop_reason: "other" }],
    ["end_reason 5", { ...clone(INSPECTOR_RECORD), end_reason: 5 }],
    ["mic with no duration_ms", (() => { const r = clone(INSPECTOR_RECORD); delete (r.mic as Record<string, unknown>).duration_ms; return r; })()],
    ["agent with no file", (() => { const r = clone(INSPECTOR_RECORD); delete (r.agent as Record<string, unknown>).file; return r; })()],
    ["turns that is not an array", { ...clone(INSPECTOR_RECORD), turns: {} }],
    ["a turn with start_ms larger than end_ms", withTurn((t) => { t.mic = { start_ms: 5000, end_ms: 3000 }; })],
    ["a turn with played_ms -1", withTurn((t) => { t.played_ms = -1; })],
    ["a turn with interrupted 'no'", withTurn((t) => { t.interrupted = "no"; })],
    ["a turn with turn_id 1.5", withTurn((t) => { t.turn_id = 1.5; })],
    ["a turn with agent_at_mic_ms -1", withTurn((t) => { t.agent_at_mic_ms = -1; })],
    ["a turn with agent_at_mic_ms '5'", withTurn((t) => { t.agent_at_mic_ms = "5"; })],
  ];

  it.each(rejected)("gives null for %s", (_name, raw) => {
    expect(parseCallRecordManifest(raw)).toBeNull();
  });

  it("keeps agent_at_mic_ms when it is a number", () => {
    const parsed = parseCallRecordManifest(withTurn((t) => { t.agent_at_mic_ms = 5600; }));
    expect(parsed).not.toBeNull();
    expect(parsed?.turns[0]?.agent_at_mic_ms).toBe(5600);
    expect(parsed?.turns[0]).toEqual({ ...INSPECTOR_RECORD.turns[0], agent_at_mic_ms: 5600 });
  });

  it("accepts agent_at_mic_ms null", () => {
    const raw = withTurn((t) => { t.agent_at_mic_ms = null; });
    const parsed = parseCallRecordManifest(raw);
    expect(parsed).toEqual(raw);
    expect(parsed?.turns[0]?.agent_at_mic_ms).toBeNull();
  });

  it("gives no agent_at_mic_ms key for a turn of the base form", () => {
    const parsed = parseCallRecordManifest(clone(INSPECTOR_RECORD));
    expect(parsed).not.toBeNull();
    expect(parsed !== null && "agent_at_mic_ms" in (parsed.turns[0] as object)).toBe(false);
  });

  it("never throws for a value that is not a record", () => {
    for (const raw of [undefined, 42, true, [], {}]) {
      expect(() => parseCallRecordManifest(raw)).not.toThrow();
      expect(parseCallRecordManifest(raw)).toBeNull();
    }
  });
});

describe("buildTurnReplay", () => {
  it("turn 1: mic 3000-5000 and agent 0-2600 with playedEndMs 2600", () => {
    expect(buildTurnReplay(INSPECTOR_RECORD, 1)).toEqual({
      turnId: 1,
      mic: { startMs: 3000, endMs: 5000 },
      agent: { startMs: 0, endMs: 2600, playedEndMs: 2600 },
      interrupted: false,
    });
  });

  it("turn 3: an interrupted turn with playedEndMs 8940", () => {
    expect(buildTurnReplay(INSPECTOR_RECORD, 3)).toEqual({
      turnId: 3,
      mic: { startMs: 18000, endMs: 19800 },
      agent: { startMs: 7100, endMs: 12300, playedEndMs: 8940 },
      interrupted: true,
    });
  });

  it("turn 5: mic only", () => {
    expect(buildTurnReplay(INSPECTOR_RECORD, 5)).toEqual({
      turnId: 5,
      mic: { startMs: 61240, endMs: 65000 },
      agent: null,
      interrupted: false,
    });
  });

  it("turn 6: no entry gives null", () => {
    expect(buildTurnReplay(INSPECTOR_RECORD, 6)).toBeNull();
  });

  it("limits playedEndMs to the end of the agent range", () => {
    const manifest: CallRecordManifest = {
      ...INSPECTOR_RECORD,
      turns: [{ turn_id: 9, mic: null, agent: { start_ms: 0, end_ms: 160 }, played_ms: 9999, interrupted: false }],
    };
    expect(buildTurnReplay(manifest, 9)?.agent).toEqual({ startMs: 0, endMs: 160, playedEndMs: 160 });
    expect(buildTurnReplay(manifest, 9)?.mic).toBeNull();
  });

  it("gives playedEndMs null when played_ms is null, and the first entry wins", () => {
    const manifest: CallRecordManifest = {
      ...INSPECTOR_RECORD,
      turns: [
        { turn_id: 7, mic: null, agent: { start_ms: 100, end_ms: 400 }, played_ms: null, interrupted: false },
        { turn_id: 7, mic: { start_ms: 1, end_ms: 2 }, agent: null, played_ms: 5, interrupted: true },
      ],
    };
    expect(buildTurnReplay(manifest, 7)).toEqual({
      turnId: 7,
      mic: null,
      agent: { startMs: 100, endMs: 400, playedEndMs: null },
      interrupted: false,
    });
  });
});
