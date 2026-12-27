import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import {
  MIC_FRAME_BYTES,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, type TestContext } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter, parseAudacityLabels } from "../adapters/fakes/fake-vad.js";
import { SileroVadSegmenterAdapter } from "../adapters/vad/silero.js";
import type { VadSegmenter, VadSegmenterAdapter } from "../adapters/types.js";
import type { AgentSessionHandle } from "../agent/handler.js";
import { buildApp } from "../app.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SPEECH_NORMAL_WAV = path.join(
  REPO_ROOT,
  "fixtures/audio/speech-normal.wav",
);
const SPEECH_NORMAL_LABELS = path.join(
  REPO_ROOT,
  "fixtures/audio/speech-normal.labels.txt",
);

const FRAME_MS = 20;
const PCM_24K_BYTES_PER_MS = 48;

interface TurnTimingRow {
  readonly turnIndex: number;
  readonly turnId: number;
  readonly labelEndMs: number;
  readonly detectedEndMs: number;
  readonly vadEndAtMs: number;
  readonly firstReplyFrameAtMs: number | null;
  readonly playbackDoneAtMs: number;
  readonly nextLabelStartMs: number | null;
  readonly nextVadConfirmAtMs: number | null;
  readonly marginToLabelStartMs: number | null;
  readonly marginToConfirmMs: number | null;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("recorded-audio integration test (spec criterion 9)", () => {
  async function runRecordedAudioScenario(options: {
    readonly createVadAdapter: (
      labels: ReturnType<typeof parseAudacityLabels>,
    ) => VadSegmenterAdapter;
    readonly vadLabel: string;
    readonly onTestFinished: TestContext["onTestFinished"];
  }): Promise<void> {
    // The 2 tests run at the same time, so each run closes only its own sockets and apps.
    const apps: FastifyInstance[] = [];
    const sockets: WebSocket[] = [];
    options.onTestFinished(async () => {
      for (const ws of sockets) {
        if (
          ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING
        ) {
          ws.terminate();
        }
      }
      for (const app of apps) {
        await app.close();
      }
    });

    const wavBytes = new Uint8Array(await readFile(SPEECH_NORMAL_WAV));
    const parsedWav = parseWav(wavBytes);
    expect(parsedWav.sampleRate).toBe(16_000);
    expect(parsedWav.channels).toBe(1);
    expect(parsedWav.format).toBe("pcm16");

    const labelsRaw = await readFile(SPEECH_NORMAL_LABELS, "utf8");
    const labels = parseAudacityLabels(labelsRaw);
    expect(labels).toHaveLength(4);

    const pcm16Bytes = new Uint8Array(parsedWav.samples.byteLength);
    const pcmView = new DataView(
      pcm16Bytes.buffer,
      pcm16Bytes.byteOffset,
      pcm16Bytes.byteLength,
    );
    for (let i = 0; i < parsedWav.samples.length; i += 1) {
      pcmView.setInt16(i * 2, parsedWav.samples[i] ?? 0, true);
    }
    expect(pcm16Bytes.byteLength % MIC_FRAME_BYTES).toBe(0);
    const totalFrames = pcm16Bytes.byteLength / MIC_FRAME_BYTES;

    // H15: Capture all pino logs via injected stream
    const logEntries: Array<Record<string, unknown>> = [];
    let sessionHandle: AgentSessionHandle | null = null;
    let streamStartMs = 0;

    const vadConfirmAtMs: number[] = [];
    const vadEndAtMs: number[] = [];
    const vadDetectedEndMs: number[] = [];

    let fakeLlm!: FakeLlmAdapter;

    const app = await buildApp({
      logger: {
        level: "debug",
        stream: {
          write(chunk: string) {
            logEntries.push(JSON.parse(chunk) as Record<string, unknown>);
          },
        },
      },
      voiceMode: "agent",
      agentOptions: {
        sessionConfig: {
          clips: {
            ...DEFAULT_SESSION_CONFIG.clips,
            ack: { bytes: 5760 }, // H4: 120 ms
          },
        },
        createAdapters: ({ scheduler }) => {
          const innerVad = options.createVadAdapter(labels);
          const instrumentedVad: VadSegmenterAdapter = {
            name: `instrumented-${options.vadLabel}`,
            async open(): Promise<VadSegmenter> {
              const seg = await innerVad.open();
              return {
                async feedFrame(frame, seq) {
                  const events = await seg.feedFrame(frame, seq);
                  const nowRel = performance.now() - streamStartMs;
                  for (const ev of events) {
                    if (ev.type === "speech_confirm") {
                      vadConfirmAtMs.push(nowRel);
                    } else if (ev.type === "speech_end") {
                      vadEndAtMs.push(nowRel);
                      vadDetectedEndMs.push((ev.t0Seq + 1) * FRAME_MS);
                    }
                  }
                  return events;
                },
                reset: () => seg.reset(),
                close: () => seg.close(),
              };
            },
          };

            const sttAdapter = new FakeSttAdapter({
              scheduler,
              turns: [
                {
                  text: "What's the status of order 1042?",
                  interimText: "What's the status",
                  interimDelayMs: 10,
                  latencyMs: 40,
                },
                { text: "What time is it right now?", latencyMs: 40 },
                { text: "Can you check my order again?", latencyMs: 40 },
                { text: "Thanks, that's all.", latencyMs: 40 },
              ],
            });

            fakeLlm = new FakeLlmAdapter({
              scheduler,
              responses: [
                // T1: tool turn, clip ack (preToolText "")
                {
                  kind: "tool_call",
                  preToolText: "",
                  calls: [
                    {
                      id: "tc-1",
                      name: "get_order_status",
                      argumentsJson: '{"order_id":"1042"}',
                    },
                  ],
                  latencyMs: 20,
                },
                {
                  kind: "reply",
                  text: "Your order 1042 has shipped and arrives tomorrow.",
                  latencyMs: 20,
                },
                // T2: plain turn
                {
                  kind: "reply",
                  text: "It is 3:45 PM right now.",
                  latencyMs: 20,
                },
                // T3: tool turn, model ack (preToolText non-empty)
                {
                  kind: "tool_call",
                  preToolText: "Let me check that for you.",
                  calls: [
                    {
                      id: "tc-3",
                      name: "get_order_status",
                      argumentsJson: '{"order_id":"1042"}',
                    },
                  ],
                  latencyMs: 20,
                },
                {
                  kind: "reply",
                  text: "Order 1042 is still out for delivery.",
                  latencyMs: 20,
                },
                // T4: plain turn
                {
                  kind: "reply",
                  text: "You are welcome. Have a great day.",
                  latencyMs: 20,
                },
              ],
            });

            const ttsAdapter = new FakeTtsAdapter({
              scheduler,
              turns: [
                // T1 reply
                { durationMs: 160, firstAudioLatencyMs: 20, chunkBytes: 1001 },
                // T2 reply
                { durationMs: 120, firstAudioLatencyMs: 20, chunkBytes: 1001 },
                // T3 model ack
                { durationMs: 80, firstAudioLatencyMs: 10, chunkBytes: 1001 },
                // T3 reply
                { durationMs: 120, firstAudioLatencyMs: 15, chunkBytes: 1001 },
                // T4 reply
                { durationMs: 160, firstAudioLatencyMs: 20, chunkBytes: 1001 },
              ],
            });

            const toolExecutor = new FakeToolExecutor({
              scheduler,
              defaultLatencyMs: 10,
            });

            return {
              vadAdapter: instrumentedVad,
              sttAdapter,
              llmAdapters: [fakeLlm],
              ttsAdapter,
              toolExecutor,
            };
          },
          onSessionCreated: (handle) => {
            sessionHandle = handle;
          },
        },
      });
      apps.push(app);

      const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsUrl = baseUrl.replace(/^http/i, "ws");

      const createRes = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "agent" }),
      });
      expect(createRes.status).toBe(201);
      const { session_id } = (await createRes.json()) as { session_id: string };

      const ws = new WebSocket(
        `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
      );
      sockets.push(ws);

      const jsonEvents: ServerJsonEvent[] = [];
      const jsonByTurn = new Map<number, ServerJsonEvent[]>();
      const audioStartKindsByTurn = new Map<
        number,
        Array<{ readonly kind: string; readonly seq: number }>
      >();
      const seqsByTurn = new Map<number, number[]>();
      const bytesByTurn = new Map<number, number>();
      const firstAudioAtByTurn = new Map<number, number>();
      const firstReplyAtByTurn = new Map<number, number>();
      const currentSegmentByTurn = new Map<number, string>();
      const playbackDoneAtByTurn = new Map<number, number>();
      const callEndedAtRel: number[] = [];
      const playbackTasks: Promise<void>[] = [];

      const jsonWaiters: Array<{
        readonly predicate: () => boolean;
        readonly resolve: () => void;
      }> = [];

      const checkWaiters = () => {
        for (let i = jsonWaiters.length - 1; i >= 0; i -= 1) {
          if (jsonWaiters[i]!.predicate()) {
            jsonWaiters[i]!.resolve();
            jsonWaiters.splice(i, 1);
          }
        }
      };

      const waitFor = (predicate: () => boolean): Promise<void> => {
        if (predicate()) {
          return Promise.resolve();
        }
        return new Promise((resolve) =>
          jsonWaiters.push({ predicate, resolve }),
        );
      };

      ws.on("message", (data: RawData, isBinary: boolean) => {
        const rxNow = performance.now();
        if (isBinary) {
          const { header, pcm24k } = decodeAgentAudioFrame(
            rawDataToUint8Array(data),
          );
          const seqs = seqsByTurn.get(header.turn_id) ?? [];
          seqs.push(header.seq);
          seqsByTurn.set(header.turn_id, seqs);

          bytesByTurn.set(
            header.turn_id,
            (bytesByTurn.get(header.turn_id) ?? 0) + pcm24k.byteLength,
          );
          if (!firstAudioAtByTurn.has(header.turn_id)) {
            firstAudioAtByTurn.set(header.turn_id, rxNow);
          }
          if (
            currentSegmentByTurn.get(header.turn_id) === "reply" &&
            !firstReplyAtByTurn.has(header.turn_id)
          ) {
            firstReplyAtByTurn.set(header.turn_id, rxNow - streamStartMs);
          }
          return;
        }

        const parsed = ServerJsonEventSchema.parse(
          JSON.parse(rawDataToUtf8(data)),
        );
        jsonEvents.push(parsed);
        if (parsed.type === "call_ended") {
          callEndedAtRel.push(rxNow - streamStartMs);
        }

        if ("turn_id" in parsed) {
          const arr = jsonByTurn.get(parsed.turn_id) ?? [];
          arr.push(parsed);
          jsonByTurn.set(parsed.turn_id, arr);
        }

        if (parsed.type === "audio_start") {
          currentSegmentByTurn.set(parsed.turn_id, parsed.kind);
          const list = audioStartKindsByTurn.get(parsed.turn_id) ?? [];
          list.push({ kind: parsed.kind, seq: parsed.seq });
          audioStartKindsByTurn.set(parsed.turn_id, list);
        } else if (parsed.type === "agent_audio_end") {
          const rxBytes = bytesByTurn.get(parsed.turn_id) ?? 0;
          expect(parsed.total_bytes).toBe(rxBytes);

          const firstAt = firstAudioAtByTurn.get(parsed.turn_id) ?? rxNow;
          const playbackMs = parsed.total_bytes / PCM_24K_BYTES_PER_MS;
          const targetDoneAt = firstAt + playbackMs;

          const task = (async () => {
            const delay = Math.max(0, targetDoneAt - performance.now());
            await sleep(delay);
            const sentRel = performance.now() - streamStartMs;
            playbackDoneAtByTurn.set(parsed.turn_id, sentRel);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "playback_done",
                  turn_id: parsed.turn_id,
                  played_ms: playbackMs,
                }),
              );
            }
          })();
          playbackTasks.push(task);
        }

        checkWaiters();
      });

      const closePromise = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          ws.once("close", (code, reason) =>
            resolve({ code, reason: reason.toString("utf8") }),
          );
        },
      );

      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      ws.send(
        JSON.stringify({
          type: "session_start",
          timezone: "Asia/Kolkata",
          protocol_version: 1,
        }),
      );
      await waitFor(
        () =>
          jsonEvents.some((e) => e.type === "session_ready") &&
          jsonEvents.some((e) => e.type === "state" && e.state === "LISTENING"),
      );

      // Stream speech-normal.wav as 640 B frames paced at 20 ms
      streamStartMs = performance.now();
      for (let seq = 0; seq < totalFrames; seq += 1) {
        const targetAt = streamStartMs + seq * FRAME_MS;
        while (true) {
          const remaining = targetAt - performance.now();
          if (remaining <= 1) {
            break;
          }
          await sleep(remaining >= 16 ? remaining - 12 : 1);
        }
        const slice = pcm16Bytes.subarray(
          seq * MIC_FRAME_BYTES,
          (seq + 1) * MIC_FRAME_BYTES,
        );
        ws.send(slice, { binary: true });
      }

      // Wait for all 4 turns to complete playback. T4 is a closing turn (G28) and its
      // reply has no question mark, so the server ends the call one grace after its playback (G32).
      await waitFor(
        () =>
          jsonEvents.filter((e) => e.type === "turn_metrics").length === 4 &&
          jsonEvents.some((e) => e.type === "call_ended"),
      );
      await Promise.all(playbackTasks);

      // The server closed the call cleanly with no end_call from the client
      const closed = await closePromise;
      expect(closed.code).toBe(1000);
      expect(jsonEvents.filter((e) => e.type === "call_ended")).toEqual([
        { type: "call_ended", reason: "user_end_call" },
      ]);
      expect(jsonEvents.slice(-4).map((e) => e.type)).toEqual([
        "turn_metrics",
        "state",
        "state",
        "call_ended",
      ]);
      // The close comes one grace (goodbyeCloseGraceMs) after playback_done of T4. 5 ms allows for timer rounding.
      expect(callEndedAtRel).toHaveLength(1);
      expect(callEndedAtRel[0]! - playbackDoneAtByTurn.get(4)!).toBeGreaterThanOrEqual(
        DEFAULT_SESSION_CONFIG.goodbyeCloseGraceMs - 5,
      );

      expect(sessionHandle).not.toBeNull();
      const handle = sessionHandle!;
      const store = handle.turnStore;

      // 1. 4 committed user turns with scripted transcripts
      const userTurns = store.turns.filter((t) => t.role === "user");
      expect(userTurns.map((t) => t.text)).toEqual([
        "What's the status of order 1042?",
        "What time is it right now?",
        "Can you check my order again?",
        "Thanks, that's all.",
      ]);

      // 2. State sequence per turn: LISTENING -> THINKING -> SPEAKING -> LISTENING.
      // After the closing turn T4, LISTENING goes to ENDED when close_grace fires (G32).
      const stateSequence = jsonEvents
        .filter((e) => e.type === "state")
        .map((e) => (e as { state: string }).state);
      expect(stateSequence).toEqual([
        "LISTENING",
        "THINKING",
        "SPEAKING",
        "LISTENING",
        "THINKING",
        "SPEAKING",
        "LISTENING",
        "THINKING",
        "SPEAKING",
        "LISTENING",
        "THINKING",
        "SPEAKING",
        "LISTENING",
        "ENDED",
      ]);

      // 3. Monotonically increasing turn IDs and continuous seq starting at 0
      const turnIds = userTurns.map((t) => t.turnId);
      expect(turnIds).toEqual([1, 2, 3, 4]);
      for (const turnId of turnIds) {
        const seqs = seqsByTurn.get(turnId) ?? [];
        expect(seqs.length).toBeGreaterThan(0);
        for (let i = 0; i < seqs.length; i += 1) {
          expect(seqs[i]).toBe(i);
        }
      }

      // 4. T1 (clip ack) and T3 (model ack) audio_start + tool_calls + wire order
      expect(audioStartKindsByTurn.get(1)!.map((a) => a.kind)).toEqual([
        "ack",
        "reply",
      ]);
      expect(audioStartKindsByTurn.get(1)![0]!.seq).toBe(0);
      expect(audioStartKindsByTurn.get(1)![1]!.seq).toBeGreaterThan(0);

      expect(audioStartKindsByTurn.get(2)!.map((a) => a.kind)).toEqual([
        "reply",
      ]);
      expect(audioStartKindsByTurn.get(3)!.map((a) => a.kind)).toEqual([
        "ack",
        "reply",
      ]);
      expect(audioStartKindsByTurn.get(4)!.map((a) => a.kind)).toEqual([
        "reply",
      ]);

      expect(store.toolCalls).toHaveLength(2);
      expect(store.toolCalls.map((c) => [c.turnId, c.name, c.ok])).toEqual([
        [1, "get_order_status", true],
        [3, "get_order_status", true],
      ]);

      // H3: T3 wire order (agent_text idx 0 = preToolText, ack, reply agent_text idx 1)
      const t3Events = (jsonByTurn.get(3) ?? []).map((e) =>
        e.type === "agent_text"
          ? `agent_text:${e.sentence_idx}:${e.text}`
          : e.type === "audio_start"
            ? `audio_start:${e.kind}:${e.seq}`
            : e.type,
      );
      expect(t3Events).toEqual([
        "transcript_final",
        "tool_status",
        "agent_text:0:Let me check that for you.",
        "tool_status",
        "audio_start:ack:0",
        "agent_text:1:Order 1042 is still out for delivery.",
        `audio_start:reply:${audioStartKindsByTurn.get(3)![1]!.seq}`,
        "agent_audio_end",
        "turn_metrics",
      ]);

      // H3: T3 LLM request contains T1 user text and T1 agent text in history
      const t3LlmCall = fakeLlm.recordedCalls[3]!;
      expect(t3LlmCall.messages).toContainEqual({
        role: "user",
        content: "What's the status of order 1042?",
      });
      expect(t3LlmCall.messages).toContainEqual({
        role: "assistant",
        content: "Your order 1042 has shipped and arrives tomorrow.",
      });

      // 5. Metrics bounds: t0 and t1 exist, t1 > t0, 576 <= total_ms <= 2000
      expect(store.metrics).toHaveLength(4);
      for (const m of store.metrics) {
        expect(m.t0_seq).not.toBeNull();
        expect(m.vad_end_ms).not.toBeNull();
        expect(m.total_ms).not.toBeNull();
        expect(m.total_ms!).toBeGreaterThanOrEqual(576);
        expect(m.total_ms!).toBeLessThanOrEqual(2000);
        expect(m.total_ms!).toBeGreaterThan(m.vad_end_ms!);
      }
      expect(store.metrics[0]!.ack_audio_ms).not.toBeNull();
      expect(store.metrics[1]!.ack_audio_ms).toBeNull();
      expect(store.metrics[2]!.ack_audio_ms).not.toBeNull();
      expect(store.metrics[3]!.ack_audio_ms).toBeNull();

      // 6. H4 margins and timing table
      const timingRows: TurnTimingRow[] = turnIds.map((turnId, idx) => {
        const labelEndMs = labels[idx]!.endMs;
        const detectedEndMs = vadDetectedEndMs[idx]!;
        const vadEndAt = vadEndAtMs[idx]!;
        const firstReplyAt = firstReplyAtByTurn.get(turnId) ?? null;
        const playbackDoneAt = playbackDoneAtByTurn.get(turnId)!;
        const nextLabelStart = idx + 1 < labels.length ? labels[idx + 1]!.startMs : null;
        const nextConfirmAt =
          idx + 1 < vadConfirmAtMs.length ? vadConfirmAtMs[idx + 1]! : null;
        return {
          turnIndex: idx + 1,
          turnId,
          labelEndMs: Number(labelEndMs.toFixed(1)),
          detectedEndMs: Number(detectedEndMs.toFixed(1)),
          vadEndAtMs: Number(vadEndAt.toFixed(1)),
          firstReplyFrameAtMs:
            firstReplyAt !== null ? Number(firstReplyAt.toFixed(1)) : null,
          playbackDoneAtMs: Number(playbackDoneAt.toFixed(1)),
          nextLabelStartMs: nextLabelStart,
          nextVadConfirmAtMs:
            nextConfirmAt !== null ? Number(nextConfirmAt.toFixed(1)) : null,
          marginToLabelStartMs:
            nextLabelStart !== null
              ? Number((nextLabelStart - playbackDoneAt).toFixed(1))
              : null,
          marginToConfirmMs:
            nextConfirmAt !== null
              ? Number((nextConfirmAt - playbackDoneAt).toFixed(1))
              : null,
        };
      });

      console.info(
        `[H4 timing table:${options.vadLabel}]`,
        JSON.stringify(timingRows),
      );

      for (let i = 0; i < 3; i += 1) {
        const row = timingRows[i]!;
        expect(row.marginToLabelStartMs!).toBeGreaterThanOrEqual(250);
        expect(row.marginToConfirmMs!).toBeGreaterThanOrEqual(500);
      }

      // 7. H15: 0 warn/error entries in pino logs and 0 error events
      expect(jsonEvents.some((e) => e.type === "error")).toBe(false);
      expect(store.errors).toHaveLength(0);
      const warnOrErrorLogs = logEntries.filter((entry) => {
        const lvl = entry.level;
        return typeof lvl === "number" && lvl >= 40;
      });
      expect(warnOrErrorLogs).toEqual([]);

      // 8. After close: 0 live timers and all adapters closed
      expect(handle.scheduler.liveCount).toBe(0);
      expect((handle.adapters.sttAdapter as FakeSttAdapter).sessions[0]!.closed).toBe(true);
      expect((handle.adapters.ttsAdapter as FakeTtsAdapter).sessions[0]!.closed).toBe(true);

      // 9. Persisted session verification through repository (L5)
      expect(handle.turnRepository).toBeDefined();
      const persisted = handle.turnRepository!.getSession(session_id);
      expect(persisted).not.toBeNull();
      expect(persisted!.session.ended_at).not.toBeNull();
      expect(persisted!.session.end_reason).toBe("user_end_call");
      expect(persisted!.transcript.filter((t) => t.role === "user")).toHaveLength(4);
      expect(persisted!.transcript.filter((t) => t.role === "agent")).toHaveLength(4);
      const persistedToolCalls = persisted!.transcript.flatMap((t) => t.tool_calls);
      expect(persistedToolCalls).toHaveLength(2);
      expect(persistedToolCalls.every((tc) => tc.ok)).toBe(true);
      expect(persisted!.metrics).toHaveLength(4);
      for (const m of persisted!.metrics) {
        expect(m.total_ms).not.toBeNull();
      }
      expect(persisted!.errors).toHaveLength(0);

      const flushDurationsMs = logEntries
        .filter(
          (entry) =>
            entry.msg === "turn_db_flush" &&
            typeof entry.durationMs === "number",
        )
        .map((entry) => entry.durationMs as number);
      expect(flushDurationsMs).toHaveLength(4);
      console.info("[turn_db_flush]", JSON.stringify(flushDurationsMs));
  }

  // Each run streams the recording in real time and mostly waits.
  it.concurrent(
    "streams speech-normal.wav through agent runtime on fake adapters with tool turns and strict margins",
    async ({ onTestFinished }) => {
      await runRecordedAudioScenario({
        onTestFinished,
        createVadAdapter: (labels) => new FakeVadAdapter({ labels }),
        vadLabel: "fake-vad",
      });
    },
    30_000,
  );

  it.concurrent(
    "streams speech-normal.wav through real Silero VadSegmenter with fake STT/LLM/TTS, tool turns, and strict margins",
    async ({ onTestFinished }) => {
      await runRecordedAudioScenario({
        onTestFinished,
        createVadAdapter: () => new SileroVadSegmenterAdapter(),
        vadLabel: "silero-vad",
      });
    },
    30_000,
  );
});
