// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { INSPECTOR_RECORD, INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import { loadCallRecord, loadSession } from "./load.js";
import { loadCallCost } from "./load.js";

type Answer = SessionDataResponse | Error;

function response(status: number, body: unknown = null, blob: Blob = new Blob()): SessionDataResponse {
  return {
    status,
    json: async () => body,
    blob: async () => blob,
  };
}

function badJson(status: number): SessionDataResponse {
  return {
    status,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
    blob: async () => new Blob(),
  };
}

function fakeFetcher(answers: Partial<Record<SessionDataPath, Answer>>) {
  const calls: SessionDataPath[] = [];
  const signals: AbortSignal[] = [];
  const fetcher = vi.fn<SessionDataFetcher>(async (path, signal) => {
    calls.push(path);
    signals.push(signal);
    const answer = answers[path];
    if (answer === undefined) {
      throw new Error(`no answer for the path ${JSON.stringify(path)}`);
    }
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  return { fetcher, calls, signals };
}

const signal = () => new AbortController().signal;
const ID = INSPECTOR_SESSION_ID;
const TOKEN_MESSAGE =
  "The server needs the session token of this call. Open the inspector from the call screen.";

describe("loadSession", () => {
  it("gives malformed_id for a malformed ID and does not call the fetcher", async () => {
    const { fetcher } = fakeFetcher({ "": response(200, INSPECTOR_SESSION) });
    await expect(loadSession("abc", fetcher, signal())).resolves.toEqual({ kind: "malformed_id" });
    expect(fetcher).toHaveBeenCalledTimes(0);
  });

  it("calls the fetcher one time with the path '' and the given signal", async () => {
    const { fetcher, calls, signals } = fakeFetcher({ "": response(200, INSPECTOR_SESSION) });
    const given = signal();
    await loadSession(ID, fetcher, given);
    expect(calls).toEqual([""]);
    expect(signals[0]).toBe(given);
  });

  it("gives loaded for 200 with a saved session", async () => {
    const { fetcher } = fakeFetcher({ "": response(200, INSPECTOR_SESSION) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({ kind: "loaded", data: INSPECTOR_SESSION });
  });

  it("gives an error for 200 with a body that the schema rejects", async () => {
    const { fetcher } = fakeFetcher({ "": response(200, { session: { id: ID }, transcript: "none" }) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({
      kind: "error",
      status: 200,
      message: "The page cannot read the saved session.",
    });
  });

  it("gives an error for 200 when json() rejects", async () => {
    const { fetcher } = fakeFetcher({ "": badJson(200) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({
      kind: "error",
      status: 200,
      message: "The page cannot read the saved session.",
    });
  });

  it("gives not_found for 404", async () => {
    const { fetcher } = fakeFetcher({ "": response(404, { error: "not_found" }) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({ kind: "not_found" });
  });

  it("gives malformed_id for 400", async () => {
    const { fetcher } = fakeFetcher({ "": response(400, { error: "bad_request" }) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({ kind: "malformed_id" });
  });

  it("gives the message of the session token for 401", async () => {
    const { fetcher } = fakeFetcher({ "": response(401, { error: "invalid_session_token" }) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({
      kind: "error",
      status: 401,
      message: TOKEN_MESSAGE,
    });
  });

  it.each([429, 500, 503])("gives the HTTP status in the message for %d", async (status) => {
    const { fetcher } = fakeFetcher({ "": response(status, { error: "x" }) });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({
      kind: "error",
      status,
      message: `The server gave an error (HTTP ${status}).`,
    });
  });

  it("gives status null and 'The server did not answer.' when the fetcher rejects", async () => {
    const { fetcher } = fakeFetcher({ "": new TypeError("Failed to fetch") });
    await expect(loadSession(ID, fetcher, signal())).resolves.toEqual({
      kind: "error",
      status: null,
      message: "The server did not answer.",
    });
  });
});

describe("loadCallRecord", () => {
  const MIC = new Blob(["mic"], { type: "audio/wav" });
  const AGENT = new Blob(["agent"], { type: "audio/wav" });

  it("gives none for 404 after exactly 1 call", async () => {
    const { fetcher, calls } = fakeFetcher({ "/record": response(404, { error: "not_found" }) });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({ kind: "none" });
    expect(calls).toEqual(["/record"]);
  });

  it("gives ready with the 2 blobs, in the call order /record, mic, agent, with the given signal", async () => {
    const { fetcher, calls, signals } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(200, null, MIC),
      "/record/agent.wav": response(200, null, AGENT),
    });
    const given = signal();
    const result = await loadCallRecord(ID, fetcher, given);
    expect(result).toEqual({ kind: "ready", manifest: INSPECTOR_RECORD, mic: MIC, agent: AGENT });
    if (result.kind !== "ready") {
      throw new Error("expected ready");
    }
    expect(result.mic).toBe(MIC);
    expect(result.agent).toBe(AGENT);
    expect(calls).toEqual(["/record", "/record/mic.wav", "/record/agent.wav"]);
    expect(signals.every((s) => s === given)).toBe(true);
  });

  it("compares the session_id of the manifest in lower case", async () => {
    const { fetcher } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(200, null, MIC),
      "/record/agent.wav": response(200, null, AGENT),
    });
    const result = await loadCallRecord(ID.toUpperCase(), fetcher, signal());
    expect(result.kind).toBe("ready");
  });

  it("gives the failed result for a manifest that the parser rejects, after exactly 1 call", async () => {
    const { fetcher, calls } = fakeFetcher({ "/record": response(200, { ...INSPECTOR_RECORD, version: 2 }) });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The page cannot read the audio record.",
    });
    expect(calls).toEqual(["/record"]);
  });

  it("gives the failed result when json() rejects, after exactly 1 call", async () => {
    const { fetcher, calls } = fakeFetcher({ "/record": badJson(200) });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The page cannot read the audio record.",
    });
    expect(calls).toEqual(["/record"]);
  });

  it("gives the failed result for a manifest of a different session_id, after exactly 1 call", async () => {
    const { fetcher, calls } = fakeFetcher({
      "/record": response(200, { ...INSPECTOR_RECORD, session_id: "22222222-2222-4222-8222-222222222222" }),
    });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The page cannot read the audio record.",
    });
    expect(calls).toEqual(["/record"]);
  });

  it("gives the HTTP status for 500 on /record", async () => {
    const { fetcher, calls } = fakeFetcher({ "/record": response(500, { error: "x" }) });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The audio record did not load (HTTP 500).",
    });
    expect(calls).toEqual(["/record"]);
  });

  it("gives 'The audio record did not load.' when the fetcher rejects", async () => {
    const { fetcher } = fakeFetcher({ "/record": new TypeError("Failed to fetch") });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The audio record did not load.",
    });
  });

  it("gives ready with mic null for mic 404 and agent 200", async () => {
    const { fetcher } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(404),
      "/record/agent.wav": response(200, null, AGENT),
    });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "ready",
      manifest: INSPECTOR_RECORD,
      mic: null,
      agent: AGENT,
    });
  });

  it("gives none when the 2 WAV files give 404", async () => {
    const { fetcher } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(404),
      "/record/agent.wav": response(404),
    });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({ kind: "none" });
  });

  it("gives the failed result with the HTTP status for mic 500", async () => {
    const { fetcher } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(500),
      "/record/agent.wav": response(200, null, AGENT),
    });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The audio record did not load (HTTP 500).",
    });
  });

  it("gives the failed result of the mic file when the 2 files fail", async () => {
    const { fetcher } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(503),
      "/record/agent.wav": new TypeError("Failed to fetch"),
    });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The audio record did not load (HTTP 503).",
    });
  });

  it("gives 'The audio record did not load.' when the agent request rejects", async () => {
    const { fetcher } = fakeFetcher({
      "/record": response(200, INSPECTOR_RECORD),
      "/record/mic.wav": response(200, null, MIC),
      "/record/agent.wav": new TypeError("Failed to fetch"),
    });
    await expect(loadCallRecord(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: "The audio record did not load.",
    });
  });
});

