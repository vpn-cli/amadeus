// Locked test of the verifier (run 20261228-2250-webcost, subtask S4).
// It tests the 8 rules of the plan for the cost request of the call controller (GET /sessions/<id>/cost).
// The worker copies this file into the work tree and does not change it. No network: fetch is a mock.
import { PROTOCOL_VERSION } from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COST_KNOWN, COST_SESSION_ID, COST_UNKNOWN } from "../components/CallCost.fixtures.js";
import type { CallCostBody } from "../components/call-cost.js";
import { VoiceCallController, type CallCostState } from "./controller.js";

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

const SESSION_ID = COST_SESSION_ID;
const SECOND_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_URL = `/sessions/${SESSION_ID}`;
const COST_URL = `/sessions/${SESSION_ID}/cost`;
const SECOND_URL = `/sessions/${SECOND_ID}`;
const SECOND_COST_URL = `/sessions/${SECOND_ID}/cost`;
const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";
const DELAY_MS = 3000;
const LONG_MS = 60_000;

const IDLE: CallCostState = { kind: "idle" };
const NONE: CallCostState = { kind: "none" };
/** The second argument of each cost call of fetch. */
const WITH_SIGNAL = { signal: expect.any(AbortSignal) as AbortSignal };

interface FakeResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly json: () => Promise<unknown>;
  readonly blob: () => Promise<Blob>;
}
type Responder = () => Promise<FakeResponse>;

interface FakeSocket {
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  close: (code?: number, reason?: string) => void;
}

interface Harness {
  readonly sockets: FakeSocket[];
  readonly fetchMock: ReturnType<typeof vi.fn>;
  /** Bodies of POST /sessions, in sequence. With an empty list: { session_id: SESSION_ID }. */
  readonly posts: unknown[];
  /** Answers of GET /sessions/<id>, in sequence. With an empty list: a body with summary null. */
  readonly sessions: Responder[];
  /** Answers of GET /sessions/<id>/cost, in sequence. With an empty list: COST_KNOWN of the session. */
  readonly costs: Responder[];
}

const OK_SUMMARY = {
  status: "ok",
  intent: "Check an order",
  orders: [{ order_id: "1042", status: "shipped" }],
  result: "The agent gave the status of order 1042.",
  follow_up: null,
  model: "fake:summary-model",
  prompt_version: "summary-v1",
  reason: null,
  created_at: 6000,
};

function sessionBody(summary: unknown, id: string = SESSION_ID): Record<string, unknown> {
  return {
    session: { id, started_at: 1000, ended_at: 5000, end_reason: "user_end_call", timezone: "UTC", config: {} },
    transcript: [],
    metrics: [],
    errors: [],
    ...(summary === undefined ? {} : { summary }),
  };
}

function costBody(patch: Partial<CallCostBody> = {}): CallCostBody {
  return { ...COST_KNOWN, ...patch };
}

/** The cost after the server stored the usage of the summary request. */
const LATER_COST = costBody({ total_usd: 0.0567, usd_per_minute: 0.5916 });

function respond(status: number, body: unknown): Responder {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(JSON.stringify(body)) as unknown,
    blob: async () => new Blob(),
  });
}

const rejectFetch: Responder = () => Promise.reject(new TypeError("Failed to fetch"));

function deferred(): { readonly responder: Responder; readonly resolve: (status: number, body: unknown) => Promise<void> } {
  let resolveFn: (value: FakeResponse) => void = () => {};
  const pending = new Promise<FakeResponse>((resolve) => {
    resolveFn = resolve;
  });
  return {
    responder: () => pending,
    resolve: async (status, body) => {
      resolveFn(await respond(status, body)());
      await flush();
    },
  };
}

