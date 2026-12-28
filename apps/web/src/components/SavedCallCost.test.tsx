import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CallCostState } from "../call/controller.js";
import { COST_EMPTY, COST_KNOWN, COST_UNKNOWN } from "./CallCost.fixtures.js";
import type { CallCostBody } from "./call-cost.js";
import { SavedCallCost } from "./SavedCallCost.js";

function show(state: CallCostState): HTMLElement {
  return render(<SavedCallCost state={state} />).container;
}

function textOf(testId: string): string {
  return (screen.getByTestId(testId).textContent ?? "").trim();
}

describe("SavedCallCost", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the total and the cost for each minute of a known cost", () => {
    show({ kind: "ready", cost: COST_KNOWN });
    const panel = screen.getByTestId("saved-call-cost");
    expect(panel.getAttribute("data-cost-state")).toBe("ready");
    expect(panel.contains(screen.getByTestId("call-cost"))).toBe(true);
    expect(textOf("call-cost-total")).toBe("0.002229 USD");
    expect(textOf("call-cost-per-minute")).toBe("0.023259 USD");
    expect(screen.queryByTestId("saved-call-cost-none")).toBeNull();
  });

  it("has one region and one heading, both of CallCost", () => {
    show({ kind: "ready", cost: COST_KNOWN });
    expect(screen.getAllByRole("region").map((el) => el.getAttribute("data-testid"))).toEqual(["call-cost"]);
    expect(screen.getAllByRole("heading").map((el) => el.textContent)).toEqual(["Call cost"]);
  });

  it("shows an unknown total in plain words, not as an amount of 0", () => {
    show({ kind: "ready", cost: COST_UNKNOWN });
    expect(screen.getByTestId("saved-call-cost").getAttribute("data-cost-state")).toBe("ready");
    expect(textOf("call-cost-total")).toBe("unknown: no price for an adapter of this call");
    expect(textOf("saved-call-cost")).not.toContain("0.000000 USD");
  });

  it("shows that no usage is stored for a call with no usage, not an amount of 0", () => {
    show({ kind: "ready", cost: COST_EMPTY });
    expect(textOf("call-cost-total")).toBe("unknown: no usage is stored");
    expect(textOf("saved-call-cost")).not.toContain("0.000000 USD");
  });

  it("shows exactly one quiet line and no call-cost element in the state none", () => {
    show({ kind: "none" });
    const panel = screen.getByTestId("saved-call-cost");
    expect(panel.getAttribute("data-cost-state")).toBe("none");
    expect(panel.children).toHaveLength(1);
    expect(panel.firstElementChild).toBe(screen.getByTestId("saved-call-cost-none"));
    expect(textOf("saved-call-cost")).toBe("No cost is available for this call");
    expect(screen.queryByTestId("call-cost")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an empty container in the state idle", () => {
    expect(show({ kind: "idle" }).childNodes).toHaveLength(0);
  });

  it("shows an adapter name that looks like HTML as text only", () => {
    const unsafe: CallCostBody = {
      ...COST_KNOWN,
      lines: [{ ...COST_KNOWN.lines[0]!, adapter: "<img src=x onerror=alert(1)>" }],
    };
    show({ kind: "ready", cost: unsafe });
    expect(textOf("call-cost-line-name")).toBe("<img src=x onerror=alert(1)>");
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });
});
