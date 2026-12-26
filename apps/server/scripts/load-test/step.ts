/**
 * One step of the load test: start the server child process, drive N simulated calls against it, measure one
 * window, and stop the server. The server stops at the end of the step, also after an error.
 * Times are in milliseconds from performance.now(), unless the name says otherwise.
 */
import { Buffer } from "node:buffer";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { type ServerJsonEvent, ServerJsonEventSchema } from "@amadeus/protocol";
import { type RawData, WebSocket } from "ws";
import { rawDataToUint8Array, rawDataToUtf8 } from "../../src/ws/raw-data.js";
import { type CallAction, SimulatedCall } from "./call.js";
import { type FixtureFrames, fixtureOffset, framePhaseMs, rampDelayMs } from "./frames.js";
import { type ProbeMessage, summarizeProbeWindow } from "./probe.js";
import { type PassRule, buildStepStats } from "./rule.js";
import { type LoadServer, type StartLoadServerOptions, startLoadServer } from "./server-process.js";
import type { AffinityResult, StepStats } from "./types.js";

/** The calls start in this time, one after the other, so that they do not open at the same time. */
export const RAMP_MS = 2000;
/** The time between the ready calls and the start of the window. */
export const SETTLE_MS = 3000;
/** The maximum time for the close of the sockets after end_call. */
export const STOP_WAIT_MS = 3000;

export interface StepOptions {
  readonly calls: number;
  readonly fixture: FixtureFrames;
  readonly windowMs: number;
  readonly affinity: "one-core" | "none";
  readonly cpuIndex: number;
  /** The logical processors of the core limit. If absent, the server start uses [cpuIndex]. */
  readonly cpuIndexes?: readonly number[];
  /** The value of VAD_WORKERS in the server process. If absent, the server start uses 0. */
  readonly vadWorkers?: number;
  readonly rule: PassRule;
}

export interface StepRun {
  readonly stats: StepStats;
  readonly serverPid: number;
  readonly affinity: AffinityResult;
}

/** The probe messages of the server process, with the time of their arrival in the load-test process. */
export interface ProbeLog {
  readonly entries: readonly { readonly message: ProbeMessage; readonly receivedAtMs: number }[];
}

export interface StepDeps {
  readonly startServer: (options: StartLoadServerOptions) => Promise<LoadServer>;
  readonly driveCalls: (server: LoadServer, options: StepOptions, probes: ProbeLog) => Promise<StepStats>;
}

/** The interval of the checks of the server in the window. */
const WINDOW_CHECK_MS = 100;
/** The maximum time of one POST /sessions request. */
const POST_TIMEOUT_MS = 10000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

type CallPhase = "waiting" | "posting" | "opening" | "open" | "failed" | "closed";

interface CallHandle {
  readonly sim: SimulatedCall;
  readonly startAtMs: number;
  phase: CallPhase;
  ws: WebSocket | null;
  openAtMs: number | null;
}

interface PostResult {
  readonly status: number | null;
  readonly body: string;
}

/** POST /sessions with node:http (not fetch, lesson L-9). A failed request gives the status null. */
function postSession(port: number, signal: AbortSignal): Promise<PostResult> {
  const body = JSON.stringify({ mode: "agent" });
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: PostResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/sessions",
        method: "POST",
        agent: false,
        signal,
        timeout: POST_TIMEOUT_MS,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => done({ status: response.statusCode ?? null, body: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", () => done({ status: null, body: "" }));
      },
    );
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", () => done({ status: null, body: "" }));
    request.end(body);
  });
}

function sessionIdOf(result: PostResult): string | null {
  if (result.status !== 201) return null;
  try {
    const parsed: unknown = JSON.parse(result.body);
    if (typeof parsed === "object" && parsed !== null) {
      const id = (parsed as Record<string, unknown>).session_id;
      if (typeof id === "string" && id.length > 0) return id;
    }
  } catch {
    // A body that does not parse gives a call that is not ready.
  }
  return null;
}

function isSocketOpen(handle: CallHandle): handle is CallHandle & { ws: WebSocket } {
  return handle.ws !== null && handle.ws.readyState === WebSocket.OPEN;
}

