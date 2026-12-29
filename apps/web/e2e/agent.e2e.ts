import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createResampler,
  encodePcm16Wav,
  encodePcm16WavHeader,
  float32ToInt16,
  int16ToFloat32,
  parseWav,
} from "@amadeus/audio";
import { GetSessionResponseSchema, type GetSessionResponse } from "@amadeus/protocol";
import {
  chromium,
  type BrowserContext,
  type Page,
  type Response,
  type Route,
} from "playwright";
import { endCallSafely } from "./call-end.js";
import {
  FAILED_SUMMARY,
  OK_SUMMARY,
} from "../src/components/CallSummary.fixtures.js";
import { COST_KNOWN } from "../src/components/CallCost.fixtures.js";
import {
  parseCallRecordManifest,
  type CallRecordManifest,
} from "../src/inspector/call-record.js";
import {
  INSPECTOR_RECORD,
  INSPECTOR_SESSION,
  INSPECTOR_SESSION_ID,
} from "../src/inspector/fixtures.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");
const FIXTURE_LABELS = path.join(
  REPO_ROOT,
  "fixtures/audio/speech-normal.labels.txt",
);

const FAKE_MIC_TARGET_RATE = 48000;
const EXPECTED_TURNS = 4;

// The fake mic file holds each labeled utterance one time, with digital
// silence around it. The silence before the first utterance lets
// session_ready arrive before any speech. The gaps let each reply finish
// long before the next utterance, so the client VAD never barges in. The
// recording's room noise between utterances is not in the file, so it
// cannot open an extra VAD segment. Chromium plays the file one time
// (%noloop), so no turn can start after the last utterance.
const CLIP_PAD_MS = 100;
const LEADING_SILENCE_MS = 5000;
const GAP_SILENCE_MS = 3000;
const TRAILING_SILENCE_MS = 3000;
const TURNS_TIMEOUT_MS = 45000;
// session_ready must arrive at least this long before the first clip starts.
const SESSION_READY_MARGIN_MS = 200;
// page.evaluate has no time limit. A page whose main thread hangs never
// answers, so the reads in the failure paths get this limit.
const PAGE_READ_TIMEOUT_MS = 5000;
// The same limit as the default timeout of locator.click.
const CLICK_TIMEOUT_MS = 30000;
// With --token, the server signs a session token with E2E_TOKEN_SECRET, and
// the run checks that the client sends it. With no flag, the token is off,
// and the run checks that no URL has a token.
const TOKEN_MODE = process.argv.slice(2).includes("--token");
// With --waterfall-shot=<file>, the run saves a screenshot of the latency
// waterfall to that file. With no option, the value is null, and the run
// saves no screenshot.
const WATERFALL_SHOT_FLAG = "--waterfall-shot=";
const WATERFALL_SHOT: string | null =
  process.argv
    .slice(2)
    .find((arg) => arg.startsWith(WATERFALL_SHOT_FLAG))
    ?.slice(WATERFALL_SHOT_FLAG.length) || null;
// The waterfall shows each turn when its turn_metrics event arrives.
const WATERFALL_TIMEOUT_MS = 10000;
// With --inspector-shot=<file>, the run saves a full-page image of the call
// inspector of this call to <file>, and an image of the inspector with the
// fixed data of src/inspector/fixtures.ts to the fixture file (see
// inspectorFixtureShotPath). With no option, the run saves no image.
const INSPECTOR_SHOT_FLAG = "--inspector-shot=";
const INSPECTOR_SHOT: string | null =
  process.argv
    .slice(2)
    .find((arg) => arg.startsWith(INSPECTOR_SHOT_FLAG))
    ?.slice(INSPECTOR_SHOT_FLAG.length) || null;
// The server writes the JSON file of the audio record after the call ended.
const RECORD_POLL_TIMEOUT_MS = 10000;
// The limits of the inspector waits in the page.
const INSPECTOR_TIMEOUT_MS = 10000;
// The duration of an audio element and duration_ms of the JSON file can
// differ by this value (ms).
const RECORD_DURATION_TOLERANCE_MS = 50;
// A seek sets currentTime to start_ms / 1000; this is the margin (s).
const SEEK_TOLERANCE_S = 0.05;
// The silent WAV files of the fixture image: the data byte counts of
// INSPECTOR_RECORD (65 s of 16 kHz caller audio, 15.4 s of 24 kHz agent audio).
const FIXTURE_MIC_WAV = { sampleRate: 16000, dataBytes: 2080000 } as const;
const FIXTURE_AGENT_WAV = { sampleRate: 24000, dataBytes: 739200 } as const;
const FIXTURE_TURNS = 6;
// With --summary, the server writes a call summary after the call
// (CALL_SUMMARY=on with the fake adapters), and the run checks that the saved
// transcript view shows the fake summary. With no flag, CALL_SUMMARY is off,
// and the run checks that the summary is null and that the view has none.
const SUMMARY_MODE = process.argv.slice(2).includes("--summary");
// With --summary-shot=<file>.png (only with --summary), the run saves 3
// images of the transcript view: <file>.png with the fake summary,
// <file>-orders.png with OK_SUMMARY and <file>-failed.png with FAILED_SUMMARY.
// With no option, the value is null, and the run saves no image.
const SUMMARY_SHOT_FLAG = "--summary-shot=";
const SUMMARY_SHOT: string | null =
  process.argv
    .slice(2)
    .find((arg) => arg.startsWith(SUMMARY_SHOT_FLAG))
    ?.slice(SUMMARY_SHOT_FLAG.length) ?? null;
// The server stores the summary after the call. The view shows it in the
// first GET of the page, or in the automatic second GET 3000 ms later.
const SUMMARY_VIEW_TIMEOUT_MS = 15000;
// The intent and the result of FAKE_SUMMARY_REPLY, the reply of the fake
// summary provider in the adapter factory of the server (adapters/factory.ts).
// The script does not import a server file, so these copies must agree.
const FAKE_SUMMARY_INTENT = "Fake summary: the caller spoke with the agent.";
const FAKE_SUMMARY_RESULT = "Fake summary: no real model wrote this text.";
// With --refusal, the server permits 1 call in a UTC day (DAILY_CALL_LIMIT=1).
// After the checks of the call, the run starts a second call on the same page
// and checks the fallback view of the refused call. With no flag, the limit is off.
const REFUSAL_MODE = process.argv.slice(2).includes("--refusal");
// The page must send no request by itself in this time after the refusal.
const REFUSAL_QUIET_MS = 2500;
// The daily count starts again at 00:00 UTC. The 2 starts of a --refusal run must be in one UTC
// day, so a run that starts in the last minutes of the day waits for the next day.
const REFUSAL_RUN_MAX_MS = 180_000;
const DAY_MS = 86_400_000;
// The screenshot options of the waterfall image: the fixed page header is
// hidden, and each animation shows its final state.
const SHOT_OPTIONS = {
  animations: "disabled",
  style: "#root > div > header { visibility: hidden; }",
} as const;
// A secret of this test only (32 characters or more). Not for a deployment.
const E2E_TOKEN_SECRET = "agent-e2e-session-token-secret-of-the-test";

interface E2eProbe {
  wsUrls: string[];
  visitedStates: string[];
  playbackDoneEvents: Array<{ turn_id: number; played_ms: number }>;
  micOpenedAtMs: number | null;
  sessionReadyAtMs: number | null;
  timeline: Array<{ atMs: number; event: string }>;
}

interface FakeMicInput {
  readonly wavPath: string;
  // Start and end of each clip, in ms from the start of the file.
  readonly clipWindowsMs: ReadonlyArray<readonly [number, number]>;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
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

async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    timer.unref();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

// The exit of a child process, recorded when it happens. A crash of the
// server or the preview otherwise shows only as a timeout.
interface ChildStatus {
  readonly name: string;
  exit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly afterMs: number;
  } | null;
}

function watchChild(
  name: string,
  proc: ChildProcess,
  startedAtMs: number,
): ChildStatus {
  const status: ChildStatus = { name, exit: null };
  proc.once("exit", (code, signal) => {
    status.exit = { code, signal, afterMs: Date.now() - startedAtMs };
  });
  return status;
}

