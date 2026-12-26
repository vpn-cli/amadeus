/**
 * Film grain e2e check (decision ui5-1): `pnpm -C apps/web test:e2e:grain`.
 *
 * The package script builds the web client, then this file serves the existing apps/web/dist with
 * vite preview only (no API server, no fake mic, no keys). Headless Chromium reads the computed style
 * of body::after on 3 views at 1440 x 900 and 390 x 844 and compares each locked value. It also shows
 * that the overlay adds no scroll width or height and takes no pointer event.
 *
 * Each page.evaluate callback uses anonymous inline expressions only (lesson L-24).
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

const VIEWS = [
  { name: "landing", path: "/", wait: '[data-testid="start-call-btn"]', control: "start-call-btn" },
  { name: "call", path: "/?mode=echo", wait: '[data-testid="start-call-btn"]', control: "start-call-btn" },
  {
    name: "inspector",
    path: "/?session=not-a-uuid",
    wait: '[data-testid="inspector-malformed-id"]',
    control: "inspector-close-btn",
  },
] as const;

/** The locked values of the owner. Chrome gives the locked `background-size: 200px` as "200px auto". */
const LOCKED = {
  zIndex: "9999",
  pointerEvents: "none",
  backgroundSize: "200px auto",
  position: "fixed",
} as const;
const DARK = { mixBlendMode: "screen", opacity: "0.09" } as const;
const LIGHT = { mixBlendMode: "multiply", opacity: "0.06" } as const;
const SVG_DATA_PREFIX = 'url("data:image/svg+xml,';
const TURBULENCE = {
  type: "fractalNoise",
  baseFrequency: "0.8",
  numOctaves: "3",
  stitchTiles: "stitch",
} as const;

const SETTLE_MS = 1500;
const STEP_TIMEOUT_MS = 10000;

