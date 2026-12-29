import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeRefusal, type RefusalView } from "../call/refusal.js";
import { CallControls } from "./CallControls.js";
import { retryLabel } from "./RefusalNotice.js";
import { StatusPill } from "./StatusPill.js";

const NOW = Date.UTC(2026, 11, 29, 18, 30, 0);

function view(error: string, retryAfter: string | null): RefusalView {
  return describeRefusal({
    status: 503,
    body: { error, message: "x" },
    retryAfter,
    nowMs: NOW,
    timeZone: "Asia/Kolkata",
  });
}

function show(refusal: RefusalView | null, props: { errorMessage?: string } = {}) {
  const onStartCall = vi.fn();
  render(
    <CallControls
      echoMode={false}
      connectionStatus="disconnected"
      errorMessage={props.errorMessage ?? null}
      refusal={refusal}
      onStartCall={onStartCall}
      onEndCall={() => {}}
    />,
  );
  return onStartCall;
}

const retryButton = () => screen.getByTestId("refusal-retry-btn") as HTMLButtonElement;

describe("RefusalNotice in CallControls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the title and the sentence as an alert, in place of the start button and the error text", () => {
    show(view("daily_limit_reached", "19800"), { errorMessage: "Couldn't connect" });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("No more calls today");
    expect(alert.textContent).toContain(
      "The demo is at its daily call limit. Try again after 00:00 UTC (05:30 your time).",
    );
    // The countdown changes each second, so it must not be in the alert.
    expect(alert.contains(retryButton())).toBe(false);
    expect(screen.queryByTestId("start-call-btn")).toBeNull();
    expect(screen.queryByTestId("error-banner")).toBeNull();
  });

  it("keeps the button disabled until the retry time, then enables it with no request", () => {
    const onStartCall = show(view("rate_limited", "45"));
    expect(retryButton().disabled).toBe(true);
    expect(retryButton().textContent).toBe("Try again in 45 s");
    fireEvent.click(retryButton());

    act(() => vi.advanceTimersByTime(44_000));
    expect(retryButton().disabled).toBe(true);
    expect(retryButton().textContent).toBe("Try again in 1 s");

    act(() => vi.advanceTimersByTime(1_000));
    expect(retryButton().disabled).toBe(false);
    expect(retryButton().textContent).toBe("Try again");
    expect(vi.getTimerCount()).toBe(0);
    expect(onStartCall).not.toHaveBeenCalled();

    fireEvent.click(retryButton());
    expect(onStartCall).toHaveBeenCalledTimes(1);
  });

  it("enables the button at once when there is no retry time", () => {
    const onStartCall = show(view("too_many_sessions", null));
    expect(retryButton().disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.click(retryButton());
    expect(onStartCall).toHaveBeenCalledTimes(1);
  });

  it("stops the countdown when the view goes away", () => {
    show(view("rate_limited", "45"));
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows the start button and no notice when there is no refusal", () => {
    show(null);
    expect(screen.getByTestId("start-call-btn")).toBeTruthy();
    expect(screen.queryByTestId("refusal-notice")).toBeNull();
  });
});

describe("retryLabel", () => {
  it.each([
    [0, "Try again"],
    [-1, "Try again"],
    [1, "Try again in 1 s"],
    [59_001, "Try again in 1 min"],
    [60_001, "Try again in 2 min"],
    [3_599_000, "Try again in 1 h"],
    [19_800_000, "Try again in 5 h 30 min"],
    [86_400_000, "Try again in 24 h"],
  ])("gives for %d ms the label %s", (waitMs, label) => {
    expect(retryLabel(waitMs)).toBe(label);
  });
});

describe("StatusPill with a refused call", () => {
  afterEach(cleanup);

  it("says that the call did not start, not that it ended", () => {
    render(
      <StatusPill
        connectionStatus="disconnected"
        serverState="IDLE"
        sessionId={null}
        endReason={null}
        refused={true}
      />,
    );
    expect(screen.getByTestId("status-headline").textContent).toBe("Call not started");
  });
});