function describeChild(status: ChildStatus): string {
  if (!status.exit) {
    return `${status.name} process: running`;
  }
  const { code, signal, afterMs } = status.exit;
  return `${status.name} process: exited with code ${String(code)} and signal ${String(signal)}, ${afterMs} ms after the test started`;
}

// locator.click waits until the button is "stable", and Playwright checks
// that with two animation frames. A busy renderer can draw no frame for more
// than 30 s while its JS still runs. The selector wait below does not need a
// frame, and the dispatched click is the same DOM event that React handles.
async function clickWhenEnabled(page: Page, testId: string): Promise<void> {
  await page.waitForSelector(`[data-testid="${testId}"]:not([disabled])`, {
    state: "visible",
    timeout: CLICK_TIMEOUT_MS,
  });
  await page.getByTestId(testId).dispatchEvent("click");
}

// The fixture file name: <file> with the end ".png" changed to
// ".fixture.png". If <file> does not end with ".png", ".fixture.png" is added.
function inspectorFixtureShotPath(file: string): string {
  const resolved = path.resolve(file);
  return resolved.toLowerCase().endsWith(".png")
    ? `${resolved.slice(0, -".png".length)}.fixture.png`
    : `${resolved}.fixture.png`;
}

// A silent PCM16 mono WAV file with a 44-byte header.
function silentWav(sampleRate: number, dataBytes: number): Buffer {
  const header = encodePcm16WavHeader(dataBytes, sampleRate, 1);
  assert(header.length === 44, `Expected a 44-byte WAV header, got ${header.length}`);
  return Buffer.concat([Buffer.from(header), Buffer.alloc(dataBytes)]);
}

// The turn IDs of a saved session, as the inspector page groups them: the
// turn IDs of the transcript, the metrics and the errors.
function sessionTurnIds(session: GetSessionResponse): number[] {
  const ids = new Set<number>();
  for (const item of session.transcript) {
    ids.add(item.turn_id);
  }
  for (const row of session.metrics) {
    ids.add(row.turn_id);
  }
  for (const error of session.errors) {
    if (error.turn_id !== null) {
      ids.add(error.turn_id);
    }
  }
  return [...ids].sort((a, b) => a - b);
}

