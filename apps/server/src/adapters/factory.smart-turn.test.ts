// TURN_DETECTOR=smart-turn in prepareAgentAdapters (run 20261228-1511-smartturn, subtask S4).
// Each test gives its env object and a createSmartTurnHost option with a fake worker. No test reads
// or changes process.env, and no test needs the real model file: the fake host examines a small temp file.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { SystemClock } from "../runtime/clock.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "../vad/turn-policy.js";
import {
  createFakeSmartTurnWorkers,
  fakeSmartTurnRunner,
  type FakeSmartTurnWorkers,
} from "./fakes/fake-smart-turn-worker.js";
import {
  type AdapterFactoryContext,
  type PreparedAgentAdapters,
  prepareAgentAdapters,
} from "./factory.js";
import { SMART_TURN_REPO_ROOT } from "./turn-detector/smart-turn-files.js";
import { SmartTurnWorkerHost } from "./turn-detector/smart-turn-host.js";
import { SmartTurnTurnDetectorAdapter } from "./turn-detector/smart-turn.js";
import { SileroVadAdapter } from "./vad/silero.js";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "factory-smart-turn-"));
const MODEL_PATH = path.join(tempDir, "fake-smart-turn.onnx");
const MODEL_BYTES = Buffer.from("fake Smart Turn model for the factory test\n", "utf8");
writeFileSync(MODEL_PATH, MODEL_BYTES);
const EXPECTED = {
  bytes: MODEL_BYTES.byteLength,
  sha256: createHash("sha256").update(MODEL_BYTES).digest("hex"),
};
const ABSENT_PATH = path.join(tempDir, "absent", "smart-turn-v3.2-cpu.onnx");

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const SMART_TURN_ENV: Readonly<Record<string, string>> = {
  VOICE_ADAPTERS: "fake",
  VAD_PROVIDER: "silero",
  TURN_DETECTOR: "smart-turn",
  SMART_TURN_MODEL_PATH: MODEL_PATH,
};

interface LogEntry {
  readonly level: "info" | "warn";
  readonly obj: unknown;
  readonly msg: string | undefined;
}

function createLogger(): {
  readonly logger: FastifyBaseLogger;
  readonly messages: (msg: string) => LogEntry[];
} {
  const entries: LogEntry[] = [];
  const logger = {
    level: "info",
    child: () => logger,
    trace: () => {},
    debug: () => {},
    info: (obj: unknown, msg?: string) => {
      entries.push({ level: "info", obj, msg });
    },
    warn: (obj: unknown, msg?: string) => {
      entries.push({ level: "warn", obj, msg });
    },
    error: () => {},
    fatal: () => {},
  } as unknown as FastifyBaseLogger;
  return { logger, messages: (msg) => entries.filter((entry) => entry.msg === msg) };
}

function contextOf(prepared: PreparedAgentAdapters, sessionId = "s-smart-turn"): AdapterFactoryContext {
  return {
    sessionId,
    clock: new SystemClock(),
    scheduler: new NodeTimerScheduler(),
    config: prepared.sessionConfig,
  };
}

/** A createSmartTurnHost option: a real host with fake workers. It records each call. */
function hostFactory(workers: FakeSmartTurnWorkers = createFakeSmartTurnWorkers()): {
  readonly create: (modelPath: string) => SmartTurnWorkerHost;
  readonly paths: string[];
  readonly hosts: SmartTurnWorkerHost[];
  readonly workers: FakeSmartTurnWorkers;
} {
  const paths: string[] = [];
  const hosts: SmartTurnWorkerHost[] = [];
  return {
    paths,
    hosts,
    workers,
    create: (modelPath) => {
      paths.push(modelPath);
      const host = new SmartTurnWorkerHost({ modelPath, expected: EXPECTED, createWorker: workers.createWorker });
      hosts.push(host);
      return host;
    },
  };
}

