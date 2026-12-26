/**
 * Phone check (audit rows S1 and S2 of the /unslop audit of pull request #5).
 *
 * Default mode: `pnpm -C apps/web test:e2e:phone`. The package script builds the web client, then this
 * file starts the API server with the fake adapters (no provider keys, no live call) and vite preview of
 * apps/web/dist. Headless Chromium with a fake microphone opens the page at 390 x 844 and measures:
 *   1. Overflow: scrollWidth - clientWidth of the root element, in px, on the first screen and in a call
 *      (echo mode, state LISTENING), with the WebGL orb (?orb=webgl) and with the CSS orb (?orb=css).
 *   2. Reveal blocks: before a scroll, the count of [data-reveal] blocks that are absent from the
 *      accessibility tree (Playwright locator.ariaSnapshot() gives an empty text), with reduced motion
 *      off and on.
 * The script prints the pass rule before the results.
 * Exit code: 0 = PASS, 1 = FAIL of the pass rule, 2 = error (no valid measurement).
 *
 * Wide mode: `pnpm -C apps/web exec tsx e2e/phone.e2e.ts --wide-shots=<absolute dir>`. It needs a built
 * dist and no API server. It takes 4 deterministic screenshots at 1440 x 900 (paused Playwright clock,
 * seeded Math.random, reduced motion, fonts ready), so that a later change can show that the orb looks
 * the same. Exit code: 0 = DONE, 2 = error.
 *
 * Each page.evaluate, locator.evaluate and waitForFunction callback uses anonymous inline expressions
 * only (lesson L-24).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  PASS_RULE_LINE,
  PHONE_VIEWPORT,
  WIDE_VIEWPORT,
  judgePhone,
  overflowPx,
  overflowResultLine,
  revealResultLine,
  type OrbKind,
  type OverflowCase,
  type PhoneView,
  type RevealCase,
} from "./phone-helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const DIST_INDEX = path.join(WEB_ROOT, "dist/index.html");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");
const FAKE_MIC_TARGET_RATE = 48000;

/** The run is an error if it takes more than this time in total. */
const HARD_LIMIT_MS = 300_000;
const SETTLE_MS = 1500;
const STEP_TIMEOUT_MS = 20_000;
const MOTION_WAIT_MS = 15_000;
const REDUCED_SETTLE_MS = 2500;
const MAX_OFFENDERS = 5;

/** Wide mode: the fixed time of the paused clock, and the time that the clock runs before a shot. */
const WIDE_CLOCK_START_MS = Date.UTC(2026, 0, 1, 12, 0, 0);
const WIDE_CLOCK_PAUSE_MS = WIDE_CLOCK_START_MS + 1000;
const WIDE_RUN_MS = 2000;
/** mulberry32 with a fixed seed. A string, so that tsx adds no helper call to it (lesson L-24). */
const SEEDED_RANDOM_SCRIPT =
  "(() => { let s = 0x2f6b1a3d; Math.random = () => { s = (s + 0x6d2b79f5) | 0; " +
  "let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; " +
  "return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();";

const OVERFLOW_ORDER: readonly { view: PhoneView; orb: OrbKind }[] = [
  { view: "landing", orb: "webgl" },
  { view: "landing", orb: "css" },
  { view: "call", orb: "webgl" },
  { view: "call", orb: "css" },
];

/** A measurement that is not valid. The run stops with exit code 2. */
class PhoneError extends Error {}

function viewportText(v: { width: number; height: number }): string {
  return `${v.width}x${v.height}`;
}

