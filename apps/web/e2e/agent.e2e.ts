import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import type { Page } from "playwright";
import {
  assert,
  assertSessionReadyBefore,
  clickWhenEnabled,
  collectBrowserErrors,
  getFreePort,
  launchFakeMicBrowser,
  PAGE_READ_TIMEOUT_MS,
  parseLabels,
  printFailureTimeline,
  printServiceFailures,
  PROBE_INIT_SCRIPT,
  readProbe,
  REPO_ROOT,
  startAgentServer,
  startPreview,
  stopProcess,
  withTimeout,
  writeFakeMicWav,
  type E2eProbe,
  type ServiceProcess,
} from "./agent-harness.js";

const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");
const FIXTURE_LABELS = path.join(
  REPO_ROOT,
  "fixtures/audio/speech-normal.labels.txt",
);

const EXPECTED_TURNS = 4;

// The fake mic file holds each labeled utterance one time, with digital
// silence around it. The silence before the first utterance lets
// session_ready arrive before any speech. The gaps let each reply finish
// long before the next utterance, so the client VAD never barges in. The
// recording's room noise between utterances is not in the file, so it
// cannot open an extra VAD segment. Chromium plays the file one time
// (%noloop), so no turn can start after the last utterance.
// agent-room-noise.e2e.ts tests that room noise alone opens no turn.
const CLIP_PAD_MS = 100;
const LEADING_SILENCE_MS = 5000;
const GAP_SILENCE_MS = 3000;
const TRAILING_SILENCE_MS = 3000;
const TURNS_TIMEOUT_MS = 45000;

interface FakeMicInput {
  readonly wavPath: string;
  // Start and end of each clip, in ms from the start of the file.
  readonly clipWindowsMs: ReadonlyArray<readonly [number, number]>;
}

async function prepareFakeMicWav(tempDir: string): Promise<FakeMicInput> {
  const raw = new Uint8Array(await readFile(FIXTURE_WAV));
  const parsed = parseWav(raw);
  const source = parsed.samples;
  assert(
    parsed.channels === 1 && source instanceof Int16Array,
    `Expected mono PCM16 WAV in ${FIXTURE_WAV}`,
  );
  const labels = parseLabels(await readFile(FIXTURE_LABELS, "utf8"), FIXTURE_LABELS);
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

  const outPath = path.join(tempDir, "speech-normal-utterances-48k.wav");
  await writeFakeMicWav(composite, rate, outPath);
  return { wavPath: outPath, clipWindowsMs };
}

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-agent-e2e-"));
  // Filled when each process starts, so the failure output can describe it.
  const services: { server?: ServiceProcess; preview?: ServiceProcess } = {};

  try {
    const fakeMic = await prepareFakeMicWav(tempDir);
    const dbPath = path.join(tempDir, "agent-e2e.db");
    const serverPort = await getFreePort();
    const previewPort = await getFreePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const previewUrl = `http://127.0.0.1:${previewPort}`;

    await startAgentServer({
      port: serverPort,
      dbPath,
      startedAtMs,
      onStart: (service) => (services.server = service),
    });
    await startPreview({
      port: previewPort,
      serverUrl,
      startedAtMs,
      onStart: (service) => (services.preview = service),
    });

    const browser = await launchFakeMicBrowser(fakeMic.wavPath);

    let pageForDiagnostics: Page | null = null;
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      pageForDiagnostics = page;
      const browserErrors = collectBrowserErrors(page);

      await page.addInitScript(PROBE_INIT_SCRIPT);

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

      const firstClipStartMs = fakeMic.clipWindowsMs[0]![0];
      const sessionReadyDelayMs = await assertSessionReadyBefore(
        page,
        firstClipStartMs,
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

      const probe = await readProbe(page);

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

      await clickWhenEnabled(page, "view-transcript-btn");
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="session-transcript-item"]')
            .length >= 8,
        undefined,
        { timeout: 10000, polling: 100 },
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
      console.log(
        `session_ready:      ${sessionReadyDelayMs.toFixed(0)} ms after the mic opened (first clip at ${firstClipStartMs} ms)`,
      );

      const serverStderr = services.server?.stderr() ?? "";
      const previewStderr = services.preview?.stderr() ?? "";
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
    printServiceFailures(services);
    throw err;
  } finally {
    await Promise.all([
      stopProcess(services.preview?.proc ?? null),
      stopProcess(services.server?.proc ?? null),
    ]);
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
