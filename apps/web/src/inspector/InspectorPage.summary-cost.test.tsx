// The part "Summary and cost" of the inspector page. The page gets a mocked SessionDataFetcher (vi.fn),
// so the tests make no network request.
import type { GetSessionResponse } from "@amadeus/protocol";
import { cleanup, render, waitFor } from "@testing-library/react";
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { SUMMARY_REFETCH_DELAY_MS } from "../call/session-data.js";
import { COST_KNOWN, COST_UNKNOWN } from "../components/CallCost.fixtures.js";
import { OK_SUMMARY } from "../components/CallSummary.fixtures.js";
import { INSPECTOR_RECORD, INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { InspectorPage } from "./InspectorPage.js";
import type { ObjectUrlPort } from "./useInspectorData.js";

const MIC = new Blob(["mic"], { type: "audio/wav" });
const AGENT = new Blob(["agent"], { type: "audio/wav" });

type Answer = SessionDataResponse | "reject";

function reply(status: number, body: unknown = null, blob: Blob = new Blob()): SessionDataResponse {
  return { status, json: async () => JSON.parse(JSON.stringify(body)) as unknown, blob: async () => blob };
}

function sessionWith(summary: GetSessionResponse["summary"]): GetSessionResponse {
  return { ...INSPECTOR_SESSION, summary };
}

/** A fetcher with one answer for each path. A path with no answer, or "reject", gives a rejected promise. */
function fakeFetcher(answers: Partial<Record<SessionDataPath, Answer>>) {
  const fetcher = vi.fn<SessionDataFetcher>((path) => {
    const answer = answers[path];
    if (answer === undefined || answer === "reject") {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    return Promise.resolve(answer);
  });
  return fetcher;
}

function routes(
  summary: GetSessionResponse["summary"],
  cost: Answer,
  record: "full" | "none" = "none",
): Partial<Record<SessionDataPath, Answer>> {
  return {
    "": reply(200, sessionWith(summary)),
    "/cost": cost,
    ...(record === "full"
      ? {
          "/record": reply(200, INSPECTOR_RECORD),
          "/record/mic.wav": reply(200, null, MIC),
          "/record/agent.wav": reply(200, null, AGENT),
        }
      : { "/record": reply(404, { error: "not_found" }) }),
  };
}

function fakeUrls(): ObjectUrlPort {
  return {
    create: vi.fn((blob: Blob) => (blob === MIC ? "blob:mic" : "blob:agent")),
    revoke: vi.fn<(url: string) => void>(),
  };
}

function show(fetcher: SessionDataFetcher) {
  render(
    <InspectorPage
      sessionId={INSPECTOR_SESSION_ID}
      fetcher={fetcher}
      onClose={() => {}}
      closeLabel="Back to the call"
      objectUrls={fakeUrls()}
    />,
  );
}

function byTestId(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function single(root: ParentNode, testId: string): HTMLElement {
  const found = byTestId(root, testId);
  expect(found, `1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function textOf(el: Element): string {
  return (el.textContent ?? "").trim();
}

async function costPart(state: "ready" | "none" | "failed"): Promise<HTMLElement> {
  await waitFor(() => expect(single(document, "inspector-cost").getAttribute("data-cost-state")).toBe(state));
  return single(document, "inspector-cost");
}

afterEach(() => {
  cleanup();
});

describe("InspectorPage: the summary and the cost", () => {
  it("shows the short line when the summary is null", async () => {
    show(fakeFetcher(routes(null, reply(200, COST_KNOWN))));
    await costPart("ready");
    const summary = single(document, "inspector-summary");
    expect(textOf(single(summary, "inspector-summary-none"))).toBe("No summary is stored for this call");
    expect(byTestId(document, "call-summary")).toHaveLength(0);
  });

  it("shows the stored summary ok with CallSummary", async () => {
    show(fakeFetcher(routes(OK_SUMMARY, reply(200, COST_KNOWN))));
    await costPart("ready");
    const view = single(single(document, "inspector-summary"), "call-summary");
    expect(view.getAttribute("data-status")).toBe("ok");
    expect(textOf(single(view, "call-summary-intent"))).toBe(OK_SUMMARY.intent);
    expect(byTestId(document, "inspector-summary-none")).toHaveLength(0);
  });

  it("shows the cost known: the total, the cost for each minute and one row for each line", async () => {
    show(fakeFetcher(routes(OK_SUMMARY, reply(200, COST_KNOWN))));
    const cost = await costPart("ready");
    expect(cost.getAttribute("data-cost-state")).toBe("ready");
    expect(textOf(single(cost, "call-cost-total"))).toBe("0.002229 USD");
    expect(textOf(single(cost, "call-cost-per-minute"))).toBe("0.023259 USD");
    expect(byTestId(cost, "call-cost-line")).toHaveLength(3);
  });

  it("shows the cost unknown in plain words when no price entry exists", async () => {
    show(fakeFetcher(routes(OK_SUMMARY, reply(200, COST_UNKNOWN))));
    const cost = await costPart("ready");
    expect(textOf(single(cost, "call-cost-total"))).toBe("unknown: no price for an adapter of this call");
    const lineCosts = byTestId(cost, "call-cost-line-cost").map(textOf);
    expect(lineCosts).toHaveLength(3);
    for (const lineCost of lineCosts) {
      expect(lineCost).toBe("unknown: no price for this adapter");
    }
  });

  it("shows the cost 404 as no cost, and the rest of the page loads", async () => {
    show(fakeFetcher(routes(OK_SUMMARY, reply(404, { error: "not_found" }))));
    const cost = await costPart("none");
    expect(cost.getAttribute("data-cost-state")).toBe("none");
    expect(textOf(single(cost, "inspector-cost-none"))).toBe("The server has no cost for this call");
    expect(byTestId(document, "call-cost")).toHaveLength(0);
    expect(byTestId(document, "inspector-turn")).toHaveLength(6);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("shows a cost failure with HTTP 500, the 6 turns and no alert", async () => {
    show(fakeFetcher(routes(OK_SUMMARY, reply(500, { error: "internal" }))));
    const cost = await costPart("failed");
    expect(textOf(single(cost, "inspector-cost-error"))).toBe("No cost. The cost did not load (HTTP 500).");
    expect(byTestId(document, "call-cost")).toHaveLength(0);
    expect(byTestId(document, "inspector-turn")).toHaveLength(6);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("shows a cost failure with a rejected request, the 6 turns and no alert", async () => {
    show(fakeFetcher(routes(OK_SUMMARY, "reject")));
    const cost = await costPart("failed");
    expect(textOf(single(cost, "inspector-cost-error"))).toBe("No cost. The cost did not load.");
    expect(byTestId(document, "inspector-turn")).toHaveLength(6);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("sends no request for the summary, and puts the part between the call facts and the replay", async () => {
    const fetcher = fakeFetcher(routes(OK_SUMMARY, reply(200, COST_KNOWN), "full"));
    show(fetcher);
    await costPart("ready");
    await waitFor(() => expect(byTestId(document, "call-replay")).toHaveLength(1));
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(["", "/cost", "/record", "/record/mic.wav", "/record/agent.wav"]);
    const info = single(document, "inspector-call-info");
    const part = single(document, "inspector-summary-cost");
    const replay = single(document, "call-replay");
    expect(info.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(part.compareDocumentPosition(replay) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });
});

describe("InspectorPage: a summary that the server stores after the first load", () => {
  /** Moves the fake time, and lets the pending promises and the React updates run. */
  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("changes the line of no summary to the summary after the second body", async () => {
    vi.useFakeTimers();
    const answers = routes(null, reply(200, COST_KNOWN));
    const fetcher = fakeFetcher(answers);
    show(fetcher);
    await advance(0);
    const part = single(document, "inspector-summary");
    expect(textOf(single(part, "inspector-summary-none"))).toBe("No summary is stored for this call");
    expect(byTestId(document, "call-summary")).toHaveLength(0);

    answers[""] = reply(200, sessionWith(OK_SUMMARY));
    await advance(SUMMARY_REFETCH_DELAY_MS - 1);
    expect(byTestId(document, "inspector-summary-none")).toHaveLength(1);
    await advance(1);
    const view = single(single(document, "inspector-summary"), "call-summary");
    expect(view.getAttribute("data-status")).toBe("ok");
    expect(textOf(single(view, "call-summary-intent"))).toBe(OK_SUMMARY.intent);
    expect(byTestId(document, "inspector-summary-none")).toHaveLength(0);
    // The cost and the turns stay, and the page sent one second cost request.
    expect(textOf(single(document, "call-cost-total"))).toBe("0.002229 USD");
    expect(byTestId(document, "inspector-turn")).toHaveLength(6);
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(["", "/cost", "/record", "", "/cost"]);
  });
});