function urlPath(view: PhoneView, orb: OrbKind): string {
  return view === "call" ? `/?mode=echo&orb=${orb}` : `/?orb=${orb}`;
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
  throw new PhoneError(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

async function prepareFakeMicWav(tempDir: string): Promise<string> {
  const parsed = parseWav(new Uint8Array(await readFile(FIXTURE_WAV)));
  if (parsed.channels !== 1 || !(parsed.samples instanceof Int16Array)) {
    throw new PhoneError(`Expected a mono PCM16 WAV in ${FIXTURE_WAV}`);
  }
  let samples: Int16Array = parsed.samples;
  if (parsed.sampleRate !== FAKE_MIC_TARGET_RATE) {
    const resampler = createResampler({ inputRate: parsed.sampleRate, outputRate: FAKE_MIC_TARGET_RATE });
    samples = float32ToInt16(resampler.process(int16ToFloat32(parsed.samples)));
  }
  const outPath = path.join(tempDir, "speech-normal-48k.wav");
  await writeFile(outPath, encodePcm16Wav(samples, FAKE_MIC_TARGET_RATE, 1));
  return outPath;
}

/** The environment of a child process, without a variable whose name holds KEY, TOKEN, SECRET or PASSWORD. */
function keylessEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/KEY|TOKEN|SECRET|PASSWORD/i.test(name)) {
      env[name] = value;
    }
  }
  return { ...env, ...extra };
}

/** Stops a child and its children (tsx starts a second node process; on Windows a kill stops only one). */
function stopProcess(proc: ChildProcess | null): void {
  if (!proc || proc.exitCode !== null || proc.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    proc.kill("SIGTERM");
  }
}

function startPreview(port: number, apiTarget: string, procs: ChildProcess[]): void {
  const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");
  procs.push(
    spawn(process.execPath, [viteBin, "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
      cwd: WEB_ROOT,
      env: keylessEnv({ VITE_API_TARGET: apiTarget }),
      stdio: "ignore",
    }),
  );
}

/** Records each request of the context that does not go to the preview origin. */
function guardRequests(context: BrowserContext, previewUrl: string, foreign: string[]): void {
  context.on("request", (req) => {
    const url = req.url();
    // data: and blob: URLs are made in the page and are not network requests.
    if (url.startsWith("data:") || url.startsWith("blob:")) {
      return;
    }
    if (!url.startsWith(`${previewUrl}/`)) {
      foreign.push(url);
    }
  });
}

/** Waits until the orb has a renderer, and makes sure that it is the requested renderer. */
async function checkRenderer(page: Page, orb: OrbKind, label: string): Promise<string> {
  await page.waitForSelector('[data-testid="orb"]:not([data-renderer="pending"])', { timeout: STEP_TIMEOUT_MS });
  const renderer = (await page.getByTestId("orb").getAttribute("data-renderer")) ?? "none";
  if (renderer !== orb) {
    if (orb === "webgl") {
      throw new PhoneError(`WebGL2 not available: ${label} gives data-renderer="${renderer}"`);
    }
    throw new PhoneError(`${label}: data-renderer="${renderer}", expected "${orb}"`);
  }
  return renderer;
}

// ---------------------------------------------------------------------------------------------------
// Default mode: the phone check at 390 x 844.
// ---------------------------------------------------------------------------------------------------

