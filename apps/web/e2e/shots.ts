/**
 * README screenshots of the web client in a keyless agent call (docs/media/).
 *
 * Usage (from the repo root):
 *   pnpm -C apps/web shots         writes the 14 PNG files to docs/media/
 *   pnpm -C apps/web shots:check   writes them to a new temporary folder and checks each file
 *
 * The server runs with the demo adapters (VOICE_ADAPTERS=demo): no API key, no
 * network and no key file. The run removes each variable whose name ends in
 * _API_KEY or _API_KEYS from the environment of the server. A fake microphone
 * plays 2 labeled clips of a fixture WAV. Each viewport gets its own browser
 * and its own call: 1440 x 900 first, then 390 x 844.
 *
 * Each shot waits for a named state of the page (a data attribute, a count of
 * elements or a caption text). The context asks for reduced motion, and each
 * screenshot uses animations: "disabled", so each CSS animation shows its final
 * frame. After each scroll, the run waits until window.scrollY is stable.
 *
 * The film grain overlay stays on. The run reads its computed style before each
 * shot and fails if a locked value changed. The run hides no element.
 *
 * SIGINT and SIGTERM stop the run: it prints "SHOTS-CHECK FAIL signal <name>",
 * stops the browser, the server and the preview, removes its temporary folder
 * and exits with code 1. The folder of shots:check stays for a review.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { chromium, type Browser, type Page } from "playwright";
import { endCallSafely } from "./call-end.js";
import { shrinkPng } from "./png-shrink.js";
import {
  SHOT_VIEWPORTS,
  checkShotFiles,
  runOnce,
  shotCheckLines,
  shotFileName,
  type ShotState,
  type ShotViewport,
} from "./shots-helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");
const FIXTURE_LABELS = path.join(REPO_ROOT, "fixtures/audio/speech-normal.labels.txt");
const MEDIA_DIR = path.join(REPO_ROOT, "docs/media");
const CHECK_DIR_PREFIX = "amadeus-shots-check-";

// The fake mic file: the first 2 labeled clips, each with CLIP_PAD_MS of the
// recording around it, and digital silence between them. The silence before
// clip 1 lets session_ready arrive first. The gap is longer than the demo reply
// tone of turn 1 (65 ms for each character, about 5 s), so the client never
// barges in. Chromium plays the file one time (%noloop).
const FAKE_MIC_RATE = 48000;
const CLIP_COUNT = 2;
const CLIP_PAD_MS = 100;
const LEADING_SILENCE_MS = 5000;
const GAP_SILENCE_MS = 10000;
const TRAILING_SILENCE_MS = 4000;

// The time limits of the waits (ms). A timeout fails the run.
const START_TIMEOUT_MS = 15000;
const PAGE_TIMEOUT_MS = 10000;
const SPEAKING_TIMEOUT_MS = 30000;
const TOOL_TURN_TIMEOUT_MS = 45000;
const SUMMARY_TIMEOUT_MS = 15000;
const RECORD_POLL_TIMEOUT_MS = 10000;
const CLICK_TIMEOUT_MS = 30000;
const STABLE_TIMEOUT_MS = 5000;
const STABLE_GAP_MS = 100;
const EXIT_FLUSH_TIMEOUT_MS = 5000;
// The space between the bottom of the fixed page header and the top of the subject (px).
const SUBJECT_MARGIN_PX = 16;

// The locked values of the film grain overlay (docs/design-system.md, dark theme).
const GRAIN_OPACITY = "0.09";
const GRAIN_BLEND = "screen";
const GRAIN_FILTER = "feTurbulence";

// The named page state of each shot. The check lines print it as waited=<state>.
const WAITED: Readonly<Record<ShotState, string>> = {
  "first-screen":
    '[data-testid="orb"][data-renderer="webgl"] + [data-testid="start-call-btn"]:not([disabled]) + document.fonts.ready + scrollY 0',
  "call-speaking":
    '[data-testid="server-state"][data-state="SPEAKING"] + exactly 1 [data-testid="caption-user-final"] + exactly 1 non-empty [data-testid="caption-agent-text"]',
  "call-tool-turn":
    '2 [data-testid="caption-user-final"] + 2 [data-testid="caption-agent-text"], the 2nd with 1042 and BlueDart + [data-testid="server-state"][data-state="LISTENING"]',
  waterfall:
    '2 [data-testid="waterfall-turn"] + each details of [data-testid="latency-waterfall"] open',
  transcript: '4 [data-testid="session-transcript-item"]',
  summary: '[data-testid="call-summary"][data-status="ok"]',
  inspector: '[data-testid="inspector-page"][data-state="loaded"] + 2 [data-testid="inspector-turn"] + audio metadata of each player',
};

// The element that each shot shows. The run scrolls it into view below the header.
const SUBJECT: Readonly<Record<ShotState, string>> = {
  "first-screen": "orb",
  "call-speaking": "captions-region",
  "call-tool-turn": "captions-region",
  waterfall: "latency-waterfall",
  transcript: "session-transcript",
  summary: "call-summary",
  inspector: "inspector-page",
};

/** A failure of the run. The message is the text after "SHOTS-CHECK FAIL ". */
class ShotsFail extends Error {}

