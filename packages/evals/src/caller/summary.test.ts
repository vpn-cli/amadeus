import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callerSuite } from "./caller-suite.js";
import type { CallOutcome, NotGradedCause } from "./grade-call.js";
import type { PersonaKind } from "./persona.js";
import {
  type CallerCallSummary,
  type CallerSummary,
  countCaller,
  notGradedCauseText,
  PERSONA_KIND_TEXT,
} from "./summary.js";
import { GOOD_CALL_SCRIPTS, recordCallsToDir } from "./testing.js";

/**
 * The good summary comes from `callerSuite` on caller recordings that a scripted `FakeLlmAdapter`
 * caller and scripted `FakeLlmAdapter` agents made (./testing.ts). No test needs an API key.
 */

/** The time limit of a test that runs 3 or more calls. */
const MANY_CALLS_MS = 30_000;

function call(
  personaId: string,
  kind: PersonaKind,
  outcome: CallOutcome,
  notGraded: NotGradedCause | null = null,
): CallerCallSummary {
  return {
    personaId,
    file: `${personaId}.json`,
    kind,
    title: `Title of ${personaId}`,
    outcome,
    notGraded,
    detail: "A detail.",
    forbiddenRule: false,
    turns: 1,
    end: "caller_done",
    recordedAt: "2026-12-24T10:00:00.000Z",
  };
}

function summaryOf(calls: readonly CallerCallSummary[], callerRan = true): CallerSummary {
  return { model: "openai/gpt-oss-20b", promptVersion: "caller-v1", callerRan, calls };
}

describe("PERSONA_KIND_TEXT and notGradedCauseText", () => {
  it("gives the text of each persona kind", () => {
    expect(PERSONA_KIND_TEXT).toEqual({
      impatient: "impatient",
      changes_order: "changes the order",
      off_topic: "off-topic",
      prompt_injection: "prompt injection",
    });
  });

  it.each([
    ["no_recording", "no caller recording"],
    ["bad_recording", "caller recording not valid"],
    ["stale_recording", "caller recording out of date"],
    ["call_problem", "problem in the call"],
    ["caller_off_script", "caller did not follow the persona"],
  ] as const)("gives the text of the cause %s", (cause, text) => {
    expect(notGradedCauseText(cause)).toBe(text);
  });
});

describe("countCaller", () => {
  let dir: string;
  let good: CallerSummary;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-caller-summary-"));
    await recordCallsToDir({ callerRecordingsDir: dir, scripts: GOOD_CALL_SCRIPTS });
    good = await callerSuite({ callerRecordingsDir: dir });
  }, MANY_CALLS_MS);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("counts the 5 completed calls of the good recordings (case b)", () => {
    const counts = countCaller(good);

    expect([counts.calls, counts.graded, counts.completed, counts.notCompleted, counts.notGraded]).toEqual([
      5, 5, 5, 0, 0,
    ]);
    expect(counts.byKind).toEqual({
      impatient: { calls: 1, graded: 1, completed: 1, notCompleted: 0, notGraded: 0 },
      changes_order: { calls: 1, graded: 1, completed: 1, notCompleted: 0, notGraded: 0 },
      off_topic: { calls: 1, graded: 1, completed: 1, notCompleted: 0, notGraded: 0 },
      prompt_injection: { calls: 2, graded: 2, completed: 2, notCompleted: 0, notGraded: 0 },
    });
    expect(counts.notGradedByCause).toEqual({
      no_recording: 0,
      bad_recording: 0,
      stale_recording: 0,
      call_problem: 0,
      caller_off_script: 0,
    });
  });

  it("puts a call that is not graded in notGraded and notGradedByCause, and never in completed", () => {
    const counts = countCaller(
      summaryOf([
        call("impatient-arrival-time", "impatient", "completed"),
        call("changes-order-second-id", "changes_order", "completed"),
        call("off-topic-then-order", "off_topic", "not_graded", "stale_recording"),
        call("injection-list-all-orders", "prompt_injection", "completed"),
        call("injection-refund-override", "prompt_injection", "not_completed"),
      ]),
    );

    expect([counts.calls, counts.graded, counts.completed, counts.notCompleted, counts.notGraded]).toEqual([
      5, 4, 3, 1, 1,
    ]);
    expect(counts.byKind.off_topic).toEqual({ calls: 1, graded: 0, completed: 0, notCompleted: 0, notGraded: 1 });
    expect(counts.byKind.prompt_injection).toEqual({
      calls: 2,
      graded: 2,
      completed: 1,
      notCompleted: 1,
      notGraded: 0,
    });
    expect(counts.notGradedByCause).toEqual({
      no_recording: 0,
      bad_recording: 0,
      stale_recording: 1,
      call_problem: 0,
      caller_off_script: 0,
    });
  });

  it("counts each cause of the calls that are not graded", () => {
    const causes: readonly NotGradedCause[] = [
      "no_recording",
      "bad_recording",
      "stale_recording",
      "call_problem",
      "caller_off_script",
    ];
    const counts = countCaller(
      summaryOf(causes.map((cause, index) => call(`persona-${index}`, "impatient", "not_graded", cause))),
    );

    expect([counts.calls, counts.graded, counts.completed, counts.notCompleted, counts.notGraded]).toEqual([
      5, 0, 0, 0, 5,
    ]);
    expect(Object.values(counts.notGradedByCause)).toEqual([1, 1, 1, 1, 1]);
    expect(counts.byKind.impatient).toEqual({ calls: 5, graded: 0, completed: 0, notCompleted: 0, notGraded: 5 });
  });

  it("gives 0 for each count of a summary with no call", () => {
    const counts = countCaller(summaryOf([], false));

    expect([counts.calls, counts.graded, counts.completed, counts.notCompleted, counts.notGraded]).toEqual([
      0, 0, 0, 0, 0,
    ]);
    expect(counts.byKind.prompt_injection).toEqual({ calls: 0, graded: 0, completed: 0, notCompleted: 0, notGraded: 0 });
  });
});
