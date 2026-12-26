import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { SystemClock } from "../runtime/clock.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_LLM_MODELS } from "../session/config.js";
import {
  expandGroqKeyAliases,
  loadGroqKeyFallbacks,
  prepareAgentAdapters,
  type PreparedAgentAdapters,
} from "./factory.js";
import { GroqLlmAdapter } from "./llm/groq.js";
import { LlmRateLimitRegistry, llmRateLimitKey } from "./llm/rate-limits.js";
import { AdapterError } from "./types.js";

// Distinct fake key values. No log, error or config may hold one of them.
const KEY_ONE = "fake-groq-key-value-one";
const KEY_TWO = "fake-groq-key-value-two";
const KEY_THREE = "fake-groq-key-value-three";
const GEMINI_KEY = "fake-gemini-key-value";
const SECRETS = [KEY_ONE, KEY_TWO, KEY_THREE, GEMINI_KEY];

const GROQ_A = {
  provider: "groq",
  model: "qwen/qwen3.8-27b",
  reasoningEffort: "low",
  reasoningFormat: "parsed",
} as const;
const GROQ_B = {
  provider: "groq",
  model: "openai/gpt-oss-20b",
  reasoningEffort: "low",
  reasoningFormat: "parsed",
} as const;
const GEMINI = {
  provider: "gemini",
  model: "gemini-3.5-flash-lite",
  reasoningEffort: "minimal",
} as const;

const BASE_ENV = { LLM_PROVIDER: "groq", GROQ_API_KEY: KEY_ONE, PROMPT_VERSION: "voice-v3.3" } as const;
const KEYS_ENV = {
  ...BASE_ENV,
  GROQ_API_KEY_2: KEY_TWO,
  GROQ_API_KEY_3: KEY_THREE,
  GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_2,GROQ_API_KEY_3",
} as const;

interface LogRecord {
  readonly level: string;
  readonly obj: Record<string, unknown>;
  readonly msg: string | undefined;
}

function createTestLogger(): {
  readonly logger: FastifyBaseLogger;
  readonly records: LogRecord[];
  readonly byMsg: (msg: string) => LogRecord[];
} {
  const records: LogRecord[] = [];
  const mk =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      records.push({ level, obj: obj as Record<string, unknown>, msg });
    };
  const logger = {
    level: "info",
    trace: mk("trace"),
    debug: mk("debug"),
    info: mk("info"),
    warn: mk("warn"),
    error: mk("error"),
    fatal: mk("fatal"),
    silent: mk("silent"),
  } as unknown as FastifyBaseLogger;
  return { logger, records, byMsg: (msg) => records.filter((r) => r.msg === msg) };
}

function chainAdapters(prepared: PreparedAgentAdapters, sessionId = "s-keys"): GroqLlmAdapter[] {
  const bundle = prepared.createAdapters({
    sessionId,
    clock: new SystemClock(),
    scheduler: new NodeTimerScheduler(),
    config: prepared.sessionConfig,
  });
  return bundle.llmAdapters.map((a) => {
    expect(a).toBeInstanceOf(GroqLlmAdapter);
    return a as GroqLlmAdapter;
  });
}

function expectNoSecret(text: string): void {
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
}

describe("loadGroqKeyFallbacks (GROQ_API_KEY_FALLBACKS)", () => {
  it("gives an empty list for no value, an empty value and spaces", () => {
    expect(loadGroqKeyFallbacks({})).toEqual([]);
    expect(loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: "" })).toEqual([]);
    expect(loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: "   " })).toEqual([]);
  });

  it("gives the names in list order, with no spaces and no empty items", () => {
    expect(loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_2,GROQ_API_KEY_3" })).toEqual([
      "GROQ_API_KEY_2",
      "GROQ_API_KEY_3",
    ]);
    expect(loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: " GROQ_API_KEY_3 ,, GROQ_API_KEY_2, " })).toEqual([
      "GROQ_API_KEY_3",
      "GROQ_API_KEY_2",
    ]);
  });

  it("throws for an item that is not a variable name, and the message does not hold the item", () => {
    for (const value of [`GROQ_API_KEY_2,${KEY_TWO}`, "gsk_lowercase", "GROQ KEY", "2ND_KEY"]) {
      let message = "";
      try {
        loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: value });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/^Invalid GROQ_API_KEY_FALLBACKS: item \d+ is not a variable name/);
      expectNoSecret(message);
      expect(message).not.toContain("gsk_lowercase");
    }
  });

  it("throws for GROQ_API_KEY in the list and for a name that is 2 times in the list", () => {
    expect(() => loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_2,GROQ_API_KEY" })).toThrow(
      "Invalid GROQ_API_KEY_FALLBACKS: item 2 is GROQ_API_KEY. The list holds only the fallback keys.",
    );
    expect(() =>
      loadGroqKeyFallbacks({ GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_2,GROQ_API_KEY_3,GROQ_API_KEY_2" }),
    ).toThrow("Invalid GROQ_API_KEY_FALLBACKS: item 3 is a name that is already in the list.");
  });
});