interface RunState {
  readonly outDir: string;
  readonly serverUrl: string;
  readonly previewUrl: string;
  readonly micWav: string;
  readonly waited: Record<string, string>;
  /** The open browser, for the cleanup after a signal. */
  browser: Browser | null;
  written: number;
  totalBytes: number;
}

interface ChildStatus {
  readonly name: string;
  exit: string | null;
}

function parseMode(args: readonly string[]): "write" | "check" | { unknown: string } {
  let mode: "write" | "check" = "write";
  for (const arg of args) {
    if (arg === "--check") {
      mode = "check";
    } else {
      return { unknown: arg };
    }
  }
  return mode;
}

/** The environment of the child processes: no variable with a key name. */
function keylessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    // No key, and no trace export that the shell may set (OTEL_*).
    if (!/_API_KEYS?$/.test(name) && !name.startsWith("OTEL_")) {
      env[name] = value;
    }
  }
  return env;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("No free port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function watchChild(name: string, proc: ChildProcess): ChildStatus {
  const status: ChildStatus = { name, exit: null };
  proc.once("exit", (code, signal) => {
    status.exit = `code ${String(code)}, signal ${String(signal)}`;
  });
  return status;
}

async function waitForHttpOk(url: string, timeoutMs: number, child: ChildStatus): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    if (child.exit !== null) {
      throw new ShotsFail(`the ${child.name} process stopped (${child.exit}) before ${url} answered`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (res.ok) {
        return;
      }
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new ShotsFail(`no answer from ${url} in ${timeoutMs} ms (last: ${last})`);
}

async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
  });
  proc.kill("SIGTERM");
  await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
  if (proc.exitCode === null) {
    proc.kill("SIGKILL");
  }
}

/** Closes the browser, in 3 s at most. The exit of Node kills a browser that is still open. */
async function closeBrowser(browser: Browser | null): Promise<void> {
  if (!browser) {
    return;
  }
  await Promise.race([
    browser.close().catch((err: unknown) => {
      console.error("shots: could not close the browser:", err);
    }),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
}

/** Builds the fake mic WAV: the first CLIP_COUNT labeled clips, at 48 kHz mono PCM16. */
async function prepareFakeMicWav(tempDir: string): Promise<string> {
  const parsed = parseWav(new Uint8Array(await readFile(FIXTURE_WAV)));
  const source = parsed.samples;
  if (parsed.channels !== 1 || !(source instanceof Int16Array)) {
    throw new ShotsFail(`expected a mono PCM16 WAV in ${FIXTURE_WAV}`);
  }
  const labels: Array<{ startSec: number; endSec: number }> = [];
  for (const rawLine of (await readFile(FIXTURE_LABELS, "utf8")).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const [start, end] = line.split("\t");
    const startSec = Number(start);
    const endSec = Number(end);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      throw new ShotsFail(`bad label line in ${FIXTURE_LABELS}: "${line}"`);
    }
    labels.push({ startSec, endSec });
  }
  if (labels.length < CLIP_COUNT) {
    throw new ShotsFail(`expected ${CLIP_COUNT} or more labels in ${FIXTURE_LABELS}, got ${labels.length}`);
  }

  const rate = parsed.sampleRate;
  const msToSamples = (ms: number): number => Math.round((ms * rate) / 1000);
  const pad = msToSamples(CLIP_PAD_MS);
  const clips = labels.slice(0, CLIP_COUNT).map((label) =>
    source.subarray(
      Math.max(0, Math.round(label.startSec * rate) - pad),
      Math.min(source.length, Math.round(label.endSec * rate) + pad),
    ),
  );
  const gap = msToSamples(GAP_SILENCE_MS);
  let total = msToSamples(LEADING_SILENCE_MS) + gap * (clips.length - 1) + msToSamples(TRAILING_SILENCE_MS);
  for (const clip of clips) {
    total += clip.length;
  }
  const composite = new Int16Array(total);
  let offset = msToSamples(LEADING_SILENCE_MS);
  for (const [index, clip] of clips.entries()) {
    if (index > 0) {
      offset += gap;
    }
    composite.set(clip, offset);
    offset += clip.length;
  }
  const out =
    rate === FAKE_MIC_RATE
      ? composite
      : float32ToInt16(
          createResampler({ inputRate: rate, outputRate: FAKE_MIC_RATE }).process(int16ToFloat32(composite)),
        );
  const outPath = path.join(tempDir, "speech-normal-2-clips-48k.wav");
  await writeFile(outPath, encodePcm16Wav(out, FAKE_MIC_RATE, 1));
  return outPath;
}

/** Runs one step. A failure gets the label in front of its first message line. */
async function step<T>(label: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ShotsFail) {
      throw err;
    }
    const first = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "";
    console.error(`shots: ${label}:`, err);
    throw new ShotsFail(`${label}: ${first}`);
  }
}