interface Measurement {
  zIndex: string;
  pointerEvents: string;
  backgroundSize: string;
  mixBlendMode: string;
  opacity: string;
  position: string;
  backgroundImage: string;
  top: string;
  right: string;
  bottom: string;
  left: string;
  width: string;
  height: string;
  hiddenDisplay: string;
  scrollWidthWith: number;
  scrollWidthWithout: number;
  scrollHeightWith: number;
  scrollHeightWithout: number;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual(actual: string, expected: string, label: string): void {
  assert(actual === expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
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

function stopProcess(proc: ChildProcess | null): void {
  if (!proc || proc.killed) {
    return;
  }
  proc.kill("SIGTERM");
}

/**
 * Reads the computed style of body::after and the scroll size of the document with the overlay and
 * without it, in ONE synchronous evaluate, so that no frame of the page comes between the reads.
 */
async function measure(page: Page): Promise<Measurement> {
  return await page.evaluate(() => {
    const root = document.documentElement;
    const s = getComputedStyle(document.body, "::after");
    const values = {
      zIndex: s.zIndex,
      pointerEvents: s.pointerEvents,
      backgroundSize: s.backgroundSize,
      mixBlendMode: s.mixBlendMode,
      opacity: s.opacity,
      position: s.position,
      backgroundImage: s.backgroundImage,
      top: s.top,
      right: s.right,
      bottom: s.bottom,
      left: s.left,
      width: s.width,
      height: s.height,
    };
    const scrollWidthWith = root.scrollWidth;
    const scrollHeightWith = root.scrollHeight;
    const hide = document.createElement("style");
    hide.textContent = "body::after{display:none !important}";
    document.head.appendChild(hide);
    const hiddenDisplay = getComputedStyle(document.body, "::after").display;
    const scrollWidthWithout = root.scrollWidth;
    const scrollHeightWithout = root.scrollHeight;
    hide.remove();
    return {
      ...values,
      hiddenDisplay,
      scrollWidthWith,
      scrollWidthWithout,
      scrollHeightWith,
      scrollHeightWithout,
    };
  });
}

function checkMeasurement(
  m: Measurement,
  theme: { mixBlendMode: string; opacity: string },
  viewport: { width: number; height: number },
  label: string,
): void {
  assertEqual(m.zIndex, LOCKED.zIndex, `${label} zIndex`);
  assertEqual(m.pointerEvents, LOCKED.pointerEvents, `${label} pointerEvents`);
  assertEqual(m.backgroundSize, LOCKED.backgroundSize, `${label} backgroundSize`);
  assertEqual(m.mixBlendMode, theme.mixBlendMode, `${label} mixBlendMode`);
  assertEqual(m.opacity, theme.opacity, `${label} opacity`);
  assertEqual(m.position, LOCKED.position, `${label} position`);
  for (const side of ["top", "right", "bottom", "left"] as const) {
    assertEqual(m[side], "0px", `${label} ${side}`);
  }
  assertEqual(m.width, `${viewport.width}px`, `${label} overlay width`);
  assertEqual(m.height, `${viewport.height}px`, `${label} overlay height`);
  assert(
    m.backgroundImage.startsWith(SVG_DATA_PREFIX),
    `${label} backgroundImage: expected an SVG data URI, got ${JSON.stringify(m.backgroundImage.slice(0, 80))}`,
  );
  assertEqual(m.hiddenDisplay, "none", `${label} display of body::after with the overlay removed`);
  assert(
    m.scrollWidthWith === m.scrollWidthWithout,
    `${label} scrollWidth: ${m.scrollWidthWith} with the overlay, ${m.scrollWidthWithout} without it`,
  );
  assert(
    m.scrollHeightWith === m.scrollHeightWithout,
    `${label} scrollHeight: ${m.scrollHeightWith} with the overlay, ${m.scrollHeightWithout} without it`,
  );
}

function resultRow(
  m: Measurement,
  viewport: { width: number; height: number },
  view: string,
  theme: "dark" | "light",
): string {
  return `GRAIN_RESULT ${JSON.stringify({
    viewport: `${viewport.width}x${viewport.height}`,
    view,
    theme,
    zIndex: m.zIndex,
    pointerEvents: m.pointerEvents,
    backgroundSize: m.backgroundSize,
    mixBlendMode: m.mixBlendMode,
    opacity: m.opacity,
    position: m.position,
    backgroundImage: m.backgroundImage,
    scrollWidthWith: m.scrollWidthWith,
    scrollWidthWithout: m.scrollWidthWithout,
    scrollHeightWith: m.scrollHeightWith,
    scrollHeightWithout: m.scrollHeightWithout,
  })}`;
}

/** Shows that a click at the centre of the control gets to the control, not to the overlay. */
async function checkPointer(page: Page, testId: string, label: string): Promise<void> {
  const control = page.getByTestId(testId);
  await control.scrollIntoViewIfNeeded({ timeout: STEP_TIMEOUT_MS });
  await control.click({ trial: true, timeout: STEP_TIMEOUT_MS });
  const box = await control.boundingBox();
  assert(box !== null, `${label}: control ${testId} has no bounding box`);
  const hit = await page.evaluate(
    (arg) => {
      const target = document.querySelector(`[data-testid="${arg.testId}"]`);
      const el = document.elementFromPoint(arg.x, arg.y);
      return target !== null && el !== null && (el === target || target.contains(el));
    },
    { testId, x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  assert(hit, `${label}: elementFromPoint at the centre of ${testId} is not the control`);
}

function readTurbulence(backgroundImage: string): Record<keyof typeof TURBULENCE, string> {
  const m = /^url\("(.*)"\)$/s.exec(backgroundImage);
  assert(m !== null, "backgroundImage is not a url()");
  const uri = (m[1] ?? "").replace(/\\(["\\])/g, "$1");
  const svg = decodeURIComponent(uri.slice(uri.indexOf(",") + 1));
  const tag = /<feTurbulence\b[^>]*>/.exec(svg);
  assert(tag !== null, "the SVG data URI has no feTurbulence element");
  const attr = (name: string): string => {
    const found = new RegExp(`\\b${name}=(['"])([^'"]*)\\1`).exec(tag[0]);
    return found?.[2] ?? "";
  };
  return {
    type: attr("type"),
    baseFrequency: attr("baseFrequency"),
    numOctaves: attr("numOctaves"),
    stitchTiles: attr("stitchTiles"),
  };
}

async function openPage(
  browser: Browser,
  previewUrl: string,
  urlPath: string,
  waitSelector: string,
  options: Parameters<Browser["newContext"]>[0],
  foreign: string[],
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(options);
  context.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith(`${previewUrl}/`)) {
      foreign.push(url);
    }
  });
  const page = await context.newPage();
  await page.goto(`${previewUrl}${urlPath}`, { waitUntil: "networkidle" });
  await page.waitForSelector(waitSelector, { timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  return { context, page };
}

async function run(browser: Browser, previewUrl: string): Promise<string[]> {
  const caseLines: string[] = [];
  const rows: string[] = [];
  const foreign: string[] = [];
  let svgLine = "";
  let lightLine = "";
  let controlLine = "";

  for (const viewport of VIEWPORTS) {
    for (const view of VIEWS) {
      const label = `case=${view.name} viewport=${viewport.width}x${viewport.height}`;
      const { context, page } = await openPage(browser, previewUrl, view.path, view.wait, { viewport }, foreign);
      try {
        const m = await measure(page);
        checkMeasurement(m, DARK, viewport, label);
        await checkPointer(page, view.control, label);
        rows.push(resultRow(m, viewport, view.name, "dark"));
        caseLines.push(
          `case=${view.name} viewport=${viewport.width}x${viewport.height}` +
            ` zIndex=${m.zIndex} pointerEvents=${m.pointerEvents} backgroundSize=${m.backgroundSize}` +
            ` mixBlendMode=${m.mixBlendMode} opacity=${m.opacity} position=${m.position}` +
            ` overlay=${m.width.replace("px", "")}x${m.height.replace("px", "")}` +
            ` scrollWidth=${m.scrollWidthWith}/${m.scrollWidthWithout}` +
            ` scrollHeight=${m.scrollHeightWith}/${m.scrollHeightWithout}` +
            ` hit=${view.control}`,
        );

        if (view.name === "landing") {
          // Light theme: only data-theme="light" on html applies the light values (requirement 5).
          await page.evaluate(() => {
            document.documentElement.setAttribute("data-theme", "light");
          });
          const light = await measure(page);
          await page.evaluate(() => {
            document.documentElement.removeAttribute("data-theme");
          });
          checkMeasurement(light, LIGHT, viewport, `${label} theme=light`);
          rows.push(resultRow(light, viewport, view.name, "light"));
          const back = await measure(page);
          checkMeasurement(back, DARK, viewport, `${label} after theme=light`);
          lightLine = `light theme: mixBlendMode=${light.mixBlendMode} opacity=${light.opacity}`;

          if (viewport.width === 1440) {
            // Control: a wide overlay must change the scroll width, so the scroll check can find it.
            const wide = await page.evaluate(() => {
              const root = document.documentElement;
              const hide = document.createElement("style");
              hide.textContent = "body::after{display:none !important}";
              document.head.appendChild(hide);
              const without = root.scrollWidth;
              hide.remove();
              const big = document.createElement("style");
              big.textContent =
                "body::after{position:absolute !important;inset:auto !important;top:0 !important;" +
                "left:0 !important;width:150vw !important;height:1px !important}";
              document.head.appendChild(big);
              const widened = root.scrollWidth;
              big.remove();
              return { without, widened };
            });
            assert(
              wide.widened > wide.without,
              `control: a 150vw overlay did not change scrollWidth (${wide.without} -> ${wide.widened})`,
            );
            controlLine = `control: wide overlay scrollWidth ${wide.without} -> ${wide.widened}`;

            const t = readTurbulence(m.backgroundImage);
            for (const key of Object.keys(TURBULENCE) as (keyof typeof TURBULENCE)[]) {
              assertEqual(t[key], TURBULENCE[key], `feTurbulence ${key}`);
            }
            svgLine =
              `svg: feTurbulence type=${t.type} baseFrequency=${t.baseFrequency}` +
              ` numOctaves=${t.numOctaves} stitchTiles=${t.stitchTiles}`;
          }
        }
      } finally {
        await context.close();
      }
    }
  }

  // The page stays dark with an emulated light color scheme: no binding to prefers-color-scheme.
  const pcsViewport = VIEWPORTS[0];
  const { context, page } = await openPage(
    browser,
    previewUrl,
    "/",
    VIEWS[0].wait,
    { viewport: pcsViewport, colorScheme: "light" },
    foreign,
  );
  let pcsLine = "";
  try {
    const m = await measure(page);
    checkMeasurement(m, DARK, pcsViewport, "prefers-color-scheme light");
    pcsLine = `prefers-color-scheme light: mixBlendMode=${m.mixBlendMode} opacity=${m.opacity}`;
  } finally {
    await context.close();
  }

  assert(foreign.length === 0, `requests outside ${previewUrl}/: ${foreign.join(", ")}`);
  assert(svgLine !== "" && lightLine !== "" && controlLine !== "", "an extra check of landing did not run");

  return [
    "=== Film Grain E2E Report ===",
    ...caseLines,
    ...rows,
    svgLine,
    lightLine,
    pcsLine,
    controlLine,
    `foreign requests: ${foreign.length}`,
    "Status: PASS",
  ];
}

async function main(): Promise<number> {
  let previewProc: ChildProcess | null = null;
  let browser: Browser | null = null;
  let previewStderr = "";
  try {
    const previewPort = await getFreePort();
    // No API server runs. The proxy of vite preview points to a closed port, so no other local server answers.
    const closedApiPort = await getFreePort();
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");
    previewProc = spawn(
      process.execPath,
      [viteBin, "preview", "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"],
      {
        cwd: WEB_ROOT,
        env: { ...process.env, VITE_API_TARGET: `http://127.0.0.1:${closedApiPort}` },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    previewProc.stderr?.on("data", (chunk: Buffer) => {
      previewStderr += chunk.toString();
    });

    await waitForHttpOk(`${previewUrl}/`, 15000);
    browser = await chromium.launch({ headless: true });

    const report = await run(browser, previewUrl);
    for (const line of report) {
      console.log(line);
    }
    return 0;
  } catch (err) {
    console.error("=== Film Grain E2E Report ===");
    console.error("Status: FAIL");
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    if (previewStderr.trim().length > 0) {
      console.error("vite preview stderr:", previewStderr.trim());
    }
    return 1;
  } finally {
    if (browser) {
      await browser.close();
    }
    stopProcess(previewProc);
  }
}

void main().then((code) => {
  process.exit(code);
});
