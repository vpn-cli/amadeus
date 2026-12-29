import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beforeEach } from "vitest";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { SUMMARY_REFETCH_DELAY_MS } from "../call/session-data.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import { FAILED_SUMMARY, OK_SUMMARY, SKIPPED_SUMMARY } from "../components/CallSummary.fixtures.js";
import { INSPECTOR_RECORD, INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { browserObjectUrls, useInspectorData, type ObjectUrlPort } from "./useInspectorData.js";

const ID = INSPECTOR_SESSION_ID;
const MIC = new Blob(["mic"], { type: "audio/wav" });
const AGENT = new Blob(["agent"], { type: "audio/wav" });

function response(status: number, body: unknown = null, blob: Blob = new Blob()): SessionDataResponse {
  return { status, json: async () => body, blob: async () => blob };
}

interface Deferred {
  readonly promise: Promise<SessionDataResponse>;
  readonly resolve: (value: SessionDataResponse) => void;
}

function deferred(): Deferred {
  let resolve: (value: SessionDataResponse) => void = () => {};
  const promise = new Promise<SessionDataResponse>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type Answer = SessionDataResponse | Deferred;

/** A fake fetcher. Each path has a queue of answers; the last answer of a queue repeats. */
function fakeFetcher(answers: Partial<Record<SessionDataPath, Answer[]>>) {
  const calls: Array<{ path: SessionDataPath; signal: AbortSignal }> = [];
  const used = new Map<SessionDataPath, number>();
  const fetcher = vi.fn<SessionDataFetcher>((path, signal) => {
    calls.push({ path, signal });
    const queue = answers[path];
    if (queue === undefined || queue.length === 0) {
      return Promise.reject(new Error(`no answer for the path ${JSON.stringify(path)}`));
    }
    const index = Math.min(used.get(path) ?? 0, queue.length - 1);
    used.set(path, (used.get(path) ?? 0) + 1);
    const answer = queue[index] as Answer;
    return "promise" in answer ? answer.promise : Promise.resolve(answer);
  });
  const paths = () => calls.map((c) => c.path);
  return { fetcher, calls, paths };
}

function fakePort() {
  const create = vi.fn((blob: Blob) => (blob === MIC ? "blob:mic" : blob === AGENT ? "blob:agent" : "blob:other"));
  const revoke = vi.fn<(url: string) => void>();
  const port: ObjectUrlPort = { create, revoke };
  return { port, create, revoke };
}

const FULL_RECORD: Partial<Record<SessionDataPath, Answer[]>> = {
  "": [response(200, INSPECTOR_SESSION)],
  "/record": [response(200, INSPECTOR_RECORD)],
  "/record/mic.wav": [response(200, null, MIC)],
  "/record/agent.wav": [response(200, null, AGENT)],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useInspectorData", () => {
  it("gives loading and pending at the first render", () => {
    const gate = deferred();
    const { fetcher } = fakeFetcher({ "": [gate] });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    expect(result.current.session).toEqual({ kind: "loading" });
    expect(result.current.record).toEqual({ kind: "pending" });
  });

  it("gives a loaded session and a ready record with the 2 object URLs of the port", async () => {
    const { fetcher, paths, calls } = fakeFetcher(FULL_RECORD);
    const { port, create } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));

    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.session).toEqual({ kind: "loaded", data: INSPECTOR_SESSION });
    expect(result.current.record).toEqual({
      kind: "ready",
      manifest: INSPECTOR_RECORD,
      micUrl: "blob:mic",
      agentUrl: "blob:agent",
    });
    expect(create.mock.calls.map((c) => c[0])).toEqual([MIC, AGENT]);
    expect(paths()).toEqual(["", "/cost", "/record", "/record/mic.wav", "/record/agent.wav"]);
    const first = calls[0]!.signal;
    expect(calls.every((c) => c.signal === first)).toBe(true);
    expect(first.aborted).toBe(false);
  });

  it("gives a null URL for a WAV file that gives 404", async () => {
    const { fetcher } = fakeFetcher({ ...FULL_RECORD, "/record/mic.wav": [response(404)] });
    const { port, create } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.record).toEqual({
      kind: "ready",
      manifest: INSPECTOR_RECORD,
      micUrl: null,
      agentUrl: "blob:agent",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("gives record none and sends no record request when the session is not loaded", async () => {
    const { fetcher, paths } = fakeFetcher({ "": [response(404, { error: "not_found" })] });
    const { port, create } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.session.kind).toBe("not_found"));
    await waitFor(() => expect(result.current.record.kind).toBe("none"));
    expect(paths()).toEqual([""]);
    expect(create).not.toHaveBeenCalled();
  });

  it("gives malformed_id and record none with 0 requests for a malformed ID", async () => {
    const { fetcher } = fakeFetcher(FULL_RECORD);
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData("abc", fetcher, port));
    await waitFor(() => expect(result.current.session.kind).toBe("malformed_id"));
    await waitFor(() => expect(result.current.record.kind).toBe("none"));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("gives record failed with the message of the load", async () => {
    const { fetcher } = fakeFetcher({ ...FULL_RECORD, "/record": [response(500)] });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("failed"));
    expect(result.current.record).toEqual({
      kind: "failed",
      message: "The audio record did not load (HTTP 500).",
    });
    expect(result.current.session.kind).toBe("loaded");
  });

  it("aborts the signal and revokes each made URL one time at unmount", async () => {
    const { fetcher, calls } = fakeFetcher(FULL_RECORD);
    const { port, revoke } = fakePort();
    const { result, unmount } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(revoke).not.toHaveBeenCalled();

    unmount();

    expect(calls[0]!.signal.aborted).toBe(true);
    expect(revoke.mock.calls.map((c) => c[0]).sort()).toEqual(["blob:agent", "blob:mic"]);
  });

  it("aborts the signal of a request that is in progress at unmount", () => {
    const gate = deferred();
    const { fetcher, calls } = fakeFetcher({ "": [gate] });
    const { port } = fakePort();
    const { unmount } = renderHook(() => useInspectorData(ID, fetcher, port));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal.aborted).toBe(false);
    unmount();
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  it("makes no object URL for a result that comes after unmount", async () => {
    const micGate = deferred();
    const { fetcher, paths } = fakeFetcher({ ...FULL_RECORD, "/record/mic.wav": [micGate] });
    const { port, create, revoke } = fakePort();
    const { unmount } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(paths()).toContain("/record/mic.wav"));

    unmount();
    await act(async () => {
      micGate.resolve(response(200, null, MIC));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(create).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("reload gives loading and pending, aborts the old run and sends the session request again", async () => {
    const second = deferred();
    const { fetcher, calls, paths } = fakeFetcher({
      "": [response(500, { error: "x" }), second],
      "/record": [response(404)],
    });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.session.kind).toBe("error"));
    expect(result.current.session).toEqual({
      kind: "error",
      status: 500,
      message: "The server gave an error (HTTP 500).",
    });

    act(() => {
      result.current.reload();
    });

    expect(result.current.session).toEqual({ kind: "loading" });
    expect(result.current.record).toEqual({ kind: "pending" });
    await waitFor(() => expect(paths()).toEqual(["", ""]));
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.signal.aborted).toBe(false);

    await act(async () => {
      second.resolve(response(200, INSPECTOR_SESSION));
    });
    await waitFor(() => expect(result.current.session.kind).toBe("loaded"));
    await waitFor(() => expect(result.current.record.kind).toBe("none"));
  });

  it("keeps the identity of reload between renders", async () => {
    const { fetcher } = fakeFetcher({ "": [response(404)] });
    const { port } = fakePort();
    const { result, rerender } = renderHook(() => useInspectorData(ID, fetcher, port));
    const first = result.current.reload;
    await waitFor(() => expect(result.current.session.kind).toBe("not_found"));
    rerender();
    expect(result.current.reload).toBe(first);
  });

  it("sends no request for a new render with the same arguments", async () => {
    const { fetcher } = fakeFetcher(FULL_RECORD);
    const { port } = fakePort();
    const { result, rerender } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(fetcher).toHaveBeenCalledTimes(5);
    rerender();
    rerender();
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("starts a new run and cleans the old run when the fetcher changes", async () => {
    const a = fakeFetcher(FULL_RECORD);
    const b = fakeFetcher({ "": [response(404)] });
    const { port, revoke } = fakePort();
    const { result, rerender } = renderHook(
      ({ fetcher }: { fetcher: SessionDataFetcher }) => useInspectorData(ID, fetcher, port),
      { initialProps: { fetcher: a.fetcher } },
    );
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));

    rerender({ fetcher: b.fetcher });

    expect(a.calls[0]!.signal.aborted).toBe(true);
    expect(revoke.mock.calls.map((c) => c[0]).sort()).toEqual(["blob:agent", "blob:mic"]);
    await waitFor(() => expect(result.current.session.kind).toBe("not_found"));
    expect(b.paths()).toEqual([""]);
  });
});

