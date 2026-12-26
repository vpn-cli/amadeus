// Locked test of the verifier (run 20261226-0942-sumweb, subtask S2).
// It tests the DOM CONTRACT, the STATUS LINE TABLE and the fixtures of the plan.
// The worker copies this file into the work tree and does not change it.
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CallSummary, summaryStatusLine, type SessionSummary } from "./CallSummary.js";
import {
  FAILED_SUMMARY,
  OK_SUMMARY,
  OK_SUMMARY_PLAIN,
  SKIPPED_SUMMARY,
  SUMMARY_SESSION_ID,
  UNSAFE_SUMMARY,
  sessionBody,
} from "./CallSummary.fixtures.js";

const WRAP_UTILITIES = ["break-words", "wrap-break-word", "wrap-anywhere"];

function renderSummary(summary: SessionSummary | null | undefined): HTMLElement {
  return render(<CallSummary summary={summary} />).container;
}

function all(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function one(root: ParentNode, testId: string): HTMLElement {
  const found = all(root, testId);
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function texts(root: ParentNode, testId: string): string[] {
  return all(root, testId).map((el) => el.textContent ?? "");
}

function expectWrapUtility(section: HTMLElement): void {
  const classes = section.className.split(/\s+/);
  expect(WRAP_UTILITIES.some((name) => classes.includes(name))).toBe(true);
}

function expectNoControls(section: HTMLElement): void {
  expect(section.querySelectorAll("button, a, input, details, summary")).toHaveLength(0);
  expect(section.querySelectorAll("[aria-live], [role='alert']")).toHaveLength(0);
  expect(section.hasAttribute("aria-live")).toBe(false);
  expect(section.getAttribute("role")).not.toBe("alert");
}

describe("CallSummary (verifier: DOM contract of the plan)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders nothing for a summary that is null or undefined", () => {
    expect(renderSummary(null).innerHTML).toBe("");
    cleanup();
    expect(renderSummary(undefined).innerHTML).toBe("");
  });

  it("shows each field of an ok summary in the fixed sequence", () => {
    const root = renderSummary(OK_SUMMARY);
    const section = one(root, "call-summary");
    expect(section.tagName).toBe("SECTION");
    expect(section.getAttribute("data-status")).toBe("ok");
    expect(section.getAttribute("aria-labelledby")).toBe("call-summary-heading");
    expectWrapUtility(section);
    expectNoControls(section);

    const first = section.firstElementChild as HTMLElement;
    expect(first.tagName).toBe("H3");
    expect(first.id).toBe("call-summary-heading");
    expect(first.textContent).toBe("Call summary");

    const fields = one(section, "call-summary-fields");
    expect(fields.tagName).toBe("DL");
    expect(section.querySelectorAll("dl")).toHaveLength(1);

    const rows = all(fields, "call-summary-row");
    expect(rows.map((row) => row.tagName)).toEqual(["DIV", "DIV", "DIV", "DIV"]);
    expect(rows.map((row) => row.getAttribute("data-field"))).toEqual([
      "intent",
      "orders",
      "result",
      "follow_up",
    ]);
    for (const row of rows) {
      expect(row.querySelectorAll("dt")).toHaveLength(1);
      expect(row.querySelectorAll("dd")).toHaveLength(1);
    }
    expect(rows.map((row) => row.querySelector("dt")?.textContent)).toEqual([
      "Intent",
      "Orders",
      "Result",
      "Follow-up",
    ]);

    const intent = one(section, "call-summary-intent");
    expect(intent.tagName).toBe("DD");
    expect(intent.textContent).toBe("Check the status of two orders.");
    const result = one(section, "call-summary-result");
    expect(result.tagName).toBe("DD");
    expect(result.textContent).toBe("The agent gave the status of order A1042.");
    const followUp = one(section, "call-summary-follow-up");
    expect(followUp.tagName).toBe("DD");
    expect(followUp.textContent).toBe("Send the tracking link for order B2077.");

    const list = one(section, "call-summary-orders");
    expect(list.tagName).toBe("UL");
    expect(list.closest("dd")).not.toBeNull();
    const orders = all(list, "call-summary-order");
    expect(orders.map((item) => item.tagName)).toEqual(["LI", "LI"]);
    expect(orders.map((item) => all(item, "call-summary-order-id").length)).toEqual([1, 1]);
    expect(orders.map((item) => all(item, "call-summary-order-status").length)).toEqual([1, 1]);
    expect(texts(section, "call-summary-order-id")).toEqual(["A1042", "B2077"]);
    expect(texts(section, "call-summary-order-status")).toEqual(["shipped", "No status"]);
    expect(all(section, "call-summary-status-line")).toHaveLength(0);
  });

  it("shows no row for no orders and no follow-up", () => {
    const root = renderSummary(OK_SUMMARY_PLAIN);
    const section = one(root, "call-summary");
    expect(all(section, "call-summary-row").map((row) => row.getAttribute("data-field"))).toEqual([
      "intent",
      "result",
    ]);
    expect(all(section, "call-summary-orders")).toHaveLength(0);
    expect(all(section, "call-summary-order")).toHaveLength(0);
    expect(all(section, "call-summary-follow-up")).toHaveLength(0);
    const text = section.textContent ?? "";
    expect(text).not.toContain("Orders");
    expect(text).not.toContain("Follow-up");
    expect(text).not.toContain("No status");
    expect(one(section, "call-summary-intent").textContent).toBe("Ask for the opening hours.");
    expect(one(section, "call-summary-result").textContent).toBe("The agent gave the opening hours.");
  });

  it.each<[string, SessionSummary, string, string]>([
    ["failed", FAILED_SUMMARY, "timeout", "Summary failed: the model did not reply in time."],
    ["skipped", SKIPPED_SUMMARY, "no_user_turn", "Summary skipped: the call had no user turn."],
  ])("shows only the status line for a %s summary", (status, summary, reason, line) => {
    const root = renderSummary(summary);
    const section = one(root, "call-summary");
    expect(section.tagName).toBe("SECTION");
    expect(section.getAttribute("data-status")).toBe(status);
    expect(section.getAttribute("aria-label")).toBe("Call summary");
    expect(section.hasAttribute("aria-labelledby")).toBe(false);
    expectWrapUtility(section);
    expectNoControls(section);
    expect(section.children).toHaveLength(1);
    const p = section.children[0] as HTMLElement;
    expect(p.tagName).toBe("P");
    expect(p.getAttribute("data-testid")).toBe("call-summary-status-line");
    expect(p.getAttribute("data-reason")).toBe(reason);
    expect(p.textContent).toBe(line);
    expect(section.textContent).toBe(line);
    expect(section.querySelectorAll("h3, dl")).toHaveLength(0);
    expect(all(section, "call-summary-row")).toHaveLength(0);
  });

  it("shows no summary field for a failed summary that has values in its fields", () => {
    const summary: SessionSummary = { ...OK_SUMMARY, status: "failed", reason: "llm_error" };
    const root = renderSummary(summary);
    const section = one(root, "call-summary");
    expect(section.getAttribute("data-status")).toBe("failed");
    expect(section.textContent).toBe("Summary failed: the model gave an error.");
    expect(section.children).toHaveLength(1);
    expect(section.querySelectorAll("h3, dl")).toHaveLength(0);
    expect(all(section, "call-summary-row")).toHaveLength(0);
  });

  it("gives the status line of each reason, and of a null reason", () => {
    expect(summaryStatusLine("failed", "invalid_reply")).toBe("Summary failed: the model reply was not valid.");
    expect(summaryStatusLine("failed", "llm_error")).toBe("Summary failed: the model gave an error.");
    expect(summaryStatusLine("failed", "timeout")).toBe("Summary failed: the model did not reply in time.");
    expect(summaryStatusLine("failed", "shutdown")).toBe("Summary failed: the server stopped before the reply.");
    expect(summaryStatusLine("skipped", "no_user_turn")).toBe("Summary skipped: the call had no user turn.");
    expect(summaryStatusLine("failed", null)).toBe("Summary failed.");
    expect(summaryStatusLine("skipped", null)).toBe("Summary skipped.");
    expect(summaryStatusLine("skipped", "timeout")).toBe("Summary skipped: the model did not reply in time.");

    const root = renderSummary({ ...FAILED_SUMMARY, reason: null });
    const line = one(root, "call-summary-status-line");
    expect(line.getAttribute("data-reason")).toBe("none");
    expect(line.textContent).toBe("Summary failed.");
  });

  it("shows text that is not trusted as text and makes no element from it", () => {
    const root = renderSummary(UNSAFE_SUMMARY);
    const section = one(root, "call-summary");
    expect(section.querySelectorAll("img, script, a, b, i")).toHaveLength(0);
    expect(one(section, "call-summary-intent").textContent).toBe(UNSAFE_SUMMARY.intent);
    expect(one(section, "call-summary-intent").textContent).toBe('<img src="x" onerror="alert(1)">');
    expect(one(section, "call-summary-order-id").textContent).toBe("<b>A1</b>");
    expect(one(section, "call-summary-order-status").textContent).toBe("<script>alert(2)</script>");
    expect(one(section, "call-summary-result").textContent).toBe('<a href="#x">link</a>');
    expect(one(section, "call-summary-follow-up").textContent).toBe("&lt;i&gt;x&lt;/i&gt;");
    for (const el of Array.from(section.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.value).not.toContain("alert");
        expect(attr.name).not.toMatch(/^on/);
      }
    }
  });

  it("shows no row for a blank value, and nothing when no row exists", () => {
    const blankFollowUp = renderSummary({ ...OK_SUMMARY_PLAIN, follow_up: "   " });
    expect(all(blankFollowUp, "call-summary-follow-up")).toHaveLength(0);
    cleanup();

    const noRows = renderSummary({ ...OK_SUMMARY_PLAIN, intent: null, result: null });
    expect(noRows.innerHTML).toBe("");
    cleanup();

    const blankRows = renderSummary({ ...OK_SUMMARY_PLAIN, intent: " ", result: "\t", follow_up: "" });
    expect(blankRows.innerHTML).toBe("");
    cleanup();

    const nullOrders = renderSummary({ ...OK_SUMMARY_PLAIN, orders: null });
    expect(all(nullOrders, "call-summary-orders")).toHaveLength(0);
    expect(all(nullOrders, "call-summary-row").map((row) => row.getAttribute("data-field"))).toEqual([
      "intent",
      "result",
    ]);
  });

  it("keeps the value of a row as given, with no trim", () => {
    const root = renderSummary({ ...OK_SUMMARY_PLAIN, intent: "  Ask for the opening hours.  " });
    expect(one(root, "call-summary-intent").textContent).toBe("  Ask for the opening hours.  ");
  });
});

