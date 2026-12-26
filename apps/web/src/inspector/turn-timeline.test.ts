// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CallRecordManifest } from "./call-record.js";
import { INSPECTOR_RECORD, INSPECTOR_RECORD_TIMELINE } from "./fixtures.js";
import { buildTurnTimeline } from "./turn-timeline.js";

type Turn = CallRecordManifest["turns"][number];

/** INSPECTOR_RECORD with other turns. */
function withTurns(turns: Turn[]): CallRecordManifest {
  return { ...INSPECTOR_RECORD, turns };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

describe("INSPECTOR_RECORD_TIMELINE", () => {
  it("is INSPECTOR_RECORD with agent_at_mic_ms 5600, 12500, 20400, 39800 and null", () => {
    const values = [5600, 12500, 20400, 39800, null];
    expect(INSPECTOR_RECORD_TIMELINE).toEqual({
      ...INSPECTOR_RECORD,
      turns: INSPECTOR_RECORD.turns.map((turn, index) => ({ ...turn, agent_at_mic_ms: values[index] })),
    });
  });

  it("does not change INSPECTOR_RECORD: no turn of it has the key agent_at_mic_ms", () => {
    expect(INSPECTOR_RECORD.turns.filter((turn) => "agent_at_mic_ms" in turn)).toEqual([]);
  });
});

describe("buildTurnTimeline", () => {
  it("turn 1: the caller file plays from 3000 ms and the agent file starts 2600 ms later at 0 ms", () => {
    expect(buildTurnTimeline(INSPECTOR_RECORD_TIMELINE, 1)).toEqual({
      turnId: 1,
      micStartMs: 3000,
      agentAtMicMs: 5600,
      agentStartMs: 0,
      agentStopMs: 2600,
      agentDelayMs: 2600,
    });
  });

  it("turn 2: agentDelayMs 2500 and agentStartMs 2600", () => {
    expect(buildTurnTimeline(INSPECTOR_RECORD_TIMELINE, 2)).toEqual({
      turnId: 2,
      micStartMs: 10000,
      agentAtMicMs: 12500,
      agentStartMs: 2600,
      agentStopMs: 7100,
      agentDelayMs: 2500,
    });
  });

  it("turn 3 (interrupted): the agent file stops at the played end 8940 ms", () => {
    expect(buildTurnTimeline(INSPECTOR_RECORD_TIMELINE, 3)).toEqual({
      turnId: 3,
      micStartMs: 18000,
      agentAtMicMs: 20400,
      agentStartMs: 7100,
      agentStopMs: 8940,
      agentDelayMs: 2400,
    });
  });

  it("turn 4: agentDelayMs 1800", () => {
    expect(buildTurnTimeline(INSPECTOR_RECORD_TIMELINE, 4)).toEqual({
      turnId: 4,
      micStartMs: 38000,
      agentAtMicMs: 39800,
      agentStartMs: 12300,
      agentStopMs: 15400,
      agentDelayMs: 1800,
    });
  });

  it.each([
    ["turn 5 of INSPECTOR_RECORD_TIMELINE (agent null, agent_at_mic_ms null)", INSPECTOR_RECORD_TIMELINE, 5],
    ["turn 6 of INSPECTOR_RECORD_TIMELINE (no entry)", INSPECTOR_RECORD_TIMELINE, 6],
    ["turn 1 of INSPECTOR_RECORD (no agent_at_mic_ms key)", INSPECTOR_RECORD, 1],
    ["turn 3 of INSPECTOR_RECORD (no agent_at_mic_ms key)", INSPECTOR_RECORD, 3],
  ] as const)("gives null for %s", (_name, manifest, turnId) => {
    expect(buildTurnTimeline(manifest, turnId)).toBeNull();
  });

  it("gives null for each turn of an old file (INSPECTOR_RECORD)", () => {
    expect(INSPECTOR_RECORD.turns.map((turn) => buildTurnTimeline(INSPECTOR_RECORD, turn.turn_id))).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("gives null for agent_at_mic_ms null when the turn has agent audio", () => {
    const manifest = withTurns([
      { turn_id: 1, mic: { start_ms: 3000, end_ms: 5000 }, agent: { start_ms: 0, end_ms: 2600 }, played_ms: 2600, interrupted: false, agent_at_mic_ms: null },
    ]);
    expect(buildTurnTimeline(manifest, 1)).toBeNull();
  });

  it("gives null for agent null when agent_at_mic_ms is a number", () => {
    const manifest = withTurns([
      { turn_id: 1, mic: { start_ms: 3000, end_ms: 5000 }, agent: null, played_ms: null, interrupted: false, agent_at_mic_ms: 5600 },
    ]);
    expect(buildTurnTimeline(manifest, 1)).toBeNull();
  });

  it("uses agent_at_mic_ms as micStartMs when mic is null", () => {
    const manifest = withTurns([
      { turn_id: 7, mic: null, agent: { start_ms: 100, end_ms: 400 }, played_ms: null, interrupted: false, agent_at_mic_ms: 500 },
    ]);
    expect(buildTurnTimeline(manifest, 7)).toEqual({
      turnId: 7,
      micStartMs: 500,
      agentAtMicMs: 500,
      agentStartMs: 100,
      agentStopMs: 400,
      agentDelayMs: 0,
    });
  });

  it("uses agent_at_mic_ms as micStartMs when the agent audio starts before the caller speech", () => {
    const manifest = withTurns([
      { turn_id: 9, mic: { start_ms: 3000, end_ms: 5000 }, agent: { start_ms: 0, end_ms: 200 }, played_ms: 200, interrupted: false, agent_at_mic_ms: 2500 },
    ]);
    expect(buildTurnTimeline(manifest, 9)).toEqual({
      turnId: 9,
      micStartMs: 2500,
      agentAtMicMs: 2500,
      agentStartMs: 0,
      agentStopMs: 200,
      agentDelayMs: 0,
    });
  });

  it("limits agentStopMs to the end of the agent range when played_ms is larger", () => {
    const manifest = withTurns([
      { turn_id: 1, mic: { start_ms: 1000, end_ms: 2000 }, agent: { start_ms: 400, end_ms: 900 }, played_ms: 99999, interrupted: false, agent_at_mic_ms: 2300 },
    ]);
    expect(buildTurnTimeline(manifest, 1)).toMatchObject({ agentStartMs: 400, agentStopMs: 900, agentDelayMs: 1300 });
  });

  it("uses the first entry with the turn ID", () => {
    const manifest = withTurns([
      { turn_id: 1, mic: { start_ms: 1000, end_ms: 2000 }, agent: { start_ms: 0, end_ms: 500 }, played_ms: 500, interrupted: false, agent_at_mic_ms: 2200 },
      { turn_id: 1, mic: { start_ms: 4000, end_ms: 5000 }, agent: { start_ms: 500, end_ms: 900 }, played_ms: 400, interrupted: false, agent_at_mic_ms: 5100 },
    ]);
    expect(buildTurnTimeline(manifest, 1)).toMatchObject({ micStartMs: 1000, agentAtMicMs: 2200, agentStartMs: 0 });
  });

  it("does not change a frozen input and gives the same value for 2 calls", () => {
    const manifest = deepFreeze(JSON.parse(JSON.stringify(INSPECTOR_RECORD_TIMELINE)) as CallRecordManifest);
    const first = buildTurnTimeline(manifest, 3);
    const second = buildTurnTimeline(manifest, 3);
    expect(first).toEqual(second);
    expect(manifest).toEqual(INSPECTOR_RECORD_TIMELINE);
  });
});
