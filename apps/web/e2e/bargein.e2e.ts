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
import { GetSessionResponseSchema, ResumeEventSchema } from "@amadeus/protocol";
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

// Option on (`--two-stage`): the two-stage barge-in of apps/web/src/call/barge-in.ts.
// pnpm can put a lone "--" before the script arguments, so the script ignores it.
const SCRIPT_ARGS = process.argv.slice(2).filter((arg) => arg !== "--");
const TWO_STAGE = SCRIPT_ARGS.includes("--two-stage");
// A commit limit for this e2e only. It is not a production value (that value is a human decision).
const TWO_STAGE_E2E_COMMIT_MS = 800;
// Case short (continue): this many ms of speech-normal.wav from the Turn 2 label start replace
// the Turn 2 clip at the same position in a second fake mic WAV.
const SHORT_SOUND_MS = 200;
// Case short: the trials of the continue case. Case long (commit) has RUNS trials.
const TWO_STAGE_SHORT_RUNS = 5;
// The silence around the short sound in the alignment reference (ms).
const SHORT_REF_LEAD_MS = 100;
const SHORT_REF_TAIL_MS = 200;
const FALSE_INTERRUPT_LOG_TEXT = '"event":"false_interrupt"';
const FALSE_INTERRUPT_LOG_WAIT_MS = 5_000;

/** one-stage: option off (as today). long: option on, a commit. short: option on, a continue. */
type TrialCase = "one-stage" | "long" | "short";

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
    readonly sentAtPerfMs: number;
  }>;
  readonly resumeEvents: Array<{
    readonly raw: unknown;
    readonly sentAtPerfMs: number;
  }>;
  /** performance.now() of each worklet "pause" post for Turn 1. */
  readonly turn1PausePostsAtMs: number[];
  /** performance.now() of each worklet "interrupt" post for Turn 1. */
  readonly turn1InterruptPostsAtMs: number[];
  readonly visitedStates: string[];
}

interface RunMeasurement {
  readonly run: number;
  readonly trialCase: TrialCase;
  readonly onsetToStopMs: number;
  /** null in case short: the client sends no interrupt. */
  readonly detectToStopMs: number | null;
  readonly audioCtxLatencyMs: number;
  readonly onsetToStopAcousticMs: number;
  readonly afterTurn1StartMs: number;
  readonly beforeTurn1EndMs: number;
  readonly vadTriggersDuringPlayback: number;
  readonly vadMisfiresDuringPlayback: number;
  readonly alignmentPeakNcc: number;
  /** Count of resume events that the client sent in the trial. */
  readonly resumeSent: number;
  /** Count of resume events for Turn 1 that the client sent in the trial. */
  readonly turn1ResumeSent: number;
  /** Count of interrupt events for Turn 1 that the client sent in the trial. */
  readonly turn1InterruptSent: number;
  /** Count of worklet "pause" posts for Turn 1. */
  readonly turn1PausePosts: number;
  /** Case long: the first worklet "interrupt" post for Turn 1 minus the onset. */
  readonly onsetToCommitMs: number | null;
  /** Case short: paused_ms of the resume event. */
  readonly pausedMs: number | null;
  /** Case short: a playback_done for Turn 1 after the resume, with a larger played_ms. */
  readonly playbackDoneAfterResume: boolean;
  /** GET /sessions/<id>: Turn 1 has the outcome "ok" and the agent item is not interrupted. */
  readonly turn1OutcomeOk: boolean;
  /** GET /sessions/<id>: Turn 1 has the outcome "interrupted". */
  readonly turn1OutcomeInterrupted: boolean;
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
  /** Option on, case short: the fake mic WAV with the short sound in place of the Turn 2 clip. */
  readonly shortMicWavPath: string;
  /** Silence (SHORT_REF_LEAD_MS) + the short sound + silence (SHORT_REF_TAIL_MS), at 16 kHz. */
  readonly shortRef16k: Float32Array;
  /** The sample of the short sound onset in shortRef16k. */
  readonly shortRefOnsetSample: number;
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

