import { describe, expect, it } from "vitest";
import type { CallOutcome, NotGradedCause } from "../caller/grade-call.js";
import type { CallerCallSummary, CallerSummary } from "../caller/summary.js";
import { type BaselineCallerEntry, gradedPersonasWithoutEvidence } from "./caller-gate.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S5. gradedPersonasWithoutEvidence gives the graded
 * baseline personas (completed or not_completed) that have no call, or no caller recording, in the
 * run. Plain data only: no file and no adapter.
 */

function call(personaId: string, outcome: CallOutcome, notGraded: NotGradedCause | null = null): CallerCallSummary {
  return {
    personaId,
    file: `${personaId}.json`,
    kind: "impatient",
    title: `Title of ${personaId}`,
    outcome,
    notGraded,
    detail: "A detail.",
    forbiddenRule: false,
    turns: outcome === "not_graded" && notGraded === "no_recording" ? 0 : 1,
    end: outcome === "not_graded" && notGraded === "no_recording" ? null : "caller_done",
    recordedAt: outcome === "not_graded" && notGraded === "no_recording" ? null : "2026-12-24T10:00:00.000Z",
  };
}

function summaryOf(calls: readonly CallerCallSummary[], callerRan = true): CallerSummary {
  return { model: "openai/gpt-oss-20b", promptVersion: "caller-v1", callerRan, calls };
}

const A: BaselineCallerEntry = { id: "a", outcome: "completed" };
const B: BaselineCallerEntry = { id: "b", outcome: "not_completed" };
const C: BaselineCallerEntry = { id: "c", outcome: "not_graded", notGraded: "call_problem" };

describe("gradedPersonasWithoutEvidence", () => {
  it("gives [] if the baseline has no key caller", () => {
    expect(gradedPersonasWithoutEvidence(undefined, undefined)).toEqual([]);
    expect(gradedPersonasWithoutEvidence(summaryOf([call("a", "not_graded", "no_recording")], false), undefined)).toEqual([]);
    expect(gradedPersonasWithoutEvidence(summaryOf([]), undefined)).toEqual([]);
  });

  it("a summary that is undefined counts as 0 calls", () => {
    expect(gradedPersonasWithoutEvidence(undefined, [A])).toEqual(["a"]);
    expect(gradedPersonasWithoutEvidence(undefined, [A, B, C])).toEqual(["a", "b"]);
  });

  it("gives a graded persona with no caller recording, and not a not-graded entry", () => {
    const summary = summaryOf([call("a", "not_graded", "no_recording"), call("b", "completed")]);
    expect(gradedPersonasWithoutEvidence(summary, [A, B, C])).toEqual(["a"]);
  });

  it("gives a graded persona with no call", () => {
    expect(gradedPersonasWithoutEvidence(summaryOf([]), [A])).toEqual(["a"]);
    expect(gradedPersonasWithoutEvidence(summaryOf([call("b", "completed")]), [A, B])).toEqual(["a"]);
  });

  it("other not-graded causes give no ID", () => {
    for (const cause of ["bad_recording", "stale_recording", "call_problem", "caller_off_script"] as const) {
      expect(gradedPersonasWithoutEvidence(summaryOf([call("a", "not_graded", cause)]), [A]), cause).toEqual([]);
    }
  });

  it("a graded call gives no ID", () => {
    expect(gradedPersonasWithoutEvidence(summaryOf([call("a", "completed"), call("b", "not_completed")]), [A, B])).toEqual([]);
    expect(gradedPersonasWithoutEvidence(summaryOf([call("a", "not_completed"), call("b", "completed")]), [A, B])).toEqual([]);
  });

  it("a not-graded baseline entry gives no ID, also with no call and no recording", () => {
    const noRecording: BaselineCallerEntry = { id: "c", outcome: "not_graded", notGraded: "no_recording" };
    expect(gradedPersonasWithoutEvidence(summaryOf([]), [C, noRecording])).toEqual([]);
    expect(gradedPersonasWithoutEvidence(summaryOf([call("c", "not_graded", "no_recording")]), [noRecording])).toEqual([]);
  });

  it("the sequence follows the baseline, not the calls", () => {
    const z: BaselineCallerEntry = { id: "z", outcome: "completed" };
    const m: BaselineCallerEntry = { id: "m", outcome: "not_completed" };
    const summary = summaryOf([call("a", "not_graded", "no_recording"), call("m", "not_graded", "no_recording")]);
    expect(gradedPersonasWithoutEvidence(summary, [z, m, A])).toEqual(["z", "m", "a"]);
    expect(gradedPersonasWithoutEvidence(summary, [A, m, z])).toEqual(["a", "m", "z"]);
  });
});
