import { PROTOCOL_VERSION } from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceCallController } from "./controller.js";

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const NOW = Date.UTC(2026, 11, 29, 18, 30, 0);

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  readonly send = vi.fn();
  readonly close = vi.fn(() => this.drop());

  /** The browser closes the socket: onclose, with no reason for the page. */
  drop(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }

  receive(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
  }
}

interface Harness {
  readonly fetchMock: ReturnType<typeof vi.fn>;
  readonly getUserMedia: ReturnType<typeof vi.fn>;
  readonly stopTrack: ReturnType<typeof vi.fn>;
  readonly sockets: FakeWebSocket[];
}

function setup(): Harness {
  const sockets: FakeWebSocket[] = [];
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      currentTime = 0;
      destination = {};
      readonly sampleRate: number;
      audioWorklet = { addModule: vi.fn(async () => {}) };
      createMediaStreamSource = vi.fn(node);
      createGain = vi.fn(() => ({ ...node(), gain: { value: 1 } }));
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      constructor(options?: AudioContextOptions) {
        this.sampleRate = options?.sampleRate ?? 48000;
      }
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port = { onmessage: null, postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal(
    "WebSocket",
    class extends FakeWebSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    },
  );
  const fetchMock = vi.fn(async () => Response.json({ session_id: SESSION_ID }, { status: 201 }));
  vi.stubGlobal("fetch", fetchMock);
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }));
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  return { fetchMock, getUserMedia, stopTrack, sockets };
}

function refuse(h: Harness, status: number, body: BodyInit | null, retryAfter?: string): void {
  h.fetchMock.mockResolvedValueOnce(
    new Response(body, {
      status,
      headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
    }),
  );
}

