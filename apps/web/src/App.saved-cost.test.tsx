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

/** An agent call that ended, with a known cost. */
function callResult(overrides: Partial<UseVoiceCallResult>): UseVoiceCallResult {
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
    callCost: { kind: "ready", cost: COST_KNOWN },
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

function follows(first: Element, second: Element): boolean {
  return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  hookState.result = null;
  vi.restoreAllMocks();
});

describe("App (the cost of the saved call on the call screen)", () => {
  it("shows the cost after the transcript block and before the inspector button", () => {
    hookState.result = callResult({});
    render(<App initialView="call" />);
    const cost = screen.getByTestId("saved-call-cost");
    const transcript = screen.getByTestId("transcript-section");
    expect(screen.getByTestId("call-screen").contains(cost)).toBe(true);
    expect(transcript.contains(cost)).toBe(false);
    expect(follows(transcript, cost)).toBe(true);
    expect(follows(cost, screen.getByTestId("open-inspector-btn"))).toBe(true);
    expect(screen.getByTestId("call-cost-total").textContent?.trim()).toBe("0.002229 USD");
  });

  it("shows the unknown total of a keyless call", () => {
    hookState.result = callResult({ callCost: { kind: "ready", cost: COST_UNKNOWN } });
    render(<App initialView="call" />);
    expect(screen.getByTestId("call-cost-total").textContent?.trim()).toBe(
      "unknown: no price for an adapter of this call",
    );
  });

  it.each<[string, Partial<UseVoiceCallResult>]>([
    ["in echo mode", { mode: "echo", echoMode: true, outputMuted: true }],
    ["when endReason is null", { endReason: null }],
    ["when sessionId is null", { sessionId: null }],
    ["in the state idle", { callCost: { kind: "idle" } }],
  ])("shows no cost %s", (_name, overrides) => {
    hookState.result = callResult(overrides);
    render(<App initialView="call" />);
    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.queryByTestId("saved-call-cost")).toBeNull();
  });
});