function sendActions(handle: CallHandle, actions: readonly CallAction[]): void {
  if (actions.length === 0 || !isSocketOpen(handle)) return;
  for (const action of actions) {
    if (action.type === "send_frame") handle.ws.send(action.frame, { binary: true });
    else handle.ws.send(JSON.stringify(action.event));
  }
}

/**
 * The real driveCalls: N simulated calls with real-time mic audio against the server, and one measurement window.
 * A setImmediate loop sends the mic frames: a timer on Windows has a step of approximately 15.6 ms.
 */
export async function driveCalls(server: LoadServer, options: StepOptions, probes: ProbeLog): Promise<StepStats> {
  const { calls: count, fixture, rule } = options;
  const epochMs = performance.now();
  const frameCount = fixture.frames.length;
  const abort = new AbortController();
  const handles: CallHandle[] = [];
  for (let i = 0; i < count; i += 1) {
    handles.push({
      sim: new SimulatedCall({
        frames: fixture.frames,
        fixtureOffset: fixtureOffset(i, count, frameCount),
        epochMs,
        phaseMs: framePhaseMs(i, count),
        readyTimeoutMs: rule.readyTimeoutMs,
      }),
      startAtMs: epochMs + rampDelayMs(i, count, RAMP_MS),
      phase: "waiting",
      ws: null,
      openAtMs: null,
    });
  }

  let stopped = false;
  let windowOpen = false;
  let immediate: NodeJS.Immediate | null = null;
  let nextToStart = 0;

  const markClosed = (handle: CallHandle, nowMs: number): void => {
    if (handle.phase === "closed" || handle.phase === "failed") return;
    handle.phase = handle.openAtMs === null ? "failed" : "closed";
    handle.sim.onClose(nowMs);
  };

  const openSocket = (handle: CallHandle, sessionId: string): void => {
    handle.phase = "opening";
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/voice?session_id=${encodeURIComponent(sessionId)}`, {
      perMessageDeflate: false,
    });
    handle.ws = ws;
    ws.on("open", () => {
      const nowMs = performance.now();
      handle.phase = "open";
      handle.openAtMs = nowMs;
      sendActions(handle, handle.sim.onOpen(nowMs));
    });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const nowMs = performance.now();
      if (isBinary) {
        sendActions(handle, handle.sim.onBinary(rawDataToUint8Array(data), nowMs));
        return;
      }
      let event: ServerJsonEvent | null = null;
      try {
        const parsed = ServerJsonEventSchema.safeParse(JSON.parse(rawDataToUtf8(data)));
        if (parsed.success) event = parsed.data;
      } catch {
        event = null;
      }
      if (event === null) handle.sim.onBadMessage(nowMs);
      else sendActions(handle, handle.sim.onJson(event, nowMs));
    });
    ws.on("error", () => {
      const nowMs = performance.now();
      if (handle.openAtMs === null) handle.phase = "failed";
      handle.sim.onSocketError(nowMs);
    });
    ws.on("close", () => markClosed(handle, performance.now()));
  };

  const startCall = (handle: CallHandle): void => {
    handle.phase = "posting";
    void postSession(server.port, abort.signal).then((result) => {
      if (stopped) {
        handle.phase = "failed";
        return;
      }
      const sessionId = sessionIdOf(result);
      if (sessionId === null) {
        handle.phase = "failed";
        return;
      }
      openSocket(handle, sessionId);
    });
  };

  const loop = (): void => {
    if (stopped) return;
    const nowMs = performance.now();
    while (nextToStart < handles.length) {
      const handle = handles[nextToStart];
      if (handle === undefined || nowMs < handle.startAtMs) break;
      startCall(handle);
      nextToStart += 1;
    }
    for (const handle of handles) {
      if (!isSocketOpen(handle)) continue;
      sendActions(handle, handle.sim.poll(nowMs));
      if (windowOpen && handle.ws.bufferedAmount > rule.sendBufferMaxBytes) {
        // A full send buffer: the call is not open at the end of the window.
        markClosed(handle, nowMs);
        handle.ws.terminate();
      }
    }
    immediate = setImmediate(loop);
  };

  try {
    immediate = setImmediate(loop);

    // Wait until each call is ready, or failed, or over its ready time limit.
    const readyDeadlineMs = epochMs + RAMP_MS + POST_TIMEOUT_MS + rule.readyTimeoutMs;
    for (;;) {
      const nowMs = performance.now();
      const waiting = handles.some((handle) => {
        if (handle.sim.isReady || handle.phase === "failed" || handle.phase === "closed") return false;
        if (handle.openAtMs !== null) return nowMs < handle.openAtMs + rule.readyTimeoutMs;
        return true;
      });
      if (!waiting || nowMs >= readyDeadlineMs || server.hasExited()) break;
      await sleep(WINDOW_CHECK_MS);
    }
    await sleep(SETTLE_MS);

    // The measurement window.
    const windowStartMs = performance.now();
    for (const handle of handles) handle.sim.openWindow(windowStartMs);
    windowOpen = true;
    const windowEndPlannedMs = windowStartMs + options.windowMs;
    let exited = false;
    let aborted = false;
    let checkedEntries = probes.entries.length;
    let lastProbeAtMs = windowStartMs;
    for (;;) {
      const nowMs = performance.now();
      if (nowMs >= windowEndPlannedMs) break;
      if (server.hasExited()) {
        exited = true;
        break;
      }
      for (; checkedEntries < probes.entries.length; checkedEntries += 1) {
        const entry = probes.entries[checkedEntries];
        if (entry === undefined) continue;
        lastProbeAtMs = Math.max(lastProbeAtMs, entry.receivedAtMs);
        if (entry.message.lagMs.some((lag) => lag > rule.lagSampleMaxMs)) aborted = true;
      }
      if (nowMs - lastProbeAtMs > rule.probeSilenceMaxMs) aborted = true;
      if (aborted) break;
      await sleep(Math.min(WINDOW_CHECK_MS, windowEndPlannedMs - nowMs));
    }
    const windowEndMs = performance.now();
    windowOpen = false;
    for (const handle of handles) handle.sim.closeWindow(windowEndMs);

    const messages = probes.entries
      .filter((entry) => entry.receivedAtMs >= windowStartMs && entry.receivedAtMs <= windowEndMs)
      .map((entry) => entry.message);
    const stats = buildStepStats({
      calls: handles.map((handle) => handle.sim.windowData()),
      server: summarizeProbeWindow(messages, { exited, aborted }),
      windowMs: windowEndMs - windowStartMs,
      rule,
    });

    // End the calls, and wait for the close of the sockets.
    const endMs = performance.now();
    for (const handle of handles) sendActions(handle, handle.sim.endCall(endMs));
    const stopDeadlineMs = endMs + STOP_WAIT_MS;
    while (performance.now() < stopDeadlineMs && handles.some((handle) => handle.ws !== null && handle.ws.readyState !== WebSocket.CLOSED)) {
      await sleep(WINDOW_CHECK_MS);
    }
    return stats;
  } finally {
    stopped = true;
    if (immediate !== null) clearImmediate(immediate);
    abort.abort();
    for (const handle of handles) {
      if (handle.ws !== null && handle.ws.readyState !== WebSocket.CLOSED) handle.ws.terminate();
    }
  }
}

export const REAL_STEP_DEPS: StepDeps = Object.freeze({ startServer: startLoadServer, driveCalls });

/**
 * Does one step: starts the server, drives the calls, and stops the server in a finally block.
 * @throws the error of startServer or of driveCalls. The server is stopped first.
 */
export async function runStep(options: StepOptions, deps: StepDeps = REAL_STEP_DEPS): Promise<StepRun> {
  const entries: { message: ProbeMessage; receivedAtMs: number }[] = [];
  const probes: ProbeLog = { entries };
  const server = await deps.startServer({
    affinity: options.affinity,
    cpuIndex: options.cpuIndex,
    ...(options.cpuIndexes === undefined ? {} : { cpuIndexes: options.cpuIndexes }),
    ...(options.vadWorkers === undefined ? {} : { vadWorkers: options.vadWorkers }),
    onProbe: (message) => {
      entries.push({ message, receivedAtMs: performance.now() });
    },
  });
  try {
    const stats = await deps.driveCalls(server, options, probes);
    return { stats, serverPid: server.pid, affinity: server.affinity };
  } finally {
    await server.stop();
  }
}