describe("VoiceCallController (refused call)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("puts the refusal view of POST /sessions in the snapshot and opens no WebSocket", async () => {
    const h = setup();
    refuse(h, 429, JSON.stringify({ error: "rate_limited", message: "x" }), "45");
    const ctrl = new VoiceCallController();
    expect(ctrl.getSnapshot().refusal).toBeNull();
    await ctrl.startCall();

    const snap = ctrl.getSnapshot();
    expect(snap.refusal).toEqual({
      kind: "rate_limited",
      title: "Too many calls just now",
      sentence: "The demo permits only a few calls each minute. Wait 45 seconds, then try again.",
      retryAtMs: NOW + 45_000,
    });
    expect(snap.errorMessage).toBeNull();
    expect(snap.connectionStatus).toBe("disconnected");
    expect(snap.sessionId).toBeNull();
    expect(h.sockets).toHaveLength(0);
    expect(h.stopTrack).toHaveBeenCalled();
    ctrl.unmount();
  });

  it.each([
    ["a body that is not JSON", 502, "<html>Bad gateway</html>", "server_error"],
    ["no body", 500, null, "server_error"],
    ["an unknown code", 400, JSON.stringify({ error: "bad_request" }), "unknown"],
  ])("gives a view for %s", async (_name, status, body, kind) => {
    const h = setup();
    refuse(h, status, body);
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    expect(ctrl.getSnapshot().refusal?.kind).toBe(kind);
    expect(ctrl.getSnapshot().errorMessage).toBeNull();
    ctrl.unmount();
  });

  it("does not wait for a body that stalls, and stops the microphone", async () => {
    const h = setup();
    h.fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start: (stream) => stream.enqueue(new TextEncoder().encode('{"error":')),
        }),
        { status: 503, headers: { "retry-after": "5" } },
      ),
    );
    const ctrl = new VoiceCallController();
    const start = ctrl.startCall();
    await vi.advanceTimersByTimeAsync(2000);
    await start;
    expect(ctrl.getSnapshot().refusal).toMatchObject({
      kind: "server_error",
      retryAtMs: NOW + 5_000,
    });
    expect(h.stopTrack).toHaveBeenCalled();
    ctrl.unmount();
  });

  it("gives the network view when fetch rejects", async () => {
    const h = setup();
    h.fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    expect(ctrl.getSnapshot().refusal?.kind).toBe("network_error");
    expect(ctrl.getSnapshot().errorMessage).toBeNull();
    ctrl.unmount();
  });

  it("opens no microphone and sends no request by itself after a refusal, also after the retry time", async () => {
    const h = setup();
    refuse(h, 503, JSON.stringify({ error: "server_draining" }), "5");
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.getUserMedia).toHaveBeenCalledTimes(1);
    ctrl.unmount();
  });

  it("removes the view when a new call starts", async () => {
    const h = setup();
    refuse(h, 503, JSON.stringify({ error: "too_many_sessions" }));
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    expect(ctrl.getSnapshot().refusal?.kind).toBe("too_many_sessions");

    const second = ctrl.startCall();
    expect(ctrl.getSnapshot().refusal).toBeNull();
    await second;
    expect(h.sockets).toHaveLength(1);
    expect(ctrl.getSnapshot().refusal).toBeNull();
    ctrl.unmount();
  });

  it("shows no view for a refusal that arrives after the user ended the call", async () => {
    const h = setup();
    let answer: (res: Response) => void = () => {};
    h.fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    const ctrl = new VoiceCallController();
    const start = ctrl.startCall();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    ctrl.endCall();
    answer(Response.json({ error: "too_many_sessions" }, { status: 503 }));
    await start;
    expect(ctrl.getSnapshot().refusal).toBeNull();
    expect(ctrl.getSnapshot().errorMessage).toBeNull();
    ctrl.unmount();
  });

  it("does not disturb a new call when the refusal of an ended call arrives late", async () => {
    const h = setup();
    let answer: (res: Response) => void = () => {};
    h.fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    const ctrl = new VoiceCallController();
    const first = ctrl.startCall();
    await vi.advanceTimersByTimeAsync(0);
    ctrl.endCall();
    await ctrl.startCall();
    h.sockets[0]!.readyState = FakeWebSocket.OPEN;

    answer(Response.json({ error: "too_many_sessions" }, { status: 503 }));
    await first;
    expect(h.sockets[0]!.close).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().refusal).toBeNull();
    expect(ctrl.getSnapshot().connectionStatus).toBe("connecting");
    ctrl.unmount();
  });

  it("shows the connection view when the WebSocket fails before session_ready", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    h.sockets[0]!.onerror?.(new Event("error"));
    h.sockets[0]!.drop();
    const snap = ctrl.getSnapshot();
    expect(snap.refusal).toEqual({
      kind: "connection_failed",
      title: "Couldn't connect",
      sentence: "The call could not connect. You can try again later.",
      retryAtMs: null,
    });
    expect(snap.errorMessage).toBeNull();
    expect(snap.connectionStatus).toBe("disconnected");
    ctrl.unmount();
  });

  it("shows the connection view when the WebSocket closes before session_ready with no error event", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    h.sockets[0]!.drop();
    expect(ctrl.getSnapshot().refusal?.kind).toBe("connection_failed");
    ctrl.unmount();
  });

  it.each([
    ["server_shutdown", "server_draining"],
    ["protocol_mismatch", "page_outdated"],
    ["internal_error", "connection_failed"],
  ])("keeps the reason %s that the server states before session_ready", async (code, kind) => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = h.sockets[0]!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.receive({ type: "error", code, stage: "session", message: "x", recoverable: false });
    ws.drop();
    expect(ctrl.getSnapshot().refusal?.kind).toBe(kind);
    ctrl.unmount();
  });

  it("removes the view when the next start fails before it opens the microphone", async () => {
    const h = setup();
    refuse(h, 503, JSON.stringify({ error: "too_many_sessions" }));
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("no device");
        }
      },
    );
    await ctrl.startCall();
    expect(ctrl.getSnapshot().refusal).toBeNull();
    expect(ctrl.getSnapshot().errorMessage).toBe("AudioContext initialization failed: no device");
    ctrl.unmount();
  });

  it("shows no connection view when the user ends the call before session_ready", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    ctrl.endCall();
    h.sockets[0]!.onerror?.(new Event("error"));
    expect(h.sockets[0]!.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ctrl.getSnapshot().refusal).toBeNull();
    ctrl.unmount();
  });

  it("keeps the error text and shows no view when the WebSocket fails after session_ready", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = h.sockets[0]!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.receive({
      type: "session_ready",
      session_id: SESSION_ID,
      protocol_version: PROTOCOL_VERSION,
      timezone: "UTC",
    });
    ws.receive({ type: "state", state: "LISTENING" });
    expect(ctrl.getSnapshot().connectionStatus).toBe("connected");
    ws.onerror?.(new Event("error"));
    ws.drop();
    expect(ctrl.getSnapshot().refusal).toBeNull();
    expect(ctrl.getSnapshot().errorMessage).toBe("WebSocket error occurred.");
    ctrl.unmount();
  });
});
