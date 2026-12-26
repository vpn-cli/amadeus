import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import {
  CallRecordManifestSchema,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions, AgentSessionHandle } from "../agent/handler.js";
import { buildApp } from "../app.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import type { SessionConfig } from "../session/types.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";
import type {
  CallRecordManifest,
  RecordWriter,
} from "./call-recorder.js";
import type { CallRecordAppOptions } from "./registry.js";

// Each test builds an app and runs a real-time WebSocket call with the fake adapters.
const CALL_TEST_TIMEOUT_MS = 15_000;
const WAIT = { timeout: 5000, interval: 10 } as const;

/** 46 frames of 20 ms = 920 ms: the fake VAD label (100..300 ms) plus 576 ms of end silence. */
const TURN_FRAME_COUNT = 46;
const MIC_FRAME_BYTES = 640;
const AGENT_BYTES_PER_MS = 48;
const AGENT_SAMPLES_PER_MS = 24;

// ---------------------------------------------------------------- helpers

function attachWsRecorder(ws: WebSocket) {
  const jsonEvents: ServerJsonEvent[] = [];
  const binaryFrames: Uint8Array[] = [];

  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      binaryFrames.push(rawDataToUint8Array(data));
      return;
    }
    jsonEvents.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
  });

  const closePromise = new Promise<{ code: number }>((resolve) => {
    ws.once("close", (code) => resolve({ code }));
  });

  return {
    jsonEvents,
    binaryFrames,
    closePromise,
    async waitForEvent<T extends ServerJsonEvent["type"]>(
      type: T,
      predicate: (event: Extract<ServerJsonEvent, { type: T }>) => boolean = () => true,
    ): Promise<Extract<ServerJsonEvent, { type: T }>> {
      let found: Extract<ServerJsonEvent, { type: T }> | undefined;
      await vi.waitFor(() => {
        found = jsonEvents.find(
          (e): e is Extract<ServerJsonEvent, { type: T }> =>
            e.type === type && predicate(e as Extract<ServerJsonEvent, { type: T }>),
        );
        expect(found, `event ${type}`).toBeDefined();
      }, WAIT);
      return found!;
    },
    async waitForBinaryCount(count: number): Promise<void> {
      await vi.waitFor(() => {
        expect(binaryFrames.length).toBeGreaterThanOrEqual(count);
      }, WAIT);
    },
  };
}

type WsRecorder = ReturnType<typeof attachWsRecorder>;

function makeAdapters(tts: { readonly durationMs: number }) {
  const createAdapters: NonNullable<AgentHandlerOptions["createAdapters"]> = ({
    scheduler,
  }) => ({
    vadAdapter: new FakeVadAdapter({
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "hi" }],
    }),
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [{ text: "Hello agent", latencyMs: 10 }],
    }),
    llmAdapters: [
      new FakeLlmAdapter({
        scheduler,
        responses: [{ kind: "reply", text: "Hi human.", latencyMs: 10 }],
      }),
    ],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: tts.durationMs, firstAudioLatencyMs: 10 }],
    }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
  });
  return createAdapters;
}

/** A 640 B PCM16LE mic frame whose samples differ from the samples of each other frame. */
function micFrame(index: number): Uint8Array {
  const bytes = new Uint8Array(MIC_FRAME_BYTES);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < MIC_FRAME_BYTES / 2; i += 1) {
    const n = index * (MIC_FRAME_BYTES / 2) + i;
    view.setInt16(i * 2, ((n * 37) % 20000) - 10000, true);
  }
  return bytes;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads PCM16LE bytes as samples. */
function pcm16Samples(bytes: Uint8Array): Int16Array {
  expect(bytes.byteLength % 2).toBe(0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Int16Array(bytes.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
}

function expectSameSamples(actual: Int16Array, expected: Int16Array): void {
  expect(actual.length).toBe(expected.length);
  let firstDiff = -1;
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      firstDiff = i;
      break;
    }
  }
  expect(firstDiff, "index of the first sample that is different").toBe(-1);
}

interface CallFiles {
  readonly manifest: CallRecordManifest;
  readonly manifestBytes: Uint8Array;
  readonly micBytes: Uint8Array;
  readonly agentBytes: Uint8Array;
}

async function waitForRecord(dir: string, sessionId: string): Promise<CallFiles> {
  const manifestPath = path.join(dir, `${sessionId}.json`);
  await vi.waitFor(async () => {
    await stat(manifestPath);
  }, WAIT);
  return readRecord(dir, sessionId);
}

/**
 * Each turn of the file has the key agent_at_mic_ms. It is null exactly when agent is null,
 * and a number is a position in the mic file.
 */