async function measureOverflowCase(
  browser: Browser,
  previewUrl: string,
  view: PhoneView,
  orb: OrbKind,
  foreign: string[],
): Promise<{ result: OverflowCase; control: number | null }> {
  const label = `${view} ${orb}`;
  const context = await browser.newContext({ viewport: { ...PHONE_VIEWPORT }, reducedMotion: "no-preference" });
  guardRequests(context, previewUrl, foreign);
  const page = await context.newPage();
  let inCall = false;
  try {
    await page.goto(`${previewUrl}${urlPath(view, orb)}`, { waitUntil: "networkidle" });
    await checkRenderer(page, orb, label);
    if (view === "call") {
      await page.getByTestId("start-call-btn").click({ timeout: STEP_TIMEOUT_MS });
      inCall = true;
      await page.waitForSelector('[data-testid="server-state"][data-state="LISTENING"]', {
        timeout: STEP_TIMEOUT_MS,
      });
    }
    await page.waitForTimeout(SETTLE_MS);

    const m = await page.evaluate((maxOffenders) => {
      const root = document.documentElement;
      const clientWidth = root.clientWidth;
      const scrollX = window.scrollX;
      const offenders = Array.from(document.querySelectorAll("body *"))
        .map((el) => [el, el.getBoundingClientRect().right + scrollX] as const)
        .filter((pair) => pair[1] > clientWidth + 0.5)
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxOffenders)
        .map(
          (pair) =>
            `${pair[0].tagName.toLowerCase()}` +
            ` data-testid="${pair[0].getAttribute("data-testid") ?? ""}"` +
            ` class="${(pair[0].getAttribute("class") ?? "").slice(0, 120)}"` +
            ` right ${Math.round(pair[1] * 10) / 10} px`,
        );
      return {
        scrollWidth: root.scrollWidth,
        clientWidth,
        scrollY: window.scrollY,
        renderer: document.querySelector('[data-testid="orb"]')?.getAttribute("data-renderer") ?? "none",
        offenders,
      };
    }, MAX_OFFENDERS);

    if (m.renderer !== orb) {
      throw new PhoneError(`${label}: data-renderer changed to "${m.renderer}" before the measurement`);
    }
    if (m.scrollY !== 0) {
      throw new PhoneError(`${label}: scrollY is ${m.scrollY}, expected 0`);
    }

    let control: number | null = null;
    if (view === "landing" && orb === "css") {
      // Control: a temporary 150vw element must give an overflow, so that the method can find one.
      control = await page.evaluate(() => {
        const host = document.querySelector("main") ?? document.body;
        const probe = document.createElement("div");
        probe.style.width = "150vw";
        probe.style.height = "1px";
        host.appendChild(probe);
        const value = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        probe.remove();
        return value;
      });
    }

    return {
      result: {
        view,
        orb,
        renderer: m.renderer,
        scrollY: m.scrollY,
        scrollWidth: m.scrollWidth,
        clientWidth: m.clientWidth,
        overflowPx: overflowPx(m.scrollWidth, m.clientWidth),
        offenders: m.offenders,
      },
      control,
    };
  } finally {
    if (inCall) {
      await page.getByTestId("end-call-btn").click({ timeout: 3000 }).catch(() => undefined);
    }
    await context.close();
  }
}

interface RevealControl {
  hiddenAbsent: boolean;
  opacityAbsent: boolean;
}

/** Sets an inline style on block i, reads its snapshot, and restores the style attribute. */
async function snapshotWithStyle(page: Page, index: number, prop: "visibility" | "opacity", value: string): Promise<string> {
  const block = page.locator("[data-reveal]").nth(index);
  const original = await block.getAttribute("style");
  await block.evaluate(
    (el, arg) => {
      (el as HTMLElement).style.setProperty(arg.prop, arg.value);
    },
    { prop, value },
  );
  try {
    return (await block.ariaSnapshot({ timeout: STEP_TIMEOUT_MS })).trim();
  } finally {
    await block.evaluate((el, styleText) => {
      if (styleText === null) {
        el.removeAttribute("style");
      } else {
        el.setAttribute("style", styleText);
      }
    }, original);
  }
}