// locator.click waits for 2 animation frames. A busy software renderer can
// delay a frame for a long time, so the run waits for the enabled button and
// dispatches the click event (as e2e/agent.e2e.ts does).
async function clickWhenEnabled(page: Page, testId: string): Promise<void> {
  await step(`click ${testId}`, async () => {
    await page.waitForSelector(`[data-testid="${testId}"]:not([disabled])`, {
      state: "visible",
      timeout: CLICK_TIMEOUT_MS,
    });
    await page.getByTestId(testId).dispatchEvent("click");
  });
}

/** Waits until window.scrollY has the same value in 2 reads STABLE_GAP_MS apart. */
async function waitForStableScroll(page: Page, label: string): Promise<void> {
  const deadline = Date.now() + STABLE_TIMEOUT_MS;
  let before = await page.evaluate(() => window.scrollY);
  for (;;) {
    await page.waitForTimeout(STABLE_GAP_MS);
    const after = await page.evaluate(() => window.scrollY);
    if (after === before) {
      return;
    }
    if (Date.now() > deadline) {
      throw new ShotsFail(`${label}: window.scrollY was not stable in ${STABLE_TIMEOUT_MS} ms`);
    }
    before = after;
  }
}

interface SubjectBox {
  readonly found: boolean;
  /** The top of the subject in the viewport, without an empty top padding (px). */
  readonly top: number;
  readonly bottom: number;
  /** The bottom edge of the fixed page header, or 0 if the page has no fixed header (px). */
  readonly headerBottom: number;
  readonly hasHeader: boolean;
  readonly scrollY: number;
  readonly viewportHeight: number;
}

// The visual top of the subject: the top of its border box, or the top of its
// content if it has no top border and no background (an empty top padding, for
// example the space for the header above the inspector page, shows nothing).
// No named function in the callback (lessons L-24).
async function measureSubject(page: Page, testId: string): Promise<SubjectBox> {
  return await page.evaluate((id: string) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    const headers = Array.from(document.querySelectorAll("header")).filter(
      (h) => getComputedStyle(h).position === "fixed",
    );
    const headerBottom = headers.reduce((m, h) => Math.max(m, h.getBoundingClientRect().bottom), 0);
    if (el === null) {
      return {
        found: false,
        top: 0,
        bottom: 0,
        headerBottom,
        hasHeader: headers.length > 0,
        scrollY: window.scrollY,
        viewportHeight: window.innerHeight,
      };
    }
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const emptyTop =
      parseFloat(cs.borderTopWidth) === 0 &&
      (cs.backgroundColor === "rgba(0, 0, 0, 0)" || cs.backgroundColor === "transparent") &&
      cs.backgroundImage === "none";
    return {
      found: true,
      top: rect.top + (emptyTop ? parseFloat(cs.paddingTop) : 0),
      bottom: rect.bottom,
      headerBottom,
      hasHeader: headers.length > 0,
      scrollY: window.scrollY,
      viewportHeight: window.innerHeight,
    };
  }, testId);
}

/**
 * Scrolls the subject into view: as little as possible, so that its bottom is in
 * the viewport, but never so far that its top goes under the fixed header. Then
 * it waits for a stable scroll and checks the position of the top.
 */