describe("browserObjectUrls", () => {
  afterEach(() => {
    Reflect.deleteProperty(URL, "createObjectURL");
    Reflect.deleteProperty(URL, "revokeObjectURL");
  });

  it("calls URL.createObjectURL and URL.revokeObjectURL at the time of each call", () => {
    const createObjectURL = vi.fn<(blob: Blob) => string>(() => "blob:browser");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeObjectURL });

    expect(browserObjectUrls.create(MIC)).toBe("blob:browser");
    browserObjectUrls.revoke("blob:browser");

    expect(createObjectURL).toHaveBeenCalledWith(MIC);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:browser");
  });

  it("is the default port of the hook", async () => {
    const createObjectURL = vi.fn((blob: Blob) => (blob === MIC ? "blob:default-mic" : "blob:default-agent"));
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: vi.fn() });
    const { fetcher } = fakeFetcher(FULL_RECORD);
    const { result, unmount } = renderHook(() => useInspectorData(ID, fetcher));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.record).toMatchObject({ micUrl: "blob:default-mic", agentUrl: "blob:default-agent" });
    unmount();
  });
});

describe("useInspectorData: the cost", () => {
  const costJson = (): unknown => JSON.parse(JSON.stringify(COST_KNOWN)) as unknown;

  it("gives cost pending at the first render", () => {
    const gate = deferred();
    const { fetcher } = fakeFetcher({ "": [gate] });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    expect(result.current.cost).toEqual({ kind: "pending" });
  });

  it("gives cost ready for a /cost 200 with the body of the server", async () => {
    const { fetcher, paths } = fakeFetcher({ ...FULL_RECORD, "/cost": [response(200, costJson())] });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.cost.kind).toBe("ready"));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.cost).toEqual({ kind: "ready", cost: COST_KNOWN });
    expect(paths()).toEqual(["", "/cost", "/record", "/record/mic.wav", "/record/agent.wav"]);
  });

  it("gives cost none for a /cost 404, and the record loads as before", async () => {
    const { fetcher } = fakeFetcher({ ...FULL_RECORD, "/cost": [response(404, { error: "not_found" })] });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));
    expect(result.current.session.kind).toBe("loaded");
  });

  it("gives cost failed with the message of the load for a /cost 500", async () => {
    const { fetcher } = fakeFetcher({ ...FULL_RECORD, "/cost": [response(500, { error: "x" })] });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() =>
      expect(result.current.cost).toEqual({ kind: "failed", message: "The cost did not load (HTTP 500)." }),
    );
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
  });

  it("gives cost none and sends no /cost request when the session is not loaded", async () => {
    const { fetcher, paths } = fakeFetcher({
      "": [response(404, { error: "not_found" })],
      "/cost": [response(200, costJson())],
    });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.session.kind).toBe("not_found"));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));
    expect(paths()).toEqual([""]);
  });

  it("gives cost pending after reload, and then the cost of the new run", async () => {
    const { fetcher, paths } = fakeFetcher({
      "": [response(200, INSPECTOR_SESSION)],
      "/record": [response(404)],
      "/cost": [response(404, { error: "not_found" }), response(200, costJson())],
    });
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));

    act(() => {
      result.current.reload();
    });

    expect(result.current.cost).toEqual({ kind: "pending" });
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "ready", cost: COST_KNOWN }));
    expect(paths().filter((p) => p === "/cost")).toHaveLength(2);
  });
});