describe("loadCallCost", () => {
  const COST_NO_ANSWER = "The cost did not load.";
  const COST_UNREADABLE = "The page cannot read the cost.";
  const costJson = (): Record<string, unknown> => JSON.parse(JSON.stringify(COST_KNOWN)) as Record<string, unknown>;

  it("gives none for a malformed ID and does not call the fetcher", async () => {
    const { fetcher } = fakeFetcher({ "/cost": response(200, costJson()) });
    await expect(loadCallCost("abc", fetcher, signal())).resolves.toEqual({ kind: "none" });
    expect(fetcher).toHaveBeenCalledTimes(0);
  });

  it("calls the fetcher one time with the path '/cost' and the given signal", async () => {
    const { fetcher, calls, signals } = fakeFetcher({ "/cost": response(200, costJson()) });
    const given = signal();
    await loadCallCost(ID, fetcher, given);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["/cost"]);
    expect(signals[0]).toBe(given);
  });

  it("gives ready with the parsed body for 200", async () => {
    const { fetcher } = fakeFetcher({ "/cost": response(200, costJson()) });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({ kind: "ready", cost: COST_KNOWN });
  });

  it("gives the failed result for 200 with a body that the parser rejects", async () => {
    const { fetcher, calls } = fakeFetcher({ "/cost": response(200, { ...costJson(), lines: "none" }) });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({ kind: "failed", message: COST_UNREADABLE });
    expect(calls).toEqual(["/cost"]);
  });

  it("gives the failed result for 200 when json() rejects", async () => {
    const { fetcher, calls } = fakeFetcher({ "/cost": badJson(200) });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({ kind: "failed", message: COST_UNREADABLE });
    expect(calls).toEqual(["/cost"]);
  });

  it("gives the failed result for 200 with the session_id of a different call", async () => {
    const { fetcher } = fakeFetcher({
      "/cost": response(200, { ...costJson(), session_id: "22222222-2222-4222-8222-222222222222" }),
    });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({ kind: "failed", message: COST_UNREADABLE });
  });

  it("compares the session_id of the body in lower case", async () => {
    const upperBody = fakeFetcher({ "/cost": response(200, { ...costJson(), session_id: ID.toUpperCase() }) });
    await expect(loadCallCost(ID, upperBody.fetcher, signal())).resolves.toEqual({
      kind: "ready",
      cost: { ...COST_KNOWN, session_id: ID.toUpperCase() },
    });
    const upperId = fakeFetcher({ "/cost": response(200, costJson()) });
    await expect(loadCallCost(ID.toUpperCase(), upperId.fetcher, signal())).resolves.toEqual({
      kind: "ready",
      cost: COST_KNOWN,
    });
  });

  it("gives none for 404 after exactly 1 call", async () => {
    const { fetcher, calls } = fakeFetcher({ "/cost": response(404, { error: "not_found" }) });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({ kind: "none" });
    expect(calls).toEqual(["/cost"]);
  });

  it.each([500, 503])("gives the failed result with the HTTP status for %d", async (status) => {
    const { fetcher, calls } = fakeFetcher({ "/cost": response(status, { error: "x" }) });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({
      kind: "failed",
      message: `The cost did not load (HTTP ${status}).`,
    });
    expect(calls).toEqual(["/cost"]);
  });

  it("gives 'The cost did not load.' when the fetcher rejects", async () => {
    const { fetcher } = fakeFetcher({ "/cost": new TypeError("Failed to fetch") });
    await expect(loadCallCost(ID, fetcher, signal())).resolves.toEqual({ kind: "failed", message: COST_NO_ANSWER });
  });
});