describe("expandGroqKeyAliases", () => {
  it("gives the same chain object for 1 alias or less, and for a chain with no groq entry", () => {
    const chain = [GROQ_A, GEMINI];
    expect(expandGroqKeyAliases(chain, [])).toBe(chain);
    expect(expandGroqKeyAliases(chain, ["GROQ_API_KEY"])).toBe(chain);
    const geminiOnly = [GEMINI];
    expect(expandGroqKeyAliases(geminiOnly, ["GROQ_API_KEY", "GROQ_API_KEY_2"])).toBe(geminiOnly);
  });
});

describe("Groq key fallback in prepareAgentAdapters", () => {
  it("with no list, the chain, the adapters and the logs do not change", () => {
    for (const fallbacks of [undefined, "", "   "]) {
      const { logger, records } = createTestLogger();
      const prepared = prepareAgentAdapters({
        env: {
          ...BASE_ENV,
          // A set fallback variable does nothing without the list.
          GROQ_API_KEY_2: KEY_TWO,
          ...(fallbacks !== undefined ? { GROQ_API_KEY_FALLBACKS: fallbacks } : {}),
        },
        logger,
      });
      expect(prepared.sessionConfig.llmModels).toEqual(DEFAULT_LLM_MODELS);
      for (const entry of prepared.sessionConfig.llmModels) {
        expect(entry).not.toHaveProperty("keyAlias");
      }
      const adapters = chainAdapters(prepared);
      expect(adapters.map((a) => a.model)).toEqual(DEFAULT_LLM_MODELS.map((m) => m.model));
      for (const a of adapters) {
        expect(a.keyAlias).toBeUndefined();
        expect(a.rateLimitKey).toBe(llmRateLimitKey("groq", a.baseUrl, a.model));
      }
      expect(records).toEqual([]);
    }
  });

  it("expands each groq entry for each key in order: the model on each key, then the next model", () => {
    const { logger, records, byMsg } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: {
        ...KEYS_ENV,
        GEMINI_API_KEY: GEMINI_KEY,
        LLM_MODELS: JSON.stringify([GROQ_A, GEMINI, GROQ_B]),
      },
      logger,
    });
    const expected = [
      ["groq", GROQ_A.model, "GROQ_API_KEY"],
      ["groq", GROQ_A.model, "GROQ_API_KEY_2"],
      ["groq", GROQ_A.model, "GROQ_API_KEY_3"],
      ["gemini", GEMINI.model, undefined],
      ["groq", GROQ_B.model, "GROQ_API_KEY"],
      ["groq", GROQ_B.model, "GROQ_API_KEY_2"],
      ["groq", GROQ_B.model, "GROQ_API_KEY_3"],
    ];
    expect(
      prepared.sessionConfig.llmModels.map((m) => [m.provider, m.model, m.keyAlias]),
    ).toEqual(expected);
    expect(prepared.sessionConfig.llmModels[1]).toEqual({ ...GROQ_A, keyAlias: "GROQ_API_KEY_2" });
    expect(prepared.sessionConfig.llmModels[3]).toEqual(GEMINI);

    const adapters = chainAdapters(prepared);
    expect(adapters.map((a) => [a.name, a.model, a.keyAlias])).toEqual(expected);
    // One rate-limit state for each key and model.
    expect(new Set(adapters.map((a) => a.rateLimitKey)).size).toBe(7);
    expect(adapters[1]!.rateLimitKey).toBe(
      llmRateLimitKey("groq", adapters[1]!.baseUrl, GROQ_A.model, "GROQ_API_KEY_2"),
    );

    expect(byMsg("groq_key_fallback_on")).toHaveLength(1);
    expect(byMsg("groq_key_fallback_on")[0]!.level).toBe("info");
    expect(byMsg("groq_key_fallback_on")[0]!.obj).toEqual({
      keyAliases: ["GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3"],
      chain: expected.map(([provider, model, keyAlias]) => ({
        provider,
        model,
        ...(keyAlias !== undefined ? { keyAlias } : {}),
      })),
    });
    expect(records.filter((r) => r.level === "warn")).toEqual([]);
    expectNoSecret(JSON.stringify(records));
    expectNoSecret(JSON.stringify(prepared.sessionConfig));
  });

  it("skips a name whose variable is empty or missing with one warn log that gives only the name", () => {
    for (const third of [undefined, "", "   "]) {
      const { logger, records, byMsg } = createTestLogger();
      const prepared = prepareAgentAdapters({
        env: {
          ...BASE_ENV,
          GROQ_API_KEY_2: KEY_TWO,
          ...(third !== undefined ? { GROQ_API_KEY_3: third } : {}),
          GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_3,GROQ_API_KEY_2",
          LLM_MODELS: JSON.stringify([GROQ_A]),
        },
        logger,
      });
      expect(prepared.sessionConfig.llmModels).toEqual([
        { ...GROQ_A, keyAlias: "GROQ_API_KEY" },
        { ...GROQ_A, keyAlias: "GROQ_API_KEY_2" },
      ]);
      const warns = records.filter((r) => r.level === "warn");
      expect(warns).toEqual([
        { level: "warn", obj: { keyAlias: "GROQ_API_KEY_3" }, msg: "groq_key_fallback_missing" },
      ]);
      expect(byMsg("groq_key_fallback_on")[0]!.obj.keyAliases).toEqual(["GROQ_API_KEY", "GROQ_API_KEY_2"]);
      expectNoSecret(JSON.stringify(records));
    }
  });

  it("with no usable fallback key, the chain is as before and only the warn logs are new", () => {
    const { logger, records } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        // The same value as GROQ_API_KEY gives no new quota, so the factory skips it.
        GROQ_API_KEY_2: KEY_ONE,
        GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_2,GROQ_API_KEY_3",
      },
      logger,
    });
    expect(prepared.sessionConfig.llmModels).toEqual(DEFAULT_LLM_MODELS);
    for (const a of chainAdapters(prepared)) {
      expect(a.keyAlias).toBeUndefined();
    }
    expect(records).toEqual([
      { level: "warn", obj: { keyAlias: "GROQ_API_KEY_2" }, msg: "groq_key_fallback_same_value" },
      { level: "warn", obj: { keyAlias: "GROQ_API_KEY_3" }, msg: "groq_key_fallback_missing" },
    ]);
  });

  it("a wrong list stops the start with no value in the message; a fake LLM does not read the list", () => {
    let message = "";
    try {
      prepareAgentAdapters({ env: { ...BASE_ENV, GROQ_API_KEY_FALLBACKS: `GROQ_API_KEY_2,${KEY_TWO}` } });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/^Invalid GROQ_API_KEY_FALLBACKS/);
    expectNoSecret(message);

    const fake = prepareAgentAdapters({ env: { GROQ_API_KEY_FALLBACKS: KEY_TWO } });
    expect(fake.selection.llm).toBe("fake");
  });

  it("throws at the start when a baseConfig groq entry has a key alias with no usable key", () => {
    expect(() =>
      prepareAgentAdapters({
        env: BASE_ENV,
        baseConfig: { llmModels: [{ ...GROQ_A, keyAlias: "GROQ_API_KEY_9" }] },
      }),
    ).toThrow("A groq entry of SessionConfig.llmModels has the key alias GROQ_API_KEY_9, but no usable key has that alias.");
  });
});