async function measureRevealCase(
  browser: Browser,
  previewUrl: string,
  reducedMotion: "off" | "on",
  foreign: string[],
): Promise<{ result: RevealCase; control: RevealControl | null }> {
  const context = await browser.newContext({
    viewport: { ...PHONE_VIEWPORT },
    reducedMotion: reducedMotion === "on" ? "reduce" : "no-preference",
  });
  guardRequests(context, previewUrl, foreign);
  const page = await context.newPage();
  try {
    await page.goto(`${previewUrl}/?orb=css`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="landing-hero"]', { timeout: STEP_TIMEOUT_MS });
    await checkRenderer(page, "css", `reveal ${reducedMotion}`);

    if (reducedMotion === "off") {
      // The class lenis on html shows that the motion code (Lenis and GSAP) ran.
      const ran = await page
        .waitForFunction(() => document.documentElement.classList.contains("lenis"), undefined, {
          timeout: MOTION_WAIT_MS,
        })
        .then(() => true)
        .catch(() => false);
      if (!ran) {
        throw new PhoneError(`reveal off: the motion code did not run (no class lenis on html in ${MOTION_WAIT_MS / 1000} s)`);
      }
      await page.waitForTimeout(SETTLE_MS);
    } else {
      await page.waitForTimeout(REDUCED_SETTLE_MS);
      const state = await page.evaluate(() => ({
        lenis: document.documentElement.classList.contains("lenis"),
        reduce: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      }));
      if (!state.reduce) {
        throw new PhoneError("reveal on: prefers-reduced-motion: reduce does not match");
      }
      if (state.lenis) {
        throw new PhoneError("reveal on: the motion code ran with reduced motion on (class lenis on html)");
      }
    }

    const scrollYBefore = await page.evaluate(() => window.scrollY);
    if (scrollYBefore !== 0) {
      throw new PhoneError(`reveal ${reducedMotion}: scrollY is ${scrollYBefore}, expected 0`);
    }
    const blocks = page.locator("[data-reveal]");
    const total = await blocks.count();
    if (total <= 0) {
      throw new PhoneError(`reveal ${reducedMotion}: the page has no [data-reveal] block`);
    }
    const absentIndexes: number[] = [];
    for (let i = 0; i < total; i++) {
      const snapshot = await blocks.nth(i).ariaSnapshot({ timeout: STEP_TIMEOUT_MS });
      if (snapshot.trim() === "") {
        absentIndexes.push(i);
      }
    }
    const scrollY = await page.evaluate(() => window.scrollY);
    if (scrollY !== 0) {
      throw new PhoneError(`reveal ${reducedMotion}: scrollY is ${scrollY} after the count, expected 0`);
    }

    let control: RevealControl | null = null;
    if (reducedMotion === "on") {
      // Controls: visibility hidden removes a block from the tree; opacity 0 does not.
      const hiddenIndex = 0;
      const opacityIndex = Math.min(1, total - 1);
      const hiddenBaseline = (await blocks.nth(hiddenIndex).ariaSnapshot({ timeout: STEP_TIMEOUT_MS })).trim();
      const hidden = await snapshotWithStyle(page, hiddenIndex, "visibility", "hidden");
      const opacity = await snapshotWithStyle(page, opacityIndex, "opacity", "0");
      const hiddenRestored = (await blocks.nth(hiddenIndex).ariaSnapshot({ timeout: STEP_TIMEOUT_MS })).trim();
      if (hiddenRestored !== hiddenBaseline) {
        throw new PhoneError("reveal control: block 0 did not come back to its first state after the control");
      }
      control = { hiddenAbsent: hidden === "", opacityAbsent: opacity === "" };
    }

    return {
      result: { reducedMotion, scrollY, total, absent: absentIndexes.length, absentIndexes },
      control,
    };
  } finally {
    await context.close();
  }
}

