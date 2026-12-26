// Locked test of the verifier (run 20261226-0942-sumweb, subtask S3).
// It renders TranscriptView with fixed props. With summary null or with no key,
// the mount of CallSummary must add nothing to the DOM of transcript-section.
// The worker copies this file into the work tree and does not change it.
import type { GetSessionResponse } from "@amadeus/protocol";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  FAILED_SUMMARY,
  OK_SUMMARY,
  OK_SUMMARY_PLAIN,
  SKIPPED_SUMMARY,
  SUMMARY_SESSION_ID,
  sessionBody,
} from "./CallSummary.fixtures.js";
import type { SessionSummary } from "./CallSummary.js";
import { TranscriptView } from "./TranscriptView.js";

function renderView(data: GetSessionResponse | null): HTMLElement {
  const { container } = render(
    <TranscriptView
      sessionId={SUMMARY_SESSION_ID}
      endReason="user_end_call"
      status={data === null ? "idle" : "loaded"}
      data={data}
      error={null}
      onLoadTranscript={() => {}}
    />,
  );
  return container.querySelector<HTMLElement>('[data-testid="transcript-section"]') as HTMLElement;
}

function summaryElements(root: ParentNode): Element[] {
  return Array.from(root.querySelectorAll('[data-testid^="call-summary"]'));
}

function byTestId(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

/** The element `<div className="space-y-4 pt-2">` of the `{data && (...)}` block. */
function dataBlock(section: HTMLElement): HTMLElement {
  const list = section.querySelector('[data-testid="session-transcript"]') as HTMLElement;
  expect(list).not.toBeNull();
  const block = list.parentElement?.parentElement as HTMLElement;
  expect(block.className).toBe("space-y-4 pt-2");
  return block;
}

describe("TranscriptView (verifier: the summary of GET /sessions/:id)", () => {
  afterEach(() => {
    cleanup();
  });

  it("adds nothing to the view for summary null and for a body with no key summary", () => {
    const nullSection = renderView(sessionBody(null));
    const nullHtml = nullSection.innerHTML;
    expect(summaryElements(nullSection)).toHaveLength(0);
    expect(byTestId(nullSection, "session-transcript-item")).toHaveLength(2);
    expect(byTestId(nullSection, "session-metrics-row")).toHaveLength(1);
    const nullBlock = dataBlock(nullSection);
    expect(nullBlock.children).toHaveLength(2);
    expect(nullBlock.children[0]?.querySelector("h3")?.textContent).toContain("Saved Transcript");
    expect(nullSection.textContent?.toLowerCase()).not.toContain("summary");
    cleanup();

    const absentSection = renderView(sessionBody());
    expect(summaryElements(absentSection)).toHaveLength(0);
    expect(absentSection.innerHTML).toBe(nullHtml);
    expect(dataBlock(absentSection).children).toHaveLength(2);
  });

  it("shows an ok summary above the transcript, inside transcript-section", () => {
    const section = renderView(sessionBody(OK_SUMMARY));
    const summary = byTestId(section, "call-summary");
    expect(summary).toHaveLength(1);
    expect(summary[0]?.getAttribute("data-status")).toBe("ok");
    const block = dataBlock(section);
    expect(block.firstElementChild).toBe(summary[0]);
    const transcript = byTestId(section, "session-transcript")[0] as HTMLElement;
    expect(summary[0]!.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(byTestId(section, "call-summary-intent")[0]?.textContent).toBe("Check the status of two orders.");
    expect(byTestId(section, "call-summary-order-id").map((el) => el.textContent)).toEqual(["A1042", "B2077"]);
    expect(byTestId(section, "call-summary-order-status").map((el) => el.textContent)).toEqual([
      "shipped",
      "No status",
    ]);
    expect(byTestId(section, "call-summary-result")[0]?.textContent).toBe(
      "The agent gave the status of order A1042.",
    );
    expect(byTestId(section, "call-summary-follow-up")[0]?.textContent).toBe(
      "Send the tracking link for order B2077.",
    );
    expect(byTestId(section, "session-transcript-item")).toHaveLength(2);
  });

  it("shows only the intent and the result for no orders and no follow-up", () => {
    const section = renderView(sessionBody(OK_SUMMARY_PLAIN));
    expect(byTestId(section, "call-summary-row").map((row) => row.getAttribute("data-field"))).toEqual([
      "intent",
      "result",
    ]);
    expect(byTestId(section, "call-summary-orders")).toHaveLength(0);
    expect(byTestId(section, "call-summary-follow-up")).toHaveLength(0);
  });

  it.each<[string, SessionSummary, string]>([
    ["failed", FAILED_SUMMARY, "Summary failed: the model did not reply in time."],
    ["skipped", SKIPPED_SUMMARY, "Summary skipped: the call had no user turn."],
  ])("shows one status line for a %s summary", (status, summary, line) => {
    const section = renderView(sessionBody(summary));
    expect(byTestId(section, "call-summary")[0]?.getAttribute("data-status")).toBe(status);
    expect(byTestId(section, "call-summary-status-line").map((el) => el.textContent)).toEqual([line]);
    expect(byTestId(section, "call-summary-row")).toHaveLength(0);
    expect(byTestId(section, "session-transcript-item")).toHaveLength(2);
  });

  it("keeps one session-transcript-item for each transcript item", () => {
    const section = renderView(sessionBody(OK_SUMMARY));
    expect(byTestId(section, "session-transcript-item")).toHaveLength(2);
    expect(byTestId(section, "session-metrics-row")).toHaveLength(1);
  });
});