interface RecordedRequest {
  readonly authorization: string | undefined;
  readonly model: unknown;
}

interface MockServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  readonly server: Server;
}

function sseBody(text: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

/**
 * A local mock of the Groq API. A request with KEY_ONE gets a 429 with retry-after
 * 60 s. A request with each other key gets the token "ok".
 */
async function startGroqMock(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const headers: IncomingHttpHeaders = req.headers;
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ authorization: headers.authorization, model: body.model });
      if (headers.authorization === `Bearer ${KEY_ONE}`) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
        res.end(JSON.stringify({ error: { message: "Rate limit reached", code: "rate_limit_exceeded" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseBody("ok"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}/openai/v1`, requests, server };
}

interface TurnResult {
  /** The index of the adapter that gave the reply. */
  readonly answeredBy: number;
  readonly errors: unknown[];
}

/**
 * Runs one turn as the runtime does before the first token: start with the first
 * adapter, and go to the next adapter after a rate-limit error.
 */
async function runTurn(adapters: readonly GroqLlmAdapter[]): Promise<TurnResult> {
  const errors: unknown[] = [];
  for (const [index, adapter] of adapters.entries()) {
    try {
      let text = "";
      for await (const ev of adapter.stream([{ role: "user", content: "Hi" }], [], new AbortController().signal)) {
        if (ev.type === "token") {
          text += ev.text;
        }
      }
      expect(text).toBe("ok");
      return { answeredBy: index, errors };
    } catch (err) {
      errors.push(err);
      if (!(err instanceof AdapterError) || err.code !== "llm_rate_limit") {
        throw err;
      }
    }
  }
  return { answeredBy: -1, errors };
}

describe("Groq key fallback with a local mock server", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      // The dispatcher of the factory keeps its connections open, so close them here.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a 429 on key 1 goes to key 2, and the next turns send no request to key 1", async () => {
    const mock = await startGroqMock();
    servers.push(mock.server);
    const registry = new LlmRateLimitRegistry({ now: () => 1_000 });
    const { logger, records, byMsg } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        GROQ_API_KEY_2: KEY_TWO,
        GROQ_API_KEY_FALLBACKS: "GROQ_API_KEY_2",
        LLM_MODELS: JSON.stringify([GROQ_A]),
      },
      logger,
      llmRateLimits: registry,
      groqBaseUrl: mock.baseUrl,
    });
    const adapters = chainAdapters(prepared, "s-call-1");
    expect(adapters.map((a) => a.keyAlias)).toEqual(["GROQ_API_KEY", "GROQ_API_KEY_2"]);
    expect(adapters.map((a) => a.baseUrl)).toEqual([mock.baseUrl, mock.baseUrl]);

    // Turn 1: key 1 gets a 429, and key 2 gives the reply.
    const turn1 = await runTurn(adapters);
    expect(turn1.answeredBy).toBe(1);
    expect((turn1.errors[0] as AdapterError).statusCode).toBe(429);
    expect(mock.requests.map((r) => r.authorization)).toEqual([`Bearer ${KEY_ONE}`, `Bearer ${KEY_TWO}`]);

    // One state for each key: key 1 waits, key 2 is free.
    expect(registry.waitMs(adapters[0]!.rateLimitKey)).toBe(60_000);
    expect(registry.waitMs(adapters[1]!.rateLimitKey)).toBe(0);

    // Turn 2 of the same call: key 1 is skipped with no request.
    const turn2 = await runTurn(adapters);
    expect(turn2.answeredBy).toBe(1);
    expect((turn2.errors[0] as AdapterError).message.startsWith("rate_limit_skip:")).toBe(true);

    // Turn 3 of a new call: the memory is for the process, so key 1 is skipped again.
    const turn3 = await runTurn(chainAdapters(prepared, "s-call-2"));
    expect(turn3.answeredBy).toBe(1);

    expect(mock.requests.map((r) => r.authorization)).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO}`,
      `Bearer ${KEY_TWO}`,
      `Bearer ${KEY_TWO}`,
    ]);
    expect(mock.requests.every((r) => r.model === GROQ_A.model)).toBe(true);

    // The logs give the key alias of each request, rate-limit record and skip.
    expect(byMsg("llm_rate_limit_noted").map((r) => r.obj.keyAlias)).toEqual(["GROQ_API_KEY"]);
    expect(byMsg("llm_rate_limit_skip").map((r) => r.obj.keyAlias)).toEqual(["GROQ_API_KEY", "GROQ_API_KEY"]);
    expect(byMsg("llm_request_summary").map((r) => r.obj.keyAlias)).toEqual([
      "GROQ_API_KEY_2",
      "GROQ_API_KEY_2",
      "GROQ_API_KEY_2",
    ]);

    // No log, error or config holds a key value.
    const errors = [...turn1.errors, ...turn2.errors, ...turn3.errors].map((e) =>
      e instanceof Error ? `${e.name} ${e.message} ${JSON.stringify(e)}` : String(e),
    );
    expectNoSecret(JSON.stringify(records));
    expectNoSecret(errors.join("\n"));
    expectNoSecret(JSON.stringify(prepared.sessionConfig));
  });
});