describe("TURN_DETECTOR=smart-turn in prepareAgentAdapters", () => {
  it("(a) no TURN_DETECTOR calls createSmartTurnHost 0 times and starts no worker", async () => {
    const factory = hostFactory();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({
      env: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", SMART_TURN_MODEL_PATH: ABSENT_PATH },
      logger,
      createSmartTurnHost: factory.create,
    });
    try {
      expect(prepared.turnDetector).toBe("off");
      const bundle = prepared.createAdapters(contextOf(prepared));
      expect("turnDetection" in bundle).toBe(false);
      await prepared.preloadModels();
      expect(factory.paths).toEqual([]);
      expect(factory.workers.handles).toHaveLength(0);
      expect(messages("smart_turn_model_missing")).toEqual([]);
      expect(messages("turn_detector_on")).toEqual([]);
    } finally {
      await prepared.close();
    }
    expect(factory.workers.handles).toHaveLength(0);
  }, 60_000);

  it('(b) smart-turn with the fake VAD writes turn_detector_needs_silero, creates no host and gives turnDetector "off"', async () => {
    const factory = hostFactory();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({
      env: { VOICE_ADAPTERS: "fake", TURN_DETECTOR: "smart-turn", SMART_TURN_MODEL_PATH: MODEL_PATH },
      logger,
      createSmartTurnHost: factory.create,
    });
    try {
      expect(prepared.turnDetector).toBe("off");
      expect(prepared.createAdapters(contextOf(prepared)).turnDetection).toBeUndefined();
      const warn = messages("turn_detector_needs_silero");
      expect(warn).toHaveLength(1);
      expect(warn[0]!.level).toBe("warn");
      expect(warn[0]!.obj).toEqual({ detector: "smart-turn", vad: "fake" });
      expect(messages("turn_detector_on")).toEqual([]);
      expect(messages("smart_turn_model_missing")).toEqual([]);
      expect(factory.paths).toEqual([]);
      expect(factory.workers.handles).toHaveLength(0);
    } finally {
      await prepared.close();
    }
  });

  it('(c) smart-turn with the Silero VAD writes turn_detector_on with the 7 present fields and model_path, and turnDetector is "smart-turn"', async () => {
    const factory = hostFactory();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({ env: { ...SMART_TURN_ENV }, logger, createSmartTurnHost: factory.create });
    try {
      expect(prepared.turnDetector).toBe("smart-turn");
      const on = messages("turn_detector_on");
      expect(on).toHaveLength(1);
      expect(on[0]!.level).toBe("info");
      expect(on[0]!.obj).toEqual({
        detector: "smart-turn",
        end_silence_ms: 550,
        complete_silence_ms: 550,
        incomplete_silence_ms: 550,
        complete_threshold: 0.7,
        incomplete_threshold: 0.3,
        score_timeout_ms: 300,
        model_path: path.resolve(MODEL_PATH),
      });
      expect(messages("turn_detector_needs_silero")).toEqual([]);
      expect(messages("smart_turn_model_missing")).toEqual([]);
      expect(factory.paths).toEqual([path.resolve(MODEL_PATH)]);

      const td = prepared.createAdapters(contextOf(prepared)).turnDetection;
      expect(td).toBeDefined();
      expect(td!.detector).toBeInstanceOf(SmartTurnTurnDetectorAdapter);
      expect(td!.detector.name).toBe("smart-turn");
      expect(td!.detector.capabilities.audio).toBe(true);
      expect(td!.policy).toEqual(DEFAULT_TURN_POLICY_CONFIG);
      expect(td!.scoreTimeoutMs).toBe(300);
      expect(td!.vadAdapter).toBeInstanceOf(SileroVadAdapter);
      // The log line is written at prepare time, not for each call. The host starts no worker before an open.
      expect(messages("turn_detector_on")).toHaveLength(1);
      expect(factory.workers.handles).toHaveLength(0);
    } finally {
      await prepared.close();
    }
  });

  it("(d) an absent model writes 1 warn line smart_turn_model_missing with model_path and download_command", async () => {
    const factory = hostFactory();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({
      env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: ABSENT_PATH },
      logger,
      createSmartTurnHost: factory.create,
    });
    try {
      expect(prepared.turnDetector).toBe("smart-turn");
      const missing = messages("smart_turn_model_missing");
      expect(missing).toHaveLength(1);
      expect(missing[0]!.level).toBe("warn");
      expect(missing[0]!.obj).toEqual({
        model_path: path.resolve(ABSENT_PATH),
        download_command: "pnpm -C apps/server model:smart-turn",
      });
      // The server still starts: preloadModels has no Smart Turn step.
      await expect(prepared.preloadModels()).resolves.toEqual(["silero-vad"]);
      // Each call gets a rejected open with turn_detector_error. The line is not written again.
      for (const id of ["s-absent-1", "s-absent-2"]) {
        const detector = prepared.createAdapters(contextOf(prepared, id)).turnDetection!.detector;
        await expect(detector.open()).rejects.toMatchObject({ stage: "vad", code: "turn_detector_error" });
      }
      expect(messages("smart_turn_model_missing")).toHaveLength(1);
      expect(factory.workers.handles).toHaveLength(0);
    } finally {
      await prepared.close();
    }
  }, 60_000);

  it("(e) 2 calls get 2 adapter objects on 1 host, and the host has 1 worker", async () => {
    const factory = hostFactory(createFakeSmartTurnWorkers({ runner: fakeSmartTurnRunner({ probability: 0.9 }) }));
    const prepared = prepareAgentAdapters({ env: { ...SMART_TURN_ENV }, createSmartTurnHost: factory.create });
    try {
      const first = prepared.createAdapters(contextOf(prepared, "s-call-1")).turnDetection!.detector;
      const second = prepared.createAdapters(contextOf(prepared, "s-call-2")).turnDetection!.detector;
      expect(first).toBeInstanceOf(SmartTurnTurnDetectorAdapter);
      expect(second).toBeInstanceOf(SmartTurnTurnDetectorAdapter);
      expect(second).not.toBe(first);
      expect(factory.hosts).toHaveLength(1);
      expect(factory.workers.handles).toHaveLength(0);

      const s1 = await first.open();
      const s2 = await second.open();
      for (const session of [s1, s2]) {
        session.startTurn(1);
        session.push?.(new Uint8Array(640));
        await expect(
          session.score({ turnId: 1, transcript: "", silenceMs: 32 }, new AbortController().signal),
        ).resolves.toBe(0.9);
      }
      expect(factory.workers.handles).toHaveLength(1);
      expect(factory.hosts[0]!.stats).toMatchObject({ verifications: 1, workerStarts: 1, workerAlive: true });
      await s1.close();
      await s2.close();
    } finally {
      await prepared.close();
    }
  });

  it("(f) prepared.close() posts shutdown to the fake worker, and stats.workerAlive is false after it", async () => {
    const factory = hostFactory();
    const prepared = prepareAgentAdapters({ env: { ...SMART_TURN_ENV }, createSmartTurnHost: factory.create });
    const session = await prepared.createAdapters(contextOf(prepared)).turnDetection!.detector.open();
    const host = factory.hosts[0]!;
    expect(host.stats.workerAlive).toBe(true);
    await session.close();
    await prepared.close();
    const handle = factory.workers.handles[0]!;
    expect(handle.posted.map((message) => message.type)).toContain("shutdown");
    expect(handle.exited).toBe(true);
    expect(handle.terminateCalls).toBe(0);
    expect(host.stats.workerAlive).toBe(false);
    // close() is idempotent.
    await expect(prepared.close()).resolves.toBeUndefined();
    expect(handle.posted.filter((message) => message.type === "shutdown")).toHaveLength(1);
  });

  it('(g) SMART_TURN_MODEL_PATH "x/m.onnx" gives path.resolve(SMART_TURN_REPO_ROOT, "x/m.onnx") to createSmartTurnHost', async () => {
    const factory = hostFactory();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({
      env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: "x/m.onnx" },
      logger,
      createSmartTurnHost: factory.create,
    });
    try {
      const want = path.resolve(SMART_TURN_REPO_ROOT, "x/m.onnx");
      expect(factory.paths).toEqual([want]);
      expect((messages("turn_detector_on")[0]!.obj as { model_path: string }).model_path).toBe(want);
    } finally {
      await prepared.close();
    }
  });

  it("text-rule creates no Smart Turn host", async () => {
    const factory = hostFactory();
    const prepared = prepareAgentAdapters({
      env: { ...SMART_TURN_ENV, TURN_DETECTOR: "text-rule" },
      createSmartTurnHost: factory.create,
    });
    try {
      expect(prepared.turnDetector).toBe("text-rule");
      expect(prepared.createAdapters(contextOf(prepared)).turnDetection!.detector.name).toBe("text-rule");
      expect(factory.paths).toEqual([]);
    } finally {
      await prepared.close();
    }
  });
});