function expectAgentAtMic(manifest: CallRecordManifest, raw: unknown): void {
  const rawTurns = (raw as { turns: ReadonlyArray<Record<string, unknown>> }).turns;
  expect(rawTurns).toHaveLength(manifest.turns.length);
  for (const [index, turn] of manifest.turns.entries()) {
    expect(Object.hasOwn(rawTurns[index]!, "agent_at_mic_ms")).toBe(true);
    expect(Object.hasOwn(turn, "agent_at_mic_ms")).toBe(true);
    const atMic = turn.agent_at_mic_ms;
    expect(atMic === null).toBe(turn.agent === null);
    if (typeof atMic === "number") {
      expect(atMic).toBeGreaterThanOrEqual(0);
      expect(atMic).toBeLessThanOrEqual(manifest.mic.duration_ms);
    } else {
      expect(atMic).toBeNull();
    }
  }
}

async function readRecord(dir: string, sessionId: string): Promise<CallFiles> {
  const manifestBytes = new Uint8Array(await readFile(path.join(dir, `${sessionId}.json`)));
  const raw: unknown = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
  const manifest: CallRecordManifest = CallRecordManifestSchema.parse(raw);
  expectAgentAtMic(manifest, raw);
  return {
    manifest,
    manifestBytes,
    micBytes: new Uint8Array(await readFile(path.join(dir, `${sessionId}.mic.wav`))),
    agentBytes: new Uint8Array(await readFile(path.join(dir, `${sessionId}.agent.wav`))),
  };
}

/** (a): the mic file has all mic frames that the test sent, in sequence. */
function expectMicFile(files: CallFiles, sent: readonly Uint8Array[]): Int16Array {
  const wav = parseWav(files.micBytes);
  expect(wav.format).toBe("pcm16");
  expect(wav.sampleRate).toBe(16000);
  expect(wav.channels).toBe(1);
  expectSameSamples(wav.samples as Int16Array, pcm16Samples(concat(sent)));
  return wav.samples as Int16Array;
}

/** (b): the agent file has the PCM of all binary frames that the test client got, in sequence. */
function expectAgentFile(files: CallFiles, frames: readonly Uint8Array[]): Int16Array {
  const wav = parseWav(files.agentBytes);
  expect(wav.format).toBe("pcm16");
  expect(wav.sampleRate).toBe(24000);
  expect(wav.channels).toBe(1);
  const pcm = concat(frames.map((f) => decodeAgentAudioFrame(f).pcm24k));
  expect(pcm.byteLength).toBeGreaterThan(0);
  expectSameSamples(wav.samples as Int16Array, pcm16Samples(pcm));
  return wav.samples as Int16Array;
}

function agentPcmOfTurn(frames: readonly Uint8Array[], turnId: number): Uint8Array {
  return concat(
    frames
      .map((f) => decodeAgentAudioFrame(f))
      .filter((f) => f.header.turn_id === turnId)
      .map((f) => f.pcm24k),
  );
}

function sendMicFrames(ws: WebSocket, sent: Uint8Array[], count: number): void {
  for (let i = 0; i < count; i += 1) {
    const frame = micFrame(sent.length);
    sent.push(frame);
    ws.send(frame, { binary: true });
  }
}

/** A fake writer that holds each append until release(). */
function createHoldWriter() {
  const manifests: CallRecordManifest[] = [];
  const waiting: Array<() => void> = [];
  const state = { appends: 0, resolvedAppends: 0, released: false };
  const writer: RecordWriter = {
    append: (): Promise<void> => {
      state.appends += 1;
      const done = new Promise<void>((resolve) => {
        if (state.released) {
          resolve();
        } else {
          waiting.push(resolve);
        }
      });
      return done.then(() => {
        state.resolvedAppends += 1;
      });
    },
    finalize: vi.fn(async (manifest: CallRecordManifest): Promise<void> => {
      manifests.push(manifest);
    }),
  };
  return {
    writer,
    manifests,
    state,
    release(): void {
      state.released = true;
      for (const resolve of waiting.splice(0)) {
        resolve();
      }
    },
  };
}

// ---------------------------------------------------------------- tests

