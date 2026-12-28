// Locked test of the verifier (run 20261226-0942-sumweb, subtask S1).
// It tests the rules R1 to R9 of the plan: one automatic second GET of the
// session 3000 ms after a manual load that gives `summary: null`.
// The worker copies this file into the work tree and does not change it.
import { PROTOCOL_VERSION } from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUMMARY_REFETCH_DELAY_MS, VoiceCallController } from "./controller.js";

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SECOND_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_URL = `/sessions/${SESSION_ID}`;
const SECOND_URL = `/sessions/${SECOND_ID}`;
const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
const TOKEN_URL = `/sessions/${SESSION_ID}?token=v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h`;
const TOKEN_COST_URL = `/sessions/${SESSION_ID}/cost?token=v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h`;

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  close: (code?: number, reason?: string) => void;
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

type GetResponder = () => Promise<FakeResponse>;

interface Harness {
  sockets: FakeSocket[];
  fetchMock: ReturnType<typeof vi.fn>;
  /** Bodies of POST /sessions, in sequence. With an empty list: { session_id: SESSION_ID }. */
  postBodies: unknown[];
  /** Responses of the GET requests, in sequence. With an empty list: a body with summary null. */
  getResponses: GetResponder[];
}

function baseBody(id: string = SESSION_ID): Record<string, unknown> {
  return {
    session: {
      id,
      started_at: 1000,
      ended_at: 5000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    },
    transcript: [],
    metrics: [],
    errors: [],
  };
}

function bodyWith(summary: unknown, id: string = SESSION_ID): Record<string, unknown> {
  return { ...baseBody(id), summary };
}

const OK_SUMMARY = {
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
};

const FAILED_SUMMARY = {
  status: "failed",
  intent: null,
  orders: null,
  result: null,
  follow_up: null,
  model: "fake:summary-model",
  prompt_version: "summary-v1",
  reason: "timeout",
  created_at: 6000,
};

const SKIPPED_SUMMARY = { ...FAILED_SUMMARY, status: "skipped", reason: "no_user_turn" };