async function runPhone(procs: ChildProcess[], tempDir: string): Promise<boolean> {
  const t0 = Date.now();
  const micWav = await prepareFakeMicWav(tempDir);
  const serverPort = await getFreePort();
  const previewPort = await getFreePort();
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const previewUrl = `http://127.0.0.1:${previewPort}`;

  const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
  procs.push(
    spawn(process.execPath, [tsxCli, "src/main.ts"], {
      cwd: SERVER_ROOT,
      env: keylessEnv({
        PORT: String(serverPort),
        HOST: "127.0.0.1",
        LOG_LEVEL: "warn",
        VOICE_ADAPTERS: "fake",
        DATABASE_PATH: path.join(tempDir, "phone.db"),
      }),
      stdio: "ignore",
    }),
  );
  await waitForHttpOk(`${serverUrl}/healthz`, 60_000);
  startPreview(previewPort, serverUrl, procs);
  await waitForHttpOk(`${previewUrl}/`, 60_000);

  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${micWav}`,
    ],
  });
  try {
    const foreign: string[] = [];
    const viewport = viewportText(PHONE_VIEWPORT);

    const overflow: OverflowCase[] = [];
    let overflowControl: number | null = null;
    for (const c of OVERFLOW_ORDER) {
      const { result, control } = await measureOverflowCase(browser, previewUrl, c.view, c.orb, foreign);
      overflow.push(result);
      if (control !== null) {
        overflowControl = control;
      }
      console.log(
        `PHONE_OVERFLOW ${JSON.stringify({
          viewport,
          view: result.view,
          orb: result.orb,
          renderer: result.renderer,
          scrollY: result.scrollY,
          scrollWidth: result.scrollWidth,
          clientWidth: result.clientWidth,
          overflowPx: result.overflowPx,
          offenders: result.offenders,
        })}`,
      );
    }

    const reveal: RevealCase[] = [];
    let revealControl: RevealControl | null = null;
    for (const motion of ["off", "on"] as const) {
      const { result, control } = await measureRevealCase(browser, previewUrl, motion, foreign);
      reveal.push(result);
      if (control !== null) {
        revealControl = control;
      }
      console.log(
        `PHONE_REVEAL ${JSON.stringify({
          viewport,
          view: "landing",
          reducedMotion: result.reducedMotion,
          scrollY: result.scrollY,
          total: result.total,
          absent: result.absent,
          absentIndexes: result.absentIndexes,
        })}`,
      );
    }

    if (overflowControl === null || revealControl === null) {
      throw new PhoneError("a control did not run");
    }
    console.log(`control: overflow of a 150vw element = ${overflowControl} px`);
    console.log(
      `control: hidden block absent = ${revealControl.hiddenAbsent ? "yes" : "no"}, ` +
        `opacity 0 block absent = ${revealControl.opacityAbsent ? "yes" : "no"}`,
    );
    if (!(overflowControl > 0)) {
      throw new PhoneError(`control failed: a 150vw element gives an overflow of ${overflowControl} px (must be > 0)`);
    }
    if (!revealControl.hiddenAbsent || revealControl.opacityAbsent) {
      throw new PhoneError("control failed: the accessibility tree method does not find a hidden block, or drops an opacity 0 block");
    }
    console.log(`foreign requests: ${foreign.length}`);
    if (foreign.length > 0) {
      throw new PhoneError(`requests outside ${previewUrl}/: ${foreign.join(", ")}`);
    }

    console.log(overflowResultLine(overflow));
    console.log(revealResultLine(reveal));
    for (const c of overflow) {
      console.log(`RESULT overflow ${c.view} ${c.orb}: ${c.overflowPx} px`);
    }
    for (const c of reveal) {
      console.log(`RESULT absent reduced-motion ${c.reducedMotion}: ${c.absent} of ${c.total} blocks`);
    }

    const verdict = judgePhone(overflow, reveal);
    for (const failure of verdict.failures) {
      console.log(`rule failure: ${failure}`);
    }
    const seconds = (Date.now() - t0) / 1000;
    if (seconds > HARD_LIMIT_MS / 1000) {
      throw new PhoneError(`the run took ${seconds.toFixed(1)} s (max ${HARD_LIMIT_MS / 1000} s)`);
    }
    console.log(`Duration: ${seconds.toFixed(1)} s`);
    console.log(`Status: ${verdict.pass ? "PASS" : "FAIL"}`);
    return verdict.pass;
  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------------------------------------------
// Wide mode: deterministic screenshots at 1440 x 900.
// ---------------------------------------------------------------------------------------------------

async function takeWideShot(
  browser: Browser,
  previewUrl: string,
  view: PhoneView,
  orb: OrbKind,
  outDir: string,
  foreign: string[],
): Promise<string> {
  const label = `wide ${view} ${orb}`;
  const context = await browser.newContext({
    viewport: { ...WIDE_VIEWPORT },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });
  guardRequests(context, previewUrl, foreign);
  await context.addInitScript({ content: SEEDED_RANDOM_SCRIPT });
  const page = await context.newPage();
  try {
    await page.clock.install({ time: WIDE_CLOCK_START_MS });
    await page.clock.pauseAt(WIDE_CLOCK_PAUSE_MS);
    await page.goto(`${previewUrl}${urlPath(view, orb)}`, { waitUntil: "networkidle" });
    const section = view === "landing" ? "landing-hero" : "call-screen";
    await page.waitForSelector(`[data-testid="${section}"]`, { timeout: STEP_TIMEOUT_MS });
    const renderer = await checkRenderer(page, orb, label);
    if (orb === "webgl") {
      // The scene is ready when it has set the drawing buffer size of the canvas to its box.
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-testid="orb"] canvas')).some(
            (c) =>
              (c as HTMLCanvasElement).width ===
              Math.floor(c.getBoundingClientRect().width * Math.min(window.devicePixelRatio || 1, 2)),
          ),
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      );
    }
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.clock.runFor(WIDE_RUN_MS);

    const inside = await page.evaluate(() => {
      const orbEl = document.querySelector('[data-testid="orb"]');
      const sectionEl = orbEl?.closest('[data-testid="landing-hero"], [data-testid="call-screen"]');
      if (!orbEl || !sectionEl) {
        return { ok: false, parts: 0 };
      }
      const box = sectionEl.getBoundingClientRect();
      const parts = Array.from(orbEl.querySelectorAll("canvas, .orb-stage, .css-orb-glow"));
      return {
        ok:
          parts.length > 0 &&
          parts.every(
            (el) =>
              el.getBoundingClientRect().left >= box.left - 0.5 && el.getBoundingClientRect().right <= box.right + 0.5,
          ),
        parts: parts.length,
      };
    });

    await mkdir(outDir, { recursive: true });
    const file = path.join(outDir, `${view}-${orb}-1440.png`);
    await page.screenshot({ path: file, animations: "disabled", caret: "hide" });
    const sha256 = createHash("sha256").update(await readFile(file)).digest("hex");
    return `WIDE_SHOT ${JSON.stringify({
      viewport: viewportText(WIDE_VIEWPORT),
      view,
      orb,
      renderer,
      file,
      sha256,
      orbInsideSectionX: inside.ok,
    })}`;
  } finally {
    await context.close();
  }
}

async function runWide(procs: ChildProcess[], outDir: string): Promise<void> {
  if (!existsSync(DIST_INDEX)) {
    throw new PhoneError(`${DIST_INDEX} does not exist. Build first: pnpm -C apps/web build`);
  }
  const previewPort = await getFreePort();
  // No API server runs. The proxy of vite preview points to a closed port.
  const closedApiPort = await getFreePort();
  const previewUrl = `http://127.0.0.1:${previewPort}`;
  startPreview(previewPort, `http://127.0.0.1:${closedApiPort}`, procs);
  await waitForHttpOk(`${previewUrl}/`, 60_000);

  const browser = await chromium.launch({ headless: true });
  try {
    const foreign: string[] = [];
    const lines: string[] = [];
    for (const c of OVERFLOW_ORDER) {
      lines.push(await takeWideShot(browser, previewUrl, c.view, c.orb, outDir, foreign));
    }
    if (foreign.length > 0) {
      throw new PhoneError(`requests outside ${previewUrl}/: ${foreign.join(", ")}`);
    }
    for (const line of lines) {
      console.log(line);
    }
    console.log("Status: DONE");
  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------------------------------------------

function wideDirArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--wide-shots=")) {
      return path.resolve(a.slice("--wide-shots=".length));
    }
    if (a === "--wide-shots") {
      const next = argv[i + 1];
      if (!next) {
        throw new PhoneError("--wide-shots needs a folder");
      }
      return path.resolve(next);
    }
  }
  return null;
}

