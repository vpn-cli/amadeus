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
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");

const FAKE_MIC_TARGET_RATE = 48000;
const CALL_DURATION_MS = 5000;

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

async function prepareFakeMicWav(tempDir: string): Promise<string> {
  const raw = new Uint8Array(await readFile(FIXTURE_WAV));
  const parsed = parseWav(raw);
  assert(
    parsed.channels === 1 && parsed.samples instanceof Int16Array,
    `Expected mono PCM16 WAV in ${FIXTURE_WAV}`,
  );

  let outSamples: Int16Array;
  if (parsed.sampleRate === FAKE_MIC_TARGET_RATE) {
    outSamples = parsed.samples;
  } else {
    const floatIn = int16ToFloat32(parsed.samples);
    const resampler = createResampler({
      inputRate: parsed.sampleRate,
      outputRate: FAKE_MIC_TARGET_RATE,
    });
    const floatOut = resampler.process(floatIn);
    outSamples = float32ToInt16(floatOut);
  }

  const outWav = encodePcm16Wav(outSamples, FAKE_MIC_TARGET_RATE, 1);
  const outPath = path.join(tempDir, "speech-normal-48k.wav");
  await writeFile(outPath, outWav);
  return outPath;
}

function stopProcess(proc: ChildProcess | null): void {
  if (!proc || proc.killed) {
    return;
  }
  proc.kill("SIGTERM");
}