describe("call record of agent calls (integration, fake adapters)", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "callrec-int-"));
    dirs.push(dir);
    return dir;
  }

  async function openCall(options: {
    readonly callRecord: CallRecordAppOptions;
    readonly ttsDurationMs?: number;
    readonly sessionConfig?: Partial<SessionConfig>;
    readonly logger?: FastifyServerOptions["logger"];
    readonly createCallRecorder?: AgentHandlerOptions["createCallRecorder"];
  }) {
    let handle: AgentSessionHandle | undefined;
    const app = await buildApp({
      logger: options.logger ?? false,
      voiceMode: "agent",
      agentOptions: {
        createAdapters: makeAdapters({ durationMs: options.ttsDurationMs ?? 60 }),
        onSessionCreated: (h) => {
          handle = h;
        },
        ...(options.sessionConfig !== undefined
          ? { sessionConfig: options.sessionConfig }
          : {}),
        ...(options.createCallRecorder !== undefined
          ? { createCallRecorder: options.createCallRecorder }
          : {}),
      },
      callRecord: options.callRecord,
    });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    // app.inject, not fetch: fetch refuses the "bad ports" of the Fetch standard.
    const createRes = await app.inject({ method: "POST", url: "/sessions" });
    const { session_id: sessionId } = createRes.json<{ session_id: string }>();
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/i, "ws")}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.send(
      JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }),
    );
    await rec.waitForEvent("session_ready");
    const sent: Uint8Array[] = [];
    return {
      app,
      sessionId,
      ws,
      rec,
      sent,
      handle(): AgentSessionHandle {
        expect(handle).toBeDefined();
        return handle!;
      },
    };
  }

  /** One turn: the mic frames of the turn, the agent audio, then playback_done with P. */
  async function runTurn(
    ws: WebSocket,
    rec: WsRecorder,
    sent: Uint8Array[],
  ): Promise<{ readonly turnId: number; readonly playedMs: number }> {
    sendMicFrames(ws, sent, TURN_FRAME_COUNT);
    const audioEnd = await rec.waitForEvent("agent_audio_end");
    const rxBytes = agentPcmOfTurn(rec.binaryFrames, audioEnd.turn_id).byteLength;
    expect(rxBytes).toBeGreaterThan(0);
    const playedMs = Math.floor(rxBytes / AGENT_BYTES_PER_MS) - 7;
    ws.send(
      JSON.stringify({ type: "playback_done", turn_id: audioEnd.turn_id, played_ms: playedMs }),
    );
    const metrics = await rec.waitForEvent("turn_metrics");
    expect(metrics.outcome).toBe("ok");
    return { turnId: audioEnd.turn_id, playedMs };
  }

  async function endCall(ws: WebSocket, rec: WsRecorder): Promise<void> {
    ws.send(JSON.stringify({ type: "end_call" }));
    expect((await rec.closePromise).code).toBe(1000);
  }

  async function waitForMicSeq(
    call: Awaited<ReturnType<typeof openCall>>,
  ): Promise<void> {
    await vi.waitFor(() => {
      expect(call.handle().runtime.state.micSeq).toBe(call.sent.length);
    }, WAIT);
  }

  it("record off: a call writes no file", async () => {
    const tmp = await makeTempDir();
    const dir = path.join(tmp, "records");
    const createWriter = vi.fn((): RecordWriter => {
      throw new Error("no writer when the record is off");
    });
    const call = await openCall({ callRecord: { enabled: false, dir, createWriter } });
    await runTurn(call.ws, call.rec, call.sent);
    expect(call.rec.binaryFrames.length).toBeGreaterThan(0);
    await endCall(call.ws, call.rec);
    await call.rec.waitForEvent("call_ended");

    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(createWriter).toHaveBeenCalledTimes(0);
    // With the record off, the record route is not there.
    const res = await call.app.inject({
      method: "GET",
      url: `/sessions/${call.sessionId}/record`,
    });
    expect(res.statusCode).toBe(404);
  }, CALL_TEST_TIMEOUT_MS);

  it("user end: the two WAV files have the audio that the test sent and received", async () => {
    const dir = await makeTempDir();
    const call = await openCall({ callRecord: { enabled: true, dir } });
    const { turnId, playedMs } = await runTurn(call.ws, call.rec, call.sent);
    expect(turnId).toBe(1);
    expect(call.sent.length).toBeGreaterThanOrEqual(46);
    await endCall(call.ws, call.rec);

    const files = await waitForRecord(dir, call.sessionId);
    expect((await readdir(dir)).sort()).toEqual(
      [
        `${call.sessionId}.agent.wav`,
        `${call.sessionId}.json`,
        `${call.sessionId}.mic.wav`,
      ].sort(),
    );
    // (a) and (b)
    const mic = expectMicFile(files, call.sent);
    const agent = expectAgentFile(files, call.rec.binaryFrames);

    // (c)
    const { manifest } = files;
    expect(manifest.session_id).toBe(call.sessionId);
    expect(manifest.status).toBe("complete");
    expect(manifest.stop_reason).toBeNull();
    expect(manifest.end_reason).toBe("user_end_call");
    const turn = manifest.turns.find((t) => t.turn_id === 1);
    expect(turn).toBeDefined();
    expect(turn!.played_ms).toBe(playedMs);
    expect(turn!.interrupted).toBe(false);

    const micDurationMs = mic.length / 16;
    expect(manifest.mic.duration_ms).toBe(micDurationMs);
    expect(turn!.mic).not.toBeNull();
    expect(turn!.mic!.start_ms).toBeGreaterThanOrEqual(0);
    expect(turn!.mic!.start_ms).toBeLessThanOrEqual(turn!.mic!.end_ms);
    expect(turn!.mic!.end_ms).toBeLessThanOrEqual(micDurationMs);

    expect(turn!.agent).not.toBeNull();
    const startSample = turn!.agent!.start_ms * AGENT_SAMPLES_PER_MS;
    const endSample = turn!.agent!.end_ms * AGENT_SAMPLES_PER_MS;
    expectSameSamples(
      agent.subarray(startSample, endSample),
      pcm16Samples(agentPcmOfTurn(call.rec.binaryFrames, 1)),
    );
  }, CALL_TEST_TIMEOUT_MS);

  it("timeout: the files are complete after a silence timeout", async () => {
    const dir = await makeTempDir();
    const call = await openCall({
      callRecord: { enabled: true, dir },
      sessionConfig: {
        silenceMs: 300,
        goodbyeCloseGraceMs: 50,
        clips: { ...DEFAULT_SESSION_CONFIG.clips, goodbye: { bytes: 9600 } },
      },
    });
    await runTurn(call.ws, call.rec, call.sent);
    // No end_call: the server ends the call after the silence.
    const ended = await call.rec.waitForEvent("call_ended");
    expect(ended.reason).toBe("silence_timeout");
    await call.rec.closePromise;

    const files = await waitForRecord(dir, call.sessionId);
    expect(files.manifest.end_reason).toBe("silence_timeout");
    expect(files.manifest.status).toBe("complete");
    expectMicFile(files, call.sent);
    expectAgentFile(files, call.rec.binaryFrames);
  }, CALL_TEST_TIMEOUT_MS);

  it("WebSocket drop: the files are complete after the client drops the socket", async () => {
    const dir = await makeTempDir();
    const call = await openCall({ callRecord: { enabled: true, dir } });
    sendMicFrames(call.ws, call.sent, 12);
    await waitForMicSeq(call);
    call.ws.terminate();

    const files = await waitForRecord(dir, call.sessionId);
    expect(files.manifest.end_reason).toBe("ws_drop");
    expect(files.manifest.status).toBe("complete");
    expectMicFile(files, call.sent);
  }, CALL_TEST_TIMEOUT_MS);

  it("server shutdown: app.close with an open call completes the files", async () => {
    const dir = await makeTempDir();
    const call = await openCall({ callRecord: { enabled: true, dir } });
    sendMicFrames(call.ws, call.sent, 12);
    await waitForMicSeq(call);
    expect(call.ws.readyState).toBe(WebSocket.OPEN);

    apps.splice(apps.indexOf(call.app), 1);
    await call.app.close();
    // Directly after app.close resolves, with no wait, the record is complete.
    const names = await readdir(dir);
    expect(names).toContain(`${call.sessionId}.json`);
    const files = await readRecord(dir, call.sessionId);
    expect(["ws_drop", "server_shutdown"]).toContain(files.manifest.end_reason);
    expect(files.manifest.status).toBe("complete");
    expectMicFile(files, call.sent);
  }, CALL_TEST_TIMEOUT_MS);

  it("barge-in: the agent file has more audio than the client played and the manifest gives played_ms", async () => {
    const dir = await makeTempDir();
    const call = await openCall({ callRecord: { enabled: true, dir }, ttsDurationMs: 2400 });
    sendMicFrames(call.ws, call.sent, TURN_FRAME_COUNT);
    await call.rec.waitForBinaryCount(20);
    const turnId = decodeAgentAudioFrame(call.rec.binaryFrames[0]!).header.turn_id;
    call.ws.send(
      JSON.stringify({
        type: "interrupt",
        turn_id: turnId,
        played_ms: 100,
        detect_to_stop_ms: 5,
      }),
    );
    const metrics = await call.rec.waitForEvent("turn_metrics", (e) => e.turn_id === turnId);
    expect(metrics.interrupted).toBe(true);
    await endCall(call.ws, call.rec);

    const files = await waitForRecord(dir, call.sessionId);
    expectAgentFile(files, call.rec.binaryFrames);
    const turn = files.manifest.turns.find((t) => t.turn_id === turnId);
    expect(turn).toBeDefined();
    expect(turn!.interrupted).toBe(true);
    expect(turn!.played_ms).toBe(100);
    expect(turn!.agent).not.toBeNull();
    expect(turn!.agent!.end_ms - turn!.agent!.start_ms).toBeGreaterThan(100);
    // The agent file has the audio that the server sent, not only the played audio.
    expect(turn!.agent!.end_ms - turn!.agent!.start_ms).toBe(
      agentPcmOfTurn(call.rec.binaryFrames, turnId).byteLength / AGENT_BYTES_PER_MS,
    );
  }, CALL_TEST_TIMEOUT_MS);

  it("slow writer: the call completes and the record stops at the bound with one error log", async () => {
    const dir = await makeTempDir();
    const hold = createHoldWriter();
    const createWriter = vi.fn((): RecordWriter => hold.writer);
    const lines: Array<{ level: number; msg: string }> = [];
    const call = await openCall({
      callRecord: { enabled: true, dir, maxQueueBytes: 2000, createWriter },
      logger: {
        level: "info",
        stream: {
          write(line: string): void {
            lines.push(JSON.parse(line) as { level: number; msg: string });
          },
        },
      },
    });
    expect(createWriter).toHaveBeenCalledTimes(1);
    expect(createWriter).toHaveBeenCalledWith(call.sessionId);

    // One full turn and the end of the call, while no append has resolved.
    await runTurn(call.ws, call.rec, call.sent);
    await endCall(call.ws, call.rec);
    expect(hold.state.appends).toBeGreaterThan(0);
    expect(hold.state.resolvedAppends).toBe(0);

    const errors = lines.filter((l) => l.level === 50);
    expect(errors.filter((l) => l.msg === "call_record_queue_overflow")).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(lines.some((l) => l.msg === "call_record_on")).toBe(true);

    hold.release();
    await vi.waitFor(() => {
      expect(hold.writer.finalize).toHaveBeenCalledTimes(1);
    }, WAIT);
    expect(hold.manifests[0]!.status).toBe("truncated");
    expect(hold.manifests[0]!.stop_reason).toBe("queue_overflow");
    // The fake writer wrote no file.
    await expect(stat(path.join(dir, `${call.sessionId}.json`))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, CALL_TEST_TIMEOUT_MS);

  it("create failure: the call continues with no record and one error log", async () => {
    const dir = await makeTempDir();
    const createCallRecorder = vi.fn(() => {
      throw new Error("no recorder");
    });
    const lines: Array<{ level: number; msg: string; sessionId?: string }> = [];
    const call = await openCall({
      callRecord: { enabled: true, dir },
      createCallRecorder,
      logger: {
        level: "info",
        stream: {
          write(line: string): void {
            lines.push(JSON.parse(line) as { level: number; msg: string; sessionId?: string });
          },
        },
      },
    });
    await runTurn(call.ws, call.rec, call.sent);
    await endCall(call.ws, call.rec);

    // The caller's createCallRecorder wins over the one of the registry.
    expect(createCallRecorder).toHaveBeenCalledTimes(1);
    expect(createCallRecorder).toHaveBeenCalledWith({ sessionId: call.sessionId });
    const errors = lines.filter((l) => l.level === 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      msg: "call_record_create_failed",
      sessionId: call.sessionId,
    });
    expect(await readdir(dir)).toEqual([]);
  }, CALL_TEST_TIMEOUT_MS);

  it("route: gives the files of the call after it ends", async () => {
    const dir = await makeTempDir();
    const call = await openCall({ callRecord: { enabled: true, dir } });
    await runTurn(call.ws, call.rec, call.sent);
    await endCall(call.ws, call.rec);
    const files = await waitForRecord(dir, call.sessionId);

    const manifestRes = await call.app.inject({
      method: "GET",
      url: `/sessions/${call.sessionId}/record`,
    });
    expect(manifestRes.statusCode).toBe(200);
    expect(Buffer.from(manifestRes.rawPayload).equals(Buffer.from(files.manifestBytes))).toBe(
      true,
    );

    const micRes = await call.app.inject({
      method: "GET",
      url: `/sessions/${call.sessionId}/record/mic.wav`,
    });
    expect(micRes.statusCode).toBe(200);
    expect(micRes.rawPayload.byteLength).toBe(files.micBytes.byteLength);
    expect(Buffer.from(micRes.rawPayload).equals(Buffer.from(files.micBytes))).toBe(true);
  }, CALL_TEST_TIMEOUT_MS);
});