function respond(status: number, body: unknown): GetResponder {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function deferred(): { responder: GetResponder; resolve: (body: unknown) => void } {
  let resolveFn: (value: FakeResponse) => void = () => {};
  const pending = new Promise<FakeResponse>((resolve) => {
    resolveFn = resolve;
  });
  return {
    responder: () => pending,
    resolve: (body: unknown) => resolveFn({ ok: true, status: 200, json: async () => body }),
  };
}

function setup(): Harness {
  const sockets: FakeSocket[] = [];
  const postBodies: unknown[] = [];
  const getResponses: GetResponder[] = [];

  class FakeAudioContext {
    sampleRate: number;
    currentTime = 1.5;
    state: AudioContextState = "suspended";
    destination = {};
    audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createGain = vi.fn(() => {
      const gainParam = {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn((val: number) => {
          gainParam.value = val;
        }),
        linearRampToValueAtTime: vi.fn((val: number) => {
          gainParam.value = val;
        }),
      };
      return { gain: gainParam, connect: vi.fn(), disconnect: vi.fn() };
    });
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
    name: string;
    port = { onmessage: null as ((event: MessageEvent<unknown>) => void) | null, postMessage: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();

    constructor(_ctx: unknown, name: string) {
      this.name = name;
    }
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
    close = (code = 1000, reason = ""): void => {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    };

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }

  const fetchMock = vi.fn((input: unknown, init?: { method?: string }) => {
    if (input === "/sessions" && init?.method === "POST") {
      const body = postBodies.shift() ?? { session_id: SESSION_ID };
      return Promise.resolve({ ok: true, status: 201, json: async () => body });
    }
    const next = getResponses.shift();
    if (next) {
      return next();
    }
    return respond(200, bodyWith(null))();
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

  return { sockets, fetchMock, postBodies, getResponses };
}

function sendServerJson(ws: FakeSocket, payload: unknown): void {
  ws.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
}

/** Lets each pending promise and each due fake timer run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

/** Starts a call, ends it and closes its socket, as after a real call. */
async function runEndedCall(h: Harness, ctrl: VoiceCallController, sessionId: string): Promise<void> {
  await ctrl.startCall();
  const ws = h.sockets.at(-1)!;
  ws.readyState = 1;
  ws.onopen?.(new Event("open"));
  sendServerJson(ws, {
    type: "session_ready",
    session_id: sessionId,
    protocol_version: PROTOCOL_VERSION,
    timezone: "UTC",
  });
  sendServerJson(ws, { type: "state", state: "LISTENING" });
  sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });
  ws.close(1000, "");
  await flush();
}

/** One manual load with the given response. */
async function manualLoad(h: Harness, ctrl: VoiceCallController, responder: GetResponder): Promise<void> {
  h.getResponses.push(responder);
  await ctrl.loadTranscript();
  await flush();
}

function getCount(h: Harness, url: string): number {
  return h.fetchMock.mock.calls.filter((call) => call[0] === url).length;
}

function callsTo(h: Harness, url: string): unknown[][] {
  return h.fetchMock.mock.calls.filter((call) => call[0] === url);
}

describe("VoiceCallController (verifier: second request for a null summary)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("exports the delay SUMMARY_REFETCH_DELAY_MS with the value 3000", () => {
    expect(SUMMARY_REFETCH_DELAY_MS).toBe(3000);
  });

  it("sends the automatic GET after 3000 ms with exactly 1 argument, and a maximum of one in each call", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(getCount(h, SESSION_URL)).toBe(1);

    await vi.advanceTimersByTimeAsync(2999);
    expect(getCount(h, SESSION_URL)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(2);
    expect(callsTo(h, SESSION_URL)[1]).toEqual([SESSION_URL]);

    // The automatic response has summary null (the default GET response of the harness).
    await vi.advanceTimersByTimeAsync(60000);
    expect(getCount(h, SESSION_URL)).toBe(2);

    // 2 more manual loads with summary null start no new timer in the same call.
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    expect(getCount(h, SESSION_URL)).toBe(4);
    await vi.advanceTimersByTimeAsync(60000);
    expect(getCount(h, SESSION_URL)).toBe(4);

    ctrl.unmount();
  });

  it("applies an ok summary object of the automatic response in one snapshot update, with no loading state", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));

    const late = deferred();
    h.getResponses.push(late.responder);
    await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(2);

    // The automatic request is open.
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().transcriptError).toBeNull();
    expect(ctrl.getSnapshot().transcriptData?.summary).toBeNull();

    const listener = vi.fn();
    ctrl.subscribe(listener);
    const secondBody = bodyWith(OK_SUMMARY);
    late.resolve(secondBody);
    await flush();

    const snap = ctrl.getSnapshot();
    expect(snap.transcriptData?.summary).toEqual(OK_SUMMARY);
    expect(snap.transcriptData).toEqual(secondBody);
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptError).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);

    ctrl.unmount();
  });

  it.each<[string, GetResponder]>([
    ["HTTP 500", respond(500, { error: "internal" })],
    ["a rejected fetch", () => Promise.reject(new Error("network down"))],
    [
      "a rejected json()",
      async () => ({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("bad json")),
      }),
    ],
    ["a body that fails the schema", respond(200, bodyWith({ ...OK_SUMMARY, status: "done" }))],
    ["a body with summary null", respond(200, bodyWith(null))],
    ["a body with no key summary", respond(200, baseBody())],
  ])("keeps the snapshot and writes nothing to the console when the automatic request gets %s", async (_name, responder) => {
    const h = setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS - 1);
    await flush();

    const before = ctrl.getSnapshot();
    const listener = vi.fn();
    ctrl.subscribe(listener);
    for (const spy of consoleSpies) {
      spy.mockClear();
    }

    h.getResponses.push(responder);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    await vi.advanceTimersByTimeAsync(60000);
    await flush();

    expect(getCount(h, SESSION_URL)).toBe(2);
    expect(Object.is(ctrl.getSnapshot(), before)).toBe(true);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().transcriptError).toBeNull();
    expect(listener).toHaveBeenCalledTimes(0);
    for (const spy of consoleSpies) {
      expect(spy).toHaveBeenCalledTimes(0);
    }

    ctrl.unmount();
  });

  it.each<[string, unknown]>([
    ["an ok summary object", bodyWith(OK_SUMMARY)],
    ["a failed summary object", bodyWith(FAILED_SUMMARY)],
    ["a skipped summary object", bodyWith(SKIPPED_SUMMARY)],
    ["no key summary", baseBody()],
  ])("sends no automatic request when the first body has %s", async (_name, body) => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, body));
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");

    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("sends no automatic request when the manual load ends with a load error (HTTP 500)", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(500, { error: "internal" }));
    expect(ctrl.getSnapshot().transcriptStatus).toBe("error");

    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("sends the token only in the URL of the manual load and of the automatic request", async () => {
    const h = setup();
    h.postBodies.push({ session_id: SESSION_ID, token: TOKEN, token_expires_at: 1767225600000 });
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS);
    await flush();

    const getCalls = h.fetchMock.mock.calls.filter((call) => call[0] !== "/sessions");
    const costCall = [TOKEN_COST_URL, { signal: expect.any(AbortSignal) }];
    expect(getCalls).toEqual([[TOKEN_URL], costCall, [TOKEN_URL], costCall]);

    ctrl.unmount();
  });

  it("sends no GET of the old call after a new call starts before 3000 ms, and the new call can start one new timer", async () => {
    const h = setup();
    h.postBodies.push({ session_id: SESSION_ID }, { session_id: SECOND_ID });
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await vi.advanceTimersByTimeAsync(1000);

    await ctrl.startCall();
    expect(ctrl.getSnapshot().transcriptStatus).toBe("idle");
    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(1);

    // The new call: one new timer after a manual load with summary null.
    const ws = h.sockets.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.(new Event("open"));
    sendServerJson(ws, {
      type: "session_ready",
      session_id: SECOND_ID,
      protocol_version: PROTOCOL_VERSION,
      timezone: "UTC",
    });
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });
    ws.close(1000, "");
    await flush();
    await manualLoad(h, ctrl, respond(200, bodyWith(null, SECOND_ID)));
    expect(getCount(h, SECOND_URL)).toBe(1);
    await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS);
    await flush();
    expect(getCount(h, SECOND_URL)).toBe(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(getCount(h, SECOND_URL)).toBe(2);
    expect(getCount(h, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("ignores a late automatic response after a new call starts", async () => {
    const h = setup();
    h.postBodies.push({ session_id: SESSION_ID }, { session_id: SECOND_ID });
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));

    const late = deferred();
    h.getResponses.push(late.responder);
    await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(2);

    await ctrl.startCall();
    expect(ctrl.getSnapshot().sessionId).toBe(SECOND_ID);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("idle");

    late.resolve(bodyWith(OK_SUMMARY));
    await flush();
    expect(ctrl.getSnapshot().transcriptData).toBeNull();
    expect(ctrl.getSnapshot().transcriptStatus).toBe("idle");
    expect(ctrl.getSnapshot().transcriptError).toBeNull();

    ctrl.unmount();
  });

  it("sends no request after unmount before 3000 ms", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await vi.advanceTimersByTimeAsync(1000);

    ctrl.unmount();
    const fetchCount = h.fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(h.fetchMock.mock.calls.length).toBe(fetchCount);
  });

  it("ignores a late automatic response after unmount", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));

    const late = deferred();
    h.getResponses.push(late.responder);
    await vi.advanceTimersByTimeAsync(SUMMARY_REFETCH_DELAY_MS);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(2);

    ctrl.unmount();
    const before = ctrl.getSnapshot();
    late.resolve(bodyWith(OK_SUMMARY));
    await flush();
    expect(Object.is(ctrl.getSnapshot(), before)).toBe(true);
  });

  it("sends no automatic request when a second manual load before 3000 ms gets a summary object", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await vi.advanceTimersByTimeAsync(1000);
    await manualLoad(h, ctrl, respond(200, bodyWith(OK_SUMMARY)));
    expect(getCount(h, SESSION_URL)).toBe(2);

    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(2);
    expect(ctrl.getSnapshot().transcriptData?.summary).toEqual(OK_SUMMARY);

    ctrl.unmount();
  });

  it("sends no automatic request when a second manual load before 3000 ms ends with a load error", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    await runEndedCall(h, ctrl, SESSION_ID);
    await manualLoad(h, ctrl, respond(200, bodyWith(null)));
    await vi.advanceTimersByTimeAsync(1000);
    await manualLoad(h, ctrl, respond(500, { error: "internal" }));
    expect(ctrl.getSnapshot().transcriptStatus).toBe("error");

    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(getCount(h, SESSION_URL)).toBe(2);

    ctrl.unmount();
  });
});
