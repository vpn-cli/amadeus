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
import {
  GetSessionResponseSchema,
  type GetSessionResponse,
} from "@amadeus/protocol";
import { chromium, type Page, type Route } from "playwright";
import {
  FAILED_SUMMARY,
  OK_SUMMARY,
} from "../src/components/CallSummary.fixtures.js";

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
        // An empty value gives the default (off), also when the shell has a value.
        CALL_SUMMARY: SUMMARY_MODE ? "on" : "",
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
            return (
              userFinals >= expected &&
              agentTexts >= expected &&
              playbackDones >= expected &&
              serverState === "LISTENING"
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

      await clickWhenEnabled(page, "end-call-btn");
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="disconnected"]',
        { timeout: 10000 },
      );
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

      if (SUMMARY_SHOT !== null) {
        await saveSummaryShots(page, SUMMARY_SHOT, sessionPath, sessionJson);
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
