// View tests for the summary of GET /sessions/:id in the saved transcript view.
// The harness uses the real controller (useVoiceCall) with fixed responses and a mocked fetch.
// No test needs an API key or the network.
import { PROTOCOL_VERSION, type GetSessionResponse } from "@amadeus/protocol";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUMMARY_REFETCH_DELAY_MS } from "../call/controller.js";
import { useVoiceCall, type UseVoiceCallResult } from "../call/useVoiceCall.js";
import {
  FAILED_SUMMARY,
  OK_SUMMARY,
  OK_SUMMARY_PLAIN,
  SKIPPED_SUMMARY,
  SUMMARY_SESSION_ID,
  sessionBody,
} from "./CallSummary.fixtures.js";
import { TranscriptView } from "./TranscriptView.js";

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

const SESSION_URL = `/sessions/${SUMMARY_SESSION_ID}`;

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

interface FakeSocket {
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  close: (code?: number, reason?: string) => void;
}

interface Harness {
  readonly sockets: FakeSocket[];
  readonly fetchMock: ReturnType<typeof vi.fn>;
}

/** Fakes of the browser globals, in the same way as setupMocks of src/call/controller.test.ts. */
function setupMocks(): Harness {
  const sockets: FakeSocket[] = [];

  class FakeAudioContext {
    sampleRate: number;
    currentTime = 1.5;
    state: AudioContextState = "suspended";
    destination = {};
    audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createGain = vi.fn(() => ({
      gain: {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    resume = vi.fn(async () => {
      this.state = "running";
    });
    close = vi.fn(async () => {
      this.state = "closed";
    });

    constructor(opts?: AudioContextOptions) {
      this.sampleRate = opts?.sampleRate ?? 48000;
    }
  }

  class FakeAudioWorkletNode {
    port = { onmessage: null, postMessage: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();
  }

  class FakeWebSocket implements FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    url: string;
    binaryType: BinaryType = "blob";
    readyState = FakeWebSocket.CONNECTING;
    bufferedAmount = 0;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    send = vi.fn();
    close = vi.fn((code = 1000, reason = "") => {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    });

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }

  // The default response is the body of POST /sessions.
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    json: async () => ({ session_id: SUMMARY_SESSION_ID }),
  });

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
    },
  });

  return { sockets, fetchMock };
}

function response(body: GetSessionResponse): MockResponse {
  return { ok: true, status: 200, json: async () => body };
}

function sendServerJson(ws: FakeSocket, payload: unknown): void {
  ws.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
}

/** The same 6 props of TranscriptView as App.tsx gives. */
function Harnessed({ onApi }: { readonly onApi: (api: UseVoiceCallResult) => void }) {
  const call = useVoiceCall({ mode: "agent" });
  onApi(call);
  if (call.endReason === null || call.sessionId === null) {
    return null;
  }
  return (
    <TranscriptView
      sessionId={call.sessionId}
      endReason={call.endReason}
      status={call.transcriptStatus}
      data={call.transcriptData}
      error={call.transcriptError}
      onLoadTranscript={() => void call.loadTranscript()}
    />
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

/**
 * Starts a call, ends it, gives `first` as the response of the first GET /sessions/:id
 * and clicks the button "View transcript".
 */
async function viewSavedTranscript(
  harness: Harness,
  first: GetSessionResponse | Promise<MockResponse>,
): Promise<void> {
  let api: UseVoiceCallResult | null = null;
  render(<Harnessed onApi={(next) => (api = next)} />);
  await act(async () => {
    await api!.startCall();
  });
  await flush();
  const ws = harness.sockets.at(-1)!;
  await act(async () => {
    ws.readyState = 1;
    ws.onopen?.(new Event("open"));
    sendServerJson(ws, {
      type: "session_ready",
      session_id: SUMMARY_SESSION_ID,
      protocol_version: PROTOCOL_VERSION,
      timezone: "UTC",
    });
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });
    // A closed socket stops the drift interval of the open call.
    ws.close(1000, "");
  });
  await flush();

  if (first instanceof Promise) {
    harness.fetchMock.mockReturnValueOnce(first);
  } else {
    harness.fetchMock.mockResolvedValueOnce(response(first));
  }
  const button = byTestId("view-transcript-btn")[0];
  expect(button).toBeDefined();
  fireEvent.click(button!);
  await flush();
}

function getCount(harness: Harness): number {
  return harness.fetchMock.mock.calls.filter((call) => call[0] === SESSION_URL).length;
}

