// Agent mode with only room noise at the mic. The noise goes through the
// Chromium audio processing of the call (echo cancellation, noise
// suppression, gain control) and the real Silero VAD on the server. The
// expected result is 0 turns. The fake STT gives a final text for each VAD
// segment, so one false segment makes one turn and fails the test.
//
// Two variants have the same checks:
// - With no flag, the noise is pieces of fixture clips that were recorded with
//   the Chromium processing on (?processing=on). Thus the noise goes through
//   the processing two times.
// - With --raw, the noise is the raw clip room-quiet-then-typing.wav, recorded
//   with ?processing=off. Thus the noise goes through the processing one time,
//   as from a real mic.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import type { Page } from "playwright";
import {
  assert,
  assertSessionReadyBefore,
  clickWhenEnabled,
  collectBrowserErrors,
  getFreePort,
  launchFakeMicBrowser,
  parseLabels,
  printFailureTimeline,
  printServiceFailures,
  PROBE_INIT_SCRIPT,
  readProbe,
  REPO_ROOT,
  startAgentServer,
  startPreview,
  stopProcess,
  writeFakeMicWav,
  type E2eProbe,
  type ServiceProcess,
  type UtteranceLabel,
} from "./agent-harness.js";

// With --raw, the fake mic plays the raw clip. With no flag, it plays the
// pieces of NOISE_SOURCES.
const RAW_MODE = process.argv.slice(2).includes("--raw");

// Recorded by Vipin on 2026-12-26 with spikes/browser-capture at
// ?processing=off: 38.12 s, a quiet room, then typing with the fan on. The
// labels file is empty on purpose: the clip has no speech.
const RAW_CLIP = {
  wav: "fixtures/audio/room-quiet-then-typing.wav",
  labels: "fixtures/audio/room-quiet-then-typing.labels.txt",
} as const;

// The length of one client audio frame. The frame seq 0 is the first frame
// after session_ready.
const FRAME_MS = 20;

interface NoiseSource {
  readonly wav: string;
  // The labels of the utterances in the file. The test leaves them out.
  readonly labels?: string;
  // Other sounds in the file that are not room noise. The test leaves them out.
  readonly otherSounds?: readonly UtteranceLabel[];
}

const NOISE_SOURCES: readonly NoiseSource[] = [
  {
    // About 19.6 s of room noise (typing and a fan). The labels file has no
    // labels, and its comment gives a throat clear at 6.59-7.01 s. Silero
    // detects the throat clear. It is not room noise.
    wav: "fixtures/audio/noise-only.wav",
    otherSounds: [{ startSec: 6.59, endSec: 7.01 }],
  },
  {
    // The room noise between the 4 utterances. agent.e2e.ts removes this
    // noise from its fake mic file.
    wav: "fixtures/audio/speech-normal.wav",
    labels: "fixtures/audio/speech-normal.labels.txt",
  },
];

// Each noise piece is at least this far from an excluded part, so a breath
// or a lip sound next to an utterance stays out.
const GUARD_MS = 300;
const MIN_PIECE_MS = 300;
// Linear fades between pieces and at the two ends of the noise, so that a
// join makes no click.
const FADE_MS = 50;
const LEADING_SILENCE_MS = 5000;
const TRAILING_SILENCE_MS = 3000;
// The wait after the end of the file. A VAD segment ends 576 ms after the
// sound, and the fake STT final follows it.
const SETTLE_MS = 2000;

interface NoiseInput {
  readonly wavPath: string;
  readonly fileDurationMs: number;
  readonly noiseWindowMs: readonly [number, number];
  // Start and end of each piece in the file, in ms.
  readonly pieceWindowsMs: ReadonlyArray<readonly [number, number]>;
  readonly pieceSources: readonly string[];
}

// The parts of [0, durationSec] that are GUARD_MS or more from each
// excluded part, and MIN_PIECE_MS or longer.
function noisePieces(
  durationSec: number,
  excluded: readonly UtteranceLabel[],
): UtteranceLabel[] {
  const guardSec = GUARD_MS / 1000;
  const blocked = [...excluded]
    .map((part) => ({
      startSec: Math.max(0, part.startSec - guardSec),
      endSec: Math.min(durationSec, part.endSec + guardSec),
    }))
    .sort((a, b) => a.startSec - b.startSec);
  const pieces: UtteranceLabel[] = [];
  let cursor = 0;
  for (const part of blocked) {
    if (part.startSec > cursor) {
      pieces.push({ startSec: cursor, endSec: part.startSec });
    }
    cursor = Math.max(cursor, part.endSec);
  }
  if (durationSec > cursor) {
    pieces.push({ startSec: cursor, endSec: durationSec });
  }
  return pieces.filter((p) => (p.endSec - p.startSec) * 1000 >= MIN_PIECE_MS);
}

