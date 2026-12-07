import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createResampler,
  encodePcm16Wav,
  float32ToInt16,
  int16ToFloat32,
  parseWav,
} from "@amadeus/audio";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { chromium } from "playwright";
import { findAlignmentLag } from "../../../spikes/browser-capture/src/alignment.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");

const RUNS = 10;
const CAPTURE_SAMPLE_RATE = 16_000;
const CAPTURE_FRAME_SAMPLES = 320;
const FAKE_MIC_TARGET_RATE = 48_000;
const TURN1_DURATION_MS = 4_000;
const MIN_MARGIN_AFTER_REPLY_MS = 1_000;
const MIN_MARGIN_BEFORE_END_MS = 1_000;
const MAX_MEDIAN_ONSET_TO_STOP_MS = 300;

// Derived from fixtures/audio/speech-normal.labels.txt:
// Turn 1: "What's the status of order 1042?" (1.619057s .. 3.950159s)
const TURN1_CLIP_START_SEC = 1.52;
const TURN1_CLIP_END_SEC = 4.02;
// Turn 2: "What time is it right now?" (5.433588s .. 6.628808s)
const TURN2_LABEL_START_SEC = 5.433588;
const TURN2_CLIP_LEAD_SEC = 0.1;
const TURN2_CLIP_START_SEC = TURN2_LABEL_START_SEC - TURN2_CLIP_LEAD_SEC;
const TURN2_CLIP_END_SEC = 6.683588;
const TURN2_REF_ONSET_SAMPLE = Math.round(
  TURN2_CLIP_LEAD_SEC * CAPTURE_SAMPLE_RATE,
);

const LEADING_SILENCE_MS = 2_000;
const TURN2_PRE_ONSET_TARGET_MS = 7_000;
const TRAILING_SILENCE_MS = 6_000;

interface BargeInProbeResult {
  readonly frameEndAtMs: number[];
  readonly capturedPcmBase64: string;
  readonly firstTurn1ReplyFrameAtMs: number | null;
  readonly tStopPerfMs: number | null;
  readonly audioCtxLatencyMs: number;
  readonly interruptEvents: Array<{
    readonly turn_id: number;
    readonly played_ms: number;
    readonly detect_to_stop_ms: number;
    readonly sentAtPerfMs: number;
  }>;
  readonly playbackDoneEvents: Array<{
    readonly turn_id: number;
    readonly played_ms: number;
  }>;
  readonly visitedStates: string[];
}

interface RunMeasurement {
  readonly run: number;
  readonly onsetToStopMs: number;
  readonly detectToStopMs: number;
  readonly audioCtxLatencyMs: number;
  readonly onsetToStopAcousticMs: number;
  readonly afterTurn1StartMs: number;
  readonly beforeTurn1EndMs: number;
  readonly vadTriggersDuringPlayback: number;
  readonly vadMisfiresDuringPlayback: number;
  readonly alignmentPeakNcc: number;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function quantile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  assert(sorted.length > 0, "Cannot compute quantile of empty array");
  if (sorted.length === 1) {
    return sorted[0]!;
  }
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

function median(values: readonly number[]): number {
  return quantile(values, 0.5);
}

function maxVal(values: readonly number[]): number {
  return Math.max(...values);
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to acquire free port")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function waitForHttpOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.killed) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
  });
  proc.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
  if (proc.exitCode === null) {
    proc.kill("SIGKILL");
  }
}

