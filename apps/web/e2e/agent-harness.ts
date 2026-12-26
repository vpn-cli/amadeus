// Parts of the room-noise agent e2e (agent-room-noise.e2e.ts): the server and
// preview processes, the fake mic file, the page probe and the failure output.
// These parts came from agent.e2e.ts. agent.e2e.ts does not import this file:
// it keeps its own copy, with the later additions of main.
import { spawn, type ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createResampler,
  encodePcm16Wav,
  float32ToInt16,
  int16ToFloat32,
} from "@amadeus/audio";
import { chromium, type Browser, type Page } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WEB_ROOT = path.resolve(__dirname, "..");
export const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
export const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");

const FAKE_MIC_TARGET_RATE = 48000;
// session_ready must arrive at least this long before the first sound starts.
export const SESSION_READY_MARGIN_MS = 200;
// page.evaluate has no time limit. A page whose main thread hangs never
// answers, so the reads in the failure paths get this limit.
export const PAGE_READ_TIMEOUT_MS = 5000;
// The same limit as the default timeout of locator.click.
const CLICK_TIMEOUT_MS = 30000;

export interface E2eProbe {
  visitedStates: string[];
  playbackDoneEvents: Array<{ turn_id: number; played_ms: number }>;
  micOpenedAtMs: number | null;
  sessionReadyAtMs: number | null;
  timeline: Array<{ atMs: number; event: string }>;
  // The number of JSON events from the server, for each event type.
  serverEventCounts: Record<string, number>;
  // The turn and the t0_seq (the client frame of the end of the voiced
  // segment) of each turn_metrics event.
  turnMetrics: Array<{ turn_id: number; t0_seq: number | null }>;
}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export async function getFreePort(): Promise<number> {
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

export async function withTimeout<T>(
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
export interface ChildStatus {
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

export function describeChild(status: ChildStatus): string {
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
export async function clickWhenEnabled(page: Page, testId: string): Promise<void> {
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

export interface UtteranceLabel {
  readonly startSec: number;
  readonly endSec: number;
}

export function parseLabels(text: string, labelsPath: string): UtteranceLabel[] {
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
      `Bad label line in ${labelsPath}: "${line}"`,
    );
    labels.push({ startSec, endSec });
  }
  return labels;
}

// Chromium reads the fake mic file at 48 kHz. Writes the samples as a 48 kHz
// mono PCM16 WAV.
export async function writeFakeMicWav(
  samples: Int16Array,
  sampleRate: number,
  outPath: string,
): Promise<void> {
  let outSamples: Int16Array;
  if (sampleRate === FAKE_MIC_TARGET_RATE) {
    outSamples = samples;
  } else {
    const resampler = createResampler({
      inputRate: sampleRate,
      outputRate: FAKE_MIC_TARGET_RATE,
    });
    outSamples = float32ToInt16(resampler.process(int16ToFloat32(samples)));
  }
  await writeFile(outPath, encodePcm16Wav(outSamples, FAKE_MIC_TARGET_RATE, 1));
}

export async function printFailureTimeline(
  page: Page,
  clipWindowsMs: ReadonlyArray<readonly [number, number]>,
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

export async function stopProcess(proc: ChildProcess | null): Promise<void> {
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

// A child process with its exit status and its stderr output.
export interface ServiceProcess {
  readonly proc: ChildProcess;
  readonly status: ChildStatus;
  stderr(): string;
}

// Prints the exit status and the stderr output of each started process.
export function printServiceFailures(services: {
  readonly server?: ServiceProcess;
  readonly preview?: ServiceProcess;
}): void {
  for (const service of [services.server, services.preview]) {
    if (service) {
      console.error(describeChild(service.status));
    }
  }
  const serverStderr = services.server?.stderr().trim() ?? "";
  if (serverStderr.length > 0) {
    console.error("Server stderr:", serverStderr);
  }
  const previewStderr = services.preview?.stderr().trim() ?? "";
  if (previewStderr.length > 0) {
    console.error("Preview stderr:", previewStderr);
  }
}

function watchService(
  name: string,
  proc: ChildProcess,
  startedAtMs: number,
): ServiceProcess {
  const status = watchChild(name, proc, startedAtMs);
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return { proc, status, stderr: () => stderr };
}

// Starts the server in agent mode with fake adapters and real Silero VAD,
// and waits until /healthz answers.
export async function startAgentServer(options: {
  readonly port: number;
  readonly dbPath: string;
  readonly startedAtMs: number;
  readonly onStart: (service: ServiceProcess) => void;
}): Promise<void> {
  const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
  const proc = spawn(process.execPath, [tsxCli, "src/main.ts"], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      PORT: String(options.port),
      HOST: "127.0.0.1",
      LOG_LEVEL: "warn",
      VOICE_MODE: "agent",
      VOICE_ADAPTERS: "fake",
      VAD_PROVIDER: "silero",
      DATABASE_PATH: options.dbPath,
      // The default mode of agent.e2e.ts: an empty value turns the session
      // token and the call summary off, also when the shell has a value.
      SESSION_TOKEN_SECRET: "",
      CALL_SUMMARY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const service = watchService("server", proc, options.startedAtMs);
  options.onStart(service);
  await waitForHttpOk(
    `http://127.0.0.1:${options.port}/healthz`,
    15000,
    service.status,
  );
}

// Starts vite preview of the built web app, and waits until it answers.
export async function startPreview(options: {
  readonly port: number;
  readonly serverUrl: string;
  readonly startedAtMs: number;
  readonly onStart: (service: ServiceProcess) => void;
}): Promise<void> {
  const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");
  const proc = spawn(
    process.execPath,
    [
      viteBin,
      "preview",
      "--host",
      "127.0.0.1",
      "--port",
      String(options.port),
      "--strictPort",
    ],
    {
      cwd: WEB_ROOT,
      env: {
        ...process.env,
        VITE_API_TARGET: options.serverUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const service = watchService("preview", proc, options.startedAtMs);
  options.onStart(service);
  await waitForHttpOk(
    `http://127.0.0.1:${options.port}/`,
    15000,
    service.status,
  );
}

// Chromium plays the file one time (%noloop) as the mic.
export async function launchFakeMicBrowser(wavPath: string): Promise<Browser> {
  return await chromium.launch({
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wavPath}%noloop`,
    ],
  });
}

// Collects page errors and console errors.
export function collectBrowserErrors(page: Page): string[] {
  const browserErrors: string[] = [];
  page.on("pageerror", (err) => {
    browserErrors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      browserErrors.push(`console.error: ${msg.text()}`);
    }
  });
  return browserErrors;
}

// Records the mic open time, the JSON events in both directions, the server
// states and the playback_done events in window.__amadeusE2e.
export const PROBE_INIT_SCRIPT = `(() => {
  const probe = {
    visitedStates: [],
    playbackDoneEvents: [],
    micOpenedAtMs: null,
    sessionReadyAtMs: null,
    timeline: [],
    serverEventCounts: {},
    turnMetrics: [],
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
    if (typeof msg.t0_seq === "number") text += " t0_seq=" + msg.t0_seq;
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
      this.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          try {
            const parsed = JSON.parse(event.data);
            if (parsed && typeof parsed.type === "string") {
              note(describe("server>", parsed));
              probe.serverEventCounts[parsed.type] = (probe.serverEventCounts[parsed.type] ?? 0) + 1;
              if (parsed.type === "session_ready" && probe.sessionReadyAtMs === null) {
                probe.sessionReadyAtMs = performance.now();
              }
            }
            if (parsed && parsed.type === "state" && typeof parsed.state === "string") {
              probe.visitedStates.push(parsed.state);
            }
            if (parsed && parsed.type === "turn_metrics" && typeof parsed.turn_id === "number") {
              probe.turnMetrics.push({
                turn_id: parsed.turn_id,
                t0_seq: typeof parsed.t0_seq === "number" ? parsed.t0_seq : null,
              });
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
})();`;

export async function readProbe(page: Page): Promise<E2eProbe> {
  return await page.evaluate(
    (): E2eProbe =>
      (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e ?? {
        visitedStates: [],
        playbackDoneEvents: [],
        micOpenedAtMs: null,
        sessionReadyAtMs: null,
        timeline: [],
        serverEventCounts: {},
        turnMetrics: [],
      },
  );
}

// Frames before session_ready are dropped. If session_ready is late, the
// server does not hear all of the first sound, and the test does not test
// what it claims. Gives the time from the mic open to session_ready.
export async function assertSessionReadyBefore(
  page: Page,
  firstSoundStartMs: number,
): Promise<number> {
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
  const sessionReadyDelayMs =
    readyTiming.sessionReadyAtMs - readyTiming.micOpenedAtMs;
  assert(
    sessionReadyDelayMs <= firstSoundStartMs - SESSION_READY_MARGIN_MS,
    `Expected session_ready at least ${SESSION_READY_MARGIN_MS} ms before the first clip (${firstSoundStartMs} ms after the mic opened), got ${sessionReadyDelayMs.toFixed(0)} ms`,
  );
  return sessionReadyDelayMs;
}
