import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { chromium } from "playwright";
import {
  type BenchRunArtifact,
  buildPooledBenchReport,
  renderBenchRunMarkdown,
  summarizeBenchRun,
} from "../../server/src/metrics/bench-report.js";
import {
  assembleGapped48kWav,
  buildDocsLatencyReportMarkdown,
  formatBenchTimestamp,
  parseBenchManifest,
  parseGroqQueueTimesFromLogs,
} from "./bench-helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const SERVER_ROOT = path.join(REPO_ROOT, "apps/server");
const FIXTURE_DIR = path.join(REPO_ROOT, "fixtures/audio/bench-20turns");
const OUT_DIR = path.join(REPO_ROOT, "handoff/out");
const REPORT_OUT_PATH = path.join(REPO_ROOT, "docs/latency-report.md");

const EXPECTED_TURNS = 20;

interface BenchProbeSnapshot {
  visitedStates: string[];
  turnMetricsCount: number;
  clientTurnMetricsCount: number;
  playbackDoneEvents: Array<{ turn_id: number; played_ms: number }>;
  interruptEvents: Array<{ turn_id: number; played_ms: number }>;
  callEndedReason: string | null;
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

function parseCliArgs(argv: readonly string[]): {
  readonly poolMode: boolean;
  readonly poolFiles: readonly string[];
  readonly outPath: string;
} {
  let poolMode = false;
  const poolFiles: string[] = [];
  let outPath = REPORT_OUT_PATH;

  for (const arg of argv) {
    if (arg === "--pool") {
      poolMode = true;
    } else if (arg.startsWith("--pool=")) {
      poolMode = true;
      const list = arg
        .slice("--pool=".length)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      poolFiles.push(...list);
    } else if (arg.startsWith("--out=")) {
      const raw = arg.slice("--out=".length).trim();
      if (raw.length > 0) {
        outPath = path.resolve(REPO_ROOT, raw);
      }
    } else if (arg.endsWith(".json")) {
      poolFiles.push(arg);
    }
  }
  return { poolMode, poolFiles, outPath };
}

async function runPoolMode(
  explicitFiles: readonly string[],
  outPath: string,
): Promise<void> {
  let files: string[];
  if (explicitFiles.length > 0) {
    files = explicitFiles.map((f) =>
      path.isAbsolute(f) ? f : path.resolve(REPO_ROOT, f),
    );
  } else {
    const entries = await readdir(OUT_DIR);
    files = entries
      .filter((name) => /^latency-bench-.*\.json$/.test(name))
      .sort()
      .slice(-3)
      .map((name) => path.join(OUT_DIR, name));
  }

  assert(
    files.length > 0,
    `No latency bench JSON files found in ${OUT_DIR}. Run pnpm bench first or pass --pool=file1.json,file2.json,file3.json.`,
  );

  const artifacts: BenchRunArtifact[] = [];
  for (const file of files) {
    const raw = JSON.parse(await readFile(file, "utf8")) as BenchRunArtifact;
    artifacts.push(raw);
  }

  const pooled = buildPooledBenchReport(artifacts);
  const md = buildDocsLatencyReportMarkdown(pooled);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${md}\n`, "utf8");

  console.log("=== Pooled Latency Bench Report ===");
  console.log(`Runs pooled:  ${pooled.runs.length} (${files.map((f) => path.basename(f)).join(", ")})`);
  console.log(`Total turns:  ${pooled.totalTurns} (PASS=${pooled.passedRuns}, FAILED=${pooled.failedRuns})`);
  console.log(
    `Server total: med=${pooled.all.total_ms.median?.toFixed(1) ?? "—"} ms, p90=${pooled.all.total_ms.p90?.toFixed(1) ?? "—"} ms`,
  );
  console.log(
    `Client total: med=${pooled.all.total_client_ms.median?.toFixed(1) ?? "—"} ms, p90=${pooled.all.total_client_ms.p90?.toFixed(1) ?? "—"} ms`,
  );
  console.log(`Written to:   ${outPath}`);
}

async function runSingleBench(): Promise<void> {
  const manifestPath = path.join(FIXTURE_DIR, "manifest.json");
  const manifestRaw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  const manifest = parseBenchManifest(manifestRaw);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-bench-e2e-"));
  let serverProc: ChildProcess | null = null;
  let previewProc: ChildProcess | null = null;

  try {
    const { wavBytes, totalDurationMs } = await assembleGapped48kWav({
      manifest,
      readClipBytes: async (file) =>
        new Uint8Array(await readFile(path.join(FIXTURE_DIR, file))),
    });
    const fakeMicWavPath = path.join(tempDir, "bench-20turns-48k.wav");
    await writeFile(fakeMicWavPath, wavBytes);

    const dbPath = path.join(tempDir, "bench-e2e.db");
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    const tsxCli = path.join(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
    serverProc = spawn(
      process.execPath,
      ["--env-file-if-exists=../../.env", tsxCli, "src/main.ts"],
      {
        cwd: SERVER_ROOT,
        env: {
          ...process.env,
          PORT: String(serverPort),
          HOST: "127.0.0.1",
          LOG_LEVEL: "info",
          VOICE_MODE: "agent",
          VOICE_ADAPTERS: "real",
          VAD_PROVIDER: "silero",
          DATABASE_PATH: dbPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let serverStdout = "";
    let serverStderr = "";
    serverProc.stdout?.on("data", (chunk: Buffer) => {
      serverStdout += chunk.toString();
    });
    serverProc.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString();
    });

    await waitForHttpOk(`${serverUrl}/healthz`, 20_000);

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

    await waitForHttpOk(`${previewUrl}/`, 15_000);

    const browser = await chromium.launch({
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${fakeMicWavPath}%noloop`,
      ],
    });

    let sessionId: string | null = null;
    let probeSnapshot: BenchProbeSnapshot = {
      visitedStates: [],
      turnMetricsCount: 0,
      clientTurnMetricsCount: 0,
      playbackDoneEvents: [],
      interruptEvents: [],
      callEndedReason: null,
    };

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
          turnMetricsCount: 0,
          clientTurnMetricsCount: 0,
          playbackDoneEvents: [],
          interruptEvents: [],
          callEndedReason: null,
        };
        window.__amadeusBench = probe;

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
                  if (!parsed || typeof parsed.type !== "string") return;
                  if (parsed.type === "state" && typeof parsed.state === "string") {
                    probe.visitedStates.push(parsed.state);
                  } else if (parsed.type === "turn_metrics") {
                    probe.turnMetricsCount += 1;
                  } else if (parsed.type === "call_ended" && typeof parsed.reason === "string") {
                    probe.callEndedReason = parsed.reason;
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
                  if (parsed.type === "playback_done") {
                    probe.playbackDoneEvents.push({
                      turn_id: parsed.turn_id,
                      played_ms: parsed.played_ms,
                    });
                  } else if (parsed.type === "interrupt") {
                    probe.interruptEvents.push({
                      turn_id: parsed.turn_id,
                      played_ms: parsed.played_ms,
                    });
                  } else if (parsed.type === "client_turn_metrics") {
                    probe.clientTurnMetricsCount += 1;
                  }
                }
              } catch {}
            }
            return super.send(data);
          }
        }
        window.WebSocket = WrappedWebSocket;
      })();`);

      await page.goto(previewUrl, { waitUntil: "networkidle" });
      await page.getByTestId("start-call-btn").click();
      await page.waitForSelector(
        '[data-testid="connection-status"][data-status="connected"]',
        { timeout: 20_000 },
      );
      await page.waitForSelector(
        '[data-testid="server-state"][data-state="LISTENING"]',
        { timeout: 20_000 },
      );

      const rawSessionId = (
        await page.getByTestId("session-id").textContent()
      )?.trim();
      assert(
        typeof rawSessionId === "string" && rawSessionId.length > 0,
        "Expected non-empty sessionId",
      );
      sessionId = rawSessionId;

      const waitBudgetMs = Math.round(totalDurationMs + 35_000);
      try {
        await page.waitForFunction(
          (expected: number) => {
            const probe = (
              window as unknown as { __amadeusBench?: BenchProbeSnapshot }
            ).__amadeusBench;
            const status = document
              .querySelector('[data-testid="connection-status"]')
              ?.getAttribute("data-status");
            const serverState = document
              .querySelector('[data-testid="server-state"]')
              ?.getAttribute("data-state");
            if (status === "disconnected") {
              return true;
            }
            return (
              (probe?.turnMetricsCount ?? 0) >= expected &&
              (probe?.clientTurnMetricsCount ?? 0) >= expected &&
              serverState === "LISTENING"
            );
          },
          EXPECTED_TURNS,
          { timeout: waitBudgetMs, polling: 250 },
        );
      } catch (err) {
        console.warn("Bench wait timed out before 20 turns:", String(err));
      }

      // Allow any in-flight client_turn_metrics WS message to reach the server before end_call.
      await page.waitForTimeout(400);

      probeSnapshot = await page.evaluate(
        () =>
          (window as unknown as { __amadeusBench?: BenchProbeSnapshot })
            .__amadeusBench ?? {
            visitedStates: [],
            turnMetricsCount: 0,
            clientTurnMetricsCount: 0,
            playbackDoneEvents: [],
            interruptEvents: [],
            callEndedReason: null,
          },
      );

      const connStatus = await page
        .getByTestId("connection-status")
        .getAttribute("data-status");
      if (connStatus === "connected") {
        await page.getByTestId("end-call-btn").click();
        await page.waitForSelector(
          '[data-testid="connection-status"][data-status="disconnected"]',
          { timeout: 10_000 },
        );
      }

      if (browserErrors.length > 0) {
        console.warn("Browser errors:", browserErrors);
      }
    } finally {
      await browser.close();
    }

    assert(
      typeof sessionId === "string" && sessionId.length > 0,
      "Missing sessionId after call",
    );
    const verifiedSessionId = sessionId;
    const sessionRes = await fetch(
      `${serverUrl}/sessions/${encodeURIComponent(verifiedSessionId)}`,
    );
    assert(
      sessionRes.status === 200,
      `Expected GET /sessions/${verifiedSessionId} 200, got ${sessionRes.status}`,
    );
    const sessionJson = GetSessionResponseSchema.parse(await sessionRes.json());
    const groqQueueTimesByTurn = parseGroqQueueTimesFromLogs(serverStdout);

    const now = new Date();
    const stamp = formatBenchTimestamp(now);
    const artifact: BenchRunArtifact = {
      version: 1,
      runId: stamp,
      timestampIso: now.toISOString(),
      sessionId: verifiedSessionId,
      endReason: sessionJson.session.end_reason,
      bargeInCount: probeSnapshot.interruptEvents.length,
      manifest,
      session: sessionJson,
      groqQueueTimesByTurn,
    };

    const summary = summarizeBenchRun(artifact);
    const markdown = renderBenchRunMarkdown(summary);

    await mkdir(OUT_DIR, { recursive: true });
    const jsonPath = path.join(OUT_DIR, `latency-bench-${stamp}.json`);
    const mdPath = path.join(OUT_DIR, `latency-bench-${stamp}.md`);
    await writeFile(jsonPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    await writeFile(mdPath, `${markdown}\n`, "utf8");

    console.log("=== 20-Turn Latency Bench Run ===");
    console.log(`Status:       ${summary.status}`);
    console.log(`Session ID:   ${sessionId}`);
    console.log(`Turns:        ${summary.turnCount} (ok=${summary.okCount}, bargeIn=${summary.bargeInCount})`);
    console.log(
      `Server total: med=${summary.all.total_ms.median?.toFixed(1) ?? "—"} ms, p90=${summary.all.total_ms.p90?.toFixed(1) ?? "—"} ms`,
    );
    console.log(
      `Client total: med=${summary.all.total_client_ms.median?.toFixed(1) ?? "—"} ms, p90=${summary.all.total_client_ms.p90?.toFixed(1) ?? "—"} ms`,
    );
    console.log(`JSON output:  ${jsonPath}`);
    console.log(`MD output:    ${mdPath}`);

    if (serverStderr.trim().length > 0) {
      console.warn("Server stderr:", serverStderr.trim());
    }
    if (previewStderr.trim().length > 0) {
      console.warn("Preview stderr:", previewStderr.trim());
    }

    if (summary.status === "FAILED") {
      console.error(`Run FAILED: ${summary.failureReasons.join("; ")}`);
      process.exitCode = 1;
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

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.poolMode) {
    await runPoolMode(cli.poolFiles, cli.outPath);
    return;
  }
  await runSingleBench();
}

main().catch((err: unknown) => {
  console.error("=== 20-Turn Latency Bench Run ===");
  console.error("Status: FAIL");
  console.error(err);
  process.exit(1);
});