async function prepareBargeInFixtures(tempDir: string): Promise<{
  readonly fakeMicWavPath: string;
  readonly turn2Ref16k: Float32Array;
}> {
  const raw = new Uint8Array(await readFile(FIXTURE_WAV));
  const parsed = parseWav(raw);
  assert(
    parsed.channels === 1 &&
      parsed.sampleRate === CAPTURE_SAMPLE_RATE &&
      parsed.samples instanceof Int16Array,
    `Expected 16 kHz mono PCM16 WAV in ${FIXTURE_WAV}`,
  );

  const s1Start = Math.round(TURN1_CLIP_START_SEC * CAPTURE_SAMPLE_RATE);
  const s1End = Math.round(TURN1_CLIP_END_SEC * CAPTURE_SAMPLE_RATE);
  const s2Start = Math.round(TURN2_CLIP_START_SEC * CAPTURE_SAMPLE_RATE);
  const s2End = Math.round(TURN2_CLIP_END_SEC * CAPTURE_SAMPLE_RATE);

  const turn1Slice16k = parsed.samples.subarray(s1Start, s1End);
  const turn2Slice16k = parsed.samples.subarray(s2Start, s2End);
  const turn2Ref16k = int16ToFloat32(turn2Slice16k);

  const leadSamples16k = Math.round(
    (LEADING_SILENCE_MS * CAPTURE_SAMPLE_RATE) / 1000,
  );
  const turn2ClipStartMs =
    TURN2_PRE_ONSET_TARGET_MS - Math.round(TURN2_CLIP_LEAD_SEC * 1000);
  const turn1EndMs =
    LEADING_SILENCE_MS +
    Math.round((turn1Slice16k.length * 1000) / CAPTURE_SAMPLE_RATE);
  const midGapMs = turn2ClipStartMs - turn1EndMs;
  assert(
    midGapMs >= 1000,
    `Expected gap before Turn 2 >= 1000 ms, got ${midGapMs} ms`,
  );

  const midGapSamples16k = Math.round((midGapMs * CAPTURE_SAMPLE_RATE) / 1000);
  const tailSamples16k = Math.round(
    (TRAILING_SILENCE_MS * CAPTURE_SAMPLE_RATE) / 1000,
  );

  const total16kSamples =
    leadSamples16k +
    turn1Slice16k.length +
    midGapSamples16k +
    turn2Slice16k.length +
    tailSamples16k;
  const composite16k = new Int16Array(total16kSamples);
  composite16k.set(turn1Slice16k, leadSamples16k);
  composite16k.set(
    turn2Slice16k,
    leadSamples16k + turn1Slice16k.length + midGapSamples16k,
  );

  const resampler = createResampler({
    inputRate: CAPTURE_SAMPLE_RATE,
    outputRate: FAKE_MIC_TARGET_RATE,
  });
  const float48k = resampler.process(int16ToFloat32(composite16k));
  const pcm48k = float32ToInt16(float48k);
  const outWav = encodePcm16Wav(pcm48k, FAKE_MIC_TARGET_RATE, 1);
  const fakeMicWavPath = path.join(tempDir, "bargein-2turn-48k.wav");
  await writeFile(fakeMicWavPath, outWav);

  return { fakeMicWavPath, turn2Ref16k };
}

function decodeCapturedBase64ToFloat32(base64: string): Float32Array {
  const buf = Buffer.from(base64, "base64");
  const sampleCount = Math.floor(buf.byteLength / 2);
  const pcm16 = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    pcm16[i] = buf.readInt16LE(i * 2);
  }
  return int16ToFloat32(pcm16);
}

