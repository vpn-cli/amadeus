// @vitest-environment node
// Locked test of the verifier (run 20261228-1747-inspsum, subtask S3).
// It tests the interfaces of the plan: the path "/cost" of session-data.ts and loadCallCost of load.ts.
// The worker copies this file into the work tree and does not change it.
import { describe, expect, it, vi } from "vitest";
import {
  SESSION_DATA_PATHS,
  buildSessionDataUrl,
  type SessionDataFetcher,
  type SessionDataResponse,
} from "../call/session-data.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import { INSPECTOR_SESSION_ID } from "./fixtures.js";
import { loadCallCost, type CallCostLoadResult } from "./load.js";

const ID = INSPECTOR_SESSION_ID;
const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";
const NO_ANSWER = "The cost did not load.";
const UNREADABLE = "The page cannot read the cost.";

function response(status: number, body: unknown = null): SessionDataResponse {
  return { status, json: async () => body, blob: async () => new Blob() };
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

/** A fetcher that gives one answer for each call: a response, or a rejection with the error. */
function fetcherOf(answer: SessionDataResponse | Error) {
  return vi.fn<SessionDataFetcher>(async () => {
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
}

function knownJson(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(COST_KNOWN)) as Record<string, unknown>;
}

describe("session-data: the path /cost (verifier, S3)", () => {
  it("has the 5 data paths, with /cost at the end, in a frozen list", () => {
    expect(SESSION_DATA_PATHS).toEqual(["", "/record", "/record/mic.wav", "/record/agent.wav", "/cost"]);
    expect(Object.isFrozen(SESSION_DATA_PATHS)).toBe(true);
  });

  it("gives the URL of /cost with no token and with the encoded token", () => {
    expect(buildSessionDataUrl(ID, "/cost", null)).toBe(`/sessions/${ID}/cost`);
    expect(buildSessionDataUrl(ID, "/cost", TOKEN)).toBe(`/sessions/${ID}/cost?token=${ENCODED_TOKEN}`);
  });
});

describe("loadCallCost (verifier, S3)", () => {
  it("gives none and sends no request for a malformed session ID", async () => {
    const fetcher = fetcherOf(response(200, knownJson()));
    await expect(loadCallCost("not-an-id", fetcher, new AbortController().signal)).resolves.toEqual({ kind: "none" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("sends exactly 1 request with the path /cost and the given signal, and gives ready with the parsed body", async () => {
    const fetcher = fetcherOf(response(200, knownJson()));
    const signal = new AbortController().signal;
    const result = await loadCallCost(ID, fetcher, signal);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe("/cost");
    expect(fetcher.mock.calls[0]?.[1]).toBe(signal);
    expect(result).toEqual({ kind: "ready", cost: COST_KNOWN });
  });

  it("gives the result of parseCallCostBody: a key that the plan does not name is dropped", async () => {
    const raw = { ...knownJson(), llm_requests_without_usage: 1 };
    const result = await loadCallCost(ID, fetcherOf(response(200, raw)), new AbortController().signal);
    expect(result).toEqual({ kind: "ready", cost: COST_KNOWN });
  });

  it("compares the session ID in lower case", async () => {
    const raw = { ...knownJson(), session_id: ID.toUpperCase() };
    const upperBody = await loadCallCost(ID, fetcherOf(response(200, raw)), new AbortController().signal);
    expect(upperBody.kind).toBe("ready");
    const upperId = await loadCallCost(ID.toUpperCase(), fetcherOf(response(200, knownJson())), new AbortController().signal);
    expect(upperId.kind).toBe("ready");
  });

  const CASES: ReadonlyArray<readonly [string, SessionDataResponse | Error, CallCostLoadResult]> = [
    ["404", response(404, { error: "not_found" }), { kind: "none" }],
    ["400", response(400, { error: "bad_request" }), { kind: "failed", message: "The cost did not load (HTTP 400)." }],
    ["401", response(401, { error: "invalid_session_token" }), { kind: "failed", message: "The cost did not load (HTTP 401)." }],
    ["500", response(500, { error: "internal" }), { kind: "failed", message: "The cost did not load (HTTP 500)." }],
    ["503 cost_unavailable", response(503, { error: "cost_unavailable" }), { kind: "failed", message: "The cost did not load (HTTP 503)." }],
    ["a rejected fetcher", new TypeError("Failed to fetch"), { kind: "failed", message: NO_ANSWER }],
    ["an abort", new DOMException("The operation was aborted.", "AbortError"), { kind: "failed", message: NO_ANSWER }],
    ["200 and json() rejects", badJson(200), { kind: "failed", message: UNREADABLE }],
    ["200 with the body null", response(200, null), { kind: "failed", message: UNREADABLE }],
    ["200 with lines that is not an array", response(200, { ...knownJson(), lines: "x" }), { kind: "failed", message: UNREADABLE }],
    ["200 with a total_usd that is a string", response(200, { ...knownJson(), total_usd: "0.002229" }), { kind: "failed", message: UNREADABLE }],
    [
      "200 with the session_id of a different call",
      response(200, { ...knownJson(), session_id: "22222222-2222-4222-8222-222222222222" }),
      { kind: "failed", message: UNREADABLE },
    ],
  ];
  it.each(CASES)("gives the state of the plan for %s, and never rejects", async (_label, answer, expected) => {
    const fetcher = fetcherOf(answer);
    const result = await loadCallCost(ID, fetcher, new AbortController().signal);
    expect(result).toEqual(expected);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not reject when the fetcher throws before it gives a promise", async () => {
    const fetcher = vi.fn<SessionDataFetcher>(() => {
      throw new TypeError("sync failure");
    });
    const result = await loadCallCost(ID, fetcher, new AbortController().signal);
    expect(result.kind).toBe("failed");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
