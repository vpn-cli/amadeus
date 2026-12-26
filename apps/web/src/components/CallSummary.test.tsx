import { GetSessionResponseSchema } from "@amadeus/protocol";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CallSummary, summaryStatusLine, type SessionSummary } from "./CallSummary.js";
import {
  FAILED_SUMMARY,
  OK_SUMMARY,
  OK_SUMMARY_PLAIN,
  SKIPPED_SUMMARY,
  UNSAFE_SUMMARY,
  sessionBody,
} from "./CallSummary.fixtures.js";

function show(summary: SessionSummary | null | undefined) {
  return render(<CallSummary summary={summary} />);
}

function fieldsOf(container: HTMLElement): (string | null)[] {
  return Array.from(container.querySelectorAll('[data-testid="call-summary-row"]')).map((row) =>
    row.getAttribute("data-field"),
  );
}

describe("CallSummary", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders nothing for a null summary and for an undefined summary", () => {
    expect(show(null).container.innerHTML).toBe("");
    cleanup();
    expect(show(undefined).container.innerHTML).toBe("");
  });

  it("shows the intent, each order, the result and the follow-up of an ok summary", () => {
    const { container } = show(OK_SUMMARY);
    const section = screen.getByRole("region", { name: "Call summary" });
    expect(section.getAttribute("data-testid")).toBe("call-summary");
    expect(section.getAttribute("data-status")).toBe("ok");
    expect(within(section).getByRole("heading", { level: 3 }).textContent).toBe("Call summary");
    expect(fieldsOf(container)).toEqual(["intent", "orders", "result", "follow_up"]);
    expect(Array.from(section.querySelectorAll("dt")).map((dt) => dt.textContent)).toEqual([
      "Intent",
      "Orders",
      "Result",
      "Follow-up",
    ]);
    expect(screen.getByTestId("call-summary-intent").textContent).toBe(OK_SUMMARY.intent);
    expect(screen.getByTestId("call-summary-result").textContent).toBe(OK_SUMMARY.result);
    expect(screen.getByTestId("call-summary-follow-up").textContent).toBe(OK_SUMMARY.follow_up);

    const orders = within(screen.getByTestId("call-summary-orders")).getAllByRole("listitem");
    expect(orders).toHaveLength(2);
    expect(orders.map((li) => within(li).getByTestId("call-summary-order-id").textContent)).toEqual([
      "A1042",
      "B2077",
    ]);
    expect(orders.map((li) => within(li).getByTestId("call-summary-order-status").textContent)).toEqual([
      "shipped",
      "No status",
    ]);
    expect(screen.queryByTestId("call-summary-status-line")).toBeNull();
  });

  it("shows an ok summary with no orders and no follow-up with only the intent and the result", () => {
    const { container } = show(OK_SUMMARY_PLAIN);
    expect(fieldsOf(container)).toEqual(["intent", "result"]);
    expect(screen.queryByTestId("call-summary-orders")).toBeNull();
    expect(screen.queryByTestId("call-summary-order")).toBeNull();
    expect(screen.queryByTestId("call-summary-follow-up")).toBeNull();
    const text = screen.getByTestId("call-summary").textContent ?? "";
    expect(text).not.toContain("Orders");
    expect(text).not.toContain("Follow-up");
    expect(text).not.toContain("No status");
  });

  it("shows no orders row when orders is null", () => {
    const { container } = show({ ...OK_SUMMARY, orders: null });
    expect(fieldsOf(container)).toEqual(["intent", "result", "follow_up"]);
    expect(screen.queryByTestId("call-summary-orders")).toBeNull();
  });

  it("shows one status line and no field for a failed summary", () => {
    show({ ...OK_SUMMARY, status: "failed", reason: "timeout" });
    const section = screen.getByTestId("call-summary");
    expect(section.getAttribute("data-status")).toBe("failed");
    expect(section.getAttribute("aria-label")).toBe("Call summary");
    expect(section.children).toHaveLength(1);
    const line = screen.getByTestId("call-summary-status-line");
    expect(line.tagName).toBe("P");
    expect(line.getAttribute("data-reason")).toBe("timeout");
    expect(section.textContent).toBe("Summary failed: the model did not reply in time.");
    expect(screen.queryByRole("heading")).toBeNull();
    expect(section.querySelector("dl")).toBeNull();
    expect(screen.queryByTestId("call-summary-row")).toBeNull();
  });

  it("shows the fixed failed summary with its reason", () => {
    show(FAILED_SUMMARY);
    expect(screen.getByTestId("call-summary-status-line").textContent).toBe(
      "Summary failed: the model did not reply in time.",
    );
  });

  it("shows one status line and no field for a skipped summary", () => {
    show(SKIPPED_SUMMARY);
    const section = screen.getByTestId("call-summary");
    expect(section.getAttribute("data-status")).toBe("skipped");
    expect(section.children).toHaveLength(1);
    const line = screen.getByTestId("call-summary-status-line");
    expect(line.getAttribute("data-reason")).toBe("no_user_turn");
    expect(line.textContent).toBe("Summary skipped: the call had no user turn.");
    expect(section.textContent).toBe(line.textContent);
  });

  it("gives the status line of each reason and of a null reason", () => {
    const table: [("failed" | "skipped"), SessionSummary["reason"], string][] = [
      ["failed", "invalid_reply", "Summary failed: the model reply was not valid."],
      ["failed", "llm_error", "Summary failed: the model gave an error."],
      ["failed", "timeout", "Summary failed: the model did not reply in time."],
      ["failed", "shutdown", "Summary failed: the server stopped before the reply."],
      ["skipped", "no_user_turn", "Summary skipped: the call had no user turn."],
      ["failed", null, "Summary failed."],
      ["skipped", null, "Summary skipped."],
      ["skipped", "timeout", "Summary skipped: the model did not reply in time."],
    ];
    for (const [status, reason, line] of table) {
      expect(summaryStatusLine(status, reason)).toBe(line);
    }
    show({ ...FAILED_SUMMARY, reason: null });
    const line = screen.getByTestId("call-summary-status-line");
    expect(line.getAttribute("data-reason")).toBe("none");
    expect(line.textContent).toBe("Summary failed.");
  });

  it("shows text that is not trusted as plain text", () => {
    show(UNSAFE_SUMMARY);
    const section = screen.getByTestId("call-summary");
    expect(section.querySelectorAll("img, script, a, b, i")).toHaveLength(0);
    expect(screen.getByTestId("call-summary-intent").textContent).toBe(UNSAFE_SUMMARY.intent);
    expect(screen.getByTestId("call-summary-order-id").textContent).toBe("<b>A1</b>");
    expect(screen.getByTestId("call-summary-order-status").textContent).toBe("<script>alert(2)</script>");
    expect(screen.getByTestId("call-summary-result").textContent).toBe(UNSAFE_SUMMARY.result);
    expect(screen.getByTestId("call-summary-follow-up").textContent).toBe("&lt;i&gt;x&lt;/i&gt;");
    for (const el of Array.from(section.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.startsWith("on")).toBe(false);
      }
    }
  });

  it("shows no row for a blank value, and nothing for an ok summary with only blank values", () => {
    show({ ...OK_SUMMARY_PLAIN, follow_up: "   " });
    expect(screen.queryByTestId("call-summary-follow-up")).toBeNull();
    cleanup();
    expect(show({ ...OK_SUMMARY_PLAIN, intent: null, result: null }).container.innerHTML).toBe("");
    cleanup();
    expect(show({ ...OK_SUMMARY_PLAIN, intent: "", result: "\n " }).container.innerHTML).toBe("");
  });

  it("has no control, no live region and a wrap utility on the root", () => {
    show(OK_SUMMARY);
    const section = screen.getByTestId("call-summary");
    expect(section.querySelectorAll("button, a, input, details, summary, [aria-live], [role='alert']")).toHaveLength(0);
    expect(section.className.split(/\s+/)).toContain("wrap-break-word");
  });
});

describe("CallSummary fixtures", () => {
  it("gives session bodies that pass GetSessionResponseSchema, with a null summary and with no summary key", () => {
    for (const summary of [OK_SUMMARY, OK_SUMMARY_PLAIN, FAILED_SUMMARY, SKIPPED_SUMMARY, UNSAFE_SUMMARY, null]) {
      expect(GetSessionResponseSchema.safeParse(sessionBody(summary)).success).toBe(true);
    }
    expect(GetSessionResponseSchema.safeParse(sessionBody()).success).toBe(true);
    expect("summary" in sessionBody()).toBe(false);
    expect(sessionBody(null).summary).toBeNull();
    expect(sessionBody().session.id).toBe("11111111-1111-4111-8111-111111111111");
  });
});