describe("CallSummary fixtures (verifier)", () => {
  it("gives bodies that pass GetSessionResponseSchema", () => {
    for (const summary of [OK_SUMMARY, OK_SUMMARY_PLAIN, FAILED_SUMMARY, SKIPPED_SUMMARY, UNSAFE_SUMMARY, null]) {
      const parsed = GetSessionResponseSchema.safeParse(sessionBody(summary));
      expect(parsed.success).toBe(true);
    }
    expect(GetSessionResponseSchema.safeParse(sessionBody()).success).toBe(true);
  });

  it("gives a body with no key summary for no argument, and the key for null", () => {
    expect(SUMMARY_SESSION_ID).toBe("11111111-1111-4111-8111-111111111111");
    expect("summary" in sessionBody()).toBe(false);
    expect("summary" in sessionBody(undefined)).toBe(false);
    expect(sessionBody(null).summary).toBeNull();
    expect(sessionBody(OK_SUMMARY).summary).toEqual(OK_SUMMARY);
    expect(sessionBody().session.id).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("gives the session, 2 transcript items of turn 1 and 1 metrics row of the plan", () => {
    const body = sessionBody();
    expect(body.session).toEqual({
      id: SUMMARY_SESSION_ID,
      started_at: 1000,
      ended_at: 5000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    });
    expect(body.transcript.map((item) => [item.turn_id, item.role, item.text])).toEqual([
      [1, "user", "Where is order A1042?"],
      [1, "agent", "Order A1042 is shipped."],
    ]);
    expect(body.metrics).toHaveLength(1);
    expect(body.metrics[0]?.turn_id).toBe(1);
    expect(body.errors).toEqual([]);
  });

  it("gives the fixed summaries of the plan", () => {
    expect(OK_SUMMARY).toEqual({
      status: "ok",
      intent: "Check the status of two orders.",
      orders: [
        { order_id: "A1042", status: "shipped" },
        { order_id: "B2077", status: null },
      ],
      result: "The agent gave the status of order A1042.",
      follow_up: "Send the tracking link for order B2077.",
      model: "fake:summary-model",
      prompt_version: "summary-v1",
      reason: null,
      created_at: 6000,
    });
    expect(OK_SUMMARY_PLAIN).toEqual({
      ...OK_SUMMARY,
      intent: "Ask for the opening hours.",
      orders: [],
      result: "The agent gave the opening hours.",
      follow_up: null,
    });
    expect(FAILED_SUMMARY).toEqual({
      status: "failed",
      intent: null,
      orders: null,
      result: null,
      follow_up: null,
      model: "fake:summary-model",
      prompt_version: "summary-v1",
      reason: "timeout",
      created_at: 6000,
    });
    expect(SKIPPED_SUMMARY).toEqual({ ...FAILED_SUMMARY, status: "skipped", reason: "no_user_turn" });
    expect(UNSAFE_SUMMARY).toEqual({
      ...OK_SUMMARY,
      intent: '<img src="x" onerror="alert(1)">',
      orders: [{ order_id: "<b>A1</b>", status: "<script>alert(2)</script>" }],
      result: '<a href="#x">link</a>',
      follow_up: "&lt;i&gt;x&lt;/i&gt;",
    });
  });
});