async function prepareNoiseWav(tempDir: string): Promise<NoiseInput> {
  let rate: number | null = null;
  const pieces: Array<{ samples: Int16Array; source: string }> = [];
  for (const source of NOISE_SOURCES) {
    const wavPath = path.join(REPO_ROOT, source.wav);
    const parsed = parseWav(new Uint8Array(await readFile(wavPath)));
    assert(
      parsed.channels === 1 && parsed.samples instanceof Int16Array,
      `Expected mono PCM16 WAV in ${wavPath}`,
    );
    assert(
      rate === null || parsed.sampleRate === rate,
      `Expected one sample rate in all noise sources, got ${parsed.sampleRate} in ${wavPath}`,
    );
    rate = parsed.sampleRate;
    const labels =
      source.labels === undefined
        ? []
        : parseLabels(
            await readFile(path.join(REPO_ROOT, source.labels), "utf8"),
            source.labels,
          );
    const durationSec = parsed.samples.length / parsed.sampleRate;
    const excluded = [...labels, ...(source.otherSounds ?? [])];
    for (const piece of noisePieces(durationSec, excluded)) {
      const start = Math.round(piece.startSec * parsed.sampleRate);
      const end = Math.round(piece.endSec * parsed.sampleRate);
      pieces.push({
        samples: parsed.samples.subarray(start, end),
        source: `${path.basename(source.wav)} ${piece.startSec.toFixed(2)}-${piece.endSec.toFixed(2)} s`,
      });
    }
  }
  assert(rate !== null && pieces.length > 0, "Expected noise pieces");

  const msToSamples = (ms: number): number => Math.round((ms * rate) / 1000);
  const samplesToMs = (samples: number): number => Math.round((samples * 1000) / rate);
  const fade = msToSamples(FADE_MS);

  // Join the pieces. Each join overlaps two pieces by `fade` samples.
  const noiseLength =
    pieces.reduce((sum, piece) => sum + piece.samples.length, 0) -
    fade * (pieces.length - 1);
  const noise = new Float32Array(noiseLength);
  const pieceStarts: number[] = [];
  let offset = 0;
  for (const [index, piece] of pieces.entries()) {
    const start = index === 0 ? 0 : offset - fade;
    pieceStarts.push(start);
    const n = piece.samples.length;
    for (let i = 0; i < n; i += 1) {
      let gain = 1;
      if (i < fade) {
        gain = Math.min(gain, i / fade);
      }
      if (i >= n - fade) {
        gain = Math.min(gain, (n - 1 - i) / fade);
      }
      noise[start + i]! += piece.samples[i]! * gain;
    }
    offset = start + n;
  }

  const leading = msToSamples(LEADING_SILENCE_MS);
  const composite = new Int16Array(leading + noise.length + msToSamples(TRAILING_SILENCE_MS));
  for (let i = 0; i < noise.length; i += 1) {
    composite[leading + i] = Math.max(-32768, Math.min(32767, Math.round(noise[i]!)));
  }

  const outPath = path.join(tempDir, "room-noise-48k.wav");
  await writeFakeMicWav(composite, rate, outPath);
  return {
    wavPath: outPath,
    fileDurationMs: samplesToMs(composite.length),
    noiseWindowMs: [samplesToMs(leading), samplesToMs(leading + noise.length)],
    pieceWindowsMs: pieces.map((piece, index) => [
      samplesToMs(leading + pieceStarts[index]!),
      samplesToMs(leading + pieceStarts[index]! + piece.samples.length),
    ]),
    pieceSources: pieces.map((piece) => piece.source),
  };
}