async function placeSubject(page: Page, file: string, testId: string, scroll: boolean): Promise<void> {
  if (scroll) {
    const box = await measureSubject(page, testId);
    if (!box.found) {
      throw new ShotsFail(`${file}: no [data-testid="${testId}"] element`);
    }
    const topLimit = box.scrollY + box.top - box.headerBottom - SUBJECT_MARGIN_PX;
    const fitBottom = box.scrollY + box.bottom - box.viewportHeight + SUBJECT_MARGIN_PX;
    const target = Math.max(0, Math.floor(Math.min(topLimit, fitBottom)));
    await page.evaluate((top: number) => {
      window.scrollTo({ top, behavior: "instant" });
    }, target);
  }
  await waitForStableScroll(page, file);
  const box = await measureSubject(page, testId);
  if (!box.found) {
    throw new ShotsFail(`${file}: no [data-testid="${testId}"] element`);
  }
  const minTop = box.hasHeader ? box.headerBottom : 0;
  if (!(box.top >= minTop && box.top < box.viewportHeight)) {
    throw new ShotsFail(
      `${file}: the top of [data-testid="${testId}"] is at ${box.top.toFixed(1)} px, not between ${minTop.toFixed(1)} px and ${box.viewportHeight} px`,
    );
  }
}

/** Fails the run if a locked value of the film grain overlay changed. */
async function guardGrain(page: Page, file: string): Promise<void> {
  const grain = await page.evaluate(() => {
    const cs = getComputedStyle(document.body, ":after");
    return { opacity: cs.opacity, blend: cs.mixBlendMode, image: cs.backgroundImage };
  });
  if (grain.opacity !== GRAIN_OPACITY || grain.blend !== GRAIN_BLEND || !grain.image.includes(GRAIN_FILTER)) {
    throw new ShotsFail(
      `${file}: grain overlay changed (opacity ${grain.opacity}, blend ${grain.blend}, ${GRAIN_FILTER} ${grain.image.includes(GRAIN_FILTER) ? "present" : "absent"})`,
    );
  }
}

/**
 * Fails the run if a scroll box in the subject hides content to the side.
 * A table in an overflow-x-auto box can be wider than the box on a phone,
 * and a screenshot does not show the hidden part.
 */
async function guardScroll(page: Page, file: string, testId: string): Promise<void> {
  const hidden = await page.evaluate((id) => {
    const root = document.querySelector(`[data-testid="${id}"]`);
    if (!root) return [];
    return Array.from(root.querySelectorAll("*"))
      .filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowX))
      .map((el) => ({ testId: el.closest("[data-testid]")?.getAttribute("data-testid") ?? "", px: el.scrollWidth - el.clientWidth }))
      .filter((box) => box.px > 1);
  }, testId);
  if (hidden.length > 0) {
    const worst = hidden.reduce((a, b) => (b.px > a.px ? b : a));
    throw new ShotsFail(
      `${file}: a scroll box hides ${worst.px} px of content to the side (in ${worst.testId || testId}, ${hidden.length} box(es))`,
    );
  }
}

/** Places the subject, checks the grain, takes the viewport screenshot and writes the PNG file. */
async function shoot(
  page: Page,
  run: RunState,
  state: ShotState,
  viewport: ShotViewport,
  scroll: boolean,
  afterCapture?: () => Promise<void>,
): Promise<void> {
  const file = shotFileName(state, viewport);
  await placeSubject(page, file, SUBJECT[state], scroll);
  await guardGrain(page, file);
  await guardScroll(page, file, SUBJECT[state]);
  const raw = await step(`${file}: screenshot`, async () => await page.screenshot({ animations: "disabled" }));
  // A check of the page state runs before the palette encode, which can take seconds.
  if (afterCapture) await afterCapture();
  const { png, method } = shrinkPng(new Uint8Array(raw));
  await writeFile(path.join(run.outDir, file), png);
  run.waited[file] = WAITED[state];
  run.written += 1;
  run.totalBytes += png.length;
  console.log(`SHOT ${file} bytes=${png.length} method=${method}`);
}

async function pollCallRecord(url: string): Promise<void> {
  const deadline = Date.now() + RECORD_POLL_TIMEOUT_MS;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (res.status === 200) {
        await res.arrayBuffer();
        return;
      }
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new ShotsFail(`no 200 from ${url} in ${RECORD_POLL_TIMEOUT_MS} ms (last: ${last})`);
}

