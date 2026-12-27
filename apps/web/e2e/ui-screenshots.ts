/**
 * UI screenshots for design review. Echo mode and a fake microphone only: no provider keys.
 * Usage: pnpm --filter @amadeus/web build && tsx e2e/ui-screenshots.ts <outDir>
 * The orb uses `?orb=webgl` so that headless Chrome (SwiftShader) shows the WebGL orb.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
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
import { chromium, type Page } from "playwright";
import { endCallSafely } from "./call-end.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");
const VIEWPORT = { width: 1440, height: 900 };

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
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttpOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function prepareFakeMicWav(tempDir: string): Promise<string> {
  const parsed = parseWav(new Uint8Array(await readFile(FIXTURE_WAV)));
  if (parsed.channels !== 1 || !(parsed.samples instanceof Int16Array)) {
    throw new Error("Expected a mono PCM16 fixture");
  }
  const resampler = createResampler({ inputRate: parsed.sampleRate, outputRate: 48000 });
  const out = float32ToInt16(resampler.process(int16ToFloat32(parsed.samples)));
  const outPath = path.join(tempDir, "mic-48k.wav");
  await writeFile(outPath, encodePcm16Wav(out, 48000, 1));
  return outPath;
}

async function settle(page: Page, ms: number): Promise<void> {
  await page.waitForTimeout(ms);
}

async function main(): Promise<void> {
  const outDir = path.resolve(process.argv[2] ?? path.join(REPO_ROOT, "handoff/out/ui"));
  await mkdir(outDir, { recursive: true });
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-ui-shots-"));
  const procs: ChildProcess[] = [];
  const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
  const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");

  try {
    const micWav = await prepareFakeMicWav(tempDir);
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    procs.push(
      spawn(process.execPath, [tsxCli, "src/main.ts"], {
        cwd: SERVER_ROOT,
        env: {
          ...process.env,
          PORT: String(serverPort),
          HOST: "127.0.0.1",
          LOG_LEVEL: "warn",
          VOICE_ADAPTERS: "fake",
          DATABASE_PATH: path.join(tempDir, "shots.db"),
        },
        stdio: "ignore",
      }),
    );
    await waitForHttpOk(`${serverUrl}/healthz`, 30000);

    procs.push(
      spawn(
        process.execPath,
        [viteBin, "preview", "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"],
        { cwd: WEB_ROOT, env: { ...process.env, VITE_API_TARGET: serverUrl }, stdio: "ignore" },
      ),
    );
    await waitForHttpOk(`${previewUrl}/`, 30000);

    const browser = await chromium.launch({
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${micWav}`,
      ],
    });
    const files: string[] = [];
    const shot = async (page: Page, name: string): Promise<void> => {
      const file = path.join(outDir, name);
      await page.screenshot({ path: file });
      files.push(file);
    };

    try {
      // Landing page: top, middle and end.
      const landing = await (await browser.newContext({ viewport: VIEWPORT })).newPage();
      await landing.goto(`${previewUrl}/?orb=webgl`, { waitUntil: "networkidle" });
      await settle(landing, 1500);
      const renderer = await landing.getByTestId("orb").getAttribute("data-renderer");
      await shot(landing, "landing-top.png");

      // Pointer interaction: the eyes follow the pointer, and a click pokes the orb.
      await landing.mouse.move(120, 120);
      await settle(landing, 600);
      await shot(landing, "landing-look.png");
      const orbBox = await landing.getByTestId("orb").boundingBox();
      if (orbBox) {
        await landing.mouse.click(orbBox.x + orbBox.width / 2, orbBox.y + orbBox.height / 2);
        await settle(landing, 180);
        await shot(landing, "landing-poke.png");

        // Press and drag: the jelly stretches toward the pointer.
        await settle(landing, 1500);
        const cx = orbBox.x + orbBox.width * 0.62;
        const cy = orbBox.y + orbBox.height / 2;
        await landing.mouse.move(cx, cy);
        await landing.mouse.down();
        await landing.mouse.move(cx + 170, cy - 60, { steps: 8 });
        await settle(landing, 500);
        await shot(landing, "landing-drag.png");
        await landing.mouse.up();
        await settle(landing, 120);
        await shot(landing, "landing-drag-release.png");
      }

      // A hover on the start button excites the orb.
      await landing.getByTestId("start-call-btn").hover();
      await settle(landing, 700);
      await shot(landing, "landing-excited.png");

      await landing.getByTestId("pipeline-step-llm").scrollIntoViewIfNeeded();
      await settle(landing, 1800);
      await shot(landing, "landing-middle.png");

      await landing.getByTestId("landing-cta").scrollIntoViewIfNeeded();
      await settle(landing, 1800);
      await shot(landing, "landing-end.png");

      // Call screen: idle, then listening (echo mode, fake mic).
      const callPage = await (await browser.newContext({ viewport: VIEWPORT })).newPage();
      await callPage.goto(`${previewUrl}/?mode=echo&orb=webgl`, { waitUntil: "networkidle" });
      await settle(callPage, 1200);
      await shot(callPage, "call-idle.png");
      await callPage.getByTestId("start-call-btn").click();
      await callPage.waitForSelector('[data-testid="server-state"][data-state="LISTENING"]', {
        timeout: 15000,
      });
      await settle(callPage, 1500);
      await shot(callPage, "call-listening.png");
      await endCallSafely(callPage, 10_000);

      // Reduced motion: landing page top.
      const reduced = await (
        await browser.newContext({ viewport: VIEWPORT, reducedMotion: "reduce" })
      ).newPage();
      await reduced.goto(`${previewUrl}/?orb=webgl`, { waitUntil: "networkidle" });
      await settle(reduced, 1200);
      const reducedFlag = await reduced.getByTestId("orb").getAttribute("data-reduced-motion");
      await shot(reduced, "landing-reduced-motion.png");

      // Default renderer choice in headless Chrome (no override).
      const auto = await (await browser.newContext({ viewport: VIEWPORT })).newPage();
      await auto.goto(`${previewUrl}/`, { waitUntil: "networkidle" });
      await settle(auto, 1200);
      const autoRenderer = await auto.getByTestId("orb").getAttribute("data-renderer");
      await shot(auto, "landing-top-auto-renderer.png");

      console.log(
        JSON.stringify(
          {
            files: files.map((f) => path.basename(f)),
            rendererWithOverride: renderer,
            rendererAuto: autoRenderer,
            reducedMotion: reducedFlag,
          },
          null,
          2,
        ),
      );
    } finally {
      await browser.close();
    }
  } finally {
    for (const p of procs) {
      p.kill("SIGTERM");
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