// The fake mic file of the raw variant: LEADING_SILENCE_MS of digital silence,
// the raw clip with no gain change, then TRAILING_SILENCE_MS of digital
// silence. The joins need no fade: the clip starts with digital silence, and
// its last 50 ms have a peak of 24 (-63 dBFS).
async function prepareRawClipWav(tempDir: string): Promise<NoiseInput> {
  const wavPath = path.join(REPO_ROOT, RAW_CLIP.wav);
  const parsed = parseWav(new Uint8Array(await readFile(wavPath)));
  assert(
    parsed.channels === 1 && parsed.samples instanceof Int16Array,
    `Expected mono PCM16 WAV in ${wavPath}`,
  );
  const labels = parseLabels(
    await readFile(path.join(REPO_ROOT, RAW_CLIP.labels), "utf8"),
    RAW_CLIP.labels,
  );
  assert(
    labels.length === 0,
    `Expected 0 labels (no speech) in ${RAW_CLIP.labels}, got ${labels.length}`,
  );
  const rate = parsed.sampleRate;
  const msToSamples = (ms: number): number => Math.round((ms * rate) / 1000);
  const samplesToMs = (samples: number): number => Math.round((samples * 1000) / rate);

  const leading = msToSamples(LEADING_SILENCE_MS);
  const clip = parsed.samples;
  const composite = new Int16Array(leading + clip.length + msToSamples(TRAILING_SILENCE_MS));
  composite.set(clip, leading);

  const outPath = path.join(tempDir, "room-noise-raw-48k.wav");
  await writeFakeMicWav(composite, rate, outPath);
  const clipWindowMs = [samplesToMs(leading), samplesToMs(leading + clip.length)] as const;
  return {
    wavPath: outPath,
    fileDurationMs: samplesToMs(composite.length),
    noiseWindowMs: clipWindowMs,
    pieceWindowsMs: [clipWindowMs],
    pieceSources: [
      `${path.basename(RAW_CLIP.wav)} 0.00-${(clip.length / rate).toFixed(2)} s (raw, ?processing=off)`,
    ],
  };
}

// The server events that a VAD segment makes in agent mode.
const TURN_EVENT_TYPES = [
  "transcript_partial",
  "transcript_final",
  "agent_text",
  "tool_status",
  "audio_start",
  "turn_metrics",
] as const;

