// Locked test of the verifier (run 20261228-2250-webcost, subtask S5).
// It tests the position of the saved call cost on the call screen, and when the call screen shows it.
// The worker copies this file into the work tree and does not change it.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { INITIAL_TELEMETRY } from "./call/controller.js";
import type { UseVoiceCallResult } from "./call/useVoiceCall.js";
import { COST_KNOWN, COST_SESSION_ID, COST_UNKNOWN } from "./components/CallCost.fixtures.js";

const hookState = vi.hoisted(() => ({ result: null as unknown }));

vi.mock("./call/useVoiceCall.js", () => ({
  useVoiceCall: () => hookState.result,
}));

const READY = { kind: "ready", cost: COST_KNOWN } as const;

/** An agent call that ended, with a loaded cost. */
function callResult(overrides: Partial<UseVoiceCallResult> = {}): UseVoiceCallResult {
  return {
    mode: "agent",
    echoMode: false,
    connectionStatus: "idle",
    serverState: "IDLE",
    sessionId: COST_SESSION_ID,
    endReason: "user_end_call",
    errorMessage: null,
    errorRecoverable: false,
    refusal: null,
    outputMuted: false,
    captions: [],
    activeTool: null,
    turnLatencies: [],
    turnMetrics: [],
    transcriptStatus: "idle",
    transcriptData: null,
    transcriptError: null,
    callCost: READY,
    telemetry: INITIAL_TELEMETRY,
    startCall: async () => {},
    endCall: () => {},
    toggleMute: () => {},
    setMode: () => {},
    dismissError: () => {},
    loadTranscript: async () => {},
    readLevels: () => ({ mic: 0, agent: 0 }),
    getSessionDataFetcher: () => null,
    ...overrides,
  };
}

function showCall(overrides: Partial<UseVoiceCallResult> = {}): void {
  hookState.result = callResult(overrides);
  render(<App initialView="call" />);
}

function follows(first: Element, second: Element): boolean {
  return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function textOf(testId: string): string {
  return (screen.getByTestId(testId).textContent ?? "").trim();
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  hookState.result = null;
  vi.restoreAllMocks();
});

describe("App: the cost of the saved call on the call screen (verifier, S5)", () => {
  it("shows the cost directly after the saved transcript view and before the inspector button", () => {
    showCall();
    const block = screen.getByTestId("saved-call-cost");
    const transcript = screen.getByTestId("transcript-section");
    const button = screen.getByTestId("open-inspector-btn");
    expect(screen.getByTestId("call-screen").contains(block)).toBe(true);
    expect(transcript.contains(block)).toBe(false);
    expect(follows(transcript, block)).toBe(true);
    expect(follows(block, button)).toBe(true);
    expect(block.nextElementSibling).toBe(button);
    expect(screen.getAllByTestId("call-cost")).toHaveLength(1);
    expect(textOf("call-cost-total")).toBe("0.002229 USD");
    expect(textOf("call-cost-per-minute")).toBe("0.023259 USD");
  });

  it("shows an unknown price in plain words, with no amount", () => {
    showCall({ callCost: { kind: "ready", cost: COST_UNKNOWN } });
    expect(textOf("call-cost-total")).toBe("unknown: no price for an adapter of this call");
    expect(textOf("saved-call-cost")).not.toMatch(/\d\s*USD/);
  });

  it("shows one short line in the state none, with no alert", () => {
    showCall({ callCost: { kind: "none" } });
    expect(textOf("saved-call-cost")).toBe("No cost is available for this call");
    expect(screen.queryByTestId("call-cost")).toBeNull();
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it.each<[string, Partial<UseVoiceCallResult>]>([
    ["in echo mode", { mode: "echo", echoMode: true, outputMuted: true }],
    ["with endReason null", { endReason: null }],
    ["with sessionId null", { sessionId: null }],
    ["in the state idle", { callCost: { kind: "idle" } }],
  ])("shows no cost %s", (_label, overrides) => {
    showCall(overrides);
    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.queryByTestId("saved-call-cost")).toBeNull();
    expect(screen.queryByTestId("call-cost")).toBeNull();
  });

  it.each<[string, Partial<UseVoiceCallResult>]>([
    ["with endReason null", { endReason: null }],
    ["with sessionId null", { sessionId: null }],
    ["in echo mode", { mode: "echo", echoMode: true, outputMuted: true }],
  ])("shows no line of the state none %s", (_label, overrides) => {
    showCall({ callCost: { kind: "none" }, ...overrides });
    expect(screen.queryByTestId("saved-call-cost")).toBeNull();
  });
});
