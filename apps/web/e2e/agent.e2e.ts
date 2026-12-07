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
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");

const FAKE_MIC_TARGET_RATE = 48000;
const EXPECTED_TURNS = 4;

interface E2eProbe {
  visitedStates: string[];
  playbackDoneEvents: Array<{ turn_id: number; played_ms: number }>;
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
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-agent-e2e-"));
  let serverProc: ChildProcess | null = null;
  let previewProc: ChildProcess | null = null;

  try {
    const fakeMicWavPath = await prepareFakeMicWav(tempDir);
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

      await page.addInitScript(`(() => {
        const probe = {
          visitedStates: [],
          playbackDoneEvents: [],
        };
        window.__amadeusE2e = probe;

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
                  }
                } catch {}
              }
            });
          }

          send(data) {
            if (typeof data === "string") {
              try {
                const parsed = JSON.parse(data);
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

      await page.getByTestId("start-call-btn").click();
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="connected"]',
        { timeout: 10000 },
      );
      await page.waitForSelector(
        '[data-testid="server-state"][data-state="LISTENING"]',
        { timeout: 10000 },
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
          { timeout: 30000, polling: 100 },
        );
      } catch (err) {
        const diag = await page.evaluate(() => ({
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
          probe: (window as unknown as { __amadeusE2e?: E2eProbe })
            .__amadeusE2e,
        }));
        console.error("E2E timeout diagnostics:", JSON.stringify(diag, null, 2));
        if (browserErrors.length > 0) {
          console.error("Browser errors:", browserErrors);
        }
        if (serverStderr.trim().length > 0) {
          console.error("Server stderr:", serverStderr.trim());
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
        () =>
          (window as unknown as { __amadeusE2e?: E2eProbe }).__amadeusE2e ?? {
            visitedStates: [],
            playbackDoneEvents: [],
          },
      );

      await page.getByTestId("end-call-btn").click();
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

      await page.getByTestId("view-transcript-btn").click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="session-transcript-item"]')
            .length >= 8,
        undefined,
        { timeout: 10000 },
      );

      const uiTranscriptCount = await page
        .getByTestId("session-transcript-item")
        .count();
      const uiMetricsCount = await page
        .getByTestId("session-metrics-row")
        .count();

      const sessionRes = await fetch(
        `${serverUrl}/sessions/${encodeURIComponent(sessionId!)}`,
      );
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
        `Client latencies:   ${sessionJson.metrics.map((m) => `t${m.turn_id}=${m.total_client_ms?.toFixed(1)}ms(${m.client_latency_source})`).join(", ")}`,
      );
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