// Prints each server event of a turn and each state other than LISTENING,
// with its time in ms after the noise start (for --raw, the clip start). The
// time is the arrival time at the page. For turn_metrics, the line also gives
// the end time of the voiced segment (t0) from t0_seq: the frame of the last
// voiced Silero window (docs/DESIGN.md section 5.1). The mic open time is the
// start of the fake mic file. Gives the number of such events.
function printFalseEvents(probe: E2eProbe, noiseStartMs: number): number {
  const originMs = probe.micOpenedAtMs ?? probe.timeline[0]?.atMs ?? 0;
  const turnTypes: readonly string[] = TURN_EVENT_TYPES;
  const falseEvents = probe.timeline.filter((entry) => {
    const [direction, type, state] = entry.event.split(" ");
    if (direction !== "server>") {
      return false;
    }
    return (
      (type !== undefined && turnTypes.includes(type)) ||
      (type === "state" && state !== "LISTENING")
    );
  });
  const readyOffsetMs =
    probe.sessionReadyAtMs === null || probe.micOpenedAtMs === null
      ? null
      : probe.sessionReadyAtMs - probe.micOpenedAtMs;
  console.log(
    `False events:       ${falseEvents.length} (ms after the noise start)`,
  );
  for (const entry of falseEvents) {
    console.log(
      `  ${(entry.atMs - originMs - noiseStartMs).toFixed(0).padStart(7)}  ${entry.event}`,
    );
  }
  for (const metrics of probe.turnMetrics) {
    const speechEnd =
      metrics.t0_seq === null || readyOffsetMs === null
        ? "not known"
        : `${(readyOffsetMs + metrics.t0_seq * FRAME_MS - noiseStartMs).toFixed(0)} ms after the noise start`;
    console.log(
      `  turn ${metrics.turn_id}: end of the voiced segment (t0_seq=${String(metrics.t0_seq)}) at ${speechEnd}`,
    );
  }
  return falseEvents.length;
}

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-room-noise-e2e-"));
  const services: { server?: ServiceProcess; preview?: ServiceProcess } = {};

  try {
    const input = RAW_MODE
      ? await prepareRawClipWav(tempDir)
      : await prepareNoiseWav(tempDir);
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    await startAgentServer({
      port: serverPort,
      dbPath: path.join(tempDir, "room-noise-e2e.db"),
      startedAtMs,
      onStart: (service) => (services.server = service),
    });
    await startPreview({
      port: previewPort,
      serverUrl,
      startedAtMs,
      onStart: (service) => (services.preview = service),
    });

    const browser = await launchFakeMicBrowser(input.wavPath);
    let pageForDiagnostics: Page | null = null;
    try {
      const page = await (await browser.newContext()).newPage();
      pageForDiagnostics = page;
      const browserErrors = collectBrowserErrors(page);
      await page.addInitScript(PROBE_INIT_SCRIPT);
      await page.goto(previewUrl, { waitUntil: "networkidle" });

      await clickWhenEnabled(page, "start-call-btn");
      await page.waitForSelector(
        '[data-testid="server-state"][data-state="LISTENING"]',
        { timeout: 10000 },
      );
      const sessionReadyDelayMs = await assertSessionReadyBefore(
        page,
        input.noiseWindowMs[0],
      );

      // Wait until Chromium has played the full file, then SETTLE_MS more.
      const waitUntilMs = input.fileDurationMs + SETTLE_MS;
      await page.waitForFunction(
        (untilMs: number) => {
          const probe = (
            window as unknown as {
              __amadeusE2e?: { micOpenedAtMs: number | null };
            }
          ).__amadeusE2e;
          return (
            typeof probe?.micOpenedAtMs === "number" &&
            performance.now() - probe.micOpenedAtMs >= untilMs
          );
        },
        waitUntilMs,
        { timeout: waitUntilMs + 20000, polling: 250 },
      );

      const userFinals = await page.getByTestId("caption-user-final").count();
      const agentTexts = await page.getByTestId("caption-agent-text").count();
      const probe = await readProbe(page);
      const sessionId = (await page.getByTestId("session-id").textContent())?.trim();
      assert(Boolean(sessionId), "Expected non-empty sessionId");

      await clickWhenEnabled(page, "end-call-btn");
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="disconnected"]',
        { timeout: 10000 },
      );
      const endReason = (await page.getByTestId("end-reason").textContent())?.trim();

      const sessionRes = await fetch(
        `${serverUrl}/sessions/${encodeURIComponent(sessionId!)}`,
      );
      assert(
        sessionRes.status === 200,
        `Expected GET /sessions/${sessionId} 200, got ${sessionRes.status}`,
      );
      const session = GetSessionResponseSchema.parse(await sessionRes.json());

      // The variant and the false events, before the checks, so that the
      // output of a failed run also has them.
      console.log(
        `Variant:            ${RAW_MODE ? "raw clip (?processing=off), one processing pass" : "fixture pieces (?processing=on), two processing passes"}`,
      );
      printFalseEvents(probe, input.noiseWindowMs[0]);

      const turnEvents = TURN_EVENT_TYPES.map(
        (type) => [type, probe.serverEventCounts[type] ?? 0] as const,
      ).filter(([, count]) => count > 0);
      assert(
        browserErrors.length === 0,
        `Browser errors:\n${browserErrors.join("\n")}`,
      );
      assert(
        turnEvents.length === 0,
        `Expected no turn events from room noise, got ${JSON.stringify(Object.fromEntries(turnEvents))}`,
      );
      assert(userFinals === 0, `Expected 0 user finals, got ${userFinals}`);
      assert(agentTexts === 0, `Expected 0 agent texts, got ${agentTexts}`);
      assert(
        probe.playbackDoneEvents.length === 0,
        `Expected 0 playback_done events, got ${JSON.stringify(probe.playbackDoneEvents)}`,
      );
      assert(
        probe.visitedStates.length > 0 &&
          probe.visitedStates.every((state) => state === "LISTENING"),
        `Expected only the LISTENING state; visited=[${probe.visitedStates.join(", ")}]`,
      );
      assert(
        session.transcript.length === 0 && session.metrics.length === 0,
        `Expected GET /sessions/:id to return 0 turns and 0 metrics rows, got ${session.transcript.length} and ${session.metrics.length}`,
      );
      assert(
        endReason === "user_end_call",
        `Expected endReason user_end_call, got "${endReason}"`,
      );

      const [noiseStartMs, noiseEndMs] = input.noiseWindowMs;
      console.log("=== Web Client Agent Room Noise E2E Report ===");
      console.log("Status:             PASS");
      console.log(`Session ID:         ${sessionId}`);
      console.log(
        `Room noise:         ${noiseEndMs - noiseStartMs} ms in ${input.pieceSources.length} pieces (${noiseStartMs}-${noiseEndMs} ms after the mic opened)`,
      );
      for (const source of input.pieceSources) {
        console.log(`  piece:            ${source}`);
      }
      console.log(`User finals:        ${userFinals}`);
      console.log(`Agent texts:        ${agentTexts}`);
      console.log(`Visited states:     ${Array.from(new Set(probe.visitedStates)).join(" -> ")}`);
      console.log(`GET /sessions/:id:  ${session.transcript.length} turns`);
      console.log(`End reason:         ${endReason}`);
      console.log(
        `session_ready:      ${sessionReadyDelayMs.toFixed(0)} ms after the mic opened (noise at ${noiseStartMs} ms)`,
      );
    } catch (err) {
      if (pageForDiagnostics) {
        await printFailureTimeline(pageForDiagnostics, input.pieceWindowsMs);
      }
      throw err;
    } finally {
      await browser.close();
    }
  } catch (err) {
    printServiceFailures(services);
    throw err;
  } finally {
    await Promise.all([
      stopProcess(services.preview?.proc ?? null),
      stopProcess(services.server?.proc ?? null),
    ]);
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((err: unknown) => {
  console.error("=== Web Client Agent Room Noise E2E Report ===");
  console.error("Status: FAIL");
  console.error(err);
  process.exit(1);
});