describe("useInspectorData: the second session request for a null summary", () => {
  const LONG_MS = 60_000;
  const costJson = (): unknown => JSON.parse(JSON.stringify(COST_KNOWN)) as unknown;
  const sessionWith = (summary: typeof OK_SUMMARY | null): SessionDataResponse =>
    response(200, { ...INSPECTOR_SESSION, summary });
  /** An answer that rejects, as a fetch with no connection does. */
  const rejected = (): Deferred => {
    const promise = Promise.reject<SessionDataResponse>(new TypeError("Failed to fetch"));
    promise.catch(() => {});
    return { promise, resolve: () => {} };
  };
  /** The full record, the cost, and the given answers of the session route in sequence. */
  const answersWith = (...sessions: Answer[]): Partial<Record<SessionDataPath, Answer[]>> => ({
    ...FULL_RECORD,
    "/cost": [response(200, costJson())],
    "": sessions,
  });
  const count = (paths: readonly SessionDataPath[], path: SessionDataPath): number =>
    paths.filter((p) => p === path).length;

  /** Moves the fake time, and lets the pending promises and the React updates run. */
  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends one second session request at 3000 ms, no third request and one cost request in all", async () => {
    const { fetcher, paths, calls } = fakeFetcher(answersWith(sessionWith(null)));
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(0);
    expect(SUMMARY_REFETCH_DELAY_MS).toBe(3000);
    expect(result.current.session.kind).toBe("loaded");
    expect(result.current.cost.kind).toBe("ready");
    expect(result.current.record.kind).toBe("ready");
    expect(count(paths(), "")).toBe(1);

    await advance(2999);
    expect(count(paths(), "")).toBe(1);
    await advance(1);
    expect(count(paths(), "")).toBe(2);

    await advance(LONG_MS);
    expect(count(paths(), "")).toBe(2);
    expect(count(paths(), "/cost")).toBe(1);
    expect(count(paths(), "/record")).toBe(1);
    expect(calls.every((c) => c.signal === calls[0]!.signal)).toBe(true);
  });

  it.each([
    ["ok", OK_SUMMARY],
    ["failed", FAILED_SUMMARY],
    ["skipped", SKIPPED_SUMMARY],
  ])("replaces the session state by a second body with a summary %s, and keeps the record and an equal cost", async (_status, summary) => {
    const { fetcher } = fakeFetcher(answersWith(sessionWith(null), sessionWith(summary)));
    const { port, create, revoke } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(0);
    const before = result.current;
    expect(before.session).toEqual({ kind: "loaded", data: { ...INSPECTOR_SESSION, summary: null } });

    await advance(SUMMARY_REFETCH_DELAY_MS);
    expect(result.current.session).toEqual({ kind: "loaded", data: { ...INSPECTOR_SESSION, summary } });
    expect(result.current.record).toBe(before.record);
    expect(result.current.cost).toEqual(before.cost);
    // The players keep their files: no new object URL, and no revoked one.
    expect(create).toHaveBeenCalledTimes(2);
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each<[string, () => Answer]>([
    ["HTTP 500", () => response(500, { error: "internal" })],
    ["HTTP 404", () => response(404, { error: "not_found" })],
    ["a rejected request", rejected],
    ["a body that the schema rejects", () => response(200, { session: "x" })],
    ["a body with summary null", () => sessionWith(null)],
    ["a body with no key summary", () => response(200, INSPECTOR_SESSION)],
  ])("keeps the same state when the second request gives %s", async (_label, second) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetcher, paths } = fakeFetcher(answersWith(sessionWith(null), second()));
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(0);
    const before = result.current;
    expect(before.session.kind).toBe("loaded");

    await advance(SUMMARY_REFETCH_DELAY_MS + LONG_MS);
    expect(count(paths(), "")).toBe(2);
    expect(result.current).toBe(before);
    expect(result.current.session.kind).toBe("loaded");
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each<[string, () => Answer]>([
    ["a summary ok", () => sessionWith(OK_SUMMARY)],
    ["a summary failed", () => sessionWith(FAILED_SUMMARY)],
    ["a summary skipped", () => sessionWith(SKIPPED_SUMMARY)],
    ["a body with no key summary", () => response(200, INSPECTOR_SESSION)],
    ["HTTP 404", () => response(404, { error: "not_found" })],
    ["HTTP 500", () => response(500, { error: "internal" })],
  ])("sends no second request when the first request gives %s", async (_label, first) => {
    const { fetcher, paths } = fakeFetcher(answersWith(first()));
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(0);
    expect(result.current.session.kind).not.toBe("loading");
    expect(vi.getTimerCount()).toBe(0);
    await advance(LONG_MS);
    expect(count(paths(), "")).toBe(1);
  });

  it("sends no second request after an unmount before 3000 ms", async () => {
    const { fetcher, paths } = fakeFetcher(answersWith(sessionWith(null)));
    const { port } = fakePort();
    const { unmount } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(2999);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(LONG_MS);
    expect(count(paths(), "")).toBe(1);
  });

  it("aborts the signal of an open second request at unmount, and its late result changes no state", async () => {
    const gate = deferred();
    const { fetcher, calls, paths } = fakeFetcher(answersWith(sessionWith(null), gate));
    const { port } = fakePort();
    const { result, unmount } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(SUMMARY_REFETCH_DELAY_MS);
    expect(count(paths(), "")).toBe(2);
    const second = calls.filter((c) => c.path === "")[1]!;
    expect(second.signal.aborted).toBe(false);
    const before = result.current;

    unmount();
    expect(second.signal.aborted).toBe(true);
    gate.resolve(sessionWith(OK_SUMMARY));
    await advance(LONG_MS);
    expect(result.current).toBe(before);
  });

  it("clears the timer of the old run at a reload before 3000 ms, and the new run sends one second request at most", async () => {
    const { fetcher, paths } = fakeFetcher(answersWith(sessionWith(null)));
    const { port } = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await advance(2000);
    act(() => {
      result.current.reload();
    });
    await advance(0);
    // The first request of the old run and the first request of the new run.
    expect(count(paths(), "")).toBe(2);

    // The time of the old timer goes by: 2000 + 2999 ms after the first load.
    await advance(2999);
    expect(count(paths(), "")).toBe(2);
    await advance(1);
    expect(count(paths(), "")).toBe(3);
    await advance(LONG_MS);
    expect(count(paths(), "")).toBe(3);
  });
});
