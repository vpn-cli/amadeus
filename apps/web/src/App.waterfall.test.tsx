import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { INITIAL_TELEMETRY } from "./call/controller.js";
import type { UseVoiceCallResult } from "./call/useVoiceCall.js";
import { PLAIN_TURN, TOOL_TURN } from "./waterfall/fixtures.js";

const hookState = vi.hoisted(() => ({ result: null as unknown }));

vi.mock("./call/useVoiceCall.js", () => ({
  useVoiceCall: () => hookState.result,
}));

function callResult(overrides: Partial<UseVoiceCallResult>): UseVoiceCallResult {
  return {
    mode: "agent",
    echoMode: false,
    connectionStatus: "connected",
    serverState: "LISTENING",
    sessionId: "11111111-1111-4111-8111-111111111111",
    endReason: null,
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
    callCost: { kind: "idle" },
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

describe("App (latency waterfall on the call screen)", () => {
  afterEach(() => {
    cleanup();
    hookState.result = null;
  });

  it("shows the waterfall on the call screen in agent mode", () => {
    hookState.result = callResult({ turnMetrics: [PLAIN_TURN, TOOL_TURN] });
    render(<App initialView="call" />);

    const screenEl = screen.getByTestId("call-screen");
    const waterfall = screen.getByTestId("latency-waterfall");
    const captions = screen.getByTestId("captions-region");
    const developer = screen.getByTestId("developer-details");

    expect(screenEl.contains(waterfall)).toBe(true);
    expect(waterfall.querySelectorAll('[data-testid="waterfall-turn"]')).toHaveLength(2);
    expect(developer.contains(waterfall)).toBe(false);
    expect(waterfall.contains(developer)).toBe(false);
    expect(follows(captions, waterfall)).toBe(true);
    expect(follows(waterfall, developer)).toBe(true);
  });

  it("shows no waterfall before the first turn", () => {
    hookState.result = callResult({ turnMetrics: [] });
    render(<App initialView="call" />);

    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.queryByTestId("latency-waterfall")).toBeNull();
  });

  it("shows no waterfall in echo mode", () => {
    hookState.result = callResult({
      mode: "echo",
      echoMode: true,
      outputMuted: true,
      turnMetrics: [PLAIN_TURN],
    });
    render(<App initialView="call" />);

    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.queryByTestId("latency-waterfall")).toBeNull();
  });

  it("shows no waterfall on the landing page", () => {
    hookState.result = callResult({ connectionStatus: "idle", turnMetrics: [PLAIN_TURN] });
    render(<App initialView="landing" />);

    expect(screen.getByTestId("landing-hero")).toBeTruthy();
    expect(screen.queryByTestId("latency-waterfall")).toBeNull();
  });
});