async function runSingleBargeInTrial(params: {
  readonly run: number;
  readonly serverUrl: string;
  readonly previewUrl: string;
  readonly fakeMicWavPath: string;
  readonly turn2Ref16k: Float32Array;
}): Promise<RunMeasurement> {
  const { run, serverUrl, previewUrl, fakeMicWavPath, turn2Ref16k } = params;
  const fakeMicArg = `--use-file-for-fake-audio-capture=${fakeMicWavPath}%noloop`;
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      fakeMicArg,
    ],
  });

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const browserErrors: string[] = [];

    page.on("pageerror", (err) => {
      browserErrors.push(`pageerror: ${err.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        browserErrors.push(`console.error: ${msg.text()}`);
      }
    });

    await page.addInitScript(`(() => {
      const probe = {
        frameEndAtMs: [],
        micChunks: [],
        firstTurn1ReplyFrameAtMs: null,
        replyAnchorSeqByTurn: {},
        tStopPerfMs: null,
        audioCtxLatencyMs: 0,
        interruptEvents: [],
        playbackDoneEvents: [],
        visitedStates: [],
        playbackCtx: null,
      };
      window.__amadeusBargeIn = probe;

      const OriginalAudioContext = window.AudioContext;
      window.AudioContext = function WrappedAudioContext(opts) {
        const ctx = opts !== undefined ? new OriginalAudioContext(opts) : new OriginalAudioContext();
        if (opts && opts.sampleRate === 24000) {
          probe.playbackCtx = ctx;
        }
        return ctx;
      };
      window.AudioContext.prototype = OriginalAudioContext.prototype;

      const origPostMessage = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function wrappedPostMessage(data, transfer) {
        if (
          data &&
          typeof data === "object" &&
          data.type === "interrupt" &&
          data.turnId === 1 &&
          probe.tStopPerfMs === null
        ) {
          probe.tStopPerfMs = performance.now();
          const ctx = probe.playbackCtx;
          if (ctx) {
            const outLat = typeof ctx.outputLatency === "number" && ctx.outputLatency > 0 ? ctx.outputLatency : 0;
            const baseLat = typeof ctx.baseLatency === "number" && ctx.baseLatency > 0 ? ctx.baseLatency : 0;
            probe.audioCtxLatencyMs = (outLat > 0 ? outLat : baseLat) * 1000;
          }
        }
        return transfer !== undefined
          ? origPostMessage.call(this, data, transfer)
          : origPostMessage.call(this, data);
      };

      const OriginalWebSocket = window.WebSocket;
      class WrappedWebSocket extends OriginalWebSocket {
        constructor(url, protocols) {
          if (protocols !== undefined) {
            super(url, protocols);
          } else {
            super(url);
          }
          this.addEventListener("message", (event) => {
            if (typeof event.data === "string") {
              try {
                const parsed = JSON.parse(event.data);
                if (parsed && parsed.type === "state" && typeof parsed.state === "string") {
                  probe.visitedStates.push(parsed.state);
                } else if (
                  parsed &&
                  parsed.type === "audio_start" &&
                  parsed.kind === "reply" &&
                  typeof parsed.turn_id === "number" &&
                  typeof parsed.seq === "number" &&
                  probe.replyAnchorSeqByTurn[parsed.turn_id] === undefined
                ) {
                  probe.replyAnchorSeqByTurn[parsed.turn_id] = parsed.seq;
                }
              } catch {}
            } else if (event.data instanceof ArrayBuffer && event.data.byteLength >= 10) {
              const view = new DataView(event.data);
              const kind = view.getUint8(0);
              const turnId = view.getUint32(2, true);
              const seq = view.getUint32(6, true);
              const anchor = probe.replyAnchorSeqByTurn[1];
              if (
                kind === 1 &&
                turnId === 1 &&
                anchor !== undefined &&
                seq >= anchor &&
                probe.firstTurn1ReplyFrameAtMs === null
              ) {
                probe.firstTurn1ReplyFrameAtMs = performance.now();
              }
            }
          });
        }

        send(data) {
          if (typeof data === "string") {
            try {
              const parsed = JSON.parse(data);
              if (parsed && parsed.type === "interrupt") {
                probe.interruptEvents.push({
                  turn_id: parsed.turn_id,
                  played_ms: parsed.played_ms,
                  detect_to_stop_ms: parsed.detect_to_stop_ms,
                  sentAtPerfMs: performance.now(),
                });
              } else if (parsed && parsed.type === "playback_done") {
                probe.playbackDoneEvents.push({
                  turn_id: parsed.turn_id,
                  played_ms: parsed.played_ms,
                });
              }
            } catch {}
          } else {
            const bytes =
              data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : ArrayBuffer.isView(data)
                  ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                  : null;
            if (bytes && bytes.byteLength === 640) {
              probe.frameEndAtMs.push(performance.now());
              probe.micChunks.push(bytes.slice());
            }
          }
          return super.send(data);
        }
      }
      window.WebSocket = WrappedWebSocket;
    })();`);

    await page.goto(previewUrl, { waitUntil: "networkidle" });
    await page.getByTestId("start-call-btn").click();
    await page.waitForSelector(
      '[data-testid="connection-status"][data-status="connected"]',
      { timeout: 15_000 },
    );

    await page.waitForFunction(
      () => {
        const probe = (
          window as unknown as {
            __amadeusBargeIn?: {
              playbackDoneEvents: Array<{ turn_id: number }>;
              interruptEvents: Array<{ turn_id: number }>;
            };
          }
        ).__amadeusBargeIn;
        const serverState = document
          .querySelector('[data-testid="server-state"]')
          ?.getAttribute("data-state");
        return (
          Boolean(probe?.interruptEvents.some((e) => e.turn_id === 1)) &&
          Boolean(probe?.playbackDoneEvents.some((e) => e.turn_id === 2)) &&
          serverState === "LISTENING"
        );
      },
      undefined,
      { timeout: 30_000, polling: 100 },
    );

    const sessionId = (
      await page.getByTestId("session-id").textContent()
    )?.trim();
    assert(Boolean(sessionId), `Run ${run}: expected non-empty sessionId`);

    const vadTelemetryText = (
      await page.getByTestId("vad-playback-telemetry").textContent()
    )?.trim();
    const vadMatch = /^(\d+)\s*\/\s*(\d+)$/.exec(vadTelemetryText ?? "");
    assert(
      Boolean(vadMatch),
      `Run ${run}: unexpected vad-playback-telemetry "${vadTelemetryText}"`,
    );
    const vadTriggersDuringPlayback = Number(vadMatch![1]);
    const vadMisfiresDuringPlayback = Number(vadMatch![2]);

    const rawProbe = await page.evaluate((): BargeInProbeResult => {
      const p = (
        window as unknown as {
          __amadeusBargeIn: {
            frameEndAtMs: number[];
            micChunks: Uint8Array[];
            firstTurn1ReplyFrameAtMs: number | null;
            tStopPerfMs: number | null;
            audioCtxLatencyMs: number;
            interruptEvents: Array<{
              turn_id: number;
              played_ms: number;
              detect_to_stop_ms: number;
              sentAtPerfMs: number;
            }>;
            playbackDoneEvents: Array<{
              turn_id: number;
              played_ms: number;
            }>;
            visitedStates: string[];
          };
        }
      ).__amadeusBargeIn;
      const totalBytes = p.micChunks.reduce(
        (acc, chunk) => acc + chunk.byteLength,
        0,
      );
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of p.micChunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let binary = "";
      const step = 8192;
      for (let i = 0; i < merged.length; i += step) {
        binary += String.fromCharCode(...merged.subarray(i, i + step));
      }
      return {
        frameEndAtMs: p.frameEndAtMs,
        capturedPcmBase64: btoa(binary),
        firstTurn1ReplyFrameAtMs: p.firstTurn1ReplyFrameAtMs,
        tStopPerfMs: p.tStopPerfMs,
        audioCtxLatencyMs: p.audioCtxLatencyMs,
        interruptEvents: p.interruptEvents,
        playbackDoneEvents: p.playbackDoneEvents,
        visitedStates: p.visitedStates,
      };
    });

    await page.getByTestId("end-call-btn").click();
    await page.waitForSelector(
      '[data-testid="connection-status"][data-status="disconnected"]',
      { timeout: 10_000 },
    );

    assert(
      browserErrors.length === 0,
      `Run ${run}: browser errors:\n${browserErrors.join("\n")}`,
    );
    assert(
      rawProbe.interruptEvents.length === 1 &&
        rawProbe.interruptEvents[0]!.turn_id === 1,
      `Run ${run}: expected exactly 1 interrupt for turn 1 (a run with no barge-in fails), got ${JSON.stringify(rawProbe.interruptEvents)}`,
    );
    assert(
      rawProbe.playbackDoneEvents.every((e) => e.turn_id !== 1),
      `Run ${run}: Turn 1 sent playback_done despite barge-in`,
    );
    assert(
      rawProbe.firstTurn1ReplyFrameAtMs !== null,
      `Run ${run}: missing firstTurn1ReplyFrameAtMs`,
    );
    assert(
      rawProbe.tStopPerfMs !== null,
      `Run ${run}: missing tStopPerfMs on playback interrupt message`,
    );

    const captured16k = decodeCapturedBase64ToFloat32(
      rawProbe.capturedPcmBase64,
    );
    const alignment = findAlignmentLag(turn2Ref16k, captured16k, {
      sampleRate: CAPTURE_SAMPLE_RATE,
      maxLagSamples: captured16k.length - turn2Ref16k.length + 1,
    });
    assert(
      alignment.peakNcc > 0.25,
      `Run ${run}: weak alignment peakNcc=${alignment.peakNcc.toFixed(3)}`,
    );

    const onsetSample = alignment.lagSamples + TURN2_REF_ONSET_SAMPLE;
    const seqOnset = Math.floor(onsetSample / CAPTURE_FRAME_SAMPLES);
    const frameEndSample = (seqOnset + 1) * CAPTURE_FRAME_SAMPLES;
    const frameEndAt = rawProbe.frameEndAtMs[seqOnset];
    assert(
      frameEndAt !== undefined,
      `Run ${run}: missing frameEndAt for seq_onset=${seqOnset}`,
    );

    const tOnset =
      frameEndAt - (frameEndSample - onsetSample) / (CAPTURE_SAMPLE_RATE / 1000);
    const firstReplyAt = rawProbe.firstTurn1ReplyFrameAtMs;
    const afterTurn1StartMs = tOnset - firstReplyAt;
    const beforeTurn1EndMs = firstReplyAt + TURN1_DURATION_MS - tOnset;

    assert(
      afterTurn1StartMs >= MIN_MARGIN_AFTER_REPLY_MS,
      `Run ${run}: Turn 2 onset too early after Turn 1 start (${afterTurn1StartMs.toFixed(1)} ms < ${MIN_MARGIN_AFTER_REPLY_MS} ms)`,
    );
    assert(
      beforeTurn1EndMs >= MIN_MARGIN_BEFORE_END_MS,
      `Run ${run}: Turn 2 onset too late before Turn 1 end (${beforeTurn1EndMs.toFixed(1)} ms < ${MIN_MARGIN_BEFORE_END_MS} ms)`,
    );
    assert(
      tOnset >= firstReplyAt,
      `Run ${run}: Turn 2 onset happened before Turn 1 audio played`,
    );

    const onsetToStopMs = rawProbe.tStopPerfMs - tOnset;
    assert(
      onsetToStopMs > 0,
      `Run ${run}: expected positive onset_to_stop_ms, got ${onsetToStopMs}`,
    );
    const detectToStopMs = rawProbe.interruptEvents[0]!.detect_to_stop_ms;

    const sessionRes = await fetch(
      `${serverUrl}/sessions/${encodeURIComponent(sessionId!)}`,
    );
    assert(
      sessionRes.status === 200,
      `Run ${run}: GET /sessions/${sessionId} failed (${sessionRes.status})`,
    );
    const sessionJson = GetSessionResponseSchema.parse(await sessionRes.json());
    const m1 = sessionJson.metrics.find((m) => m.turn_id === 1);
    const m2 = sessionJson.metrics.find((m) => m.turn_id === 2);
    assert(
      m1?.outcome === "interrupted" && m1.detect_to_stop_ms !== null,
      `Run ${run}: expected persisted Turn 1 interrupted metric with detect_to_stop_ms, got ${JSON.stringify(m1)}`,
    );
    assert(
      m2?.outcome === "ok" && m2.detect_to_stop_ms === null,
      `Run ${run}: expected persisted Turn 2 ok metric with null detect_to_stop_ms, got ${JSON.stringify(m2)}`,
    );

    return {
      run,
      onsetToStopMs,
      detectToStopMs,
      audioCtxLatencyMs: rawProbe.audioCtxLatencyMs,
      onsetToStopAcousticMs: onsetToStopMs + rawProbe.audioCtxLatencyMs,
      afterTurn1StartMs,
      beforeTurn1EndMs,
      vadTriggersDuringPlayback,
      vadMisfiresDuringPlayback,
      alignmentPeakNcc: alignment.peakNcc,
    };
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-bargein-e2e-"));
  let serverProc: ChildProcess | null = null;
  let previewProc: ChildProcess | null = null;

  try {
    const { fakeMicWavPath, turn2Ref16k } =
      await prepareBargeInFixtures(tempDir);
    const dbPath = path.join(tempDir, "bargein-e2e.db");
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
    serverProc = spawn(
      process.execPath,
      [tsxCli, "scripts/bargein-e2e-server.ts"],
      {
        cwd: SERVER_ROOT,
        env: {
          ...process.env,
          PORT: String(serverPort),
          HOST: "127.0.0.1",
          LOG_LEVEL: "warn",
          DATABASE_PATH: dbPath,
          BARGEIN_TURN1_DURATION_MS: String(TURN1_DURATION_MS),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let serverStderr = "";
    serverProc.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString();
    });

    await waitForHttpOk(`${serverUrl}/healthz`, 15_000);

    const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");
    previewProc = spawn(
      process.execPath,
      [
        viteBin,
        "preview",
        "--host",
        "127.0.0.1",
        "--port",
        String(previewPort),
        "--strictPort",
      ],
      {
        cwd: WEB_ROOT,
        env: {
          ...process.env,
          VITE_API_TARGET: serverUrl,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let previewStderr = "";
    previewProc.stderr?.on("data", (chunk: Buffer) => {
      previewStderr += chunk.toString();
    });

    await waitForHttpOk(`${previewUrl}/`, 15_000);

    const results: RunMeasurement[] = [];
    for (let run = 1; run <= RUNS; run += 1) {
      const measurement = await runSingleBargeInTrial({
        run,
        serverUrl,
        previewUrl,
        fakeMicWavPath,
        turn2Ref16k,
      });
      results.push(measurement);
    }

    const onsetValues = results.map((r) => r.onsetToStopMs);
    const detectValues = results.map((r) => r.detectToStopMs);
    const acousticValues = results.map((r) => r.onsetToStopAcousticMs);
    const onsetMed = median(onsetValues);
    const onsetP90 = quantile(onsetValues, 0.9);
    const onsetMax = maxVal(onsetValues);
    const detectMed = median(detectValues);
    const detectP90 = quantile(detectValues, 0.9);
    const detectMax = maxVal(detectValues);
    const totalVadTriggers = results.reduce(
      (acc, r) => acc + r.vadTriggersDuringPlayback,
      0,
    );
    const totalVadMisfires = results.reduce(
      (acc, r) => acc + r.vadMisfiresDuringPlayback,
      0,
    );

    console.log("=== Chrome Barge-In E2E Report ===");
    console.log(
      `Flag: --use-file-for-fake-audio-capture=${fakeMicWavPath}%noloop`,
    );
    console.log(`Runs (n): ${results.length}`);
    console.log(
      `onset_to_stop_ms (ms): median=${onsetMed.toFixed(1)}, p90=${onsetP90.toFixed(1)}, max=${onsetMax.toFixed(1)}`,
    );
    console.log(
      `detect_to_stop_ms (ms): median=${detectMed.toFixed(1)}, p90=${detectP90.toFixed(1)}, max=${detectMax.toFixed(1)}`,
    );
    console.log(
      `onset_to_stop_acoustic_ms (ms): median=${median(acousticValues).toFixed(1)}, max=${maxVal(acousticValues).toFixed(1)}`,
    );
    console.log(
      `vad-web during playback: triggers=${totalVadTriggers}, misfires=${totalVadMisfires}`,
    );
    for (const r of results) {
      console.log(
        `  run=${r.run} onset_to_stop_ms=${r.onsetToStopMs.toFixed(1)} detect_to_stop_ms=${r.detectToStopMs.toFixed(2)} audioCtxLatencyMs=${r.audioCtxLatencyMs.toFixed(1)} afterStartMs=${r.afterTurn1StartMs.toFixed(1)} beforeEndMs=${r.beforeTurn1EndMs.toFixed(1)} triggers=${r.vadTriggersDuringPlayback} misfires=${r.vadMisfiresDuringPlayback} ncc=${r.alignmentPeakNcc.toFixed(3)}`,
      );
    }

    assert(
      onsetMed <= MAX_MEDIAN_ONSET_TO_STOP_MS,
      `Expected median(onset_to_stop_ms) <= ${MAX_MEDIAN_ONSET_TO_STOP_MS} ms, got ${onsetMed.toFixed(1)} ms`,
    );

    if (serverStderr.trim().length > 0) {
      console.warn("Server stderr:", serverStderr.trim());
    }
    if (previewStderr.trim().length > 0) {
      console.warn("Preview stderr:", previewStderr.trim());
    }
  } finally {
    await Promise.all([stopProcess(previewProc), stopProcess(serverProc)]);
    await rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

main().catch((err: unknown) => {
  console.error("=== Chrome Barge-In E2E Report ===");
  console.error("Status: FAIL");
  console.error(err);
  process.exit(1);
});