async function main(): Promise<void> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-web-e2e-"));
  let serverProc: ChildProcess | null = null;
  let previewProc: ChildProcess | null = null;

  try {
    const fakeMicWavPath = await prepareFakeMicWav(tempDir);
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
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let serverStderr = "";
    serverProc.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString();
    });

    await waitForHttpOk(`${serverUrl}/healthz`, 15000);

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

    await waitForHttpOk(`${previewUrl}/`, 15000);

    const browser = await chromium.launch({
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${fakeMicWavPath}`,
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

      await page.goto(`${previewUrl}/?mode=echo`, { waitUntil: "networkidle" });

      const initialMuteText = await page
        .getByTestId("mute-toggle-btn")
        .textContent();
      assert(
        initialMuteText?.trim() === "Unmute Echo Output",
        `Expected echoMode to start muted, got "${initialMuteText}"`,
      );

      await page.getByTestId("start-call-btn").click();
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="connected"]',
        { timeout: 10000 },
      );
      await page.waitForSelector(
        '[data-testid="server-state"][data-state="LISTENING"]',
        { timeout: 10000 },
      );

      await page.waitForTimeout(CALL_DURATION_MS);

      const framesSentText = (
        await page.getByTestId("frames-sent").textContent()
      )?.trim();
      const captureSeqGapsText = (
        await page.getByTestId("capture-seq-gaps").textContent()
      )?.trim();
      const preReadyDroppedText = (
        await page.getByTestId("pre-ready-dropped").textContent()
      )?.trim();
      const startDelayText = (
        await page.getByTestId("start-delay-ms").textContent()
      )?.trim();
      const driftText = (
        await page.getByTestId("drift-frames").textContent()
      )?.trim();
      const playbackFramesText = (
        await page.getByTestId("playback-frames").textContent()
      )?.trim();
      const playbackGapsText = (
        await page.getByTestId("playback-seq-gaps").textContent()
      )?.trim();
      const playbackPlayedText = (
        await page.getByTestId("playback-played-ms").textContent()
      )?.trim();
      const underrunsOverflowsText = (
        await page.getByTestId("playback-underruns-overflows").textContent()
      )?.trim();
      const rmsDbText = (
        await page.getByTestId("playback-rms-db").textContent()
      )?.trim();
      const wsBufferedText = (
        await page.getByTestId("ws-buffered-amount").textContent()
      )?.trim();

      await page.getByTestId("end-call-btn").click();
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="disconnected"]',
        { timeout: 10000 },
      );
      const endReasonText = (
        await page.getByTestId("end-reason").textContent()
      )?.trim();

      const framesSent = Number(framesSentText ?? "0");
      const captureSeqGaps = Number(captureSeqGapsText ?? "-1");
      const playbackFrames = Number(playbackFramesText ?? "0");
      const playbackGapsMatch = playbackGapsText?.match(/^(\d+)\s*\/\s*(\d+)$/);
      const playbackSeqGaps = playbackGapsMatch
        ? Number(playbackGapsMatch[1])
        : -1;
      const playedMatch = playbackPlayedText?.match(/([\d.]+)\s*ms$/);
      const playbackPlayedMs = playedMatch ? Number(playedMatch[1]) : 0;
      const rmsMatch = rmsDbText?.match(/\/\s*([-\d.]+)\s*dBFS$/);
      const maxWindowRmsDb = rmsMatch ? Number(rmsMatch[1]) : -Infinity;
      const startDelayMatch = startDelayText?.match(/([-\d.]+)\s*ms$/);
      const startDelayMs = startDelayMatch ? Number(startDelayMatch[1]) : NaN;
      const driftMatch = (driftText ?? "").match(
        /^([-\d]+)\s+frames\s+\(([-\d]+)\s*\/\s*([-\d]+)\)$/,
      );

      assert(
        browserErrors.length === 0,
        `Browser errors:\n${browserErrors.join("\n")}`,
      );
      assert(framesSent > 100, `Expected framesSent > 100, got ${framesSent}`);
      assert(
        captureSeqGaps === 0,
        `Expected captureSeqGaps === 0, got ${captureSeqGaps}`,
      );
      assert(
        playbackFrames > 100,
        `Expected playbackFrames > 100, got ${playbackFrames}`,
      );
      assert(
        playbackSeqGaps === 0,
        `Expected playbackSeqGaps === 0, got ${playbackSeqGaps}`,
      );
      assert(
        playbackPlayedMs > 0,
        `Expected playbackPlayedMs > 0, got ${playbackPlayedMs}`,
      );
      assert(
        Number.isFinite(maxWindowRmsDb) && maxWindowRmsDb > -40,
        `Expected maxWindowRmsDb > -40 dBFS, got ${rmsDbText}`,
      );
      assert(
        Number.isFinite(startDelayMs),
        `Expected valid startDelayMs, got ${startDelayText}`,
      );
      assert(
        driftMatch !== null,
        `Expected drift min/max numbers, got "${driftText}"`,
      );
      assert(
        endReasonText === "user_end_call",
        `Expected endReason user_end_call, got "${endReasonText}"`,
      );

      console.log("=== Web Client Echo E2E Report ===");
      console.log("Status:             PASS");
      console.log(`Fixture:            ${FIXTURE_WAV}`);
      console.log(`Frames sent:        ${framesSent}`);
      console.log(`Capture seq gaps:   ${captureSeqGaps}`);
      console.log(`Pre-ready dropped:  ${preReadyDroppedText}`);
      console.log(`Start delay:        ${startDelayMs.toFixed(1)} ms`);
      console.log(
        `Drift frames:       cur=${driftMatch[1]} min=${driftMatch[2]} max=${driftMatch[3]}`,
      );
      console.log(`Playback frames:    ${playbackFrames}`);
      console.log(`Playback seq gaps:  ${playbackSeqGaps}`);
      console.log(`Playback played:    ${playbackPlayedMs.toFixed(1)} ms`);
      console.log(`Underruns/overflow: ${underrunsOverflowsText}`);
      console.log(`Max 200ms RMS:      ${maxWindowRmsDb.toFixed(1)} dBFS`);
      console.log(`WS bufferedAmount:  ${wsBufferedText}`);
      console.log(`End reason:         ${endReasonText}`);

      if (serverStderr.trim().length > 0) {
        console.warn("Server stderr:", serverStderr.trim());
      }
      if (previewStderr.trim().length > 0) {
        console.warn("Preview stderr:", previewStderr.trim());
      }
    } finally {
      await browser.close();
    }
  } finally {
    stopProcess(previewProc);
    stopProcess(serverProc);
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error("=== Web Client Echo E2E Report ===");
  console.error("Status: FAIL");
  console.error(err);
  process.exit(1);
});
