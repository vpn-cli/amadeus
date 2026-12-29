// Locked test of the verifier (run 20261228-2250-webcost, subtask S3).
// It tests the 6 rules of the plan for the one second session request of the inspector for a null summary.
// The worker copies this file into the work tree and does not change it. No network: the fetcher is a mock.
import type { GetSessionResponse } from "@amadeus/protocol";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUMMARY_REFETCH_DELAY_MS as CONTROLLER_DELAY_MS } from "../call/controller.js";
import {
  SUMMARY_REFETCH_DELAY_MS,
  type SessionDataFetcher,
  type SessionDataPath,
  type SessionDataResponse,
} from "../call/session-data.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import { FAILED_SUMMARY, OK_SUMMARY, SKIPPED_SUMMARY } from "../components/CallSummary.fixtures.js";
import { INSPECTOR_RECORD, INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { useInspectorData, type ObjectUrlPort } from "./useInspectorData.js";

const ID = INSPECTOR_SESSION_ID;
const DELAY_MS = 3000;
const LONG_MS = 60_000;

type Answer = SessionDataResponse | Promise<SessionDataResponse>;

function response(status: number, body: unknown = null): SessionDataResponse {
  return { status, json: async () => body, blob: async () => new Blob(["wav"]) };
}

function session(summary: GetSessionResponse["summary"]): SessionDataResponse {
  return response(200, { ...INSPECTOR_SESSION, summary });
}

function deferred(): { readonly promise: Promise<SessionDataResponse>; readonly resolve: (value: SessionDataResponse) => void } {
  let resolve: (value: SessionDataResponse) => void = () => {};
  const promise = new Promise<SessionDataResponse>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A mocked fetcher. The session answers come in sequence, and the last one repeats. The cost and the record are ready. */
function mockFetcher(sessions: readonly (() => Answer)[], patch: Partial<Record<SessionDataPath, () => Answer>> = {}) {
  const calls: Array<{ readonly path: SessionDataPath; readonly signal: AbortSignal }> = [];
  let used = 0;
  const others: Partial<Record<SessionDataPath, () => Answer>> = {
    "/cost": () => response(200, JSON.parse(JSON.stringify(COST_KNOWN)) as unknown),
    "/record": () => response(200, INSPECTOR_RECORD),
    "/record/mic.wav": () => response(200),
    "/record/agent.wav": () => response(200),
    ...patch,
  };
  const fetcher: SessionDataFetcher = async (path, signal) => {
    calls.push({ path, signal });
    if (path !== "") {
      return others[path]!();
    }
    const answer = sessions[Math.min(used, sessions.length - 1)]!;
    used += 1;
    return answer();
  };
  const count = (path: SessionDataPath) => calls.filter((call) => call.path === path).length;
  const sessionSignals = () => calls.filter((call) => call.path === "").map((call) => call.signal);
  return { fetcher, calls, count, sessionSignals };
}

function port(): ObjectUrlPort {
  return { create: vi.fn(() => "blob:x"), revoke: vi.fn<(url: string) => void>() };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Lets each pending promise run. No time goes by. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await advance(0);
  }
}

/** Renders the hook and lets the first load settle. `states` holds the session state of each render. */
async function loadHook(fetcher: SessionDataFetcher) {
  const urls = port();
  const states: unknown[] = [];
  const view = renderHook(
    ({ f }: { f: SessionDataFetcher }) => {
      const data = useInspectorData(ID, f, urls);
      states.push(data.session);
      return data;
    },
    { initialProps: { f: fetcher } },
  );
  await settle();
  return { ...view, states };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("SUMMARY_REFETCH_DELAY_MS (verifier, S3)", () => {
  it("is 3000 in session-data.js, and controller.js exports the same value", () => {
    expect(SUMMARY_REFETCH_DELAY_MS).toBe(3000);
    expect(CONTROLLER_DELAY_MS).toBe(3000);
  });
});

describe("useInspectorData: one second session request for a null summary (verifier, S3)", () => {
  it("sends the second request at 3000 ms, no third request, and 1 cost and 1 record request in all", async () => {
    const m = mockFetcher([() => session(null)]);
    const { result } = await loadHook(m.fetcher);
    expect(result.current.session.kind).toBe("loaded");
    expect(result.current.cost.kind).toBe("ready");
    expect(result.current.record.kind).toBe("ready");
    expect(m.count("")).toBe(1);

    await advance(DELAY_MS - 1);
    expect(m.count("")).toBe(1);
    await advance(1);
    await settle();
    expect(m.count("")).toBe(2);

    await advance(LONG_MS);
    expect(m.count("")).toBe(2);
    expect(m.count("/cost")).toBe(1);
    expect(m.count("/record")).toBe(1);
    expect(m.calls).toHaveLength(6);
  });

  it("sends the second request with the signal of the run", async () => {
    const m = mockFetcher([() => session(null)]);
    await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    const signals = m.sessionSignals();
    expect(signals).toHaveLength(2);
    expect(signals[1]).toBe(signals[0]);
    expect(signals[1]!.aborted).toBe(false);
  });

  it.each([
    ["ok", OK_SUMMARY],
    ["failed", FAILED_SUMMARY],
    ["skipped", SKIPPED_SUMMARY],
  ])("replaces the session state by the second body with a summary of status %s, keeps the record, and loads the cost again one time", async (_status, summary) => {
    const m = mockFetcher([() => session(null), () => session(summary)]);
    const { result, states } = await loadHook(m.fetcher);
    const before = result.current;
    expect(before.session).toEqual({ kind: "loaded", data: { ...INSPECTOR_SESSION, summary: null } });

    await advance(DELAY_MS);
    await settle();
    expect(result.current.session).toEqual({ kind: "loaded", data: { ...INSPECTOR_SESSION, summary } });
    expect(result.current.record).toBe(before.record);
    expect(result.current.cost).toEqual(before.cost);
    // The page never goes back to the state loading.
    expect((states as Array<{ kind: string }>).slice(states.indexOf(before.session)).every((s) => s.kind === "loaded")).toBe(true);

    await advance(LONG_MS);
    expect(m.count("")).toBe(2);
    expect(m.count("/cost")).toBe(2);
    expect(m.count("/record")).toBe(1);
  });

  it.each<[string, () => Answer]>([
    ["HTTP 500", () => response(500, { error: "internal" })],
    ["HTTP 404", () => response(404, { error: "not_found" })],
    ["HTTP 401", () => response(401, { error: "invalid_session_token" })],
    ["a rejected request", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a body that the schema rejects", () => response(200, { session: "x" })],
    ["a body with summary null", () => session(null)],
    ["a body with no key summary", () => response(200, INSPECTOR_SESSION)],
  ])("changes no state and writes nothing to the console when the second request gets %s", async (_label, second) => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const m = mockFetcher([() => session(null), second]);
    const { result, states } = await loadHook(m.fetcher);
    const before = result.current;
    const renders = states.length;

    await advance(DELAY_MS);
    await settle();
    expect(m.count("")).toBe(2);
    await advance(LONG_MS);
    expect(m.count("")).toBe(2);
    expect(result.current.session).toBe(before.session);
    expect(result.current.record).toBe(before.record);
    expect(result.current.cost).toBe(before.cost);
    expect(states).toHaveLength(renders);
    expect(m.count("/cost")).toBe(1);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it.each<[string, () => Answer]>([
    ["a summary of status ok", () => session(OK_SUMMARY)],
    ["a summary of status failed", () => session(FAILED_SUMMARY)],
    ["a summary of status skipped", () => session(SKIPPED_SUMMARY)],
    ["a body with no key summary", () => response(200, INSPECTOR_SESSION)],
    ["HTTP 404", () => response(404, { error: "not_found" })],
    ["HTTP 500", () => response(500, { error: "internal" })],
  ])("sends no second request when the first request gets %s", async (_label, first) => {
    const m = mockFetcher([first]);
    await loadHook(m.fetcher);
    await advance(LONG_MS);
    await settle();
    expect(m.count("")).toBe(1);
  });

  it("does not wait for the cost or the record", async () => {
    const open = () => new Promise<SessionDataResponse>(() => {});
    const m = mockFetcher([() => session(null), () => session(OK_SUMMARY)], { "/cost": open, "/record": open });
    const { result } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    expect(m.count("")).toBe(2);
    expect(result.current.session).toEqual({ kind: "loaded", data: { ...INSPECTOR_SESSION, summary: OK_SUMMARY } });
    expect(result.current.cost).toEqual({ kind: "pending" });
    expect(result.current.record).toEqual({ kind: "pending" });
  });
});

describe("useInspectorData: the second cost request after a late summary", () => {
  const FIRST = COST_KNOWN;
  const SECOND = { ...COST_KNOWN, total_usd: 0.0031 };
  const ready = (cost: unknown) => ({ kind: "ready", cost });
  const lateSummary = [() => session(null), () => session(OK_SUMMARY)];

  /** The answers of /cost in sequence. */
  function costs(...answers: readonly (() => Answer)[]) {
    let used = 0;
    return { "/cost": () => answers[used++]!() };
  }

  it("shows the second cost in the place of the first, and never the state pending again", async () => {
    const second = deferred();
    const m = mockFetcher(lateSummary, costs(() => response(200, FIRST), () => second.promise));
    const { result } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    expect(result.current.session).toMatchObject({ data: { summary: OK_SUMMARY } });
    expect(result.current.cost).toEqual(ready(FIRST));
    second.resolve(response(200, SECOND));
    await settle();
    expect(result.current.cost).toEqual(ready(SECOND));
  });

  it.each<[string, () => Answer]>([
    ["HTTP 500", () => response(500, { error: "internal" })],
    ["HTTP 404", () => response(404, { error: "not_found" })],
    ["a rejected request", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a body that is no cost", () => response(200, { total: "x" })],
  ])("keeps the first cost when the second cost request gives %s", async (_label, second) => {
    const m = mockFetcher(lateSummary, costs(() => response(200, FIRST), second));
    const { result } = await loadHook(m.fetcher);
    const before = result.current.cost;
    await advance(DELAY_MS);
    await settle();
    expect(m.count("/cost")).toBe(2);
    expect(result.current.cost).toBe(before);
  });

  it("does not replace the second cost by a first cost that comes later", async () => {
    const first = deferred();
    const m = mockFetcher(lateSummary, costs(() => first.promise, () => response(200, SECOND)));
    const { result } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    expect(result.current.cost).toEqual(ready(SECOND));
    first.resolve(response(200, FIRST));
    await settle();
    expect(result.current.cost).toEqual(ready(SECOND));
  });

  it("shows a first cost that comes after a second cost request that failed", async () => {
    const first = deferred();
    const m = mockFetcher(lateSummary, costs(() => first.promise, () => response(500)));
    const { result } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    expect(result.current.cost).toEqual({ kind: "pending" });
    first.resolve(response(200, FIRST));
    await settle();
    expect(result.current.cost).toEqual(ready(FIRST));
  });

  it("aborts the open second cost request at unmount", async () => {
    const m = mockFetcher(lateSummary, costs(() => response(200, FIRST), () => deferred().promise));
    const { unmount } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    const { signal } = m.calls.filter((call) => call.path === "/cost")[1]!;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });
});

describe("useInspectorData: the stop of the second request (verifier, S3)", () => {
  it("sends no second request after an unmount at 2999 ms", async () => {
    const m = mockFetcher([() => session(null)]);
    const { unmount } = await loadHook(m.fetcher);
    await advance(DELAY_MS - 1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(LONG_MS);
    expect(m.count("")).toBe(1);
  });

  it("aborts an open second request at unmount, and its late result changes no state", async () => {
    const late = deferred();
    const m = mockFetcher([() => session(null), () => late.promise]);
    const { result, states, unmount } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    expect(m.count("")).toBe(2);
    expect(m.sessionSignals()[1]!.aborted).toBe(false);
    const before = result.current;
    const renders = states.length;

    unmount();
    expect(m.sessionSignals()[1]!.aborted).toBe(true);
    late.resolve(session(OK_SUMMARY));
    await settle();
    expect(result.current).toBe(before);
    expect(states).toHaveLength(renders);
  });

  it("clears the timer of the old run at a reload, and the new run sends a maximum of 1 second request", async () => {
    const m = mockFetcher([() => session(null)]);
    const { result } = await loadHook(m.fetcher);
    await advance(2000);
    act(() => {
      result.current.reload();
    });
    await settle();
    expect(m.count("")).toBe(2);
    // 3500 ms after the first load, and 1500 ms after the reload: the old timer sends nothing.
    await advance(1500);
    expect(m.count("")).toBe(2);
    // 3000 ms after the reload.
    await advance(1500);
    await settle();
    expect(m.count("")).toBe(3);
    await advance(LONG_MS);
    expect(m.count("")).toBe(3);
    // 1 cost request for each run.
    expect(m.count("/cost")).toBe(2);
  });

  it("does not show a late second result of the old run after a reload", async () => {
    const late = deferred();
    const m = mockFetcher([() => session(null), () => late.promise, () => session(FAILED_SUMMARY)]);
    const { result } = await loadHook(m.fetcher);
    await advance(DELAY_MS);
    await settle();
    act(() => {
      result.current.reload();
    });
    await settle();
    expect(m.sessionSignals().map((signal) => signal.aborted)).toEqual([true, true, false]);
    late.resolve(session(OK_SUMMARY));
    await settle();
    expect(result.current.session).toEqual({ kind: "loaded", data: { ...INSPECTOR_SESSION, summary: FAILED_SUMMARY } });
  });

  it("clears the timer when the fetcher changes", async () => {
    const a = mockFetcher([() => session(null)]);
    const b = mockFetcher([() => session(OK_SUMMARY)]);
    const { rerender } = await loadHook(a.fetcher);
    await advance(1000);
    rerender({ f: b.fetcher });
    await settle();
    await advance(LONG_MS);
    expect(a.count("")).toBe(1);
    expect(b.count("")).toBe(1);
  });
});