/** Prints the call state of the page to stderr, for the diagnosis of a failure. */
async function printPageState(page: Page | null): Promise<void> {
  if (page === null) {
    return;
  }
  const read = page.evaluate(() => ({
    serverState: document.querySelector('[data-testid="server-state"]')?.getAttribute("data-state") ?? null,
    connection: document.querySelector('[data-testid="connection-status"]')?.getAttribute("data-status") ?? null,
    userFinals: Array.from(document.querySelectorAll('[data-testid="caption-user-final"]'), (el) => el.textContent),
    agentTexts: Array.from(document.querySelectorAll('[data-testid="caption-agent-text"]'), (el) => el.textContent),
    waterfallTurns: document.querySelectorAll('[data-testid="waterfall-turn"]').length,
    transcriptItems: document.querySelectorAll('[data-testid="session-transcript-item"]').length,
    summary: document.querySelector('[data-testid="call-summary"]')?.getAttribute("data-status") ?? null,
    inspector: document.querySelector('[data-testid="inspector-page"]')?.getAttribute("data-state") ?? null,
    inspectorTurns: document.querySelectorAll('[data-testid="inspector-turn"]').length,
    errorBanner: document.querySelector('[data-testid="error-banner"]')?.textContent ?? null,
    playback: [
      "playback-frames",
      "playback-seq-gaps",
      "playback-played-ms",
      "playback-buffered-ms",
      "playback-underruns-overflows",
      "bargein-telemetry",
      "vad-playback-telemetry",
    ].map((id) => `${id}: ${document.querySelector(`[data-testid="${id}"]`)?.textContent ?? "none"}`),
    timeline: (window as unknown as { __amadeusShots?: string[] }).__amadeusShots ?? [],
  }));
  const limit = new Promise<string>((resolve) => {
    setTimeout(() => resolve("no answer in 5000 ms"), 5000).unref();
  });
  try {
    const state = await Promise.race([read, limit]);
    console.error("shots: page state:", JSON.stringify(state, null, 2));
  } catch (err) {
    console.error("shots: page state: not available:", err);
  }
}