// Polls the JSON file of the audio record from Node until the server gives 200.
async function pollCallRecord(url: string): Promise<CallRecordManifest> {
  const deadline = Date.now() + RECORD_POLL_TIMEOUT_MS;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status === 200) {
        const manifest = parseCallRecordManifest(await res.json());
        assert(manifest !== null, `Expected a valid JSON file of the audio record from ${url}`);
        return manifest;
      }
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Expected 200 for the JSON file of the audio record within ${RECORD_POLL_TIMEOUT_MS} ms (${url}), last: ${last}`,
  );
}

// Opens a new page of the context with its own list of browser errors.
async function newPageWithErrors(
  context: BrowserContext,
): Promise<{ page: Page; errors: string[] }> {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  return { page, errors };
}

async function waitForInspectorState(page: Page, state: string): Promise<void> {
  await page.waitForSelector(
    `[data-testid="inspector-page"][data-state="${state}"]`,
    { state: "attached", timeout: INSPECTOR_TIMEOUT_MS },
  );
}

async function waitForHttpOk(
  url: string,
  timeoutMs: number,
  child: ChildStatus,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (child.exit) {
      throw new Error(`${describeChild(child)}, before ${url} answered`);
    }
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

interface UtteranceLabel {
  readonly startSec: number;
  readonly endSec: number;
}

function parseLabels(text: string): UtteranceLabel[] {
  const labels: UtteranceLabel[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const [start, end] = line.split("\t");
    const startSec = Number(start);
    const endSec = Number(end);
    assert(
      Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec,
      `Bad label line in ${FIXTURE_LABELS}: "${line}"`,
    );
    labels.push({ startSec, endSec });
  }
  return labels;
}

async function prepareFakeMicWav(tempDir: string): Promise<FakeMicInput> {
  const raw = new Uint8Array(await readFile(FIXTURE_WAV));
  const parsed = parseWav(raw);
  const source = parsed.samples;
  assert(
    parsed.channels === 1 && source instanceof Int16Array,
    `Expected mono PCM16 WAV in ${FIXTURE_WAV}`,
  );
  const labels = parseLabels(await readFile(FIXTURE_LABELS, "utf8"));
  assert(
    labels.length === EXPECTED_TURNS,
    `Expected ${EXPECTED_TURNS} labels in ${FIXTURE_LABELS}, got ${labels.length}`,
  );

  const rate = parsed.sampleRate;
  const msToSamples = (ms: number): number => Math.round((ms * rate) / 1000);
  const padSamples = msToSamples(CLIP_PAD_MS);
  const clips: Int16Array[] = [];
  for (const label of labels) {
    const start = Math.max(0, Math.round(label.startSec * rate) - padSamples);
    const end = Math.min(
      source.length,
      Math.round(label.endSec * rate) + padSamples,
    );
    clips.push(source.subarray(start, end));
  }

  const gapSamples = msToSamples(GAP_SILENCE_MS);
  let totalSamples =
    msToSamples(LEADING_SILENCE_MS) +
    gapSamples * (clips.length - 1) +
    msToSamples(TRAILING_SILENCE_MS);
  for (const clip of clips) {
    totalSamples += clip.length;
  }
  const composite = new Int16Array(totalSamples);
  const clipWindowsMs: Array<readonly [number, number]> = [];
  const samplesToMs = (samples: number): number =>
    Math.round((samples * 1000) / rate);
  let offset = msToSamples(LEADING_SILENCE_MS);
  for (const [index, clip] of clips.entries()) {
    if (index > 0) {
      offset += gapSamples;
    }
    composite.set(clip, offset);
    clipWindowsMs.push([
      samplesToMs(offset),
      samplesToMs(offset + clip.length),
    ]);
    offset += clip.length;
  }

  let outSamples: Int16Array;
  if (rate === FAKE_MIC_TARGET_RATE) {
    outSamples = composite;
  } else {
    const floatIn = int16ToFloat32(composite);
    const resampler = createResampler({
      inputRate: parsed.sampleRate,
      outputRate: FAKE_MIC_TARGET_RATE,
    });
    const floatOut = resampler.process(floatIn);
    outSamples = float32ToInt16(floatOut);
  }

  const outWav = encodePcm16Wav(outSamples, FAKE_MIC_TARGET_RATE, 1);
  const outPath = path.join(tempDir, "speech-normal-utterances-48k.wav");
  await writeFile(outPath, outWav);
  return { wavPath: outPath, clipWindowsMs };
}

async function printFailureTimeline(
  page: Page,
  clipWindowsMs: FakeMicInput["clipWindowsMs"],
): Promise<void> {
  console.error(
    `Fake mic clips (ms after the mic opened): ${clipWindowsMs.map(([start, end]) => `${start}-${end}`).join(", ")}`,
  );
  try {
    const probe = await withTimeout(
      page.evaluate(
        () => (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e,
      ),
      PAGE_READ_TIMEOUT_MS,
      "Timeline read",
    );
    if (!probe) {
      console.error("Turn timeline: the page has no probe data");
      return;
    }
    const originMs = probe.micOpenedAtMs ?? probe.timeline[0]?.atMs ?? 0;
    console.error("Turn timeline (ms after the mic opened):");
    for (const entry of probe.timeline) {
      console.error(
        `  ${(entry.atMs - originMs).toFixed(0).padStart(7)}  ${entry.event}`,
      );
    }
  } catch (err) {
    console.error("Turn timeline: not available:", err);
  }
}

// Saves the 3 images of the call summary in the transcript view. The first
// image shows the real fake summary of the call. For the other 2 images, a
// route gives the GET /sessions/:id of the page the body of the script's own
// GET with a fixed summary, and the script loads the transcript again.
async function saveSummaryShots(
  page: Page,
  shotFile: string,
  sessionPath: string,
  sessionJson: GetSessionResponse,
): Promise<void> {
  const shotPath = path.resolve(shotFile);
  const stem = shotPath.slice(0, -".png".length);
  await page
    .getByTestId("transcript-section")
    .screenshot({ path: shotPath, ...SHOT_OPTIONS });

  const variants = [
    {
      file: `${stem}-orders.png`,
      summary: OK_SUMMARY,
      waitForView: () =>
        page.waitForFunction(
          (expected: number) =>
            document.querySelectorAll('[data-testid="call-summary-order"]')
              .length === expected,
          OK_SUMMARY.orders?.length ?? 0,
          { timeout: 10000, polling: 100 },
        ),
    },
    {
      file: `${stem}-failed.png`,
      summary: FAILED_SUMMARY,
      waitForView: () =>
        page.waitForSelector('[data-testid="call-summary-status-line"]', {
          timeout: 10000,
        }),
    },
  ];
  const isSessionGet = (url: URL): boolean => url.pathname === sessionPath;
  for (const variant of variants) {
    const body = JSON.stringify({ ...sessionJson, summary: variant.summary });
    const handler = async (route: Route): Promise<void> => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body,
      });
    };
    await page.route(isSessionGet, handler);
    try {
      await clickWhenEnabled(page, "view-transcript-btn");
      await variant.waitForView();
      await page
        .getByTestId("transcript-section")
        .screenshot({ path: variant.file, ...SHOT_OPTIONS });
    } finally {
      await page.unroute(isSessionGet, handler);
    }
  }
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

async function main(): Promise<void> {
  // Start checks: a wrong flag stops the run before it makes a temp folder or
  // starts a process.
  if (SUMMARY_SHOT !== null && !SUMMARY_MODE) {
    throw new Error("--summary-shot needs --summary");
  }
  if (SUMMARY_SHOT !== null && !SUMMARY_SHOT.endsWith(".png")) {
    throw new Error(
      `--summary-shot needs a .png file name, got "${SUMMARY_SHOT}"`,
    );
  }
  const msToNextUtcDay = DAY_MS - (Date.now() % DAY_MS);
  if (REFUSAL_MODE && msToNextUtcDay < REFUSAL_RUN_MAX_MS) {
    console.log(`Waiting ${msToNextUtcDay} ms for 00:00 UTC`);
    await new Promise((r) => setTimeout(r, msToNextUtcDay + 1000));
  }
  const startedAtMs = Date.now();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-agent-e2e-"));
  let serverProc: ChildProcess | null = null;
  let previewProc: ChildProcess | null = null;
  let serverStatus: ChildStatus | null = null;
  let previewStatus: ChildStatus | null = null;
  let serverStderr = "";
  let previewStderr = "";

  try {
    const fakeMic = await prepareFakeMicWav(tempDir);
    const dbPath = path.join(tempDir, "agent-e2e.db");
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    // The local audio record of the call, for the replay of the inspector.
    const callRecordDir = path.join(tempDir, "call-records");
    await mkdir(callRecordDir, { recursive: true });

    const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
    serverProc = spawn(process.execPath, [tsxCli, "src/main.ts"], {
      cwd: SERVER_ROOT,
      env: {
        ...process.env,
        PORT: String(serverPort),
        HOST: "127.0.0.1",
        LOG_LEVEL: "warn",
        VOICE_MODE: "agent",
        VOICE_ADAPTERS: "fake",
        VAD_PROVIDER: "silero",
        DATABASE_PATH: dbPath,
        // An empty value turns the token off, also when the shell has a value.
        SESSION_TOKEN_SECRET: TOKEN_MODE ? E2E_TOKEN_SECRET : "",
        CALL_RECORD: "on",
        CALL_RECORD_DIR: callRecordDir,
        // An empty value gives the default (off), also when the shell has a value.
        CALL_SUMMARY: SUMMARY_MODE ? "on" : "",
        DAILY_CALL_LIMIT: REFUSAL_MODE ? "1" : "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    serverStatus = watchChild("server", serverProc, startedAtMs);
    serverProc.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString();
    });

    await waitForHttpOk(`${serverUrl}/healthz`, 15000, serverStatus);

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

    previewStatus = watchChild("preview", previewProc, startedAtMs);
    previewProc.stderr?.on("data", (chunk: Buffer) => {
      previewStderr += chunk.toString();
    });

    await waitForHttpOk(`${previewUrl}/`, 15000, previewStatus);

    const browser = await chromium.launch({
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${fakeMic.wavPath}%noloop`,
      ],
    });

    let pageForDiagnostics: Page | null = null;
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      pageForDiagnostics = page;
      const browserErrors: string[] = [];
      const consoleTexts: string[] = [];
      // Each request of the page, from before page.goto.
      const pageRequests: Array<{ method: string; url: string }> = [];
      page.on("request", (req) => {
        pageRequests.push({ method: req.method(), url: req.url() });
      });

      page.on("pageerror", (err) => {
        browserErrors.push(`pageerror: ${err.message}`);
      });
      page.on("console", (msg) => {
        consoleTexts.push(msg.text());
        if (msg.type() === "error") {
          browserErrors.push(`console.error: ${msg.text()}`);
        }
      });

      await page.addInitScript(`(() => {
        const probe = {
          wsUrls: [],
          visitedStates: [],
          playbackDoneEvents: [],
          micOpenedAtMs: null,
          sessionReadyAtMs: null,
          timeline: [],
        };
        window.__amadeusE2e = probe;

        const note = (event) => {
          if (probe.timeline.length < 500) {
            probe.timeline.push({ atMs: performance.now(), event });
          }
        };
        const describe = (direction, msg) => {
          let text = direction + " " + msg.type;
          if (typeof msg.state === "string") text += " " + msg.state;
          if (typeof msg.turn_id === "number") text += " turn=" + msg.turn_id;
          if (typeof msg.played_ms === "number") text += " played_ms=" + Math.round(msg.played_ms);
          return text;
        };

        const mediaDevices = navigator.mediaDevices;
        if (mediaDevices && typeof mediaDevices.getUserMedia === "function") {
          const originalGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
          mediaDevices.getUserMedia = async (constraints) => {
            const stream = await originalGetUserMedia(constraints);
            probe.micOpenedAtMs = performance.now();
            note("mic opened");
            return stream;
          };
        }

        const OriginalWebSocket = window.WebSocket;
        class WrappedWebSocket extends OriginalWebSocket {
          constructor(url, protocols) {
            if (protocols !== undefined) {
              super(url, protocols);
            } else {
              super(url);
            }
            probe.wsUrls.push(String(url));
            this.addEventListener("message", (event) => {
              if (typeof event.data === "string") {
                try {
                  const parsed = JSON.parse(event.data);
                  if (parsed && typeof parsed.type === "string") {
                    note(describe("server>", parsed));
                    if (parsed.type === "session_ready" && probe.sessionReadyAtMs === null) {
                      probe.sessionReadyAtMs = performance.now();
                    }
                  }
                  if (parsed && parsed.type === "state" && typeof parsed.state === "string") {
                    probe.visitedStates.push(parsed.state);
                  }
                } catch {}
              }
            });
          }

          send(data) {
            if (typeof data === "string") {
              try {
                const parsed = JSON.parse(data);
                if (parsed && typeof parsed.type === "string") {
                  note(describe("client>", parsed));
                }
                if (
                  parsed &&
                  parsed.type === "playback_done" &&
                  typeof parsed.turn_id === "number" &&
                  typeof parsed.played_ms === "number"
                ) {
                  probe.playbackDoneEvents.push({
                    turn_id: parsed.turn_id,
                    played_ms: parsed.played_ms,
                  });
                }
              } catch {}
            }
            return super.send(data);
          }
        }
        window.WebSocket = WrappedWebSocket;
      })();`);

      await page.goto(previewUrl, { waitUntil: "networkidle" });

      const initialMuteText = (
        await page.getByTestId("mute-toggle-btn").textContent()
      )?.trim();
      assert(
        initialMuteText === "Mute Output",
        `Expected agent mode to start unmuted ("Mute Output"), got "${initialMuteText}"`,
      );

      await clickWhenEnabled(page, "start-call-btn");
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="connected"]',
        { timeout: 10000 },
      );
      await page.waitForSelector(
        '[data-testid="server-state"][data-state="LISTENING"]',
        { timeout: 10000 },
      );

      // Frames before session_ready are dropped. If session_ready is late,
      // the server does not hear all of the first utterance, and the turn
      // counts below do not test what they claim.
      const readyTiming = await page.evaluate(() => {
        const probe = (window as unknown as { __amadeusE2e?: E2eProbe })
          .__amadeusE2e;
        return {
          micOpenedAtMs: probe?.micOpenedAtMs ?? null,
          sessionReadyAtMs: probe?.sessionReadyAtMs ?? null,
        };
      });
      assert(
        readyTiming.micOpenedAtMs !== null &&
          readyTiming.sessionReadyAtMs !== null,
        `Expected the probe to record the mic open time and session_ready, got ${JSON.stringify(readyTiming)}`,
      );
      const firstClipStartMs = fakeMic.clipWindowsMs[0]![0];
      const sessionReadyDelayMs =
        readyTiming.sessionReadyAtMs - readyTiming.micOpenedAtMs;
      assert(
        sessionReadyDelayMs <= firstClipStartMs - SESSION_READY_MARGIN_MS,
        `Expected session_ready at least ${SESSION_READY_MARGIN_MS} ms before the first clip (${firstClipStartMs} ms after the mic opened), got ${sessionReadyDelayMs.toFixed(0)} ms`,
      );

      try {
        await page.waitForFunction(
          (expected: number) => {
            const userFinals = document.querySelectorAll(
              '[data-testid="caption-user-final"]',
            ).length;
            const agentTexts = document.querySelectorAll(
              '[data-testid="caption-agent-text"]',
            ).length;
            const probe = (
              window as unknown as { __amadeusE2e?: E2eProbe }
            ).__amadeusE2e;
            const playbackDones = probe?.playbackDoneEvents.length ?? 0;
            const serverState = document
              .querySelector('[data-testid="server-state"]')
              ?.getAttribute("data-state");
            // Turn 4 of the clip is a goodbye. If the STT gives that text
            // (rule G32), the server ends the call 1.5 s after the reply, so
            // ENDED also counts.
            return (
              userFinals >= expected &&
              agentTexts >= expected &&
              playbackDones >= expected &&
              (serverState === "LISTENING" || serverState === "ENDED")
            );
          },
          EXPECTED_TURNS,
          { timeout: TURNS_TIMEOUT_MS, polling: 100 },
        );
      } catch (err) {
        try {
          const diag = await withTimeout(
            page.evaluate(() => ({
              userFinals: document.querySelectorAll(
                '[data-testid="caption-user-final"]',
              ).length,
              agentTexts: document.querySelectorAll(
                '[data-testid="caption-agent-text"]',
              ).length,
              serverState: document
                .querySelector('[data-testid="server-state"]')
                ?.getAttribute("data-state"),
              connectionStatus: document
                .querySelector('[data-testid="connection-status"]')
                ?.getAttribute("data-status"),
              errorBanner:
                document.querySelector('[data-testid="error-banner"]')
                  ?.textContent ?? null,
              visitedStates:
                (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e
                  ?.visitedStates ?? [],
            })),
            PAGE_READ_TIMEOUT_MS,
            "Diagnostics read",
          );
          console.error(
            "E2E timeout diagnostics:",
            JSON.stringify(diag, null, 2),
          );
        } catch (diagErr) {
          console.error("E2E timeout diagnostics: not available:", diagErr);
        }
        if (browserErrors.length > 0) {
          console.error("Browser errors:", browserErrors);
        }
        throw err;
      }

      const sessionId = (
        await page.getByTestId("session-id").textContent()
      )?.trim();
      assert(Boolean(sessionId), "Expected non-empty sessionId");

      const userFinalsCount = await page
        .getByTestId("caption-user-final")
        .count();
      const agentTextsCount = await page
        .getByTestId("caption-agent-text")
        .count();

      const probe = await page.evaluate(
        (): E2eProbe =>
          (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e ?? {
            wsUrls: [],
            visitedStates: [],
            playbackDoneEvents: [],
            micOpenedAtMs: null,
            sessionReadyAtMs: null,
            timeline: [],
          },
      );

      // The latency waterfall: one waterfall-turn element for each
      // turn_metrics event of the call, with the total_ms text of the turn.
      await page.waitForFunction(
        (expected: number) =>
          document.querySelectorAll('[data-testid="waterfall-turn"]').length ===
          expected,
        EXPECTED_TURNS,
        { timeout: WATERFALL_TIMEOUT_MS, polling: 100 },
      );
      const waterfallTurns = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll('[data-testid="waterfall-turn"]'),
          (el) => {
            const totalRow = el.querySelector('[data-stage="total"]');
            return {
              turnId: el.getAttribute("data-turn-id"),
              totalText:
                totalRow === null
                  ? null
                  : (totalRow
                      .querySelector('[data-testid="waterfall-value"]')
                      ?.textContent?.trim() ?? ""),
            };
          },
        ),
      );
      if (WATERFALL_SHOT !== null) {
        await page.evaluate(() => {
          document
            .querySelectorAll('[data-testid="latency-waterfall"] details')
            .forEach((el) => {
              (el as HTMLDetailsElement).open = true;
            });
        });
        // The page header is fixed. On a waterfall taller than the viewport,
        // it covers a part of the image, so the screenshot hides it. The open
        // details elements start the bar animation again, so the screenshot
        // ends each animation first and shows the final bar lengths.
        await page.getByTestId("latency-waterfall").screenshot({
          path: path.resolve(WATERFALL_SHOT),
          animations: "disabled",
          style: "#root > div > header { visibility: hidden; }",
        });
      }

      // The server can end the call first (rule G32). The end reason is
      // user_end_call in both cases, so the assertion below stays exact.
      await endCallSafely(page, 10000);
      await page.waitForSelector('[data-testid="view-transcript-btn"]', {
        timeout: 10000,
      });

      const endReasonText = (
        await page.getByTestId("end-reason").textContent()
      )?.trim();

      const sessionPath = `/sessions/${encodeURIComponent(sessionId!)}`;
      const transcriptResponsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === "GET" &&
          new URL(res.url()).pathname === sessionPath,
        { timeout: 10000 },
      );
      await clickWhenEnabled(page, "view-transcript-btn");
      const transcriptResponse = await transcriptResponsePromise;
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="session-transcript-item"]')
            .length >= 8,
        undefined,
        { timeout: 10000, polling: 100 },
      );

      // The cost of the saved call, below the transcript view. The page loads
      // it after the saved session, in both modes.
      await page.waitForSelector(
        '[data-testid="saved-call-cost"][data-cost-state="ready"]',
        { timeout: 10000 },
      );
      const savedCost = page.getByTestId("saved-call-cost");
      const savedCostTotal =
        (await savedCost.getByTestId("call-cost-total").textContent())?.trim() ??
        "";
      const savedCostText = (await savedCost.textContent()) ?? "";
      // On a phone, each cost is in view: the box of the cost lines has no sideways scroll.
      const callViewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      const savedCostBox = await savedCost
        .getByTestId("call-cost-lines")
        .evaluate((table) => ({
          scroll: table.parentElement?.scrollWidth ?? -1,
          client: table.parentElement?.clientWidth ?? -2,
        }));
      if (callViewport !== null) {
        await page.setViewportSize(callViewport);
      }

      // The call summary of the view. In summary mode, the run waits for the
      // summary before its own GET /sessions/:id below, so that the row is
      // stored. In default mode, the run adds no wait.
      let viewSummary: { intent: string | null; result: string | null } | null =
        null;
      if (SUMMARY_MODE) {
        try {
          await page.waitForSelector(
            '[data-testid="call-summary"][data-status="ok"]',
            { timeout: SUMMARY_VIEW_TIMEOUT_MS },
          );
        } catch (err) {
          const shownStatus = await withTimeout(
            page.evaluate(
              () =>
                document
                  .querySelector('[data-testid="call-summary"]')
                  ?.getAttribute("data-status") ?? "no call-summary element",
            ),
            PAGE_READ_TIMEOUT_MS,
            "Summary status read",
          ).catch(() => "not available");
          throw new Error(
            `Expected the call summary with status ok in the view within ${SUMMARY_VIEW_TIMEOUT_MS} ms, got ${shownStatus}`,
            { cause: err },
          );
        }
        viewSummary = {
          intent: await page.getByTestId("call-summary-intent").textContent(),
          result: await page.getByTestId("call-summary-result").textContent(),
        };
      }
      const summaryElementCounts = {
        summary: await page.getByTestId("call-summary").count(),
        orders: await page.getByTestId("call-summary-orders").count(),
        followUp: await page.getByTestId("call-summary-follow-up").count(),
        statusLine: await page.getByTestId("call-summary-status-line").count(),
      };

      const uiTranscriptCount = await page
        .getByTestId("session-transcript-item")
        .count();
      const uiMetricsCount = await page
        .getByTestId("session-metrics-row")
        .count();

      // The session token: the WebSocket URL and the transcript request of
      // the page. With --token, both carry the token, and the server gives 401
      // with no token. With no flag, both are the URLs of a server with no secret.
      assert(
        probe.wsUrls.length === 1,
        `Expected 1 WebSocket, got ${probe.wsUrls.length}`,
      );
      const wsQuery = new URL(probe.wsUrls[0]!).searchParams;
      const transcriptQuery = new URL(transcriptResponse.url()).searchParams;
      assert(
        transcriptResponse.status() === 200,
        `Expected 200 for the GET ${sessionPath} of the page, got ${transcriptResponse.status()}`,
      );
      assert(
        wsQuery.get("session_id") === sessionId,
        `Expected session_id ${sessionId} in the WebSocket URL, got ${wsQuery.get("session_id")}`,
      );
      let sessionToken: string | null = null;
      if (TOKEN_MODE) {
        sessionToken = wsQuery.get("token");
        assert(
          sessionToken !== null && sessionToken.length > 0,
          "Expected a token in the WebSocket URL",
        );
        assert(
          [...wsQuery.keys()].join(",") === "session_id,token",
          `Expected the WebSocket query keys session_id,token, got ${[...wsQuery.keys()].join(",")}`,
        );
        assert(
          [...transcriptQuery.keys()].join(",") === "token" &&
            transcriptQuery.get("token") === sessionToken,
          "Expected the token of the WebSocket URL as the only query value of the transcript request",
        );
        const noTokenRes = await fetch(`${serverUrl}${sessionPath}`);
        assert(
          noTokenRes.status === 401,
          `Expected 401 for GET ${sessionPath} with no token, got ${noTokenRes.status}`,
        );
        const pageStore = await page.evaluate(() => ({
          href: window.location.href,
          cookie: document.cookie,
          local: JSON.stringify(Object.entries(window.localStorage)),
          session: JSON.stringify(Object.entries(window.sessionStorage)),
        }));
        for (const [where, text] of [
          ...Object.entries(pageStore),
          ["console", consoleTexts.join("\n")],
        ] as const) {
          assert(
            !text.includes(sessionToken),
            `Expected no token in ${where} of the page`,
          );
        }
      } else {
        assert(
          [...wsQuery.keys()].join(",") === "session_id",
          `Expected only session_id in the WebSocket URL, got ${[...wsQuery.keys()].join(",")}`,
        );
        assert(
          [...transcriptQuery.keys()].length === 0,
          `Expected no query in the transcript request, got ${[...transcriptQuery.keys()].join(",")}`,
        );
      }

      const dataQuery =
        sessionToken === null
          ? ""
          : `?token=${encodeURIComponent(sessionToken)}`;
      const sessionRes = await fetch(`${serverUrl}${sessionPath}${dataQuery}`);
      assert(
        sessionRes.status === 200,
        `Expected GET /sessions/${sessionId} 200, got ${sessionRes.status}`,
      );
      const sessionJson = GetSessionResponseSchema.parse(
        await sessionRes.json(),
      );

      assert(
        browserErrors.length === 0,
        `Browser errors:\n${browserErrors.join("\n")}`,
      );
      assert(
        userFinalsCount === EXPECTED_TURNS,
        `Expected ${EXPECTED_TURNS} user finals, got ${userFinalsCount}`,
      );
      assert(
        agentTextsCount === EXPECTED_TURNS,
        `Expected ${EXPECTED_TURNS} agent texts, got ${agentTextsCount}`,
      );
      for (const requiredState of ["LISTENING", "THINKING", "SPEAKING"]) {
        assert(
          probe.visitedStates.includes(requiredState),
          `Expected state ${requiredState} to be visited; visited=[${probe.visitedStates.join(", ")}]`,
        );
      }

      const distinctPlaybackTurns = new Set(
        probe.playbackDoneEvents.map((e) => e.turn_id),
      );
      assert(
        probe.playbackDoneEvents.length === EXPECTED_TURNS &&
          distinctPlaybackTurns.size === EXPECTED_TURNS,
        `Expected 1 playback_done per turn (${EXPECTED_TURNS}), got ${JSON.stringify(probe.playbackDoneEvents)}`,
      );

      assert(
        endReasonText === "user_end_call",
        `Expected endReason user_end_call, got "${endReasonText}"`,
      );
      assert(
        sessionJson.transcript.length === 8,
        `Expected GET /sessions/:id to return 8 turns, got ${sessionJson.transcript.length}`,
      );
      assert(
        uiTranscriptCount === 8,
        `Expected 8 transcript rows in UI, got ${uiTranscriptCount}`,
      );
      assert(
        uiMetricsCount === EXPECTED_TURNS,
        `Expected ${EXPECTED_TURNS} metrics rows in UI, got ${uiMetricsCount}`,
      );
      for (const m of sessionJson.metrics) {
        assert(
          m.total_client_ms !== null && m.client_latency_source !== null,
          `Expected persisted total_client_ms and client_latency_source for turn ${m.turn_id}, got ${JSON.stringify(m)}`,
        );
      }
      assert(
        waterfallTurns.length === EXPECTED_TURNS,
        `Expected ${EXPECTED_TURNS} waterfall turns, got ${waterfallTurns.length}`,
      );
      const waterfallTurnIds = new Set(waterfallTurns.map((t) => t.turnId));
      assert(
        waterfallTurnIds.size === waterfallTurns.length,
        `Expected distinct waterfall turn ids, got ${JSON.stringify(waterfallTurns)}`,
      );
      for (const m of sessionJson.metrics) {
        const turn = waterfallTurns.find(
          (t) => t.turnId === String(m.turn_id),
        );
        assert(
          turn !== undefined,
          `Expected a waterfall turn for turn ${m.turn_id}, got ${JSON.stringify(waterfallTurns)}`,
        );
        if (m.total_ms === null) {
          assert(
            turn.totalText === null,
            `Expected no total row in the waterfall of turn ${m.turn_id} (total_ms null), got "${turn.totalText}"`,
          );
        } else {
          const expectedTotal = `${m.total_ms.toFixed(1)} ms`;
          assert(
            turn.totalText === expectedTotal,
            `Expected the waterfall total "${expectedTotal}" for turn ${m.turn_id}, got "${turn.totalText}"`,
          );
        }
      }
      assert(
        sessionJson.metrics.some((m) => m.total_ms !== null),
        "Expected at least 1 metrics row with a total_ms that is not null",
      );

      // The call summary. The only data source of the view is the field
      // summary of GET /sessions/:id. The page never calls GET /sessions/:id/summary.
      if (SUMMARY_MODE) {
        assert(
          viewSummary !== null && viewSummary.intent === FAKE_SUMMARY_INTENT,
          `Expected the summary intent "${FAKE_SUMMARY_INTENT}" in the view, got "${viewSummary?.intent}"`,
        );
        assert(
          viewSummary.result === FAKE_SUMMARY_RESULT,
          `Expected the summary result "${FAKE_SUMMARY_RESULT}" in the view, got "${viewSummary.result}"`,
        );
        assert(
          summaryElementCounts.orders === 0 &&
            summaryElementCounts.followUp === 0 &&
            summaryElementCounts.statusLine === 0,
          `Expected no orders, follow-up or status line in the summary of the view, got ${JSON.stringify(summaryElementCounts)}`,
        );
        const stored = sessionJson.summary;
        assert(
          stored !== null && stored !== undefined && stored.status === "ok",
          `Expected a summary with status ok in GET ${sessionPath}, got ${JSON.stringify(stored)}`,
        );
        assert(
          stored.orders !== null &&
            stored.orders.length === 0 &&
            stored.follow_up === null,
          `Expected 0 orders and follow_up null in the stored summary, got ${JSON.stringify(stored)}`,
        );
        assert(
          stored.intent === viewSummary.intent &&
            stored.result === viewSummary.result,
          `Expected the intent and the result of the view in GET ${sessionPath}, got ${JSON.stringify(stored)}`,
        );
      } else {
        assert(
          sessionJson.summary === null,
          `Expected summary null in GET ${sessionPath} (CALL_SUMMARY off), got ${JSON.stringify(sessionJson.summary)}`,
        );
        assert(
          summaryElementCounts.summary === 0,
          `Expected no call summary in the view, got ${summaryElementCounts.summary} elements`,
        );
      }
      const summaryRequests = pageRequests.filter((r) =>
        new URL(r.url).pathname.endsWith("/summary"),
      );
      assert(
        summaryRequests.length === 0,
        `Expected no request of the page to a summary URL, got ${JSON.stringify(summaryRequests)}`,
      );
      const sessionGets = pageRequests.filter(
        (r) => r.method === "GET" && new URL(r.url).pathname === sessionPath,
      ).length;
      assert(
        sessionGets === 1 || sessionGets === 2,
        `Expected 1 or 2 GET ${sessionPath} requests of the page, got ${sessionGets}`,
      );

      // The cost of the call screen: 1 request after the load of the saved
      // session, and 1 more if the page sent the second session request.
      const costGets = pageRequests.filter(
        (r) =>
          r.method === "GET" &&
          new URL(r.url).pathname === `${sessionPath}/cost`,
      );
      assert(
        costGets.length === 1 || costGets.length === 2,
        `Expected 1 or 2 GET ${sessionPath}/cost requests of the page, got ${costGets.length}`,
      );
      for (const costGet of costGets) {
        const costQuery = new URL(costGet.url).searchParams;
        if (sessionToken !== null) {
          assert(
            [...costQuery.keys()].join(",") === "token" &&
              costQuery.get("token") === sessionToken,
            `Expected the session token as the only query value of each GET ${sessionPath}/cost of the call screen`,
          );
        } else {
          assert(
            [...costQuery.keys()].length === 0,
            `Expected no query in each GET ${sessionPath}/cost of the call screen, got ${[...costQuery.keys()].join(",")}`,
          );
        }
      }
      // The price table has no entry for the fake adapters, so the total of
      // this keyless call is unknown. It is never an amount of 0.
      const expectedCostTotal = "unknown: no price for an adapter of this call";
      assert(
        savedCostTotal === expectedCostTotal,
        `Expected the total "${expectedCostTotal}" in saved-call-cost on the call screen, got "${savedCostTotal}"`,
      );
      assert(
        !savedCostText.includes("0.000000 USD"),
        `Expected no amount of 0 USD in saved-call-cost of a keyless call, got "${savedCostText}"`,
      );
      assert(
        savedCostBox.scroll === savedCostBox.client,
        `Expected no sideways scroll of the cost lines of the call screen at 390 x 844, got ${JSON.stringify(savedCostBox)}`,
      );

      if (SUMMARY_SHOT !== null) {
        await saveSummaryShots(page, SUMMARY_SHOT, sessionPath, sessionJson);
      }

      // The call inspector (ENTRY B, the call screen). A 404 of the page
      // makes a console error in Chromium, so Node first waits until the
      // server has the JSON file of the audio record.
      const manifest = await pollCallRecord(
        `${serverUrl}${sessionPath}/record${dataQuery}`,
      );
      const inspectorPaths = [
        sessionPath,
        `${sessionPath}/record`,
        `${sessionPath}/record/mic.wav`,
        `${sessionPath}/record/agent.wav`,
        `${sessionPath}/cost`,
      ];
      const inspectorResponsePromises = inspectorPaths.map((dataPath) =>
        page.waitForResponse(
          (res) =>
            res.request().method() === "GET" &&
            new URL(res.url()).pathname === dataPath,
          { timeout: INSPECTOR_TIMEOUT_MS },
        ),
      );
      await clickWhenEnabled(page, "open-inspector-btn");
      const inspectorResponses: Response[] = await Promise.all(
        inspectorResponsePromises,
      );
      for (const [index, res] of inspectorResponses.entries()) {
        const dataPath = inspectorPaths[index]!;
        assert(
          res.status() === 200,
          `Expected 200 for the GET ${dataPath} of the inspector, got ${res.status()}`,
        );
        const query = new URL(res.url()).searchParams;
        if (sessionToken !== null) {
          assert(
            [...query.keys()].join(",") === "token" &&
              query.get("token") === sessionToken,
            `Expected the session token as the only query value of the GET ${dataPath} of the inspector`,
          );
        } else {
          assert(
            [...query.keys()].length === 0,
            `Expected no query in the GET ${dataPath} of the inspector, got ${[...query.keys()].join(",")}`,
          );
        }
      }

      await waitForInspectorState(page, "loaded");

      // The summary and the cost of the inspector. The summary comes from the
      // key summary of GET /sessions/:id; the cost comes from GET .../cost.
      // The fake adapters have no price entry, so no USD number is asserted.
      const costJson = (await inspectorResponses[
        inspectorPaths.length - 1
      ]!.json()) as { lines?: unknown };
      assert(
        Array.isArray(costJson.lines),
        `Expected a lines array in the GET ${sessionPath}/cost body, got ${JSON.stringify(costJson)}`,
      );
      const costLineCount = costJson.lines.length;
      await page.waitForSelector(
        '[data-testid="inspector-cost"][data-cost-state="ready"]',
        { timeout: INSPECTOR_TIMEOUT_MS },
      );
      const inspectorCostLines = await page
        .getByTestId("inspector-cost")
        .getByTestId("call-cost-line")
        .count();
      assert(
        inspectorCostLines === costLineCount,
        `Expected ${costLineCount} cost lines in the inspector (the lines of GET ${sessionPath}/cost), got ${inspectorCostLines}`,
      );
      // On a phone, each cost is in view: the box of the cost lines has no sideways scroll.
      const wideViewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      const costBox = await page
        .getByTestId("inspector-cost")
        .getByTestId("call-cost-lines")
        .evaluate((table) => ({
          scroll: table.parentElement?.scrollWidth ?? -1,
          client: table.parentElement?.clientWidth ?? -2,
        }));
      if (wideViewport !== null) {
        await page.setViewportSize(wideViewport);
      }
      assert(
        costBox.scroll === costBox.client,
        `Expected no sideways scroll of the cost lines at 390 x 844, got ${JSON.stringify(costBox)}`,
      );
      const inspectorCostTotal =
        (
          await page
            .getByTestId("inspector-cost")
            .getByTestId("call-cost-total")
            .textContent()
        )?.trim() ?? "";
      if (SUMMARY_MODE) {
        const inspectorSummaries = await page
          .getByTestId("inspector-summary")
          .getByTestId("call-summary")
          .count();
        assert(
          inspectorSummaries === 1,
          `Expected 1 call summary in the inspector (CALL_SUMMARY on), got ${inspectorSummaries}`,
        );
      } else {
        const noSummaryLines = await page
          .getByTestId("inspector-summary-none")
          .count();
        assert(
          noSummaryLines === 1,
          `Expected 1 no-summary line in the inspector (CALL_SUMMARY off), got ${noSummaryLines}`,
        );
      }

      const expectedTurnIds = sessionTurnIds(sessionJson);
      const inspectorTurns = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll('[data-testid="inspector-turn"]'),
          (el) => ({
            turnId: el.getAttribute("data-turn-id"),
            totalText:
              el
                .querySelector('[data-testid="inspector-total"]')
                ?.textContent?.trim() ?? null,
            userText:
              el.querySelector('[data-testid="inspector-user-text"]')
                ?.textContent ?? null,
            agentText:
              el.querySelector('[data-testid="inspector-agent-text"]')
                ?.textContent ?? null,
          }),
        ),
      );
      assert(
        inspectorTurns.length === expectedTurnIds.length,
        `Expected ${expectedTurnIds.length} inspector turns (the turn IDs of GET /sessions/:id), got ${inspectorTurns.length}`,
      );
      for (const m of sessionJson.metrics) {
        if (m.total_ms === null) {
          continue;
        }
        const turn = inspectorTurns.find((t) => t.turnId === String(m.turn_id));
        const expectedTotal = `${m.total_ms.toFixed(1)} ms`;
        assert(
          turn !== undefined && turn.totalText === expectedTotal,
          `Expected the inspector total "${expectedTotal}" for turn ${m.turn_id}, got ${JSON.stringify(turn)}`,
        );
      }
      for (const turnId of expectedTurnIds) {
        const turn = inspectorTurns.find((t) => t.turnId === String(turnId));
        const items = sessionJson.transcript.filter((i) => i.turn_id === turnId);
        const expectedUser =
          items.find((i) => i.role === "user")?.text ?? "No user text";
        const expectedAgent =
          items.find((i) => i.role === "agent")?.text ?? "No agent text";
        assert(
          turn !== undefined &&
            turn.userText === expectedUser &&
            turn.agentText === expectedAgent,
          `Expected the texts of turn ${turnId} of GET /sessions/:id in the inspector (user "${expectedUser}", agent "${expectedAgent}"), got ${JSON.stringify(turn)}`,
        );
      }

      // The 2 players play the WAV files from blob URLs.
      for (const file of ["mic", "agent"] as const) {
        const src = await page
          .getByTestId(`replay-audio-${file}`)
          .getAttribute("src");
        assert(
          src !== null && src.startsWith("blob:"),
          `Expected a blob: URL as the src of the ${file} player, got ${String(src)}`,
        );
      }
      await page.waitForFunction(
        () =>
          ["mic", "agent"].every((file) => {
            const el = document.querySelector(
              `[data-testid="replay-audio-${file}"]`,
            ) as HTMLAudioElement | null;
            return el !== null && el.readyState >= 1;
          }),
        undefined,
        { timeout: INSPECTOR_TIMEOUT_MS, polling: 100 },
      );
      // No named function inside page.evaluate: tsx adds a __name helper to
      // it, and the page has no such helper.
      const playerDurationsMs = await page.evaluate(() => {
        const [mic, agent] = ["mic", "agent"].map(
          (file) =>
            (
              document.querySelector(
                `[data-testid="replay-audio-${file}"]`,
              ) as HTMLAudioElement
            ).duration * 1000,
        );
        return { mic: mic!, agent: agent! };
      });
      for (const file of ["mic", "agent"] as const) {
        const diff = Math.abs(
          playerDurationsMs[file] - manifest[file].duration_ms,
        );
        assert(
          diff <= RECORD_DURATION_TOLERANCE_MS,
          `Expected the ${file} player duration ${playerDurationsMs[file]} ms within ${RECORD_DURATION_TOLERANCE_MS} ms of duration_ms ${manifest[file].duration_ms}`,
        );
      }

      // The turn jumps: the caller audio of turn 2, then the agent audio of turn 3.
      await page.evaluate(() => {
        const plays = { mic: 0, agent: 0 };
        (window as unknown as { __inspectorPlays?: typeof plays }).__inspectorPlays = plays;
        for (const file of ["mic", "agent"] as const) {
          document
            .querySelector(`[data-testid="replay-audio-${file}"]`)
            ?.addEventListener("play", () => {
              plays[file] += 1;
            });
        }
      });
      const jumpChecks = [
        { file: "mic", turnId: 2 },
        { file: "agent", turnId: 3 },
      ] as const;
      for (const { file, turnId } of jumpChecks) {
        const startMs = manifest.turns.find((t) => t.turn_id === turnId)?.[file]
          ?.start_ms;
        assert(
          startMs !== undefined,
          `Expected a ${file} range of turn ${turnId} in the JSON file of the audio record`,
        );
        const button = page.locator(
          `[data-testid="inspector-turn"][data-turn-id="${turnId}"] [data-testid="replay-turn-${file}"]`,
        );
        await button.waitFor({ state: "visible", timeout: INSPECTOR_TIMEOUT_MS });
        await button.dispatchEvent("click");
        await page.waitForFunction(
          (which: string) =>
            ((window as unknown as { __inspectorPlays?: Record<string, number> })
              .__inspectorPlays?.[which] ?? 0) >= 1,
          file,
          { timeout: INSPECTOR_TIMEOUT_MS, polling: 50 },
        );
        const media = await page.evaluate(() => {
          const mic = document.querySelector(
            '[data-testid="replay-audio-mic"]',
          ) as HTMLAudioElement;
          const agent = document.querySelector(
            '[data-testid="replay-audio-agent"]',
          ) as HTMLAudioElement;
          return {
            micTime: mic.currentTime,
            micPaused: mic.paused,
            agentTime: agent.currentTime,
          };
        });
        const currentTime = file === "mic" ? media.micTime : media.agentTime;
        assert(
          currentTime >= startMs / 1000 - SEEK_TOLERANCE_S,
          `Expected the ${file} player at ${startMs / 1000} s or later after the jump to turn ${turnId}, got ${currentTime} s`,
        );
        if (file === "agent") {
          assert(
            media.micPaused,
            "Expected the mic player to pause when the agent player plays",
          );
        }
      }

      assert(
        !page.url().includes("token"),
        `Expected no token in the page URL, got ${page.url()}`,
      );
      if (sessionToken !== null) {
        const html = await page.evaluate(
          () => document.documentElement.outerHTML,
        );
        for (const text of [sessionToken, encodeURIComponent(sessionToken)]) {
          assert(
            !html.includes(text),
            "Expected no session token in the document of the inspector",
          );
        }
      }
      assert(
        browserErrors.length === 0,
        `Browser errors after the inspector:\n${browserErrors.join("\n")}`,
      );
      const inspectorSummaryRequests = pageRequests.filter((r) =>
        new URL(r.url).pathname.endsWith("/summary"),
      );
      assert(
        inspectorSummaryRequests.length === 0,
        `Expected no request of the page to a summary URL after the inspector, got ${JSON.stringify(inspectorSummaryRequests)}`,
      );

      let inspectorShot: string | null = null;
      let inspectorFixtureShot: string | null = null;
      if (INSPECTOR_SHOT !== null) {
        inspectorShot = path.resolve(INSPECTOR_SHOT);
        await page.screenshot({
          path: inspectorShot,
          fullPage: true,
          animations: "disabled",
        });
      }

      await clickWhenEnabled(page, "inspector-close-btn");
      await page.waitForSelector('[data-testid="inspector-page"]', {
        state: "detached",
        timeout: INSPECTOR_TIMEOUT_MS,
      });
      for (const testId of ["open-inspector-btn", "transcript-section"]) {
        await page.waitForSelector(`[data-testid="${testId}"]`, {
          state: "visible",
          timeout: INSPECTOR_TIMEOUT_MS,
        });
      }
      assert(
        (await page.getByTestId("inspector-page").count()) === 0,
        "Expected no inspector page after the close",
      );

      // ENTRY A, the page link /?session=<id>. It has no token, so with a
      // server secret the server gives 401 and the page shows the error.
      {
        const link = await newPageWithErrors(context);
        await link.page.goto(
          `${previewUrl}/?session=${encodeURIComponent(sessionId!)}`,
        );
        if (sessionToken === null) {
          await waitForInspectorState(link.page, "loaded");
          const linkTurns = await link.page.getByTestId("inspector-turn").count();
          assert(
            linkTurns === inspectorTurns.length,
            `Expected ${inspectorTurns.length} turns on the page link, got ${linkTurns}`,
          );
          assert(
            link.errors.length === 0,
            `Browser errors of the page link:\n${link.errors.join("\n")}`,
          );
        } else {
          await waitForInspectorState(link.page, "error");
          const errorText =
            (await link.page.getByTestId("inspector-load-error").textContent()) ??
            "";
          assert(
            errorText.includes("session token"),
            `Expected the load error of the page link to name the session token, got "${errorText}"`,
          );
          const audioCount = await link.page.locator("audio").count();
          assert(
            audioCount === 0,
            `Expected no audio element on the page link, got ${audioCount}`,
          );
        }
        assert(
          !link.page.url().includes("token"),
          `Expected no token in the URL of the page link, got ${link.page.url()}`,
        );
        await link.page.close();
      }

      // The second start of a call: the server refuses it at the daily limit.
      let refusalText: string | null = null;
      if (REFUSAL_MODE) {
        const callStarts = (): number =>
          pageRequests.filter(
            (r) => r.method === "POST" && new URL(r.url).pathname === "/sessions",
          ).length;
        assert(callStarts() === 1, `Expected 1 POST /sessions before the second start, got ${callStarts()}`);
        await clickWhenEnabled(page, "start-call-btn");
        await page.waitForSelector('[data-testid="refusal-notice"][data-kind="daily_limit_reached"]', {
          state: "visible",
          timeout: 10000,
        });
        refusalText =
          (await page.getByTestId("refusal-notice").getByRole("alert").textContent())?.trim() ?? "";
        assert(
          /The demo is at its daily call limit\. Try again after 00:00 UTC \(\d{2}:\d{2} your time\)\.$/.test(refusalText),
          `Expected the text of the daily limit, got "${refusalText}"`,
        );
        const micOpenedAtMs = (): Promise<number | null> =>
          page.evaluate(
            () => (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e?.micOpenedAtMs ?? null,
          );
        const micBefore = await micOpenedAtMs();
        const requestsBefore = pageRequests.length;
        await page.waitForTimeout(REFUSAL_QUIET_MS);
        const retry = page.getByTestId("refusal-retry-btn");
        assert(await retry.isDisabled(), "Expected the retry button to be disabled before 00:00 UTC");
        assert(
          /^Try again in \d/.test((await retry.textContent()) ?? ""),
          "Expected the retry button to show the time that is left",
        );
        assert(callStarts() === 2, `Expected 2 POST /sessions, got ${callStarts()}`);
        assert(
          pageRequests.length === requestsBefore,
          `Expected no request after the refusal, got ${JSON.stringify(pageRequests.slice(requestsBefore))}`,
        );
        assert(
          (await micOpenedAtMs()) === micBefore,
          "Expected that the page does not open the microphone again after the refusal",
        );
        const wsCount = await page.evaluate(
          () => (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e?.wsUrls.length ?? -1,
        );
        assert(wsCount === 1, `Expected no WebSocket for the refused call, got ${wsCount}`);
      }

      // The image of the inspector with the fixed data of the component tests.
      if (INSPECTOR_SHOT !== null) {
        inspectorFixtureShot = inspectorFixtureShotPath(INSPECTOR_SHOT);
        const fixture = await newPageWithErrors(context);
        const fixturePath = `/sessions/${INSPECTOR_SESSION_ID}`;
        const fixtureBodies = new Map<string, { contentType: string; body: Buffer }>([
          [fixturePath, { contentType: "application/json", body: Buffer.from(JSON.stringify(INSPECTOR_SESSION)) }],
          [`${fixturePath}/record`, { contentType: "application/json", body: Buffer.from(JSON.stringify(INSPECTOR_RECORD)) }],
          [`${fixturePath}/record/mic.wav`, { contentType: "audio/wav", body: silentWav(FIXTURE_MIC_WAV.sampleRate, FIXTURE_MIC_WAV.dataBytes) }],
          [`${fixturePath}/record/agent.wav`, { contentType: "audio/wav", body: silentWav(FIXTURE_AGENT_WAV.sampleRate, FIXTURE_AGENT_WAV.dataBytes) }],
        ]);
        // The fixture image also shows the summary and the cost: the session
        // body gets OK_SUMMARY, and GET .../cost gets COST_KNOWN.
        fixtureBodies.set(fixturePath, { contentType: "application/json", body: Buffer.from(JSON.stringify({ ...INSPECTOR_SESSION, summary: OK_SUMMARY })) });
        fixtureBodies.set(`${fixturePath}/cost`, { contentType: "application/json", body: Buffer.from(JSON.stringify(COST_KNOWN)) });
        await fixture.page.route(
          (url) => fixtureBodies.has(url.pathname),
          async (route) => {
            const answer = fixtureBodies.get(new URL(route.request().url()).pathname)!;
            await route.fulfill({
              status: 200,
              contentType: answer.contentType,
              body: answer.body,
            });
          },
        );
        await fixture.page.goto(
          `${previewUrl}/?session=${INSPECTOR_SESSION_ID}`,
        );
        await waitForInspectorState(fixture.page, "loaded");
        const fixtureTurns = await fixture.page
          .getByTestId("inspector-turn")
          .count();
        assert(
          fixtureTurns === FIXTURE_TURNS,
          `Expected ${FIXTURE_TURNS} turns on the fixture page, got ${fixtureTurns}`,
        );
        await fixture.page.screenshot({
          path: inspectorFixtureShot,
          fullPage: true,
          animations: "disabled",
        });
        await fixture.page.close();
      }

      console.log("=== Web Client Agent E2E Report ===");
      console.log("Status:             PASS");
      console.log(`Session ID:         ${sessionId}`);
      console.log(`User finals:        ${userFinalsCount}`);
      console.log(`Agent texts:        ${agentTextsCount}`);
      console.log(`Visited states:     ${Array.from(new Set(probe.visitedStates)).join(" -> ")}`);
      console.log(
        `playback_done:      ${probe.playbackDoneEvents.length} (${Array.from(distinctPlaybackTurns).join(", ")})`,
      );
      console.log(`GET /sessions/:id:  ${sessionJson.transcript.length} turns`);
      console.log(`Metrics rows:       ${sessionJson.metrics.length}`);
      console.log(
        `Waterfall turns:    ${waterfallTurns.length} (total_ms equal to GET /sessions/:id)`,
      );
      console.log(
        `Client latencies:   ${sessionJson.metrics.map((m) => `t${m.turn_id}=${m.total_client_ms?.toFixed(1)}ms(${m.client_latency_source})`).join(", ")}`,
      );
      console.log(`End reason:         ${endReasonText}`);
      console.log(
        `session_ready:      ${sessionReadyDelayMs.toFixed(0)} ms after the mic opened (first clip at ${firstClipStartMs} ms)`,
      );
      console.log(
        TOKEN_MODE
          ? "Session token:      on (WebSocket URL and GET /sessions/:id 200 with the token; 401 with no token; not in the page URL, storage, cookie or console)"
          : "Session token:      off (no token in the WebSocket URL or GET /sessions/:id)",
      );
      console.log(
        SUMMARY_MODE
          ? "Call summary:       on (status ok, the view shows the fake summary)"
          : "Call summary:       off (summary null, no summary in the view)",
      );
      if (refusalText !== null) {
        console.log(`Refused call:       "${refusalText}"`);
      }
      console.log(`Saved call cost:    total "${savedCostTotal}"`);
      console.log(
        `Call inspector:     ${inspectorTurns.length} turns, audio record: mic ${manifest.mic.duration_ms} ms, agent ${manifest.agent.duration_ms} ms`,
      );
      console.log(
        `Inspector cost:     ${inspectorCostLines} lines, total "${inspectorCostTotal}"`,
      );
      if (inspectorShot !== null && inspectorFixtureShot !== null) {
        console.log(`Inspector shots:    ${inspectorShot}, ${inspectorFixtureShot}`);
      }

      if (serverStderr.trim().length > 0) {
        console.warn("Server stderr:", serverStderr.trim());
      }
      if (previewStderr.trim().length > 0) {
        console.warn("Preview stderr:", previewStderr.trim());
      }
    } catch (err) {
      if (pageForDiagnostics) {
        await printFailureTimeline(pageForDiagnostics, fakeMic.clipWindowsMs);
      }
      throw err;
    } finally {
      await browser.close();
    }
  } catch (err) {
    for (const status of [serverStatus, previewStatus]) {
      if (status) {
        console.error(describeChild(status));
      }
    }
    if (serverStderr.trim().length > 0) {
      console.error("Server stderr:", serverStderr.trim());
    }
    if (previewStderr.trim().length > 0) {
      console.error("Preview stderr:", previewStderr.trim());
    }
    throw err;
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
  console.error("=== Web Client Agent E2E Report ===");
  console.error("Status: FAIL");
  console.error(err);
  process.exit(1);
});