function byTestId(testId: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function textOf(testId: string): string | null {
  return byTestId(testId)[0]?.textContent ?? null;
}

function summaryElements(): Element[] {
  return Array.from(document.querySelectorAll('[data-testid^="call-summary"]'));
}

function transcriptSectionHtml(): string {
  const section = byTestId("transcript-section")[0];
  expect(section).toBeDefined();
  return section!.innerHTML;
}

describe("TranscriptView with the summary of GET /sessions/:id", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("summary null and no key summary: the view is equal to the view with no summary", async () => {
    const nullHarness = setupMocks();
    await viewSavedTranscript(nullHarness, sessionBody(null));
    expect(summaryElements()).toHaveLength(0);
    expect(byTestId("session-transcript-item")).toHaveLength(2);
    expect(getCount(nullHarness)).toBe(1);
    const nullHtml = transcriptSectionHtml();
    cleanup();
    vi.unstubAllGlobals();

    const absentHarness = setupMocks();
    await viewSavedTranscript(absentHarness, sessionBody());
    expect(summaryElements()).toHaveLength(0);
    expect(byTestId("session-transcript-item")).toHaveLength(2);
    expect(getCount(absentHarness)).toBe(1);
    expect(transcriptSectionHtml()).toBe(nullHtml);
  });

  it("shows the ok summary with each order and sends no more request", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(OK_SUMMARY));
    expect(byTestId("call-summary")[0]?.getAttribute("data-status")).toBe("ok");
    expect(textOf("call-summary-intent")).toBe("Check the status of two orders.");
    expect(byTestId("call-summary-order-id").map((el) => el.textContent)).toEqual(["A1042", "B2077"]);
    expect(byTestId("call-summary-order-status").map((el) => el.textContent)).toEqual([
      "shipped",
      "No status",
    ]);
    expect(textOf("call-summary-result")).toBe("The agent gave the status of order A1042.");
    expect(textOf("call-summary-follow-up")).toBe("Send the tracking link for order B2077.");
    expect(getCount(harness)).toBe(1);

    await advance(60000);
    expect(getCount(harness)).toBe(1);
  });

  it("shows only the intent and the result for no orders and no follow-up", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(OK_SUMMARY_PLAIN));
    expect(byTestId("call-summary-row").map((row) => row.getAttribute("data-field"))).toEqual([
      "intent",
      "result",
    ]);
    expect(byTestId("call-summary-orders")).toHaveLength(0);
    expect(byTestId("call-summary-follow-up")).toHaveLength(0);
    expect(getCount(harness)).toBe(1);
  });

  it("shows one status line for a failed summary", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(FAILED_SUMMARY));
    expect(byTestId("call-summary")[0]?.getAttribute("data-status")).toBe("failed");
    expect(byTestId("call-summary-status-line").map((el) => el.textContent)).toEqual([
      "Summary failed: the model did not reply in time.",
    ]);
    expect(byTestId("call-summary-row")).toHaveLength(0);
    expect(byTestId("session-transcript-item")).toHaveLength(2);
  });

  it("shows one status line for a skipped summary", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(SKIPPED_SUMMARY));
    expect(byTestId("call-summary")[0]?.getAttribute("data-status")).toBe("skipped");
    expect(byTestId("call-summary-status-line").map((el) => el.textContent)).toEqual([
      "Summary skipped: the call had no user turn.",
    ]);
    expect(byTestId("call-summary-row")).toHaveLength(0);
    expect(byTestId("session-transcript-item")).toHaveLength(2);
  });

  it("makes one more request for summary null and shows the summary that it gets", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(null));
    expect(byTestId("call-summary")).toHaveLength(0);
    expect(getCount(harness)).toBe(1);

    let resolveSecond: (value: MockResponse) => void = () => {};
    harness.fetchMock.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveSecond = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS);
    });
    expect(getCount(harness)).toBe(2);
    // The automatic request shows no loading state.
    const button = byTestId("view-transcript-btn")[0];
    expect(button?.textContent).toBe("View transcript");
    expect((button as HTMLButtonElement | undefined)?.disabled).toBe(false);
    expect(byTestId("call-summary")).toHaveLength(0);

    await act(async () => {
      resolveSecond(response(sessionBody(OK_SUMMARY_PLAIN)));
    });
    await flush();
    expect(textOf("call-summary-intent")).toBe("Ask for the opening hours.");

    await advance(60000);
    expect(getCount(harness)).toBe(2);
  });

  it("summary stays null after the one more request: the view does not change", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(null));
    const before = transcriptSectionHtml();
    expect(getCount(harness)).toBe(1);

    harness.fetchMock.mockResolvedValueOnce(response(sessionBody(null)));
    await advance(SUMMARY_REFETCH_DELAY_MS - 1);
    expect(getCount(harness)).toBe(1);
    await advance(1);
    expect(getCount(harness)).toBe(2);
    expect(summaryElements()).toHaveLength(0);
    expect(byTestId("transcript-error")).toHaveLength(0);
    expect(transcriptSectionHtml()).toBe(before);

    await advance(60000);
    expect(getCount(harness)).toBe(2);
  });

  it("shows the summary above the transcript, inside transcript-section", async () => {
    const harness = setupMocks();
    await viewSavedTranscript(harness, sessionBody(OK_SUMMARY));
    const section = byTestId("transcript-section")[0]!;
    const summary = byTestId("call-summary")[0]!;
    const transcript = byTestId("session-transcript")[0]!;
    expect(summary).toBeDefined();
    expect(transcript).toBeDefined();
    expect(section.contains(summary)).toBe(true);
    expect(summary.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(byTestId("session-transcript-item")).toHaveLength(2);
    expect(getCount(harness)).toBe(1);
  });
});