/** One browser and one call: the 7 shots of one viewport. */
async function runViewport(run: RunState, viewport: ShotViewport): Promise<void> {
  const name = (state: ShotState): string => shotFileName(state, viewport);
  const browser = await step(`${viewport.tag}: chromium.launch`, async () =>
    chromium.launch({
      headless: true,
      // main() handles these signals. The handler of Playwright exits before the cleanup ends.
      handleSIGINT: false,
      handleSIGTERM: false,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${run.micWav}%noloop`,
      ],
    }),
  );
  run.browser = browser;
  const browserErrors: string[] = [];
  try {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      // The call record and the inspector show the time zone of the browser.
      // UTC keeps the shots the same on each machine and shows no local zone.
      timezoneId: "UTC",
      locale: "en-US",
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => {
      browserErrors.push(`pageerror: ${err.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        browserErrors.push(`console.error: ${msg.text()}`);
      }
    });
    // A record of the WebSocket JSON messages, only for the diagnosis of a failure.
    // A string script: tsx changes no code in it (lessons L-24).
    await page.addInitScript(`(() => {
      const timeline = [];
      window.__amadeusShots = timeline;
      const note = (text) => {
        if (timeline.length < 400) timeline.push(Math.round(performance.now()) + " " + text);
      };
      const describe = (dir, msg) => {
        let text = dir + " " + msg.type;
        if (typeof msg.state === "string") text += " " + msg.state;
        if (typeof msg.turn_id === "number") text += " turn=" + msg.turn_id;
        if (typeof msg.played_ms === "number") text += " played_ms=" + Math.round(msg.played_ms);
        if (typeof msg.kind === "string") text += " kind=" + msg.kind;
        if (typeof msg.seq === "number") text += " seq=" + msg.seq;
        if (typeof msg.total_bytes === "number") text += " total_bytes=" + msg.total_bytes + " received_bytes=" + (bytes[msg.turn_id] || 0);
        return text;
      };
      const bytes = {};
      const Original = window.WebSocket;
      class Wrapped extends Original {
        constructor(url, protocols) {
          if (protocols !== undefined) super(url, protocols); else super(url);
          this.addEventListener("message", (event) => {
            if (event.data instanceof ArrayBuffer && event.data.byteLength > 10) {
              const turn = new DataView(event.data).getUint32(2, true);
              bytes[turn] = (bytes[turn] || 0) + event.data.byteLength - 10;
              const seq = new DataView(event.data).getUint32(6, true);
              if (event.data.byteLength !== 970) note("binary turn=" + turn + " seq=" + seq + " payload=" + (event.data.byteLength - 10));
              if (seq > 30 && seq < 45) note("binary turn=" + turn + " seq=" + seq);
              return;
            }
            if (typeof event.data !== "string") return;
            try { const m = JSON.parse(event.data); if (m && typeof m.type === "string") note(describe("server>", m)); } catch {}
          });
        }
        send(data) {
          if (typeof data === "string") {
            try { const m = JSON.parse(data); if (m && typeof m.type === "string") note(describe("client>", m)); } catch {}
          }
          return super.send(data);
        }
      }
      window.WebSocket = Wrapped;
    })();`);
    await step(`${viewport.tag}: open the page`, async () => {
      await page.goto(`${run.previewUrl}/?orb=webgl`, { waitUntil: "networkidle", timeout: START_TIMEOUT_MS });
    });

    // 1. The first screen: the WebGL orb, the enabled start button and the fonts, at scroll 0.
    await step(`${name("first-screen")}: wait for ${WAITED["first-screen"]}`, async () => {
      await page.waitForSelector('[data-testid="orb"][data-renderer="webgl"]', { timeout: PAGE_TIMEOUT_MS });
      await page.waitForSelector('[data-testid="start-call-btn"]:not([disabled])', {
        state: "visible",
        timeout: PAGE_TIMEOUT_MS,
      });
      // document.fonts.ready resolves when the status of the font set is "loaded".
      await page.waitForFunction(() => document.fonts.status === "loaded", undefined, {
        timeout: PAGE_TIMEOUT_MS,
        polling: 100,
      });
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await page.evaluate(() => {
        window.scrollTo({ top: 0, behavior: "instant" });
      });
      await page.waitForFunction(() => window.scrollY === 0, undefined, { timeout: PAGE_TIMEOUT_MS });
    });
    await shoot(page, run, "first-screen", viewport, false);

    // 2. The call screen while the agent speaks the reply of turn 1.
    await clickWhenEnabled(page, "start-call-btn");
    await step(`${name("call-speaking")}: wait for ${WAITED["call-speaking"]}`, async () => {
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="server-state"]')?.getAttribute("data-state") === "SPEAKING" &&
          document.querySelectorAll('[data-testid="caption-user-final"]').length === 1 &&
          document.querySelectorAll('[data-testid="caption-agent-text"]').length === 1 &&
          Array.from(document.querySelectorAll('[data-testid="caption-agent-text"]')).some(
            (el) => (el.textContent ?? "").trim().length > 0,
          ),
        undefined,
        { timeout: SPEAKING_TIMEOUT_MS, polling: 50 },
      );
    });
    await shoot(page, run, "call-speaking", viewport, true, async () => {
      const stateAfter = await page.evaluate(
        () => document.querySelector('[data-testid="server-state"]')?.getAttribute("data-state") ?? "none",
      );
      if (stateAfter !== "SPEAKING") {
        throw new ShotsFail(
          `call-speaking: the agent stopped speaking before the screenshot ended (${name("call-speaking")}, state ${stateAfter})`,
        );
      }
    });

    // 3. The call screen after the tool turn (turn 2: get_order_status of order 1042).
    await step(`${name("call-tool-turn")}: wait for ${WAITED["call-tool-turn"]}`, async () => {
      await page.waitForFunction(
        () => {
          const agents = Array.from(document.querySelectorAll('[data-testid="caption-agent-text"]'));
          const second = agents.length === 2 ? (agents[1]?.textContent ?? "") : "";
          return (
            document.querySelectorAll('[data-testid="caption-user-final"]').length === 2 &&
            agents.length === 2 &&
            second.includes("1042") &&
            second.includes("BlueDart") &&
            document.querySelector('[data-testid="server-state"]')?.getAttribute("data-state") === "LISTENING"
          );
        },
        undefined,
        { timeout: TOOL_TURN_TIMEOUT_MS, polling: 100 },
      );
    });
    await shoot(page, run, "call-tool-turn", viewport, true);

    // 4. The latency waterfall of the 2 turns, with each turn open.
    await step(`${name("waterfall")}: wait for ${WAITED.waterfall}`, async () => {
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="waterfall-turn"]').length === 2,
        undefined,
        { timeout: PAGE_TIMEOUT_MS, polling: 100 },
      );
      await page.evaluate(() => {
        document.querySelectorAll('[data-testid="latency-waterfall"] details').forEach((el) => {
          (el as HTMLDetailsElement).open = true;
        });
      });
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-testid="latency-waterfall"] details')).every(
            (el) => (el as HTMLDetailsElement).open,
          ),
        undefined,
        { timeout: PAGE_TIMEOUT_MS, polling: 100 },
      );
    });
    await shoot(page, run, "waterfall", viewport, true);

    // 5. The saved transcript of the call, after End Call.
    const sessionId = (await page.getByTestId("session-id").textContent({ timeout: PAGE_TIMEOUT_MS }))?.trim() ?? "";
    if (sessionId.length === 0) {
      throw new ShotsFail(`${viewport.tag}: no session ID on the call screen`);
    }
    await step(`${viewport.tag}: end the call and wait for its end`, async () => {
      await endCallSafely(page, PAGE_TIMEOUT_MS);
      await page.waitForSelector('[data-testid="view-transcript-btn"]', { timeout: PAGE_TIMEOUT_MS });
    });
    await clickWhenEnabled(page, "view-transcript-btn");
    await step(`${name("transcript")}: wait for ${WAITED.transcript}`, async () => {
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="session-transcript-item"]').length === 4,
        undefined,
        { timeout: PAGE_TIMEOUT_MS, polling: 100 },
      );
    });
    await shoot(page, run, "transcript", viewport, true);

    // 6. The call summary in the transcript view (the fake summary of the demo).
    await step(`${name("summary")}: wait for ${WAITED.summary}`, async () => {
      await page.waitForSelector('[data-testid="call-summary"][data-status="ok"]', { timeout: SUMMARY_TIMEOUT_MS });
    });
    await shoot(page, run, "summary", viewport, true);

    // 7. The call inspector of this call. Node first waits until the server has
    // the audio record, so the page gets no 404.
    await step(`${name("inspector")}: poll the audio record`, async () => {
      await pollCallRecord(`${run.serverUrl}/sessions/${encodeURIComponent(sessionId)}/record`);
    });
    await clickWhenEnabled(page, "open-inspector-btn");
    await step(`${name("inspector")}: wait for ${WAITED.inspector}`, async () => {
      await page.waitForSelector('[data-testid="inspector-page"][data-state="loaded"]', { timeout: PAGE_TIMEOUT_MS });
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="inspector-turn"]').length === 2,
        undefined,
        { timeout: PAGE_TIMEOUT_MS, polling: 100 },
      );
      // The players show 0:00 / 0:00 until the audio metadata is loaded.
      await page.waitForFunction(
        () => {
          const players = Array.from(document.querySelectorAll<HTMLAudioElement>('[data-testid^="replay-audio-"]'));
          return players.length > 0 && players.every((a) => a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0);
        },
        undefined,
        { timeout: PAGE_TIMEOUT_MS, polling: 100 },
      );
    });
    await shoot(page, run, "inspector", viewport, true);
  } catch (err) {
    await printPageState(browser.contexts()[0]?.pages()[0] ?? null);
    throw err;
  } finally {
    if (browserErrors.length > 0) {
      console.error(`shots: ${viewport.tag}: browser errors:\n  ${browserErrors.join("\n  ")}`);
    }
    await browser.close();
    run.browser = null;
  }
}

