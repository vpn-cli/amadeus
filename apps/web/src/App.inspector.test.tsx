import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { INITIAL_TELEMETRY } from "./call/controller.js";
import type { SessionDataFetcher, SessionDataPath } from "./call/session-data.js";
import type { UseVoiceCallResult } from "./call/useVoiceCall.js";

const ID = "11111111-1111-4111-8111-111111111111";

const hookState = vi.hoisted(() => ({ result: null as unknown }));

vi.mock("./call/useVoiceCall.js", () => ({
  useVoiceCall: () => hookState.result,
}));

function callResult(overrides: Partial<UseVoiceCallResult>): UseVoiceCallResult {
  return {
    mode: "agent",
    echoMode: false,
    connectionStatus: "idle",
    serverState: "IDLE",
    sessionId: ID,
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

/** A global fetch that answers 404 for each request. */
function stubFetch() {
  const fetchMock = vi.fn((input: unknown) =>
    Promise.resolve({ url: String(input), status: 404, ok: false, json: async () => ({ error: "not_found" }), blob: async () => new Blob() }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** A fetcher of the mock controller. It answers 404 for each path. */
function mockFetcher() {
  const paths: SessionDataPath[] = [];
  const fetcher = vi.fn<SessionDataFetcher>(async (path) => {
    paths.push(path);
    return { status: 404, json: async () => ({ error: "not_found" }), blob: async () => new Blob() };
  });
  return { fetcher, paths };
}

function setUrl(url: string): void {
  window.history.replaceState(null, "", url);
}

function follows(first: Element, second: Element): boolean {
  return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function pageState(): string | null {
  return screen.getByTestId("inspector-page").getAttribute("data-state");
}

beforeEach(() => {
  setUrl("/");
});

afterEach(() => {
  cleanup();
  hookState.result = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setUrl("/");
});

describe("App (ENTRY A: the page link /?session=<id>)", () => {
  it("opens the inspector with no token, and the close button goes to the start page and removes the key session", async () => {
    hookState.result = callResult({ endReason: null, sessionId: null });
    const fetchMock = stubFetch();
    setUrl(`/?session=${ID}`);
    const { rerender } = render(<App />);

    expect(screen.getByTestId("inspector-page")).toBeTruthy();
    expect(screen.queryByTestId("landing-hero")).toBeNull();
    expect(screen.getByTestId("inspector-session-id").textContent?.trim()).toBe(ID);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/sessions/${ID}`);
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain("token");
    }
    await waitFor(() => expect(pageState()).toBe("not_found"));
    // The fetcher of the open inspector keeps its identity, so a new render of App sends no new request.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender(<App />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(pageState()).toBe("not_found");
    const close = screen.getByTestId("inspector-close-btn");
    expect(close.textContent?.trim()).toBe("Back to the start page");

    act(() => {
      fireEvent.click(close);
    });

    expect(screen.queryByTestId("inspector-page")).toBeNull();
    expect(screen.getByTestId("landing-hero")).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("keeps the other query keys and the hash after the close", async () => {
    hookState.result = callResult({ endReason: null, sessionId: null });
    stubFetch();
    setUrl(`/?mode=echo&session=${ID}#part`);
    render(<App />);
    await waitFor(() => expect(pageState()).toBe("not_found"));

    act(() => {
      fireEvent.click(screen.getByTestId("inspector-close-btn"));
    });

    expect(screen.queryByTestId("inspector-page")).toBeNull();
    expect(window.location.search).toBe("?mode=echo");
    expect(window.location.hash).toBe("#part");
  });

  it("shows the malformed state and sends no request for /?session=abc", async () => {
    hookState.result = callResult({ endReason: null, sessionId: null });
    const fetchMock = stubFetch();
    setUrl("/?session=abc");
    render(<App />);
    await waitFor(() => expect(pageState()).toBe("malformed_id"));
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it("opens the inspector in the malformed state for an empty value /?session=", async () => {
    hookState.result = callResult({ endReason: null, sessionId: null });
    const fetchMock = stubFetch();
    setUrl("/?session=");
    render(<App />);
    await waitFor(() => expect(pageState()).toBe("malformed_id"));
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it("wins over the prop initialView", () => {
    hookState.result = callResult({});
    stubFetch();
    setUrl(`/?session=${ID}`);
    render(<App initialView="call" />);
    expect(screen.getByTestId("inspector-page")).toBeTruthy();
    expect(screen.queryByTestId("call-screen")).toBeNull();
  });

  it("shows no inspector when the query has no key session", () => {
    hookState.result = callResult({ endReason: null, sessionId: null });
    const fetchMock = stubFetch();
    setUrl("/?mode=echo");
    render(<App />);
    expect(screen.queryByTestId("inspector-page")).toBeNull();
    expect(screen.getByTestId("landing-hero")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});

describe("App (ENTRY B: the button on the call screen)", () => {
  it("shows the button after an agent call ended, after the transcript block", () => {
    hookState.result = callResult({});
    render(<App initialView="call" />);
    const button = screen.getByTestId("open-inspector-btn");
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.textContent?.trim()).toBe("Open call inspector");
    expect(follows(screen.getByTestId("transcript-section"), button)).toBe(true);
    expect(screen.getByTestId("call-screen").contains(button)).toBe(true);
  });

  it.each([
    ["echoMode is true", { mode: "echo" as const, echoMode: true, outputMuted: true }],
    ["endReason is null", { endReason: null }],
    ["sessionId is null", { sessionId: null }],
  ])("shows no button when %s", (_name, overrides) => {
    hookState.result = callResult(overrides);
    render(<App initialView="call" />);
    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.queryByTestId("open-inspector-btn")).toBeNull();
  });

  it("opens the inspector with the fetcher of the controller, and the close button goes back to the call", async () => {
    const { fetcher, paths } = mockFetcher();
    const getSessionDataFetcher = vi.fn(() => fetcher);
    hookState.result = callResult({ getSessionDataFetcher });
    const fetchMock = stubFetch();
    render(<App initialView="call" />);

    act(() => {
      fireEvent.click(screen.getByTestId("open-inspector-btn"));
    });

    expect(getSessionDataFetcher).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("inspector-page")).toBeTruthy();
    expect(screen.queryByTestId("call-screen")).toBeNull();
    expect(screen.getByTestId("inspector-session-id").textContent?.trim()).toBe(ID);
    expect(screen.getByTestId("inspector-close-btn").textContent?.trim()).toBe("Back to the call");
    await waitFor(() => expect(pageState()).toBe("not_found"));
    expect(paths).toEqual([""]);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(getSessionDataFetcher).toHaveBeenCalledTimes(1);

    act(() => {
      fireEvent.click(screen.getByTestId("inspector-close-btn"));
    });

    expect(screen.queryByTestId("inspector-page")).toBeNull();
    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.getByTestId("open-inspector-btn")).toBeTruthy();
  });

  it("stays on the call screen when the controller gives no fetcher", () => {
    const getSessionDataFetcher = vi.fn(() => null);
    hookState.result = callResult({ getSessionDataFetcher });
    render(<App initialView="call" />);

    act(() => {
      fireEvent.click(screen.getByTestId("open-inspector-btn"));
    });

    expect(getSessionDataFetcher).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("inspector-page")).toBeNull();
    expect(screen.getByTestId("call-screen")).toBeTruthy();
  });
});
