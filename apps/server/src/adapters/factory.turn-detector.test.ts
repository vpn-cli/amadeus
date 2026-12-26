// The turn detector selection of prepareAgentAdapters (run 20261226-1012-turnrt, subtask S5).
// Each test gives its env object to prepareAgentAdapters. No test reads process.env or a .env file.
// Each test that makes a Silero pool closes it with prepared.close() before the test ends
// (see the comment above close() in vad/silero-pool.ts).
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { SystemClock } from "../runtime/clock.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "../vad/turn-policy.js";
import {
  type AdapterFactoryContext,
  type PreparedAgentAdapters,
  prepareAgentAdapters,
} from "./factory.js";
import { TextRuleTurnDetectorAdapter } from "./turn-detector/text-rule.js";
import { SileroWorkerPool } from "./vad/silero-pool.js";
import { SileroVadAdapter, SileroVadSegmenterAdapter } from "./vad/silero.js";

const REAL_MODEL_TEST_MS = 60_000;

const ACTIVE_ENV: Readonly<Record<string, string>> = {
  VOICE_ADAPTERS: "fake",
  VAD_PROVIDER: "silero",
  TURN_DETECTOR: "text-rule",
  TURN_COMPLETE_SILENCE_MS: "256",
  TURN_INCOMPLETE_SILENCE_MS: "1024",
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

function contextOf(prepared: PreparedAgentAdapters): AdapterFactoryContext {
  return {
    sessionId: "s-turn-detector",
    clock: new SystemClock(),
    scheduler: new NodeTimerScheduler(),
    config: prepared.sessionConfig,
  };
}

describe("TURN_DETECTOR in prepareAgentAdapters", () => {
  it("text-rule with the Silero VAD writes 1 log line turn_detector_on with the policy values", async () => {
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({ env: { ...ACTIVE_ENV }, logger });
    try {
      expect(prepared.turnDetector).toBe("text-rule");
      const on = messages("turn_detector_on");
      expect(on).toHaveLength(1);
      expect(on[0]!.level).toBe("info");
      expect(on[0]!.obj).toEqual({
        detector: "text-rule",
        end_silence_ms: 550,
        complete_silence_ms: 256,
        incomplete_silence_ms: 1024,
        complete_threshold: 0.7,
        incomplete_threshold: 0.3,
        score_timeout_ms: 300,
      });
      expect(messages("turn_detector_needs_silero")).toEqual([]);
      // The log line is written at prepare time, not for each call.
      prepared.createAdapters(contextOf(prepared));
      prepared.createAdapters(contextOf(prepared));
      expect(messages("turn_detector_on")).toHaveLength(1);
    } finally {
      await prepared.close();
    }
  });

  it(
    "text-rule with the Silero VAD gives each call turnDetection with the text rule, the policy and a real Silero VAD",
    async () => {
      const { logger } = createLogger();
      const prepared = prepareAgentAdapters({ env: { ...ACTIVE_ENV }, logger });
      try {
        const bundle = prepared.createAdapters(contextOf(prepared));
        // The VAD of the path with no detector stays as before.
        expect(bundle.vadAdapter).toBeInstanceOf(SileroVadSegmenterAdapter);
        const td = bundle.turnDetection;
        expect(td).toBeDefined();
        expect(td!.detector).toBeInstanceOf(TextRuleTurnDetectorAdapter);
        expect(td!.detector.name).toBe("text-rule");
        expect(td!.detector.capabilities.audio).toBe(false);
        expect(td!.policy).toEqual({
          ...DEFAULT_TURN_POLICY_CONFIG,
          completeSilenceMs: 256,
          incompleteSilenceMs: 1024,
        });
        expect(td!.policy.endSilenceMs).toBe(550);
        expect(td!.scoreTimeoutMs).toBe(300);
        expect(td!.vadAdapter).toBeInstanceOf(SileroVadAdapter);

        const session = await td!.vadAdapter.open();
        try {
          const probability = await session.probability(new Float32Array(512));
          expect(typeof probability).toBe("number");
          expect(probability).toBeGreaterThanOrEqual(0);
          expect(probability).toBeLessThanOrEqual(1);
        } finally {
          await session.close();
        }
      } finally {
        await prepared.close();
      }
    },
    REAL_MODEL_TEST_MS,
  );

  it("text-rule with no logger still gives turnDetection", async () => {
    const prepared = prepareAgentAdapters({
      env: { ...ACTIVE_ENV, TURN_DETECTOR_TIMEOUT_MS: "750" },
    });
    try {
      expect(prepared.turnDetector).toBe("text-rule");
      expect(prepared.createAdapters(contextOf(prepared)).turnDetection?.scoreTimeoutMs).toBe(750);
    } finally {
      await prepared.close();
    }
  });

  it("no TURN_DETECTOR and TURN_DETECTOR=off give no turnDetection and no log line turn_detector_on", async () => {
    const envs: ReadonlyArray<Record<string, string>> = [
      { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero" },
      { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", TURN_DETECTOR: "off" },
      { VOICE_ADAPTERS: "fake", TURN_DETECTOR: "off" },
    ];
    for (const env of envs) {
      const { logger, messages } = createLogger();
      const prepared = prepareAgentAdapters({ env, logger });
      try {
        expect(prepared.turnDetector).toBe("off");
        const bundle = prepared.createAdapters(contextOf(prepared));
        expect(bundle.turnDetection).toBeUndefined();
        expect("turnDetection" in bundle).toBe(false);
        expect(messages("turn_detector_on")).toEqual([]);
        expect(messages("turn_detector_needs_silero")).toEqual([]);
      } finally {
        await prepared.close();
      }
    }
  });

  it("text-rule with the fake VAD gives no turnDetection and 1 warn line turn_detector_needs_silero", async () => {
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({
      env: { VOICE_ADAPTERS: "fake", TURN_DETECTOR: "text-rule" },
      logger,
    });
    try {
      expect(prepared.turnDetector).toBe("off");
      expect(prepared.createAdapters(contextOf(prepared)).turnDetection).toBeUndefined();
      const warn = messages("turn_detector_needs_silero");
      expect(warn).toHaveLength(1);
      expect(warn[0]!.level).toBe("warn");
      expect(warn[0]!.obj).toEqual({ detector: "text-rule", vad: "fake" });
      expect(messages("turn_detector_on")).toEqual([]);
    } finally {
      await prepared.close();
    }
  });

  it("a wrong value or an invalid policy throws, so the server does not start", () => {
    expect(() =>
      prepareAgentAdapters({ env: { VOICE_ADAPTERS: "fake", TURN_DETECTOR: "smart-turn" } }),
    ).toThrow(/TURN_DETECTOR(?![A-Z_])/);
    expect(() =>
      prepareAgentAdapters({
        env: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", TURN_DETECTOR: "text-rule", TURN_COMPLETE_SILENCE_MS: "600" },
      }),
    ).toThrow(/^Invalid turn policy config:/);
    // The loader also examines the values when the detector is off.
    expect(() =>
      prepareAgentAdapters({ env: { VOICE_ADAPTERS: "fake", TURN_COMPLETE_SILENCE_MS: "600" } }),
    ).toThrow(/^Invalid turn policy config:/);
  });

  it("with VAD_WORKERS=1 the VAD of turnDetection is the Silero worker pool of the factory", async () => {
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({
      env: { ...ACTIVE_ENV, VAD_WORKERS: "1" },
      logger,
    });
    try {
      expect(prepared.vadWorkers).toBe(1);
      expect(prepared.turnDetector).toBe("text-rule");
      const first = prepared.createAdapters(contextOf(prepared)).turnDetection;
      const second = prepared.createAdapters(contextOf(prepared)).turnDetection;
      expect(first?.vadAdapter).toBeInstanceOf(SileroWorkerPool);
      // Each call uses the same pool.
      expect(second?.vadAdapter).toBe(first?.vadAdapter);
      expect(messages("turn_detector_on")).toHaveLength(1);
    } finally {
      await prepared.close();
    }
  });
});