function setup(): Harness {
  const sockets: FakeSocket[] = [];
  const posts: unknown[] = [];
  const sessions: Responder[] = [];
  const costs: Responder[] = [];

  class FakeAudioContext {
    sampleRate: number;
    currentTime = 1.5;
    state: AudioContextState = "suspended";
    destination = {};
    audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createGain = vi.fn(() => ({
      gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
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
    port = { onmessage: null as ((event: MessageEvent<unknown>) => void) | null, postMessage: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();
  }

  class FakeWebSocket implements FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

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

    constructor() {
      sockets.push(this);
    }
  }

  const fetchMock = vi.fn((input: unknown, init?: { method?: string }): Promise<unknown> => {
    const url = String(input);
    if (url === "/sessions" && init?.method === "POST") {
      return respond(201, posts.shift() ?? { session_id: SESSION_ID })();
    }
    const id = url.split("/")[2]?.split("?")[0] ?? "";
    if (url.split("?")[0]!.endsWith("/cost")) {
      return (costs.shift() ?? respond(200, costBody({ session_id: id })))();
    }
    return (sessions.shift() ?? respond(200, sessionBody(null, id)))();
  });

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
  });
  return { sockets, fetchMock, posts, sessions, costs };
}

/** Lets each pending promise and each due fake timer run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

/** Starts a call, ends it and closes its socket, as after a real call. */
async function runEndedCall(h: Harness, ctrl: VoiceCallController, sessionId: string = SESSION_ID): Promise<void> {
  await ctrl.startCall();
  const ws = h.sockets.at(-1)!;
  const send = (payload: unknown) => ws.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
  ws.readyState = 1;
  ws.onopen?.(new Event("open"));
  send({ type: "session_ready", session_id: sessionId, protocol_version: PROTOCOL_VERSION, timezone: "UTC" });
  send({ type: "call_ended", reason: "user_end_call" });
  ws.close(1000, "");
  await flush();
}

async function endedCall(posts: unknown[] = []): Promise<{ readonly h: Harness; readonly ctrl: VoiceCallController }> {
  const h = setup();
  h.posts.push(...posts);
  const ctrl = new VoiceCallController();
  await runEndedCall(h, ctrl);
  return { h, ctrl };
}

/** The arguments of each GET call of fetch, in sequence. */
function getCalls(h: Harness): unknown[][] {
  return h.fetchMock.mock.calls.filter((call) => call[0] !== "/sessions");
}

function urls(h: Harness): unknown[] {
  return getCalls(h).map((call) => call[0]);
}

function costSignals(h: Harness): AbortSignal[] {
  return getCalls(h)
    .filter((call) => String(call[0]).split("?")[0]!.endsWith("/cost"))
    .map((call) => (call[1] as { signal: AbortSignal }).signal);
}

function ready(cost: CallCostBody): CallCostState {
  return { kind: "ready", cost };
}

describe("VoiceCallController: the cost of the saved call (verifier, S4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts with callCost idle, and sends no cost request before the load of the saved session", async () => {
    const h = setup();
    const ctrl = new VoiceCallController();
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);
    await runEndedCall(h, ctrl);
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(getCalls(h)).toEqual([]);
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);
    ctrl.unmount();
  });

  it("sends one cost request after a load with a summary object, and no more in the next 60000 ms", async () => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY)));
    await ctrl.loadTranscript();
    await flush();
    expect(getCalls(h)).toEqual([[SESSION_URL], [COST_URL, WITH_SIGNAL]]);
    expect(ctrl.getSnapshot().callCost).toEqual(ready(COST_KNOWN));
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");

    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(getCalls(h)).toEqual([[SESSION_URL], [COST_URL, WITH_SIGNAL]]);
    ctrl.unmount();
  });

  it("sends one cost request after a load with no key summary", async () => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(respond(200, sessionBody(undefined)));
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL]);
    ctrl.unmount();
  });

  it("sends session, cost, session, cost for summary null, and the second cost replaces the first cost", async () => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(respond(200, sessionBody(null)), respond(200, sessionBody(OK_SUMMARY)));
    h.costs.push(respond(200, COST_KNOWN), respond(200, LATER_COST));
    await ctrl.loadTranscript();
    await flush();
    expect(ctrl.getSnapshot().callCost).toEqual(ready(COST_KNOWN));
    await vi.advanceTimersByTimeAsync(DELAY_MS - 1);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL]);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    const all = [[SESSION_URL], [COST_URL, WITH_SIGNAL], [SESSION_URL], [COST_URL, WITH_SIGNAL]];
    expect(getCalls(h)).toEqual(all);
    expect(ctrl.getSnapshot().callCost).toEqual(ready(LATER_COST));
    expect(ctrl.getSnapshot().transcriptData?.summary).toEqual(OK_SUMMARY);

    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(getCalls(h)).toEqual(all);
    ctrl.unmount();
  });

  it("sends the second cost request only after the second session request settled", async () => {
    const { h, ctrl } = await endedCall();
    const second = deferred();
    h.sessions.push(respond(200, sessionBody(null)), second.responder);
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL]);
    await second.resolve(200, sessionBody(OK_SUMMARY));
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL, COST_URL]);
    ctrl.unmount();
  });

  it.each<[string, Responder]>([
    ["HTTP 500", respond(500, { error: "internal" })],
    ["a rejected fetch", rejectFetch],
    ["a body that the schema rejects", respond(200, { session: "x" })],
    ["a body with summary null", respond(200, sessionBody(null))],
  ])("sends the second cost request also when the second session request gives %s", async (_label, second) => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(respond(200, sessionBody(null)), second);
    h.costs.push(respond(200, COST_KNOWN), respond(200, LATER_COST));
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL, COST_URL]);
    expect(ctrl.getSnapshot().callCost).toEqual(ready(LATER_COST));
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().transcriptError).toBeNull();
    ctrl.unmount();
  });

  it("sends one cost request after each manual load, and a new request aborts an open one", async () => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY)), respond(200, sessionBody(OK_SUMMARY)));
    const first = deferred();
    h.costs.push(first.responder, respond(200, LATER_COST));
    await ctrl.loadTranscript();
    await flush();
    expect(costSignals(h).map((signal) => signal.aborted)).toEqual([false]);
    await ctrl.loadTranscript();
    await flush();
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL, COST_URL]);
    expect(costSignals(h)[0]!.aborted).toBe(true);
    await first.resolve(200, COST_KNOWN);
    expect(ctrl.getSnapshot().callCost).toEqual(ready(LATER_COST));
    ctrl.unmount();
  });

  it("does not wait for the cost: the transcript and the late summary show while the first cost request is open", async () => {
    const { h, ctrl } = await endedCall();
    const first = deferred();
    const second = deferred();
    h.costs.push(first.responder, second.responder);
    h.sessions.push(respond(200, sessionBody(null)), respond(200, sessionBody(OK_SUMMARY)));
    // If loadTranscript waits for the cost, this await never ends and the test times out.
    await ctrl.loadTranscript();
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);
    expect(costSignals(h).map((signal) => signal.aborted)).toEqual([false]);

    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    expect(ctrl.getSnapshot().transcriptData?.summary).toEqual(OK_SUMMARY);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL, COST_URL]);
    expect(costSignals(h).map((signal) => signal.aborted)).toEqual([true, false]);
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);

    // The late result of the aborted request changes nothing.
    const before = ctrl.getSnapshot();
    await first.resolve(200, COST_UNKNOWN);
    expect(Object.is(ctrl.getSnapshot(), before)).toBe(true);
    await second.resolve(200, LATER_COST);
    expect(ctrl.getSnapshot().callCost).toEqual(ready(LATER_COST));
    ctrl.unmount();
  });

  it("sets the transcript state before the cost request goes out", async () => {
    const { h, ctrl } = await endedCall();
    let statusAtCost = "";
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY)));
    h.costs.push(() => {
      statusAtCost = ctrl.getSnapshot().transcriptStatus;
      return respond(200, COST_KNOWN)();
    });
    await ctrl.loadTranscript();
    await flush();
    expect(statusAtCost).toBe("loaded");
    ctrl.unmount();
  });

  const FAILURES: ReadonlyArray<readonly [string, Responder]> = [
    ["a 404", respond(404, { error: "not_found", message: "Session not found" })],
    ["HTTP 500", respond(500, { error: "internal" })],
    ["HTTP 503", respond(503, { error: "cost_unavailable" })],
    ["HTTP 401", respond(401, { error: "invalid_session_token" })],
    ["a rejected fetch", rejectFetch],
    ["a rejected json()", async () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("bad json")), blob: async () => new Blob() })],
    ["a body that the parser rejects", respond(200, { ...COST_KNOWN, lines: "x" })],
    ["a body with a different session_id", respond(200, { ...COST_KNOWN, session_id: SECOND_ID })],
  ];

  it.each(FAILURES)("gives callCost none for %s, with the transcript loaded, no retry and no console output", async (_label, failure) => {
    const { h, ctrl } = await endedCall();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY)));
    h.costs.push(failure);
    await ctrl.loadTranscript();
    await flush();
    await vi.advanceTimersByTimeAsync(LONG_MS);
    const snap = ctrl.getSnapshot();
    expect(snap.callCost).toEqual(NONE);
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptError).toBeNull();
    expect(snap.errorMessage).toBeNull();
    expect(snap.transcriptData?.summary).toEqual(OK_SUMMARY);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL]);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
    ctrl.unmount();
  });

  it.each(FAILURES)("keeps the first cost and the snapshot object when the second cost request gives %s", async (_label, failure) => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(respond(200, sessionBody(null)), respond(200, sessionBody(null)));
    h.costs.push(respond(200, COST_KNOWN), failure);
    await ctrl.loadTranscript();
    await flush();
    const before = ctrl.getSnapshot();
    expect(before.callCost).toEqual(ready(COST_KNOWN));
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    expect(urls(h)).toHaveLength(4);
    expect(Object.is(ctrl.getSnapshot(), before)).toBe(true);
    ctrl.unmount();
  });

  it("shows the second cost after a first 404, and keeps none after two 404", async () => {
    const good = await endedCall();
    good.h.costs.push(respond(404, { error: "not_found" }), respond(200, LATER_COST));
    await good.ctrl.loadTranscript();
    await flush();
    expect(good.ctrl.getSnapshot().callCost).toEqual(NONE);
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    expect(good.ctrl.getSnapshot().callCost).toEqual(ready(LATER_COST));
    good.ctrl.unmount();

    const bad = await endedCall();
    bad.h.costs.push(respond(404, { error: "not_found" }), respond(404, { error: "not_found" }));
    await bad.ctrl.loadTranscript();
    await flush();
    const before = bad.ctrl.getSnapshot();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    expect(urls(bad.h)).toHaveLength(4);
    expect(Object.is(bad.ctrl.getSnapshot(), before)).toBe(true);
    expect(before.callCost).toEqual(NONE);
    bad.ctrl.unmount();
  });

  it("puts the token only in the URL of each cost request, not in the snapshot", async () => {
    const { h, ctrl } = await endedCall([{ session_id: SESSION_ID, token: TOKEN, token_expires_at: 1767225600000 }]);
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    const sessionCall = [`${SESSION_URL}?token=${ENCODED_TOKEN}`];
    const costCall = [`${COST_URL}?token=${ENCODED_TOKEN}`, WITH_SIGNAL];
    expect(getCalls(h)).toEqual([sessionCall, costCall, sessionCall, costCall]);
    for (const call of getCalls(h)) {
      expect(Object.keys((call[1] as object | undefined) ?? { signal: null })).toEqual(["signal"]);
    }
    expect(ctrl.getSnapshot().callCost.kind).toBe("ready");
    const json = JSON.stringify(ctrl.getSnapshot());
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(ENCODED_TOKEN);
    ctrl.unmount();
  });

  it.each<[string, Responder]>([
    ["HTTP 500", respond(500, { error: "internal" })],
    ["HTTP 404", respond(404, { error: "not_found" })],
    ["a rejected fetch", rejectFetch],
    ["a body that the schema rejects", respond(200, sessionBody({ ...OK_SUMMARY, status: "done" }))],
  ])("sends no cost request after a load that fails with %s", async (_label, failure) => {
    const { h, ctrl } = await endedCall();
    h.sessions.push(failure);
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("error");
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);
    expect(getCalls(h)).toEqual([[SESSION_URL]]);
    ctrl.unmount();
  });

  it("aborts the open cost request at unmount, and its late result changes nothing", async () => {
    const { h, ctrl } = await endedCall();
    const late = deferred();
    h.costs.push(late.responder);
    await ctrl.loadTranscript();
    await flush();
    ctrl.unmount();
    expect(costSignals(h).map((signal) => signal.aborted)).toEqual([true]);
    const before = ctrl.getSnapshot();
    await late.resolve(200, COST_KNOWN);
    expect(Object.is(ctrl.getSnapshot(), before)).toBe(true);
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL]);
  });

  it("sends no cost request when the controller unmounts before the session answer comes", async () => {
    const { h, ctrl } = await endedCall();
    const late = deferred();
    h.sessions.push(late.responder);
    const load = ctrl.loadTranscript();
    ctrl.unmount();
    await late.resolve(200, sessionBody(OK_SUMMARY));
    await load;
    await flush();
    expect(urls(h)).toEqual([SESSION_URL]);
  });

  it("aborts the open cost request at a new call, and its late result does not show in the new call", async () => {
    const { h, ctrl } = await endedCall([{ session_id: SESSION_ID }, { session_id: SECOND_ID }]);
    const late = deferred();
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY)));
    h.costs.push(late.responder);
    await ctrl.loadTranscript();
    await flush();
    await runEndedCall(h, ctrl, SECOND_ID);
    expect(costSignals(h).map((signal) => signal.aborted)).toEqual([true]);
    await late.resolve(200, COST_KNOWN);
    expect(ctrl.getSnapshot().sessionId).toBe(SECOND_ID);
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);

    // The new call loads its own cost.
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY, SECOND_ID)));
    await ctrl.loadTranscript();
    await flush();
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SECOND_URL, SECOND_COST_URL]);
    expect(ctrl.getSnapshot().callCost).toEqual(ready(costBody({ session_id: SECOND_ID })));
    ctrl.unmount();
  });

  it("sets callCost to idle when a new call starts, and a 404 of the new call does not bring the old cost back", async () => {
    const { h, ctrl } = await endedCall([{ session_id: SESSION_ID }, { session_id: SECOND_ID }]);
    h.sessions.push(respond(200, sessionBody(OK_SUMMARY)));
    await ctrl.loadTranscript();
    await flush();
    expect(ctrl.getSnapshot().callCost).toEqual(ready(COST_KNOWN));

    const states: CallCostState[] = [];
    const unsubscribe = ctrl.subscribe(() => states.push(ctrl.getSnapshot().callCost));
    await runEndedCall(h, ctrl, SECOND_ID);
    unsubscribe();
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((state) => state.kind === "idle")).toBe(true);

    h.sessions.push(respond(200, sessionBody(OK_SUMMARY, SECOND_ID)));
    h.costs.push(respond(404, { error: "not_found" }));
    await ctrl.loadTranscript();
    await flush();
    expect(ctrl.getSnapshot().callCost).toEqual(NONE);
    ctrl.unmount();
  });

  it("sends no second cost request for the old session when a new call starts before the second session request settles", async () => {
    const { h, ctrl } = await endedCall([{ session_id: SESSION_ID }, { session_id: SECOND_ID }]);
    const second = deferred();
    h.sessions.push(respond(200, sessionBody(null)), second.responder);
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL]);

    await runEndedCall(h, ctrl, SECOND_ID);
    await second.resolve(200, sessionBody(OK_SUMMARY));
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL]);
    expect(ctrl.getSnapshot().callCost).toEqual(IDLE);
    ctrl.unmount();
  });

  it("sends no second cost request when the controller unmounts before the second session request settles", async () => {
    const { h, ctrl } = await endedCall();
    const second = deferred();
    h.sessions.push(respond(200, sessionBody(null)), second.responder);
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await flush();
    ctrl.unmount();
    await second.resolve(200, sessionBody(OK_SUMMARY));
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(urls(h)).toEqual([SESSION_URL, COST_URL, SESSION_URL]);
  });
});
