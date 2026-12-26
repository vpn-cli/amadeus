import { describe, expect, it } from "vitest";
import { CallRecordManifestSchema, type CallRecordManifest } from "./index.js";

/** A manifest in the form that the recorder of the base commit writes (no agent_at_mic_ms). */
function baseManifest(): Record<string, unknown> {
  return {
    version: 1,
    session_id: "0b7c6a52-3f0e-4c1e-9d55-6f1d2a9e8b11",
    status: "complete",
    stop_reason: null,
    end_reason: "user_end_call",
    mic: {
      file: "0b7c6a52-3f0e-4c1e-9d55-6f1d2a9e8b11.mic.wav",
      sample_rate: 16000,
      channels: 1,
      bytes: 12800,
      duration_ms: 400,
    },
    agent: {
      file: "0b7c6a52-3f0e-4c1e-9d55-6f1d2a9e8b11.agent.wav",
      sample_rate: 24000,
      channels: 1,
      bytes: 1920,
      duration_ms: 40,
    },
    turns: [
      { turn_id: 1, mic: { start_ms: 40, end_ms: 140 }, agent: { start_ms: 0, end_ms: 40 }, played_ms: 40, interrupted: false },
      { turn_id: 2, mic: { start_ms: 200, end_ms: 300 }, agent: null, played_ms: null, interrupted: false },
    ],
  };
}

function firstTurn(raw: Record<string, unknown>): Record<string, unknown> {
  return (raw.turns as Array<Record<string, unknown>>)[0]!;
}

function withFirstTurn(change: (turn: Record<string, unknown>) => void): Record<string, unknown> {
  const raw = baseManifest();
  change(firstTurn(raw));
  return raw;
}

function without(key: string): Record<string, unknown> {
  const raw = baseManifest();
  delete raw[key];
  return raw;
}

describe("CallRecordManifestSchema", () => {
  it("parses a manifest of the base commit form with no agent_at_mic_ms", () => {
    const input = baseManifest();
    const result: CallRecordManifest = CallRecordManifestSchema.parse(input);
    expect(result).toEqual(input);
    expect("agent_at_mic_ms" in result.turns[0]!).toBe(false);
    expect(result.turns[1]!.agent).toBeNull();
    expect(result.turns[1]!.played_ms).toBeNull();
  });

  it("keeps agent_at_mic_ms when it is a number", () => {
    const input = withFirstTurn((turn) => {
      turn.agent_at_mic_ms = 1520;
    });
    const result = CallRecordManifestSchema.parse(input);
    expect(result.turns[0]!.agent_at_mic_ms).toBe(1520);
    expect(result).toEqual(input);
  });

  it("accepts agent_at_mic_ms null", () => {
    const input = baseManifest();
    (input.turns as Array<Record<string, unknown>>)[1]!.agent_at_mic_ms = null;
    const result = CallRecordManifestSchema.parse(input);
    expect(result.turns[1]!.agent_at_mic_ms).toBeNull();
    expect(result).toEqual(input);
  });

  it("accepts end_reason server_shutdown and null", () => {
    for (const endReason of ["server_shutdown", null]) {
      const input = baseManifest();
      input.end_reason = endReason;
      const result = CallRecordManifestSchema.safeParse(input);
      expect(result.success).toBe(true);
      expect(result.success ? result.data.end_reason : "failed").toBe(endReason);
    }
  });

  const rejected: Array<[string, Record<string, unknown>]> = [
    ["a negative agent_at_mic_ms", withFirstTurn((turn) => { turn.agent_at_mic_ms = -1; })],
    ["version 2", { ...baseManifest(), version: 2 }],
    ["no session_id", without("session_id")],
    ["no turns", without("turns")],
    ["a turn with no interrupted", withFirstTurn((turn) => { delete turn.interrupted; })],
    ["a range with start_ms larger than end_ms", withFirstTurn((turn) => { turn.mic = { start_ms: 150, end_ms: 140 }; })],
    ["turn_id 1.5", withFirstTurn((turn) => { turn.turn_id = 1.5; })],
    ["agent_at_mic_ms '5'", withFirstTurn((turn) => { turn.agent_at_mic_ms = "5"; })],
  ];

  it.each(rejected)("rejects %s", (_name, raw) => {
    expect(CallRecordManifestSchema.safeParse(raw).success).toBe(false);
  });
});
