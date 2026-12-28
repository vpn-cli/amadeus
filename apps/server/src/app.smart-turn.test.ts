// buildApp with the Smart Turn config (run 20261228-1511-smartturn, subtask S4).
// Each test gives an env object in agentOptions and an absent temp model path. No test reads or
// changes process.env. Each test closes its app with app.close(): the onClose hook stops the workers.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "app-smart-turn-"));
const ABSENT_PATH = path.join(tempDir, "absent", "smart-turn-v3.2-cpu.onnx");

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function jsonLog(): {
  readonly entries: Array<Record<string, unknown>>;
  readonly logger: { level: string; stream: { write(chunk: string): void } };
  readonly count: (msg: string) => number;
} {
  const entries: Array<Record<string, unknown>> = [];
  return {
    entries,
    logger: {
      level: "info",
      stream: {
        write(chunk: string) {
          entries.push(JSON.parse(chunk) as Record<string, unknown>);
        },
      },
    },
    count: (msg) => entries.filter((entry) => entry.msg === msg).length,
  };
}

/** Rejects when the promise does not settle in ms. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle in ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("buildApp and the Smart Turn detector", () => {
  it("with TURN_DETECTOR unset and an absent model file, the app starts and closes with no smart_turn_model_missing line", async () => {
    const log = jsonLog();
    const app = await buildApp({
      voiceMode: "agent",
      agentOptions: { env: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", SMART_TURN_MODEL_PATH: ABSENT_PATH } },
      databasePath: ":memory:",
      webClientDir: null,
      summary: { enabled: false },
      logger: log.logger,
    });
    try {
      await app.ready();
      expect(log.count("smart_turn_model_missing")).toBe(0);
      expect(log.count("turn_detector_on")).toBe(0);
    } finally {
      await within(app.close(), 10_000, "app.close()");
    }
    expect(log.count("smart_turn_model_missing")).toBe(0);
  }, 60_000);

  it("with TURN_DETECTOR=smart-turn, the Silero VAD and an absent model file, the app starts, writes 1 smart_turn_model_missing line and closes", async () => {
    const log = jsonLog();
    const app = await buildApp({
      voiceMode: "agent",
      agentOptions: {
        env: {
          VOICE_ADAPTERS: "fake",
          VAD_PROVIDER: "silero",
          TURN_DETECTOR: "smart-turn",
          SMART_TURN_MODEL_PATH: ABSENT_PATH,
        },
      },
      databasePath: ":memory:",
      webClientDir: null,
      summary: { enabled: false },
      logger: log.logger,
    });
    try {
      await app.ready();
      const missing = log.entries.filter((entry) => entry.msg === "smart_turn_model_missing");
      expect(missing).toHaveLength(1);
      expect(missing[0]?.level).toBe(40);
      expect(missing[0]?.model_path).toBe(path.resolve(ABSENT_PATH));
      expect(missing[0]?.download_command).toBe("pnpm -C apps/server model:smart-turn");
      const on = log.entries.filter((entry) => entry.msg === "turn_detector_on");
      expect(on).toHaveLength(1);
      expect(on[0]?.detector).toBe("smart-turn");
      expect(on[0]?.model_path).toBe(path.resolve(ABSENT_PATH));
      // The models of the start: only Silero. The Smart Turn worker starts at the first open.
      const preloaded = log.entries.filter((entry) => entry.msg === "models_preloaded");
      expect(preloaded).toHaveLength(1);
      expect(preloaded[0]?.models).toEqual(["silero-vad"]);
    } finally {
      await within(app.close(), 10_000, "app.close()");
    }
    expect(log.count("smart_turn_model_missing")).toBe(1);
  }, 60_000);
});
