// Locked test of the verifier (run 20261228-2250-webcost, subtask S3).
// It tests what a person sees when the server stores the summary after the first load of the inspector page.
// The worker copies this file into the work tree and does not change it. No network: the fetcher is a mock.
import type { GetSessionResponse } from "@amadeus/protocol";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import { OK_SUMMARY } from "../components/CallSummary.fixtures.js";
import { INSPECTOR_SESSION, INSPECTOR_SESSION_ID } from "./fixtures.js";
import { InspectorPage } from "./InspectorPage.js";

function response(status: number, body: unknown): SessionDataResponse {
  return { status, json: async () => body, blob: async () => new Blob() };
}

function session(summary: GetSessionResponse["summary"]): SessionDataResponse {
  return response(200, { ...INSPECTOR_SESSION, summary });
}

/** Renders the page. The first session body has summary null; `second` gives the second answer. */
async function openPage(second: () => Promise<SessionDataResponse>): Promise<{ readonly paths: SessionDataPath[] }> {
  const paths: SessionDataPath[] = [];
  const fetcher: SessionDataFetcher = async (path) => {
    paths.push(path);
    if (path === "/cost") {
      return response(200, COST_KNOWN);
    }
    if (path !== "") {
      return response(404, { error: "not_found" });
    }
    return paths.filter((p) => p === "").length === 1 ? session(null) : second();
  };
  render(
    <InspectorPage
      sessionId={INSPECTOR_SESSION_ID}
      fetcher={fetcher}
      onClose={() => {}}
      closeLabel="Back to the call"
      objectUrls={{ create: () => "blob:x", revoke: () => {} }}
    />,
  );
  await advance(0);
  return { paths };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function all(testId: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function textOf(testId: string): string {
  const found = all(testId);
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return (found[0]?.textContent ?? "").trim();
}

function expectLoadedPage(): void {
  expect(all("inspector-page")[0]?.getAttribute("data-state")).toBe("loaded");
  expect(all("inspector-turn")).toHaveLength(6);
  expect(textOf("call-cost-total")).toBe("0.002229 USD");
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("InspectorPage: a late summary (verifier, S3)", () => {
  it("shows the summary in the place of the line of no summary after 3000 ms, and keeps the turns and the cost", async () => {
    const { paths } = await openPage(async () => session(OK_SUMMARY));
    expectLoadedPage();
    expect(textOf("inspector-summary-none")).toBe("No summary is stored for this call");
    expect(all("call-summary")).toHaveLength(0);

    await advance(2999);
    expect(all("call-summary")).toHaveLength(0);
    await advance(1);
    await advance(0);
    expect(all("inspector-summary-none")).toHaveLength(0);
    expect(all("inspector-summary")[0]?.contains(all("call-summary")[0] ?? null)).toBe(true);
    expect(all("call-summary")[0]?.getAttribute("data-status")).toBe("ok");
    expect(textOf("call-summary-intent")).toBe(OK_SUMMARY.intent);
    expectLoadedPage();

    await advance(60_000);
    expect(paths.filter((p) => p === "")).toHaveLength(2);
    expect(paths.filter((p) => p === "/cost")).toHaveLength(1);
  });

  it.each<[string, () => Promise<SessionDataResponse>]>([
    ["a second body with summary null", async () => session(null)],
    ["HTTP 500", async () => response(500, { error: "internal" })],
    ["a rejected request", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("keeps the page and the line of no summary for %s, with no alert and no third request", async (_label, second) => {
    const { paths } = await openPage(second);
    await advance(3000);
    await advance(60_000);
    expect(paths.filter((p) => p === "")).toHaveLength(2);
    expect(textOf("inspector-summary-none")).toBe("No summary is stored for this call");
    expect(all("call-summary")).toHaveLength(0);
    expectLoadedPage();
  });
});