  // Option on, case short: the same composite, but the Turn 2 clip is silence, and a short
  // sound (SHORT_SOUND_MS of speech-normal.wav from the Turn 2 label start) starts at the
  // position of the Turn 2 label start.
  const shortStart = Math.round(TURN2_LABEL_START_SEC * CAPTURE_SAMPLE_RATE);
  const shortLength = Math.round((SHORT_SOUND_MS * CAPTURE_SAMPLE_RATE) / 1000);
  const shortSlice16k = parsed.samples.subarray(
    shortStart,
    shortStart + shortLength,
  );
  assert(
    shortSlice16k.length === shortLength,
    `Expected ${shortLength} samples of the short sound, got ${shortSlice16k.length}`,
  );
  const shortComposite16k = new Int16Array(total16kSamples);
  shortComposite16k.set(turn1Slice16k, leadSamples16k);
  shortComposite16k.set(
    shortSlice16k,
    leadSamples16k +
      turn1Slice16k.length +
      midGapSamples16k +
      TURN2_REF_ONSET_SAMPLE,
  );
  const shortResampler = createResampler({
    inputRate: CAPTURE_SAMPLE_RATE,
    outputRate: FAKE_MIC_TARGET_RATE,
  });
  const shortPcm48k = float32ToInt16(
    shortResampler.process(int16ToFloat32(shortComposite16k)),
  );
  const shortMicWavPath = path.join(tempDir, "bargein-short-48k.wav");
  await writeFile(
    shortMicWavPath,
    encodePcm16Wav(shortPcm48k, FAKE_MIC_TARGET_RATE, 1),
  );

  const shortRefOnsetSample = Math.round(
    (SHORT_REF_LEAD_MS * CAPTURE_SAMPLE_RATE) / 1000,
  );
  const shortRef = new Int16Array(
    shortRefOnsetSample +
      shortLength +
      Math.round((SHORT_REF_TAIL_MS * CAPTURE_SAMPLE_RATE) / 1000),
  );
  shortRef.set(shortSlice16k, shortRefOnsetSample);

