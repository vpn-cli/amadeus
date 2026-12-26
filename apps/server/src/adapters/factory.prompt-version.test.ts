// Locked test of the verifier (run 20261227-0135-promptfix, subtask S4). Do not change it.
// The server default is voice-v4 with the help search on. PROMPT_VERSION=voice-v3.3 gives the
// config of base 8c2aec2. "test-key" is a dummy value in an env object: the test makes the
// adapters only, and no adapter gets a request.
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { BASE_SYSTEM_PROMPT_V3, selectSystemPrompt } from "../pipeline/prompt.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { TOOLS_V4_DEFINITIONS, TOOLS_V5_DEFINITIONS, TOOLS_V5_HELP_DEFINITIONS } from "../tools/registry.js";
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

const GROQ = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" } as const;

function build(env: Record<string, string | undefined>, logger?: FastifyBaseLogger) {
  const prepared = prepareAgentAdapters({ env, ...(logger !== undefined ? { logger } : {}) });
  const clock = new VirtualClock(1000);
  const bundle = prepared.createAdapters({
    sessionId: "s-prompt-version",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
  return { prepared, bundle };
}

describe("prepareAgentAdapters and PROMPT_VERSION", () => {
  it("uses voice-v4 with the help search on by default with a real LLM", () => {
    const { prepared, bundle } = build({ ...GROQ });
    expect(prepared.promptVersion).toBe("voice-v4+help-v2");
    expect(prepared.helpSearch).toBe(true);
    expect(prepared.helpRetrieverName).toBe("lexical");
    expect(prepared.systemPrompt).toBe(
      selectSystemPrompt({ helpSearch: true, actionTool: false, version: "voice-v4" }).systemPrompt,
    );
    expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
    expect(bundle.promptVersion).toBe(prepared.promptVersion);
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V5_HELP_DEFINITIONS);
    expect(bundle.contextPlacement).toBe("before_user");
    expect(bundle.historyTokenCap).toBe(600);
  });

  it("turns the help search off with HELP_SEARCH=off", () => {
    const { prepared, bundle } = build({ ...GROQ, HELP_SEARCH: "off" });
    expect(prepared.promptVersion).toBe("voice-v4");
    expect(prepared.helpSearch).toBe(false);
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V5_DEFINITIONS);
  });

  it("gives the config of base 8c2aec2 with PROMPT_VERSION=voice-v3.3", () => {
    const { prepared, bundle } = build({ ...GROQ, PROMPT_VERSION: "voice-v3.3" });
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(prepared.systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(prepared.helpSearch).toBe(false);
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_DEFINITIONS);
    expect(bundle.contextPlacement).toBe("system_end");
    expect(bundle.historyTokenCap).toBe(1500);
  });

  it("keeps HELP_SEARCH=on with PROMPT_VERSION=voice-v3.3", () => {
    const { prepared } = build({ ...GROQ, PROMPT_VERSION: "voice-v3.3", HELP_SEARCH: "on" });
    expect(prepared.promptVersion).toBe("voice-v3.3+help-v1");
  });

  it("throws for a wrong PROMPT_VERSION", () => {
    expect(() => build({ ...GROQ, PROMPT_VERSION: "voice-v5" })).toThrow(/PROMPT_VERSION/);
    expect(() => build({ PROMPT_VERSION: "voice-v5" })).toThrow(/PROMPT_VERSION/);
  });

  it("keeps the fake LLM path of base 8c2aec2", () => {
    const rec = recordingLogger();
    const { prepared, bundle } = build({}, rec.logger);
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(rec.calls.filter((c) => c.level === "warn" && c.message === "help_search_needs_real_llm")).toHaveLength(0);
    expect(bundle.contextPlacement).toBeUndefined();
    expect(bundle.historyTokenCap).toBeUndefined();
  });
});
