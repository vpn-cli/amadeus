// Locked test of the verifier (run 20261228-1747-inspsum, subtask S4).
// It tests the DOM contract of the part "Summary and cost" of the inspector page in the plan.
// The page gets a mocked SessionDataFetcher (vi.fn): no network. The worker copies this file into the
// work tree and does not change it.
import type { GetSessionResponse } from "@amadeus/protocol";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { COST_KNOWN, COST_UNKNOWN } from "../components/CallCost.fixtures.js";
import { FAILED_SUMMARY, OK_SUMMARY, UNSAFE_SUMMARY } from "../components/CallSummary.fixtures.js";
import { INSPECTOR_RECORD, INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { InspectorPage } from "./InspectorPage.js";
import type { ObjectUrlPort } from "./useInspectorData.js";

const ID = INSPECTOR_SESSION_ID;
const MIC = new Blob(["mic"], { type: "audio/wav" });
const AGENT = new Blob(["agent"], { type: "audio/wav" });

type Answer = SessionDataResponse | "pending" | "reject";

function response(status: number, body: unknown = null, blob: Blob = new Blob()): SessionDataResponse {
  return { status, json: async () => body, blob: async () => blob };
}

function json(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function withSummary(summary: GetSessionResponse["summary"]): GetSessionResponse {
  return { ...INSPECTOR_SESSION, summary };
}

/** A mocked fetcher: one answer for each path. A path with no answer gives a rejection. */
function mockFetcher(answers: Partial<Record<SessionDataPath, Answer>>) {
  const fetcher = vi.fn<SessionDataFetcher>((path) => {
    const answer = answers[path];
    if (answer === undefined || answer === "reject") {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    if (answer === "pending") {
      return new Promise<never>(() => {});
    }
    return Promise.resolve(answer);
  });
  return { fetcher, paths: () => fetcher.mock.calls.map((c) => c[0]) };
}

function answers(session: unknown, cost: Answer, record: "full" | "none" = "none"): Partial<Record<SessionDataPath, Answer>> {
  return {
    "": session === null ? response(404, { error: "not_found" }) : response(200, json(session)),
    "/cost": cost,
    ...(record === "full"
      ? {
          "/record": response(200, json(INSPECTOR_RECORD)),
          "/record/mic.wav": response(200, null, MIC),
          "/record/agent.wav": response(200, null, AGENT),
        }
      : { "/record": response(404, { error: "not_found" }) }),
  };
}

function port(): ObjectUrlPort {
  return {
    create: vi.fn((blob: Blob) => (blob === MIC ? "blob:mic" : "blob:agent")),
    revoke: vi.fn<(url: string) => void>(),
  };
}

function renderPage(sessionId: string, fetcher: SessionDataFetcher) {
  return render(
    <InspectorPage sessionId={sessionId} fetcher={fetcher} onClose={() => {}} closeLabel="Back to the call" objectUrls={port()} />,
  );
}

function all(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function one(root: ParentNode, testId: string): HTMLElement {
  const found = all(root, testId);
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function text(el: Element): string {
  return (el.textContent ?? "").trim();
}

async function waitForCostState(state: string): Promise<HTMLElement> {
  await waitFor(() => expect(one(document, "inspector-cost").getAttribute("data-cost-state")).toBe(state));
  return one(document, "inspector-cost");
}

/** True when a comes before b in the document. */
function before(a: Element, b: Element): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("InspectorPage: summary and cost (verifier, S4)", () => {
  it("shows the section Summary and cost with summary null: the short line and no call-summary", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(null), response(200, json(COST_KNOWN))));
    renderPage(ID, fetcher);
    await waitForCostState("ready");
    const section = one(document, "inspector-summary-cost");
    expect(section.tagName).toBe("SECTION");
    expect(section.getAttribute("aria-labelledby")).toBe("inspector-summary-cost-heading");
    const heading = section.querySelector("#inspector-summary-cost-heading");
    expect(heading?.tagName).toBe("H2");
    expect(text(heading as Element)).toBe("Summary and cost");
    const summary = one(section, "inspector-summary");
    expect(text(one(summary, "inspector-summary-none"))).toBe("No summary is stored for this call");
    expect(one(summary, "inspector-summary-none").tagName).toBe("P");
    expect(all(document, "call-summary")).toHaveLength(0);
    expect(one(section, "inspector-cost").contains(one(document, "call-cost"))).toBe(true);
  });

  it("shows the short line when the session body has no key summary (summary undefined)", async () => {
    const { fetcher } = mockFetcher(answers(INSPECTOR_SESSION, response(404, { error: "not_found" })));
    renderPage(ID, fetcher);
    await waitForCostState("none");
    expect(text(one(document, "inspector-summary-none"))).toBe("No summary is stored for this call");
    expect(all(document, "call-summary")).toHaveLength(0);
  });

  it("shows the stored summary ok with the CallSummary component in the summary part", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(OK_SUMMARY), response(200, json(COST_KNOWN))));
    renderPage(ID, fetcher);
    await waitForCostState("ready");
    const summary = one(document, "inspector-summary");
    const view = one(summary, "call-summary");
    expect(view.getAttribute("data-status")).toBe("ok");
    expect(text(one(view, "call-summary-intent"))).toBe(OK_SUMMARY.intent);
    expect(all(document, "inspector-summary-none")).toHaveLength(0);
    expect(all(document, "call-summary")).toHaveLength(1);
  });

  it("shows the status line of a failed summary", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(FAILED_SUMMARY), response(200, json(COST_KNOWN))));
    renderPage(ID, fetcher);
    await waitForCostState("ready");
    const view = one(one(document, "inspector-summary"), "call-summary");
    expect(view.getAttribute("data-status")).toBe("failed");
    expect(text(one(view, "call-summary-status-line"))).toBe("Summary failed: the model did not reply in time.");
  });

  it("shows the cost known: the total, the cost for each minute and 3 rows", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(OK_SUMMARY), response(200, json(COST_KNOWN))));
    renderPage(ID, fetcher);
    const cost = await waitForCostState("ready");
    expect(text(one(cost, "call-cost-total"))).toBe("0.002229 USD");
    expect(text(one(cost, "call-cost-per-minute"))).toBe("0.023259 USD");
    expect(all(cost, "call-cost-line")).toHaveLength(3);
    expect(all(cost, "inspector-cost-loading")).toHaveLength(0);
    expect(all(cost, "inspector-cost-none")).toHaveLength(0);
    expect(all(cost, "inspector-cost-error")).toHaveLength(0);
  });

  it("shows the cost unknown in plain words", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(OK_SUMMARY), response(200, json(COST_UNKNOWN))));
    renderPage(ID, fetcher);
    const cost = await waitForCostState("ready");
    expect(text(one(cost, "call-cost-total"))).toBe("unknown: no price for an adapter of this call");
    expect(all(cost, "call-cost-line-cost").map(text)).toEqual([
      "unknown: no price for this adapter",
      "unknown: no price for this adapter",
      "unknown: no price for this adapter",
    ]);
  });

  it("shows the cost 404 as none, and the rest of the page loads", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(OK_SUMMARY), response(404, { error: "not_found" })));
    renderPage(ID, fetcher);
    const cost = await waitForCostState("none");
    expect(text(one(cost, "inspector-cost-none"))).toBe("The server has no cost for this call");
    expect(all(document, "call-cost")).toHaveLength(0);
    expect(all(document, "inspector-turn")).toHaveLength(6);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it.each([
    ["a cost failure with HTTP 500", response(500, { error: "internal" }) as Answer, "No cost. The cost did not load (HTTP 500)."],
    ["a cost failure with a rejected request", "reject" as Answer, "No cost. The cost did not load."],
    ["a cost failure with an unreadable body", response(200, { lines: "x" }) as Answer, "No cost. The page cannot read the cost."],
  ])("shows %s, the 6 turns and no alert", async (_label, answer, expected) => {
    const { fetcher } = mockFetcher(answers(withSummary(OK_SUMMARY), answer));
    renderPage(ID, fetcher);
    const cost = await waitForCostState("failed");
    expect(text(one(cost, "inspector-cost-error"))).toBe(expected);
    expect(all(document, "call-cost")).toHaveLength(0);
    expect(all(document, "inspector-turn")).toHaveLength(6);
    expect(one(document, "call-summary").getAttribute("data-status")).toBe("ok");
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("shows the cost pending while /cost does not answer, and the summary and the turns load", async () => {
    const { fetcher } = mockFetcher(answers(withSummary(OK_SUMMARY), "pending"));
    renderPage(ID, fetcher);
    await waitFor(() => expect(all(document, "inspector-turn")).toHaveLength(6));
    const cost = one(document, "inspector-cost");
    expect(cost.getAttribute("data-cost-state")).toBe("pending");
    const loading = one(cost, "inspector-cost-loading");
    expect(text(loading)).toBe("Loading the cost");
    expect(loading.getAttribute("role")).toBe("status");
    expect(one(document, "call-summary").getAttribute("data-status")).toBe("ok");
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("sends no request for the summary, and puts the part after the call facts and before the replay and the turns", async () => {
    const { fetcher, paths } = mockFetcher(answers(withSummary(OK_SUMMARY), response(200, json(COST_KNOWN)), "full"));
    renderPage(ID, fetcher);
    await waitForCostState("ready");
    await waitFor(() => expect(all(document, "call-replay")).toHaveLength(1));
    expect(paths()).toEqual(["", "/cost", "/record", "/record/mic.wav", "/record/agent.wav"]);
    const info = one(document, "inspector-call-info");
    const part = one(document, "inspector-summary-cost");
    expect(before(info, part)).toBe(true);
    expect(before(part, one(document, "call-replay"))).toBe(true);
    expect(before(part, one(document, "inspector-call-errors"))).toBe(true);
    const turnsHeading = document.querySelector("#inspector-turns-heading") as Element;
    expect(before(part, turnsHeading)).toBe(true);
    expect(before(part, all(document, "inspector-turn")[0] as Element)).toBe(true);
  });

  it("shows text that looks like HTML in the summary and the cost as text only", async () => {
    const unsafeCost = { ...COST_KNOWN, lines: [{ ...COST_KNOWN.lines[1]!, adapter: '<img src="y" onerror="alert(2)">', model: "<b>m</b>" }] };
    const { fetcher } = mockFetcher(answers(withSummary(UNSAFE_SUMMARY), response(200, json(unsafeCost))));
    renderPage(ID, fetcher);
    await waitForCostState("ready");
    expect(text(one(document, "call-cost-line-name"))).toBe('<img src="y" onerror="alert(2)"> <b>m</b>');
    expect(text(one(document, "call-summary-intent"))).toBe(UNSAFE_SUMMARY.intent);
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(document.querySelectorAll("b")).toHaveLength(0);
  });

  it.each([
    ["not_found", answers(null, response(200, json(COST_KNOWN))), ID],
    ["error", { "": response(500, { error: "x" }), "/cost": response(200, json(COST_KNOWN)) }, ID],
    ["malformed_id", answers(INSPECTOR_SESSION, response(200, json(COST_KNOWN))), "abc"],
  ] as const)("shows no part Summary and cost in the state %s", async (state, routes, sessionId) => {
    const { fetcher, paths } = mockFetcher(routes as Partial<Record<SessionDataPath, Answer>>);
    renderPage(sessionId, fetcher);
    await waitFor(() => expect(one(document, "inspector-page").getAttribute("data-state")).toBe(state));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(all(document, "inspector-summary-cost")).toHaveLength(0);
    expect(all(document, "inspector-cost")).toHaveLength(0);
    expect(paths().includes("/cost")).toBe(false);
  });

  it("shows no part Summary and cost in the state loading", () => {
    const { fetcher } = mockFetcher({ "": "pending" });
    renderPage(ID, fetcher);
    expect(one(document, "inspector-page").getAttribute("data-state")).toBe("loading");
    expect(all(document, "inspector-summary-cost")).toHaveLength(0);
  });
});
