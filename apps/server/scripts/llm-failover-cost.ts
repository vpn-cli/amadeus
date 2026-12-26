import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "undici";
import { AdapterError, type LlmAdapter, type LlmMessage } from "../src/adapters/types.js";
import { GroqLlmAdapter } from "../src/adapters/llm/groq.js";
import { LlmRateLimitRegistry } from "../src/adapters/llm/rate-limits.js";

/**
 * `pnpm -C apps/server llm-failover-cost`: measures the cost of a rate-limited first
 * model in the LLM chain. It is keyless: a local node:http mock on 127.0.0.1 serves
 * both models, and the script reads no key, no env file and no config.
 *
 * Model 1 ("mock-limited") always answers HTTP 429 with retry-after 60 s. Model 2
 * ("mock-ok") streams one token. Both answer after delayMs.
 * - Mode "before": the adapters have no rate-limit memory (the old behaviour), so
 *   model 1 gets 1 request in each turn.
 * - Mode "after": the adapters share one LlmRateLimitRegistry, so model 1 gets only
 *   its first request; then the memory skips it with no request.
 *
 * Real time (performance.now) is used only here. The unit test checks only counts.
 */

export interface FailoverMeasureOptions {
  readonly mode: "before" | "after";
  readonly turns: number;
  readonly delayMs: number;
  readonly now?: () => number;
}

export interface FailoverMeasureResult {
  readonly mode: "before" | "after";
  readonly turns: number;
  readonly delayMs: number;
  readonly model1Requests: number;
  readonly model2Requests: number;
  readonly ttftMs: readonly number[];
}

export const MODEL_LIMITED = "mock-limited";
export const MODEL_OK = "mock-ok";
export const RETRY_AFTER_S = 60;

export const DEFAULT_TURNS = 20;
export const DEFAULT_DELAY_MS = 200;

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;

export const USAGE =
  "usage: pnpm -C apps/server llm-failover-cost [--turns=<integer 1..1000>] [--delay-ms=<integer 0..10000>]";

const MESSAGES: readonly LlmMessage[] = [
  { role: "system", content: "You are a test agent." },
  { role: "user", content: "Hello." },
];

function sseData(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function modelOf(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { readonly model?: unknown };
    return typeof parsed.model === "string" ? parsed.model : null;
  } catch {
    return null;
  }
}

interface MockServer {
  readonly baseUrl: string;
  readonly counts: { limited: number; ok: number };
  close(): Promise<void>;
}

async function startMock(delayMs: number): Promise<MockServer> {
  const counts = { limited: 0, ok: 0 };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await readBody(req);
    const model = modelOf(body);
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    if (model === MODEL_LIMITED) counts.limited += 1;
    else if (model === MODEL_OK) counts.ok += 1;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    if (model === MODEL_LIMITED) {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": String(RETRY_AFTER_S),
      });
      res.end(
        JSON.stringify({
          error: {
            message: `Rate limit reached for model ${MODEL_LIMITED}.`,
            type: "tokens",
            code: "rate_limit_exceeded",
          },
        }),
      );
      return;
    }
    if (model === MODEL_OK) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        sseData({
          id: "mock-1",
          object: "chat.completion.chunk",
          model: MODEL_OK,
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
        }),
      );
      res.write(
        sseData({
          id: "mock-1",
          object: "chat.completion.chunk",
          model: MODEL_OK,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unknown model" } }));
  };
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    counts,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** One turn: try the adapters in order, as the reducer does. Gives the time to the first token in ms. */
async function runTurn(chain: readonly LlmAdapter[]): Promise<number> {
  const t0 = performance.now();
  const controller = new AbortController();
  try {
    for (const adapter of chain) {
      try {
        for await (const event of adapter.stream(MESSAGES, [], controller.signal)) {
          if (event.type === "token") {
            return performance.now() - t0;
          }
        }
      } catch (err) {
        // An AdapterError before the first token moves the turn to the next model.
        if (err instanceof AdapterError) continue;
        throw err;
      }
    }
    throw new Error("llm-failover-cost: no model of the chain gave a token");
  } finally {
    controller.abort();
  }
}

export async function runFailoverMeasure(
  options: FailoverMeasureOptions,
): Promise<FailoverMeasureResult> {
  const mock = await startMock(options.delayMs);
  const dispatcher = new Agent({ allowH2: false });
  try {
    const rateLimits =
      options.mode === "after"
        ? new LlmRateLimitRegistry({ now: options.now ?? Date.now })
        : undefined;
    const chain = [MODEL_LIMITED, MODEL_OK].map(
      (model) =>
        new GroqLlmAdapter({
          name: "mock",
          apiKey: "",
          model,
          baseUrl: mock.baseUrl,
          dispatcher,
          ...(rateLimits !== undefined ? { rateLimits } : {}),
        }),
    );
    const ttftMs: number[] = [];
    for (let turn = 0; turn < options.turns; turn += 1) {
      ttftMs.push(await runTurn(chain));
    }
    return {
      mode: options.mode,
      turns: options.turns,
      delayMs: options.delayMs,
      model1Requests: mock.counts.limited,
      model2Requests: mock.counts.ok,
      ttftMs,
    };
  } finally {
    await dispatcher.close();
    await mock.close();
  }
}

/** Nearest-rank percentile: sorted ascending, gives sorted[ceil(p * n) - 1]. */
export function nearestRank(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] as number;
}

export function formatConfigLine(turns: number, delayMs: number): string {
  return `CONFIG mock_delay_ms=${delayMs} retry_after_s=${RETRY_AFTER_S} turns=${turns}`;
}

export function formatMeasureLine(result: FailoverMeasureResult): string {
  return (
    `RESULT mode=${result.mode} n=${result.turns} unit=ms model1_requests=${result.model1Requests}` +
    ` first_token_median_ms=${nearestRank(result.ttftMs, 0.5).toFixed(1)}` +
    ` first_token_p90_ms=${nearestRank(result.ttftMs, 0.9).toFixed(1)}`
  );
}

interface ParsedArgs {
  readonly turns: number;
  readonly delayMs: number;
}

function parseIntFlag(value: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

/** Gives the parsed flags, or an error text. */
export function parseArgs(argv: readonly string[]): ParsedArgs | string {
  let turns = DEFAULT_TURNS;
  let delayMs = DEFAULT_DELAY_MS;
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg.startsWith("--turns=")) {
      const n = parseIntFlag(arg.slice("--turns=".length), 1, 1000);
      if (n === null) return `bad value: ${arg}`;
      turns = n;
    } else if (arg.startsWith("--delay-ms=")) {
      const n = parseIntFlag(arg.slice("--delay-ms=".length), 0, 10_000);
      if (n === null) return `bad value: ${arg}`;
      delayMs = n;
    } else {
      return `unknown option: ${arg}`;
    }
  }
  return { turns, delayMs };
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === "string") {
    process.stderr.write(`llm-failover-cost: ${args}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  process.stdout.write(`${formatConfigLine(args.turns, args.delayMs)}\n`);
  for (const mode of ["before", "after"] as const) {
    const result = await runFailoverMeasure({ mode, turns: args.turns, delayMs: args.delayMs });
    process.stdout.write(`${formatMeasureLine(result)}\n`);
  }
  return EXIT_OK;
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`llm-failover-cost: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