  return {
    fakeMicWavPath,
    turn2Ref16k,
    shortMicWavPath,
    shortRef16k: int16ToFloat32(shortRef),
    shortRefOnsetSample,
  };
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
  readonly trialCase: TrialCase;
  readonly serverUrl: string;
  readonly pageUrl: string;
  readonly fakeMicWavPath: string;
  /** The alignment reference of the barge-in sound (Turn 2 clip, or the short sound). */
  readonly turn2Ref16k: Float32Array;
  /** The sample of the speech onset in turn2Ref16k. */
  readonly refOnsetSample: number;
}): Promise<RunMeasurement> {
  const {
    run,
    trialCase,
    serverUrl,
    pageUrl,
    fakeMicWavPath,
    turn2Ref16k,
    refOnsetSample,
  } = params;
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
        resumeEvents: [],
        turn1PausePostsAtMs: [],
        turn1InterruptPostsAtMs: [],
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
        // The stop of the playback is the first "interrupt" (option off) or the first "pause"
        // (option on) for Turn 1. Option off never posts "pause".
        const isTurn1Stop =
          data &&
          typeof data === "object" &&
          (data.type === "interrupt" || data.type === "pause") &&
          data.turnId === 1;
        // One time value for the stop and for the post list, so that onset_to_stop_ms and
        // onset_to_pause_ms (option on) use the same time.
        const postAtMs = isTurn1Stop ? performance.now() : 0;
        if (isTurn1Stop) {
          if (data.type === "pause") {
            probe.turn1PausePostsAtMs.push(postAtMs);
          } else {
            probe.turn1InterruptPostsAtMs.push(postAtMs);
          }
        }
        if (isTurn1Stop && probe.tStopPerfMs === null) {
          probe.tStopPerfMs = postAtMs;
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
                  sentAtPerfMs: performance.now(),
                });
              } else if (parsed && parsed.type === "resume") {
                probe.resumeEvents.push({
                  raw: parsed,
                  sentAtPerfMs: performance.now(),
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

    await page.goto(pageUrl, { waitUntil: "networkidle" });
    await page.getByTestId("start-call-btn").click();
    await page.waitForSelector(
      '[data-testid="connection-status"][data-status="connected"]',
      { timeout: 15_000 },
    );

    // Option off and case long: Turn 1 is interrupted and Turn 2 plays to its end.
    // Case short: the client sends resume for Turn 1, and Turn 1 plays to its end.
    await page.waitForFunction(
      (waitCase: TrialCase) => {
        const probe = (
          window as unknown as {
            __amadeusBargeIn?: {
              playbackDoneEvents: Array<{ turn_id: number }>;
              interruptEvents: Array<{ turn_id: number }>;
              resumeEvents: Array<{ raw: unknown }>;
            };
          }
        ).__amadeusBargeIn;
        const serverState = document
          .querySelector('[data-testid="server-state"]')
          ?.getAttribute("data-state");
        if (waitCase === "short") {
          return (
            Boolean(
              probe?.resumeEvents.some(
                (e) => (e.raw as { turn_id?: unknown }).turn_id === 1,
              ),
            ) &&
            Boolean(probe?.playbackDoneEvents.some((e) => e.turn_id === 1)) &&
            serverState === "LISTENING"
          );
        }
        return (
          Boolean(probe?.interruptEvents.some((e) => e.turn_id === 1)) &&
          Boolean(probe?.playbackDoneEvents.some((e) => e.turn_id === 2)) &&
          serverState === "LISTENING"
        );
      },
      trialCase,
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
              sentAtPerfMs: number;
            }>;
            resumeEvents: Array<{ raw: unknown; sentAtPerfMs: number }>;
            turn1PausePostsAtMs: number[];
            turn1InterruptPostsAtMs: number[];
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
        resumeEvents: p.resumeEvents,
        turn1PausePostsAtMs: p.turn1PausePostsAtMs,
        turn1InterruptPostsAtMs: p.turn1InterruptPostsAtMs,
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
    const turn1InterruptSent = rawProbe.interruptEvents.filter(
      (e) => e.turn_id === 1,
    ).length;
    const turn1PausePosts = rawProbe.turn1PausePostsAtMs.length;
    let pausedMs: number | null = null;
    let playbackDoneAfterResume = false;
    if (trialCase === "short") {
      // Option on, case short: pause, then continue. No interrupt.
      assert(
        turn1PausePosts === 1,
        `Run ${run} (case short): expected exactly 1 worklet pause for turn 1, got ${turn1PausePosts}`,
      );
      assert(
        turn1InterruptSent === 0 &&
          rawProbe.turn1InterruptPostsAtMs.length === 0,
        `Run ${run} (case short): expected 0 interrupt for turn 1, got ${JSON.stringify(rawProbe.interruptEvents)} and ${rawProbe.turn1InterruptPostsAtMs.length} worklet interrupt posts`,
      );
      assert(
        rawProbe.resumeEvents.length === 1,
        `Run ${run} (case short): expected exactly 1 resume, got ${JSON.stringify(rawProbe.resumeEvents)}`,
      );
      const resumeSent = rawProbe.resumeEvents[0]!;
      const resumeParsed = ResumeEventSchema.safeParse(resumeSent.raw);
      assert(
        resumeParsed.success && resumeParsed.data.turn_id === 1,
        `Run ${run} (case short): expected a resume for turn 1 that passes ResumeEventSchema, got ${JSON.stringify(resumeSent.raw)}`,
      );
      const resume = resumeParsed.data;
      pausedMs = resume.paused_ms;
      playbackDoneAfterResume = rawProbe.playbackDoneEvents.some(
        (e) =>
          e.turn_id === 1 &&
          e.sentAtPerfMs >= resumeSent.sentAtPerfMs &&
          e.played_ms > resume.played_ms,
      );
      assert(
        playbackDoneAfterResume,
        `Run ${run} (case short): expected playback_done for turn 1 after the resume with played_ms > ${resume.played_ms}, got ${JSON.stringify(rawProbe.playbackDoneEvents)}`,
      );
    } else {
      assert(
        rawProbe.interruptEvents.length === 1 &&
          rawProbe.interruptEvents[0]!.turn_id === 1,
        `Run ${run}: expected exactly 1 interrupt for turn 1 (a run with no barge-in fails), got ${JSON.stringify(rawProbe.interruptEvents)}`,
      );
      assert(
        rawProbe.playbackDoneEvents.every((e) => e.turn_id !== 1),
        `Run ${run}: Turn 1 sent playback_done despite barge-in`,
      );
    }
    if (trialCase === "long") {
      // Option on, case long: pause, then commit. No resume.
      assert(
        turn1PausePosts === 1,
        `Run ${run} (case long): expected exactly 1 worklet pause for turn 1, got ${turn1PausePosts}`,
      );
      assert(
        rawProbe.turn1InterruptPostsAtMs.length === 1,
        `Run ${run} (case long): expected exactly 1 worklet interrupt for turn 1, got ${rawProbe.turn1InterruptPostsAtMs.length}`,
      );
      assert(
        rawProbe.resumeEvents.length === 0,
        `Run ${run} (case long): expected 0 resume, got ${JSON.stringify(rawProbe.resumeEvents)}`,
      );
    }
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

    const onsetSample = alignment.lagSamples + refOnsetSample;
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
    const detectToStopMs =
      trialCase === "short"
        ? null
        : rawProbe.interruptEvents[0]!.detect_to_stop_ms;
    const firstInterruptPostAtMs = rawProbe.turn1InterruptPostsAtMs[0];
    const onsetToCommitMs =
      trialCase === "long" && firstInterruptPostAtMs !== undefined
        ? firstInterruptPostAtMs - tOnset
        : null;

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
    const agent1 = sessionJson.transcript.find(
      (item) => item.turn_id === 1 && item.role === "agent",
    );
    const turn1OutcomeOk =
      m1?.outcome === "ok" && agent1 !== undefined && !agent1.interrupted;
    const turn1OutcomeInterrupted = m1?.outcome === "interrupted";
    if (trialCase === "short") {
      assert(
        turn1OutcomeOk,
        `Run ${run} (case short): expected persisted Turn 1 ok metric and a Turn 1 agent item with interrupted false, got ${JSON.stringify(m1)} and ${JSON.stringify(agent1)}`,
      );
    } else {
      assert(
        m1?.outcome === "interrupted" && m1.detect_to_stop_ms !== null,
        `Run ${run}: expected persisted Turn 1 interrupted metric with detect_to_stop_ms, got ${JSON.stringify(m1)}`,
      );
      assert(
        m2?.outcome === "ok" && m2.detect_to_stop_ms === null,
        `Run ${run}: expected persisted Turn 2 ok metric with null detect_to_stop_ms, got ${JSON.stringify(m2)}`,
      );
    }

    return {
      run,
      trialCase,
      onsetToStopMs,
      detectToStopMs,
      audioCtxLatencyMs: rawProbe.audioCtxLatencyMs,
      onsetToStopAcousticMs: onsetToStopMs + rawProbe.audioCtxLatencyMs,
      afterTurn1StartMs,
      beforeTurn1EndMs,
      vadTriggersDuringPlayback,
      vadMisfiresDuringPlayback,
      alignmentPeakNcc: alignment.peakNcc,
      resumeSent: rawProbe.resumeEvents.length,
      turn1ResumeSent: rawProbe.resumeEvents.filter(
        (e) => (e.raw as { turn_id?: unknown } | null)?.turn_id === 1,
      ).length,
      turn1InterruptSent,
      turn1PausePosts,
      onsetToCommitMs,
      pausedMs,
      playbackDoneAfterResume,
      turn1OutcomeOk,
      turn1OutcomeInterrupted,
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
    const {
      fakeMicWavPath,
      turn2Ref16k,
      shortMicWavPath,
      shortRef16k,
      shortRefOnsetSample,
    } = await prepareBargeInFixtures(tempDir);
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
          // Option on: the e2e reads the false_interrupt log (level info) of the server.
          LOG_LEVEL: TWO_STAGE ? "info" : "warn",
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

    // Option on: count the server stdout lines with the false_interrupt log.
    let falseInterruptLogLines = 0;
    if (TWO_STAGE) {
      let partialLine = "";
      serverProc.stdout?.on("data", (chunk: Buffer) => {
        const lines = (partialLine + chunk.toString()).split("\n");
        partialLine = lines.pop() ?? "";
        for (const line of lines) {
          if (line.includes(FALSE_INTERRUPT_LOG_TEXT)) {
            falseInterruptLogLines += 1;
          }
        }
      });
    }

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

    const pageUrl = TWO_STAGE
      ? `${previewUrl}/?bargein=two-stage&bargein_commit_ms=${TWO_STAGE_E2E_COMMIT_MS}`
      : previewUrl;

    // Option off: RUNS trials as today. Option on: RUNS trials of case long (commit) with the
    // fake mic WAV of today, then TWO_STAGE_SHORT_RUNS trials of case short (continue).
    const results: RunMeasurement[] = [];
    let falseInterruptLogOk = 0;
    for (let run = 1; run <= RUNS; run += 1) {
      const measurement = await runSingleBargeInTrial({
        run,
        trialCase: TWO_STAGE ? "long" : "one-stage",
        serverUrl,
        pageUrl,
        fakeMicWavPath,
        turn2Ref16k,
        refOnsetSample: TURN2_REF_ONSET_SAMPLE,
      });
      results.push(measurement);
    }
    if (TWO_STAGE) {
      for (let i = 1; i <= TWO_STAGE_SHORT_RUNS; i += 1) {
        const run = RUNS + i;
        const logLinesBefore = falseInterruptLogLines;
        const measurement = await runSingleBargeInTrial({
          run,
          trialCase: "short",
          serverUrl,
          pageUrl,
          fakeMicWavPath: shortMicWavPath,
          turn2Ref16k: shortRef16k,
          refOnsetSample: shortRefOnsetSample,
        });
        const deadline = Date.now() + FALSE_INTERRUPT_LOG_WAIT_MS;
        while (
          falseInterruptLogLines < logLinesBefore + 1 &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert(
          falseInterruptLogLines === logLinesBefore + 1,
          `Run ${run} (case short): expected 1 more server log line with ${FALSE_INTERRUPT_LOG_TEXT}, got ${falseInterruptLogLines - logLinesBefore}`,
        );
        falseInterruptLogOk += 1;
        results.push(measurement);
      }
    }

    const longRuns = results.filter((r) => r.trialCase === "long");
    const shortRuns = results.filter((r) => r.trialCase === "short");
    const onsetValues = results.map((r) => r.onsetToStopMs);
    // detect_to_stop_ms comes from the interrupt event, so case short has no value.
    const detectValues = results
      .map((r) => r.detectToStopMs)
      .filter((v): v is number => v !== null);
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
    const resumeSentTotal = results.reduce((acc, r) => acc + r.resumeSent, 0);
    const formatStat = (values: readonly number[]): string =>
      `median=${median(values).toFixed(1)}, p90=${quantile(values, 0.9).toFixed(1)}, max=${maxVal(values).toFixed(1)}`;

    console.log("=== Chrome Barge-In E2E Report ===");
    console.log(
      `Flag: --use-file-for-fake-audio-capture=${fakeMicWavPath}%noloop`,
    );
    if (TWO_STAGE) {
      console.log(
        `Flag (case short): --use-file-for-fake-audio-capture=${shortMicWavPath}%noloop`,
      );
      console.log(
        `Mode: two-stage, bargein_commit_ms=${TWO_STAGE_E2E_COMMIT_MS}`,
      );
      console.log(
        `Option: bargein=two-stage, bargein_commit_ms=${TWO_STAGE_E2E_COMMIT_MS}, short_sound_ms=${SHORT_SOUND_MS}`,
      );
    } else {
      console.log(`Mode: one-stage, resume_sent=${resumeSentTotal}`);
    }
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
    if (TWO_STAGE) {
      // Option on: the stop of the playback is the pause, so onset_to_pause_ms uses the same
      // values as onset_to_stop_ms. detect_to_stop_ms is over the runs of case long only.
      const commitValues = longRuns
        .map((r) => r.onsetToCommitMs)
        .filter((v): v is number => v !== null);
      const pausedValues = shortRuns
        .map((r) => r.pausedMs)
        .filter((v): v is number => v !== null);
      const count = (
        runs: readonly RunMeasurement[],
        pred: (r: RunMeasurement) => boolean,
      ): number => runs.filter(pred).length;
      const shortPause = count(shortRuns, (r) => r.turn1PausePosts === 1);
      const shortResume = count(shortRuns, (r) => r.turn1ResumeSent === 1);
      const shortInterrupt = count(shortRuns, (r) => r.turn1InterruptSent > 0);
      const shortDone = count(shortRuns, (r) => r.playbackDoneAfterResume);
      const shortOk = count(shortRuns, (r) => r.turn1OutcomeOk);
      console.log(
        `onset_to_pause_ms (ms): ${formatStat(onsetValues)}, n=${onsetValues.length}`,
      );
      console.log(
        `onset_to_commit_ms (ms): ${formatStat(commitValues)}, n=${commitValues.length}`,
      );
      console.log(
        `detect_to_stop_ms runs (n): ${detectValues.length} (case long)`,
      );
      console.log(
        `case=short runs=${shortRuns.length} resume_sent=${shortResume} interrupt_sent=${shortInterrupt} playback_done_sent=${shortDone} turn1_outcome_ok=${shortOk}`,
      );
      console.log(
        `case=long runs=${longRuns.length} interrupt_sent=${count(longRuns, (r) => r.turn1InterruptSent === 1)} resume_sent=${count(longRuns, (r) => r.resumeSent > 0)} turn1_outcome_interrupted=${count(longRuns, (r) => r.turn1OutcomeInterrupted)}`,
      );
      console.log(`Case commit, runs (n): ${longRuns.length}`);
      console.log(`Case continue, runs (n): ${shortRuns.length}`);
      const n = shortRuns.length;
      console.log(
        `continue: pause=${shortPause}/${n}, resume=${shortResume}/${n}, interrupt=${shortInterrupt}/${n}, outcome_ok=${shortOk}/${n}, false_interrupt_log=${falseInterruptLogOk}/${n}`,
      );
      console.log(`paused_ms (ms): ${formatStat(pausedValues)}`);
    }
    for (const r of results) {
      const detectText =
        r.detectToStopMs === null ? "-" : r.detectToStopMs.toFixed(2);
      const twoStageText = TWO_STAGE
        ? ` case=${r.trialCase === "long" ? "long" : "short"} onset_to_commit_ms=${r.onsetToCommitMs === null ? "-" : r.onsetToCommitMs.toFixed(1)} paused_ms=${r.pausedMs === null ? "-" : r.pausedMs.toFixed(1)}`
        : "";
      console.log(
        `  run=${r.run} onset_to_stop_ms=${r.onsetToStopMs.toFixed(1)} detect_to_stop_ms=${detectText} audioCtxLatencyMs=${r.audioCtxLatencyMs.toFixed(1)} afterStartMs=${r.afterTurn1StartMs.toFixed(1)} beforeEndMs=${r.beforeTurn1EndMs.toFixed(1)} triggers=${r.vadTriggersDuringPlayback} misfires=${r.vadMisfiresDuringPlayback} ncc=${r.alignmentPeakNcc.toFixed(3)}${twoStageText}`,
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