async function main(): Promise<number> {
  const parsed = parseMode(process.argv.slice(2));
  if (typeof parsed !== "string") {
    console.log(`SHOTS-CHECK FAIL unknown option ${parsed.unknown}`);
    return 1;
  }
  const mode = parsed;
  const startedAt = Date.now();
  let outDir: string;
  if (mode === "check") {
    outDir = await mkdtemp(path.join(os.tmpdir(), CHECK_DIR_PREFIX));
  } else {
    outDir = MEDIA_DIR;
    await mkdir(outDir, { recursive: true });
  }
  console.log(`SHOTS-DIR ${outDir}`);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-shots-run-"));
  let serverProc: ChildProcess | null = null;
  let previewProc: ChildProcess | null = null;
  let serverStderr = "";
  let previewStderr = "";
  const waited: Record<string, string> = {};
  let run: RunState | null = null;

  // The finally block and a signal share this cleanup. It runs one time only.
  const cleanUp = runOnce(async () => {
    // The browser first: it can hold the fake mic file of the temporary folder open.
    await closeBrowser(run?.browser ?? null);
    await Promise.all([stopProcess(previewProc), stopProcess(serverProc)]);
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((err: unknown) => {
      console.error(`shots: could not remove ${tempDir}:`, err);
    });
  });
  let stoppedBySignal = false;
  const isStopped = (): boolean => stoppedBySignal;
  // After a signal, the run must start no process: the cleanup does not see it.
  const failIfStopped = (): void => {
    if (isStopped()) {
      throw new ShotsFail("a signal stopped the run");
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (isStopped()) {
      return;
    }
    stoppedBySignal = true;
    console.log(`SHOTS-CHECK FAIL signal ${signal}`);
    if (mode === "check") {
      console.error(`shots: the check folder stays for a review: ${outDir}`);
    }
    void cleanUp().finally(() => exitWith(1));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let runFailed = true;
  try {
    const micWav = await prepareFakeMicWav(tempDir);
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;
    const callRecordDir = path.join(tempDir, "call-records");
    await mkdir(callRecordDir, { recursive: true });
    const baseEnv = keylessEnv();

    failIfStopped();
    const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
    serverProc = spawn(process.execPath, [tsxCli, "src/main.ts"], {
      cwd: SERVER_ROOT,
      env: {
        ...baseEnv,
        PORT: String(serverPort),
        HOST: "127.0.0.1",
        LOG_LEVEL: "warn",
        VOICE_MODE: "agent",
        VOICE_ADAPTERS: "demo",
        VAD_PROVIDER: "silero",
        DATABASE_PATH: path.join(tempDir, "shots.db"),
        // An empty value turns the session token off, also when the shell has a value.
        SESSION_TOKEN_SECRET: "",
        CALL_RECORD: "on",
        CALL_RECORD_DIR: callRecordDir,
        CALL_SUMMARY: "on",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const serverStatus = watchChild("server", serverProc);
    serverProc.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString();
    });
    await waitForHttpOk(`${serverUrl}/healthz`, START_TIMEOUT_MS, serverStatus);

    failIfStopped();
    const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");
    previewProc = spawn(
      process.execPath,
      [viteBin, "preview", "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"],
      {
        cwd: WEB_ROOT,
        env: { ...baseEnv, VITE_API_TARGET: serverUrl },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const previewStatus = watchChild("preview", previewProc);
    previewProc.stderr?.on("data", (chunk: Buffer) => {
      previewStderr += chunk.toString();
    });
    await waitForHttpOk(`${previewUrl}/`, START_TIMEOUT_MS, previewStatus);

    run = { outDir, serverUrl, previewUrl, micWav, waited, browser: null, written: 0, totalBytes: 0 };
    for (const viewport of SHOT_VIEWPORTS) {
      failIfStopped();
      await runViewport(run, viewport);
    }
    console.log(
      `SHOTS-SUMMARY mode=${mode} files=${run.written} total_bytes=${run.totalBytes} elapsed_ms=${Date.now() - startedAt} dir=${outDir}`,
    );
    runFailed = false;
  } catch (err) {
    if (isStopped()) {
      // onSignal printed the FAIL line. This failure is only an effect of the cleanup.
      return 1;
    }
    const message =
      err instanceof ShotsFail ? err.message : (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0];
    if (!(err instanceof ShotsFail)) {
      console.error("shots:", err);
    }
    if (serverStderr.trim().length > 0) {
      console.error(`shots: server stderr:\n${serverStderr.trim()}`);
    }
    if (previewStderr.trim().length > 0) {
      console.error(`shots: preview stderr:\n${previewStderr.trim()}`);
    }
    console.log(`SHOTS-CHECK FAIL ${message}`);
  } finally {
    await cleanUp();
  }
  if (runFailed) {
    if (mode === "check") {
      console.error(`shots: the check folder stays for a review: ${outDir}`);
    }
    return 1;
  }

  const results = await checkShotFiles(outDir);
  if (isStopped()) {
    return 1;
  }
  // The result is known and the cleanup is done, so a signal can stop Node at once.
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  const { pass, lines } = shotCheckLines(results, waited);
  for (const line of lines) {
    console.log(line);
  }
  if (!pass) {
    if (mode === "check") {
      console.error(`shots: the check folder stays for a review: ${outDir}`);
    }
    return 1;
  }
  if (mode === "check") {
    await rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return 0;
}

// Exits after stdout is written: a pipe on Windows can write asynchronously.
// The wait has a limit, because the reader of the pipe can stop to read.
async function exitWith(code: number): Promise<never> {
  await Promise.race([
    new Promise<void>((resolve) => {
      process.stdout.write("", () => resolve());
    }),
    new Promise<void>((resolve) => setTimeout(resolve, EXIT_FLUSH_TIMEOUT_MS)),
  ]);
  process.exit(code);
}

main().then(
  (code) => exitWith(code),
  (err: unknown) => {
    const first = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0];
    console.error("shots:", err);
    console.log(`SHOTS-CHECK FAIL ${first}`);
    return exitWith(1);
  },
);