async function main(): Promise<void> {
  const procs: ChildProcess[] = [];
  let tempDir: string | null = null;
  let header = "=== Phone E2E Report ===";
  const stopAll = (): void => {
    for (const p of procs) {
      stopProcess(p);
    }
  };
  const timer = setTimeout(() => {
    console.log("Status: ERROR");
    console.log(`Reason: the run took more than ${HARD_LIMIT_MS / 1000} s`);
    stopAll();
    process.exit(2);
  }, HARD_LIMIT_MS);
  timer.unref();

  try {
    const wideDir = wideDirArg(process.argv.slice(2));
    if (wideDir !== null) {
      header = "=== Phone E2E Wide Shots ===";
      console.log(header);
      await runWide(procs, wideDir);
    } else {
      console.log(header);
      console.log(PASS_RULE_LINE);
      tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-phone-e2e-"));
      const pass = await runPhone(procs, tempDir);
      if (!pass) {
        process.exitCode = 1;
      }
    }
  } catch (err) {
    console.log("Status: ERROR");
    console.log(`Reason: ${err instanceof Error ? err.message : String(err)}`);
    if (!(err instanceof PhoneError) && err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    process.exitCode = 2;
  } finally {
    clearTimeout(timer);
    stopAll();
    if (tempDir !== null) {
      // The DB file can stay locked on Windows for a moment after the server stops.
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  // The children are stopped above. Exit, so that no open handle keeps the process alive.
  process.exit();
}

void main();
