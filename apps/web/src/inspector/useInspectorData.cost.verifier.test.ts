// Locked test of the verifier (run 20261228-1747-inspsum, subtask S3).
// It tests the cost state of useInspectorData in the plan: pending, ready, none and failed, the request
// sequence, the separate publication of the cost and the record, and no result after an abort.
// The worker copies this file into the work tree and does not change it.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import { INSPECTOR_RECORD, INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { useInspectorData, type ObjectUrlPort } from "./useInspectorData.js";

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

/** A fake fetcher. Each path has a queue of answers; the last answer of a queue repeats. No answer: a rejection. */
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

function fakePort(): ObjectUrlPort {
  return {
    create: vi.fn((blob: Blob) => (blob === MIC ? "blob:mic" : blob === AGENT ? "blob:agent" : "blob:other")),
    revoke: vi.fn<(url: string) => void>(),
  };
}

const FULL: Partial<Record<SessionDataPath, Answer[]>> = {
  "": [response(200, INSPECTOR_SESSION)],
  "/record": [response(200, INSPECTOR_RECORD)],
  "/record/mic.wav": [response(200, null, MIC)],
  "/record/agent.wav": [response(200, null, AGENT)],
};

function costJson(): unknown {
  return JSON.parse(JSON.stringify(COST_KNOWN)) as unknown;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useInspectorData: the cost state (verifier, S3)", () => {
  it("gives cost pending at the first render", () => {
    const gate = deferred();
    const { fetcher } = fakeFetcher({ "": [gate] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    expect(result.current.cost).toEqual({ kind: "pending" });
  });

  it("gives cost ready with the body, in the request sequence of the plan, with the signal of the run", async () => {
    const { fetcher, calls, paths } = fakeFetcher({ ...FULL, "/cost": [response(200, costJson())] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.cost.kind).toBe("ready"));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.cost).toEqual({ kind: "ready", cost: COST_KNOWN });
    expect(result.current.session).toEqual({ kind: "loaded", data: INSPECTOR_SESSION });
    expect(paths()).toEqual(["", "/cost", "/record", "/record/mic.wav", "/record/agent.wav"]);
    const first = calls[0]!.signal;
    expect(calls.every((c) => c.signal === first)).toBe(true);
  });

  it("gives cost none for a /cost 404, and the record loads as before", async () => {
    const { fetcher } = fakeFetcher({ ...FULL, "/cost": [response(404, { error: "not_found" })] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));
    expect(result.current.session.kind).toBe("loaded");
  });

  it.each([
    [500, "The cost did not load (HTTP 500)."],
    [503, "The cost did not load (HTTP 503)."],
  ])("gives cost failed for a /cost %i", async (status, message) => {
    const { fetcher } = fakeFetcher({ ...FULL, "/cost": [response(status, { error: "x" })] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "failed", message }));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.session.kind).toBe("loaded");
  });

  it("gives cost failed for a rejected /cost request, and the record loads as before", async () => {
    const { fetcher } = fakeFetcher(FULL);
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "failed", message: "The cost did not load." }));
  });

  it.each([
    ["not_found", response(404, { error: "not_found" })],
    ["error", response(500, { error: "x" })],
  ] as const)("gives cost none and sends no /cost request for a session that is %s", async (kind, answer) => {
    const { fetcher, paths } = fakeFetcher({ "": [answer], "/cost": [response(200, costJson())] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.session.kind).toBe(kind));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));
    expect(paths()).toEqual([""]);
  });

  it("gives cost none and sends 0 requests for a malformed ID", async () => {
    const { fetcher } = fakeFetcher({ ...FULL, "/cost": [response(200, costJson())] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData("abc", fetcher, port));
    await waitFor(() => expect(result.current.session.kind).toBe("malformed_id"));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("publishes the record while the cost request does not answer (cost pending)", async () => {
    const gate = deferred();
    const { fetcher } = fakeFetcher({ ...FULL, "/cost": [gate] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("ready"));
    expect(result.current.session.kind).toBe("loaded");
    expect(result.current.cost).toEqual({ kind: "pending" });
    await act(async () => {
      gate.resolve(response(200, costJson()));
    });
    await waitFor(() => expect(result.current.cost.kind).toBe("ready"));
    expect(result.current.record.kind).toBe("ready");
  });

  it("publishes the cost while the record does not answer (record pending)", async () => {
    const gate = deferred();
    const { fetcher } = fakeFetcher({ ...FULL, "/record": [gate], "/cost": [response(200, costJson())] });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.cost.kind).toBe("ready"));
    expect(result.current.session.kind).toBe("loaded");
    expect(result.current.record).toEqual({ kind: "pending" });
  });

  it("gives cost pending after reload, and does not publish a cost of the old run", async () => {
    const oldCost = deferred();
    const { fetcher, calls, paths } = fakeFetcher({
      "": [response(200, INSPECTOR_SESSION)],
      "/record": [response(404)],
      "/cost": [oldCost, response(404, { error: "not_found" })],
    });
    const port = fakePort();
    const { result } = renderHook(() => useInspectorData(ID, fetcher, port));
    await waitFor(() => expect(result.current.record.kind).toBe("none"));
    expect(result.current.cost).toEqual({ kind: "pending" });

    act(() => {
      result.current.reload();
    });
    expect(result.current.cost).toEqual({ kind: "pending" });

    await waitFor(() => expect(paths().filter((p) => p === "/cost")).toHaveLength(2));
    await waitFor(() => expect(result.current.cost).toEqual({ kind: "none" }));
    const firstCost = calls.find((c) => c.path === "/cost");
    expect(firstCost?.signal.aborted).toBe(true);

    await act(async () => {
      oldCost.resolve(response(200, costJson()));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(result.current.cost).toEqual({ kind: "none" });
  });
});
