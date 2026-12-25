// Locked test of subtask S2 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// Each test closes its app with app.close(): the onClose hook then stops the workers of the pool.
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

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

describe("buildApp and the Silero worker pool", () => {
  it("starts the pool in buildApp and stops it in app.close()", async () => {
    const log = jsonLog();
    const app = await buildApp({
      voiceMode: "agent",
      agentOptions: { env: { VAD_PROVIDER: "silero", VAD_WORKERS: "1" } },
      logger: log.logger,
    });
    try {
      const on = log.entries.filter((entry) => entry.msg === "vad_worker_pool_on");
      expect(on).toHaveLength(1);
      expect(on[0]?.workers).toBe(1);
      const preloaded = log.entries.filter((entry) => entry.msg === "models_preloaded");
      expect(preloaded).toHaveLength(1);
      expect(preloaded[0]?.models).toEqual(["silero-vad"]);
      expect(preloaded[0]?.load_ms).toEqual(expect.any(Number));
      expect(log.count("vad_worker_pool_closed")).toBe(0);
    } finally {
      await app.close();
    }
    const closed = log.entries.filter((entry) => entry.msg === "vad_worker_pool_closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]?.workers).toBe(1);
  }, 60_000);

  it("starts no pool in buildApp when VAD_WORKERS is absent", async () => {
    const log = jsonLog();
    const app = await buildApp({
      voiceMode: "agent",
      agentOptions: { env: { VAD_PROVIDER: "silero" } },
      logger: log.logger,
    });
    try {
      expect(log.count("vad_worker_pool_on")).toBe(0);
      expect(log.count("models_preloaded")).toBe(1);
    } finally {
      await app.close();
    }
    expect(log.count("vad_worker_pool_closed")).toBe(0);
  }, 60_000);
});
