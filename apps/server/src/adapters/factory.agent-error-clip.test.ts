// Locked test of the verifier (run 20261227-0135-promptfix, subtask S1). Do not change it.
// "test-key" is a dummy value in an env object. The test makes the adapters only: no adapter
// gets a request, so no test sends a request to a provider.
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { prepareAgentAdapters } from "./factory.js";

interface LogCall {
  readonly level: string;
  readonly fields: unknown;
  readonly message: unknown;
}

function recordingLogger() {
  const calls: LogCall[] = [];
  const record =
    (level: string) =>
    (fields: unknown, message?: unknown): void => {
      calls.push({ level, fields, message });
    };
  const logger = {
    level: "info",
    child: () => logger,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
    silent: () => {},
  } as unknown as FastifyBaseLogger;
  return { logger, calls };
}

const DEEPGRAM_TTS = { TTS_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "test-key" } as const;

function bundleOf(prepared: ReturnType<typeof prepareAgentAdapters>) {
  const clock = new VirtualClock(1000);
  return prepared.createAdapters({
    sessionId: "s-agent-error-clip",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
}

const missingWarns = (calls: readonly LogCall[]) =>
  calls.filter((c) => c.level === "warn" && c.message === "agent_error_clip_missing");

describe("prepareAgentAdapters and the audio of the agent error clip", () => {
  it("(a) logs 1 warn agent_error_clip_missing when the Deepgram TTS has no agent error clip", () => {
    const rec = recordingLogger();
    const prepared = prepareAgentAdapters({
      env: { ...DEEPGRAM_TTS },
      logger: rec.logger,
      loadAgentErrorClip: () => undefined,
    });
    const warns = missingWarns(rec.calls);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.fields).toEqual({ file: "fallback-error.pcm" });
    expect(bundleOf(prepared).agentErrorClip).toBeUndefined();
  });

  it("(b) logs no warn and gives the clip to the bundle when the loader gives audio", () => {
    const rec = recordingLogger();
    const prepared = prepareAgentAdapters({
      env: { ...DEEPGRAM_TTS },
      logger: rec.logger,
      loadAgentErrorClip: () => new Uint8Array(4800),
    });
    expect(missingWarns(rec.calls)).toHaveLength(0);
    const bundle = bundleOf(prepared);
    expect(bundle.agentErrorClip).toBeDefined();
    expect(bundle.agentErrorClip!.byteLength).toBe(4800);
  });

  it("(c) does not call the loader and logs no warn with the fake TTS", () => {
    const rec = recordingLogger();
    const loader = vi.fn((): Uint8Array | undefined => undefined);
    const prepared = prepareAgentAdapters({ env: {}, logger: rec.logger, loadAgentErrorClip: loader });
    bundleOf(prepared);
    expect(loader).toHaveBeenCalledTimes(0);
    expect(missingWarns(rec.calls)).toHaveLength(0);
  });
});
