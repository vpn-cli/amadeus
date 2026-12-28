import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSummaryLlmAdapter } from "../adapters/factory.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions } from "../agent/handler.js";
import { buildApp, getCallSummarizer } from "../app.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S1. With CALL_SUMMARY_PROVIDER=local and a host of
 * LOCAL_LLM_BASE_URL that is not a loopback address, the start logs 1 warning, and the server starts.
 * No test needs a key, and no test sends a request or opens a socket to the URL.
 */

const WARN_MSG = "call_summary_host_not_loopback";
const DETAIL = "The call text of each summary goes to this host.";
const MODEL = "qwen3-4b-instruct-2507";
const START_TIMEOUT_MS = 30_000;

interface LogCall {
  readonly level: string;
  readonly fields: unknown;
  readonly message: unknown;
}

/** A logger that keeps each call (the pattern of adapters/factory.action.test.ts). */
function recordingLogger(): { readonly logger: FastifyBaseLogger; readonly calls: LogCall[] } {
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

function summaryWarnings(calls: readonly LogCall[]): LogCall[] {
  return calls.filter((call) => call.message === WARN_MSG);
}

function makeLocal(env: Record<string, string | undefined>): LogCall[] {
  const rec = recordingLogger();
  createSummaryLlmAdapter({
    model: MODEL,
    provider: "local",
    scheduler: new VirtualTimerScheduler(new VirtualClock()),
    env,
    logger: rec.logger,
  });
  return rec.calls;
}

describe("createSummaryLlmAdapter: the warning for a local summary host that is not loopback", () => {
  it.each([
    ["http://192.168.1.20:8081/v1", "192.168.1.20"],
    ["https://llm.example.com/v1", "llm.example.com"],
  ])("%s gives exactly 1 warn call with the host and no URL", (url, host) => {
    const calls = makeLocal({ LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: url });
    const warnings = summaryWarnings(calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.level).toBe("warn");
    expect(warnings[0]?.fields).toEqual({ host, detail: DETAIL });
  });

  it.each(["http://127.0.0.1:8081/v1", "http://localhost:8081/v1", "http://[::1]:8081/v1"])(
    "%s (loopback) gives 0 warn calls",
    (url) => {
      const calls = makeLocal({ LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: url });
      expect(summaryWarnings(calls)).toEqual([]);
    },
  );

  it("the provider groq with a LAN LOCAL_LLM_BASE_URL gives 0 warn calls", () => {
    const rec = recordingLogger();
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      provider: "groq",
      scheduler: new VirtualTimerScheduler(new VirtualClock()),
      env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", LOCAL_LLM_BASE_URL: "http://192.168.1.20:8081/v1" },
      logger: rec.logger,
    });
    expect(adapter.name).toBe("groq");
    expect(summaryWarnings(rec.calls)).toEqual([]);
  });

  it.each([{ LLM_PROVIDER: "fake" }, { VOICE_ADAPTERS: "demo" }])(
    "the fake and demo selections (%j) with the provider local and a LAN URL give 0 warn calls",
    (selection) => {
      const rec = recordingLogger();
      const adapter = createSummaryLlmAdapter({
        model: MODEL,
        provider: "local",
        scheduler: new VirtualTimerScheduler(new VirtualClock()),
        env: { ...selection, LOCAL_LLM_BASE_URL: "http://192.168.1.20:8081/v1" },
        logger: rec.logger,
      });
      expect(adapter.name).toBe("fake-llm");
      expect(summaryWarnings(rec.calls)).toEqual([]);
    },
  );

  it("does not throw for a host that is not loopback, and gives the local adapter", () => {
    const rec = recordingLogger();
    const adapter = createSummaryLlmAdapter({
      model: MODEL,
      provider: "local",
      scheduler: new VirtualTimerScheduler(new VirtualClock()),
      env: { LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: "http://10.0.0.5:8081/v1" },
      logger: rec.logger,
    });
    expect(adapter.name).toBe("local");
    expect(summaryWarnings(rec.calls)).toHaveLength(1);
  });
});

type CreateAdapters = NonNullable<AgentHandlerOptions["createAdapters"]>;

/** Fake call adapters: the app then does not prepare the real call adapters. */
const createAdapters: CreateAdapters = ({ scheduler }) => ({
  vadAdapter: new FakeVadAdapter({ labels: [] }),
  sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello." }),
  llmAdapters: [new FakeLlmAdapter({ scheduler })],
  ttsAdapter: new FakeTtsAdapter({ scheduler }),
  toolExecutor: new FakeToolExecutor({ scheduler }),
});

interface LogRecord {
  readonly level?: unknown;
  readonly msg?: unknown;
  readonly host?: unknown;
}

describe("the server start with CALL_SUMMARY_PROVIDER=local", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The env stubs of summary/summary-local.test.ts, with the given LOCAL_LLM_BASE_URL. */
  function stubLocalSummary(baseUrl: string): void {
    vi.stubEnv("VOICE_ADAPTERS", "fake");
    vi.stubEnv("LLM_PROVIDER", "groq");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("CALL_SUMMARY", "on");
    vi.stubEnv("CALL_SUMMARY_PROVIDER", "local");
    vi.stubEnv("CALL_SUMMARY_MODEL", MODEL);
    vi.stubEnv("LOCAL_LLM_BASE_URL", baseUrl);
  }

  /** Starts the app with a logger that keeps each JSON log line, and gives the records and the health status. */
  async function start(): Promise<{ readonly records: LogRecord[]; readonly health: number; readonly summarizer: boolean }> {
    const lines: string[] = [];
    const app = await buildApp({
      logger: { level: "info", stream: { write: (line: string) => lines.push(line) } },
      databasePath: ":memory:",
      agentOptions: { createAdapters },
    });
    let health = 0;
    let summarizer = false;
    try {
      summarizer = getCallSummarizer(app) !== null;
      health = (await app.inject({ method: "GET", url: "/healthz" })).statusCode;
    } finally {
      await app.close();
    }
    const records = lines
      .flatMap((line) => line.split("\n"))
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as LogRecord);
    return { records, health, summarizer };
  }

  it(
    "a LAN host: the server starts, and the log has exactly 1 warn line with the host",
    async () => {
      stubLocalSummary("http://192.168.1.20:8081/v1");
      const result = await start();
      expect(result.summarizer).toBe(true);
      expect(result.health).toBe(200);
      expect(result.records.some((record) => record.msg === "call_summary_on")).toBe(true);
      const warnings = result.records.filter((record) => record.msg === WARN_MSG);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.level).toBe(40);
      expect(warnings[0]?.host).toBe("192.168.1.20");
    },
    START_TIMEOUT_MS,
  );

  it(
    "a loopback host: the server starts, and the log has no such line",
    async () => {
      stubLocalSummary("http://127.0.0.1:8081/v1");
      const result = await start();
      expect(result.summarizer).toBe(true);
      expect(result.health).toBe(200);
      expect(result.records.some((record) => record.msg === "call_summary_on")).toBe(true);
      expect(result.records.filter((record) => record.msg === WARN_MSG)).toEqual([]);
    },
    START_TIMEOUT_MS,
  );
});
