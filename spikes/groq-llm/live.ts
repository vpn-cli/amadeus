import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { Agent, buildConnector, fetch, type Dispatcher, type Response } from "undici";
import { ZodError } from "zod";
import {
  CurrentTimeArgsSchema,
  DEFAULT_SESSION_TIMEZONE,
  GROQ_SERVICE_TIERS,
  MissingApiKeyEnvError,
  NEAR_MISS_SHIPPING_PROMPT,
  NEAR_MISS_TIME_PROMPT,
  ORDER_TOOL_PROMPT,
  OrderStatusArgsSchema,
  PLAIN_PROMPT,
  PROMPT_VERSION,
  PROMPT_VERSION_V1,
  PROMPT_VERSION_V2,
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_V1,
  SYSTEM_PROMPT_V2,
  TASK3D_DEFAULT_MODEL_IDS,
  TASK3D_MODEL_IDS,
  TIME_TOOL_PROMPT,
  TIME_TOOL_PROMPT_V2,
  TOOL_SCHEMA_VERSION_V1,
  TOOL_SCHEMA_VERSION_V2,
  TOOL_SCHEMA_VERSION_V3,
  VOICE_TOOLS,
  VOICE_TOOLS_V1,
  VOICE_TOOLS_V2,
  VOICE_TOOLS_V3,
  formatKeyAlias,
  loadApiKeysConfig,
  loadSpikeConfig,
  loadTask3dEnvConfig,
  parseDotEnv,
  parseGeminiKeyAlias,
  parseGeminiThinkingLevel,
  parseGroqKeyAlias,
  parseRequiredGeminiLimits,
  parseTask3dModelFilter,
  type GroqServiceTier,
  type OpenAiToolDefinition,
  type PromptVersion,
  type ReasoningEffort,
  type SpikeEnvConfig,
  type Task3dModelId,
  type ToolSchemaVersion,
} from "./config.js";
import { SentenceSplitter } from "./sentence-splitter.js";
import { SseParser } from "./sse.js";
import { formatMs, formatPct, summarize, type DistributionStats } from "./stats.js";
import {
  GroqStreamAccumulator,
  TASK3D_ERROR_CLASSES,
  classifyTask3dPlainResult,
  classifyTask3dToolResult,
  detectClaimedCheckWithoutToolCall,
  formatStreamErrorReason,
  hasThinkTag,
  isDailyRateLimitBody,
  validateCurrentTimeToolCalls,
  validateCurrentTimeV3ToolCalls,
  validateOrderStatusToolCalls,
  type AssembledToolCall,
  type ParsedStreamResult,
  type StreamErrorInfo,
  type Task3dErrorClass,
  type ToolValidationResult,
} from "./stream-parser.js";
import {
  DailyQuotaError,
  HttpStatusError,
  RequestTimeoutError,
  classifyTransportError,
  exitCodeForStopReason,
  serializeTask3dResults,
  writeJsonFileAtomic,
  type Task3dStopReason,
} from "./task3d-results.js";
import {
  TASK3E_CELLS,
  TASK3E_DEFAULT_N,
  TASK3E_MODEL,
  TASK3E_PROBES,
  TASK3E_REASONING_EFFORT,
  TASK3E_REASONING_FORMAT,
  classifyTask3eResponse,
  computeFirstContentOrToolCallMs,
  evaluateTask3eBudget,
  executeTask3eRun,
  formatTask3eSummaryFromFile,
  parseTask3eCellsFlag,
  formatTask3eRpdLine,
  parseStopEarlyOnFlag,
  parseTask3eProbeSetFlag,
  TASK3E_STOP_EARLY_PASS_N,
  toCallProbeSampleFields,
  type Task3eAttemptResult,
} from "./task3e.js";
import { collectQuotaReport, formatQuotaReport, parseQuotaModelsFlag } from "./quota-report.js";
import { formatHeaderRpdLine, parseRpdSourceFlag, runHeaderRpdCheck } from "./rpd-headers.js";
import {
  GROQ_TPD_LIMIT,
  appendUsageLedgerEntry,
  parseRpdScopeFlag,
  computeTurnSleepMs,
  estimateMedianTokensForModel,
  evaluateGeminiBudget,
  evaluateGroqTokenBudgets,
  getLedgerCoverageInfo,
  inferDefaultKeyAlias,
  parseAssumeUsedArgs,
  readUsageLedger,
  type GeminiBudgetEvaluation,
  type ModelTokenBudget,
  type PlannedModelRequests,
} from "./usage-ledger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const OUT_DIR = path.join(__dirname, "out");
const RESULTS_PATH = path.join(OUT_DIR, "results.json");
const TASK3C_RESULTS_PATH = path.join(OUT_DIR, "task3c-results.json");
const TASK3D_RESULTS_PATH = path.join(OUT_DIR, "task3d-results.json");
const USAGE_LEDGER_PATH = path.join(OUT_DIR, "usage-ledger.jsonl");

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const N_BASELINE = 10;
const N_RUNS = 20;
const N_TASK3C = 10;
const N_TASK3D = 10;
const GROQ_REQUESTS_PER_ITERATION = 11; // A(1) + B(1) + B-h2(1) + C-time(2) + C-order(2) + D-h1(2) + D-h2(2)
const GROQ_PACING_MS = 2400; // <= 25 RPM per model (free tier: 30 RPM, 8,000 TPM)
const GEMINI_PACING_MS = 4100;
const MAX_RATE_LIMIT_RETRIES = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseWaitDurationMs(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed) * 1000);
  }
  let totalMs = 0;
  let matched = false;
  for (const m of trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|s|m)/gi)) {
    matched = true;
    const val = Number(m[1]);
    const unit = m[2]?.toLowerCase();
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
  }
  return matched ? Math.ceil(totalMs) : null;
}

function computeRateLimitWaitMs(res: Response, bodyText: string): number {
  const retryAfter = parseWaitDurationMs(res.headers.get("retry-after"));
  if (retryAfter !== null) return Math.min(Math.max(retryAfter + 250, 1000), 65_000);
  const msgMatch = /try again in\s+([0-9.]+(?:ms|s|m))/i.exec(bodyText);
  const fromBody = parseWaitDurationMs(msgMatch?.[1] ?? null);
  if (fromBody !== null) return Math.min(Math.max(fromBody + 250, 1000), 65_000);
  const resetReq = parseWaitDurationMs(res.headers.get("x-ratelimit-reset-requests"));
  if (resetReq !== null) return Math.min(Math.max(resetReq + 250, 1000), 65_000);
  return 3000;
}

type HttpProtocol = "h1" | "h2" | "unknown";

interface SocketConnectEvent {
  readonly dnsMs: number;
  readonly tcpMs: number;
  readonly tlsMs: number;
  readonly totalConnectMs: number;
  readonly protocol: HttpProtocol;
  readonly reusedTlsSession: boolean;
}

interface RequestConnectionMetrics {
  readonly newSocket: boolean;
  readonly socketsOpened: number;
  readonly dnsMs: number;
  readonly tcpMs: number;
  readonly tlsMs: number;
  readonly totalConnectMs: number;
  readonly protocol: HttpProtocol;
  readonly reusedTlsSession: boolean;
}

interface InstrumentedAgent {
  readonly agent: Agent;
  readonly getConnectCount: () => number;
  readonly getSocketCount: () => number;
  readonly getConnectEventsCount: () => number;
  readonly getConnectEventsSince: (startIndex: number) => readonly SocketConnectEvent[];
  readonly getLastProtocol: () => HttpProtocol;
  readonly close: () => Promise<void>;
}

interface HostBaseline {
  readonly host: string;
  readonly edgeLocation: string | null;
  readonly edgeRttMs: DistributionStats;
  readonly originRttMs: DistributionStats;
  readonly protocol: HttpProtocol;
  readonly connectionSetup: RequestConnectionMetrics;
  readonly rateLimitHeaders: Record<string, string>;
}

interface ModelProbeResult {
  readonly model: string;
  readonly isReasoningModel: boolean;
  readonly reasoningEffort: ReasoningEffort | "not_applicable";
  readonly reasoningFormat: "parsed" | "default";
}

interface ModelProbeWithBudget {
  readonly probe: ModelProbeResult;
  readonly probeRequestsSpent: number;
  readonly rateLimitHeaders: Record<string, string>;
}

interface RequestBudgetEntry {
  readonly role: string;
  readonly keyAlias?: string;
  readonly model: string;
  readonly plannedLoopRequests: number;
  readonly probeRequestsSpent: number;
  readonly totalRequests: number;
  readonly remainingRequestsSource: "/models" | "/chat/completions" | "unavailable";
  readonly remainingRequests: number | null;
  readonly limitRequests: number | null;
  readonly resetRequests: string | null;
  readonly enoughForRun: boolean;
}

interface PlainRunSample {
  readonly ttftMs: number | null;
  readonly firstAnyTokenMs: number | null;
  readonly firstSentenceAbsMs: number | null;
  readonly firstSentenceRelMs: number | null;
  readonly totalMs: number;
  readonly reasoningTokens: number;
  readonly wronglyCalledTool: boolean;
  readonly serverQueueMs: number | null;
  readonly serverPromptMs: number | null;
  readonly serverCompletionMs: number | null;
  readonly serverPreFirstTokenMs: number | null;
  readonly serverPreContentEstMs: number | null;
  readonly networkFirstTokenMs: number | null;
  readonly networkContentTtftMs: number | null;
  readonly connection: RequestConnectionMetrics;
  readonly protocol: HttpProtocol;
  readonly cfRayLocation: string | null;
  readonly groqRegion: string | null;
  readonly serverTimingHeader: string | null;
  readonly rateLimitHeaders: Record<string, string>;
}

interface Task3dRequestMetrics {
  readonly firstContentMs: number | null;
  readonly firstReasoningMs: number | null;
  readonly firstToolCallMs: number | null;
  readonly firstAnyMs: number | null;
  readonly reasoningFormatSent: "parsed" | "not sent";
  readonly hasThinkTag: boolean;
  readonly reasoningDeltaCount: number;
  readonly reasoningTokens: number | null;
  readonly content: string;
  readonly finishReason: string | null;
  readonly streamError: StreamErrorInfo | null;
  readonly serverQueueMs: number | null;
  readonly serverTimingHeader: string | null;
  readonly connection: RequestConnectionMetrics;
}

function toTask3dRequestMetrics(res: ChatStreamOutcome): Task3dRequestMetrics {
  return {
    firstContentMs: res.firstContentMs,
    firstReasoningMs: res.firstReasoningMs,
    firstToolCallMs: res.firstToolCallMs,
    firstAnyMs: res.firstAnyTokenMs,
    reasoningFormatSent: res.reasoningFormatSent,
    hasThinkTag: res.parsed.hasThinkTag,
    reasoningDeltaCount: res.parsed.reasoningDeltaCount,
    reasoningTokens: res.parsed.usage.reasoningTokens,
    content: res.parsed.content,
    finishReason: res.parsed.finishReason,
    streamError: res.parsed.streamError,
    serverQueueMs: res.parsed.usage.queueTimeMs,
    serverTimingHeader: res.serverTimingHeader,
    connection: res.connection,
  };
}

interface ToolRunSample {
  readonly passed: boolean;
  readonly calledAnyTool: boolean;
  readonly calledExpectedTool: boolean;
  readonly validJsonArgs: boolean;
  readonly validArgsSchema: boolean;
  readonly correctOrderId: boolean;
  readonly reason: string | null;
  readonly emittedContentBeforeToolCall: boolean;
  readonly preToolContentTtftMs: number | null;
  readonly req1TtftMs: number | null;
  readonly req1FirstAnyTokenMs: number | null;
  readonly req1Content: string;
  readonly req1FinishReason: string | null;
  readonly req1StreamError: StreamErrorInfo | null;
  readonly req1ServerQueueMs: number | null;
  readonly req2ServerQueueMs: number | null;
  readonly req1ToolCalls: readonly AssembledToolCall[];
  readonly req1Metrics: Task3dRequestMetrics;
  readonly req2Metrics: Task3dRequestMetrics | null;
  readonly tToolCallMs: number | null;
  readonly tExecMs: number | null;
  readonly followupTtftMs: number | null;
  readonly followupFirstSentenceAbsMs: number | null;
  readonly followupSucceeded: boolean;
  readonly e2eMs: number | null;
  readonly totalMs: number;
  readonly reasoningTokensReq1: number;
  readonly reasoningTokensReq2: number;
  readonly connectionReq1: RequestConnectionMetrics;
  readonly connectionReq2: RequestConnectionMetrics | null;
  readonly protocol: HttpProtocol;
  readonly cfRayLocation: string | null;
  readonly groqRegion: string | null;
  readonly rateLimitHeaders: Record<string, string>;
}

interface CancelCycleSample {
  readonly abortedTtftMs: number;
  readonly deltasAfterAbort: number;
  readonly postAbortTtftMs: number | null;
  readonly newAgentConnections: number;
  readonly newSocketConnects: number;
  readonly abortedConnection: RequestConnectionMetrics;
  readonly followUpConnection: RequestConnectionMetrics;
  readonly protocol: HttpProtocol;
  readonly cfRayLocation: string | null;
}

type ChatMessage =
  | { readonly role: "system" | "user" | "assistant"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls: ReadonlyArray<{
        readonly id: string;
        readonly type: string;
        readonly function: { readonly name: string; readonly arguments: string };
      }>;
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

class PerModelRatePacer {
  private readonly nextAllowedAt = new Map<string, number>();

  async waitForModel(model: string): Promise<void> {
    const next = this.nextAllowedAt.get(model);
    if (next === undefined) return;
    const delay = next - performance.now();
    if (delay > 0) {
      await sleep(delay);
    }
  }

  recordRequests(model: string, requestCount: number, pacingMs: number): void {
    this.nextAllowedAt.set(model, performance.now() + requestCount * pacingMs);
  }

  recordTurn(
    model: string,
    requestsSent: number,
    pacingMs: number,
    turnDurationMs: number,
  ): void {
    const sleepMs = computeTurnSleepMs(requestsSent, pacingMs, turnDurationMs);
    this.nextAllowedAt.set(model, performance.now() + sleepMs);
  }
}

function loadEnvFromRoot(): void {
  const candidates = [path.join(REPO_ROOT, ".env"), path.join(__dirname, ".env")];
  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    const parsed = parseDotEnv(readFileSync(envPath, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (process.env[k] === undefined) {
        process.env[k] = v;
      }
    }
  }
}

function createInstrumentedAgent(
  allowH2: boolean,
  options: { readonly disableSessionCache?: boolean } = {},
): InstrumentedAgent {
  let agentConnectCount = 0;
  let socketConnectCount = 0;
  let lastProtocol: HttpProtocol = "unknown";
  const connectEvents: SocketConnectEvent[] = [];

  const baseConnector = buildConnector({
    allowH2,
    keepAlive: true,
    ...(options.disableSessionCache ? { maxCachedSessions: 0 } : {}),
  });
  const instrumentedConnector: buildConnector.connector = (opts, callback) => {
    const t0 = performance.now();
    let tLookup: number | null = null;
    let tTcp: number | null = null;
    const isHttps = opts.protocol === "https:";

    const pendingSocket = baseConnector(opts, (err, socket) => {
      const tDone = performance.now();
      if (err || !socket) {
        callback(err, null);
        return;
      }
      socketConnectCount += 1;
      const tlsSock = socket as Partial<TLSSocket>;
      let protocol: HttpProtocol;
      if (tlsSock.alpnProtocol === "h2") {
        protocol = "h2";
      } else if (tlsSock.alpnProtocol === "http/1.1" || tlsSock.alpnProtocol === false) {
        protocol = "h1";
      } else {
        protocol = allowH2 ? "unknown" : "h1";
      }
      lastProtocol = protocol;

      const dnsMs = tLookup !== null ? Math.max(0, tLookup - t0) : 0;
      const tcpMs = tTcp !== null ? Math.max(0, tTcp - (tLookup ?? t0)) : 0;
      const tlsMs = isHttps ? Math.max(0, tDone - (tTcp ?? tLookup ?? t0)) : 0;
      const totalConnectMs = Math.max(0, tDone - t0);
      const reusedTlsSession =
        typeof tlsSock.isSessionReused === "function" ? tlsSock.isSessionReused() : false;

      connectEvents.push({
        dnsMs,
        tcpMs,
        tlsMs,
        totalConnectMs,
        protocol,
        reusedTlsSession,
      });
      callback(null, socket);
    }) as unknown as net.Socket | undefined;

    if (pendingSocket && typeof pendingSocket.once === "function") {
      pendingSocket.once("lookup", () => {
        tLookup = performance.now();
      });
      pendingSocket.once("connect", () => {
        tTcp = performance.now();
      });
    }
  };

  const agent = new Agent({
    allowH2,
    connections: 1,
    connect: instrumentedConnector,
    keepAliveTimeout: 120_000,
    keepAliveMaxTimeout: 300_000,
  });
  agent.on("connect", (_origin: URL, _targets: readonly Dispatcher[]) => {
    agentConnectCount += 1;
  });

  return {
    agent,
    getConnectCount: () => agentConnectCount,
    getSocketCount: () => socketConnectCount,
    getConnectEventsCount: () => connectEvents.length,
    getConnectEventsSince: (startIndex: number) => connectEvents.slice(startIndex),
    getLastProtocol: () => lastProtocol,
    close: () => agent.close(),
  };
}

function extractCfRayLocation(headers: Response["headers"]): string | null {
  const cfRay = headers.get("cf-ray");
  if (!cfRay) return null;
  const dashIdx = cfRay.lastIndexOf("-");
  return dashIdx >= 0 ? cfRay.slice(dashIdx) : cfRay;
}

function extractGroqRegion(headers: Response["headers"]): string | null {
  const region = headers.get("x-groq-region");
  return region && region.trim().length > 0 ? region.trim() : null;
}

function extractRateLimitHeaders(headers: Response["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (key.toLowerCase().startsWith("x-ratelimit")) {
      out[key.toLowerCase()] = value;
    }
  });
  return out;
}

function extractAllHeaders(headers: Response["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function measureTcpConnectOnce(host: string, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const start = performance.now();
    const socket = net.createConnection({ host, port });
    socket.setTimeout(10_000);
    socket.once("connect", () => {
      const elapsed = performance.now() - start;
      socket.destroy();
      resolve(elapsed);
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error(`TCP connect timeout to ${host}:${port}`));
    });
    socket.once("error", (err) => {
      socket.destroy();
      reject(err);
    });
  });
}

interface ListedModelInfo {
  readonly id: string;
  readonly ownedBy?: string;
  readonly active?: boolean;
  readonly contextWindow?: number;
}

async function listModels(
  baseUrl: string,
  apiKey: string,
  dispatcher: Agent,
): Promise<{
  readonly modelIds: string[];
  readonly models: ListedModelInfo[];
  readonly elapsedMs: number;
  readonly cfRayLocation: string | null;
  readonly rateLimitHeaders: Record<string, string>;
}> {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/models`, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
    dispatcher,
  });
  const text = await res.text();
  const elapsedMs = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`GET ${baseUrl}/models failed (${res.status}): ${text}`);
  }
  const parsed = JSON.parse(text) as {
    data?: Array<{
      id?: string;
      owned_by?: string;
      active?: boolean;
      context_window?: number;
    }>;
  };
  const models: ListedModelInfo[] = (parsed.data ?? [])
    .filter(
      (m): m is { id: string; owned_by?: string; active?: boolean; context_window?: number } =>
        typeof m.id === "string" && m.id.length > 0,
    )
    .map((m) => ({
      id: m.id,
      ...(typeof m.owned_by === "string" ? { ownedBy: m.owned_by } : {}),
      ...(typeof m.active === "boolean" ? { active: m.active } : {}),
      ...(typeof m.context_window === "number" ? { contextWindow: m.context_window } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const modelIds = models.map((m) => m.id);
  return {
    modelIds,
    models,
    elapsedMs,
    cfRayLocation: extractCfRayLocation(res.headers),
    rateLimitHeaders: extractRateLimitHeaders(res.headers),
  };
}

async function measureBaseline(
  label: string,
  baseUrl: string,
  apiKey: string,
): Promise<{ readonly baseline: HostBaseline; readonly modelIds: string[] }> {
  const host = new URL(baseUrl).hostname;
  const edgeSamples: number[] = [];
  for (let i = 0; i < N_BASELINE; i += 1) {
    edgeSamples.push(await measureTcpConnectOnce(host, 443));
  }

  const instr = createInstrumentedAgent(false);
  try {
    // Pre-warm TCP+TLS+HTTP keep-alive before measuring warm origin RTT.
    const warmup = await listModels(baseUrl, apiKey, instr.agent);
    const connectionSetup = buildConnectionMetrics(
      instr.getConnectEventsSince(0),
      instr.getLastProtocol(),
    );
    const originSamples: number[] = [];
    let edgeLocation = warmup.cfRayLocation;
    let rateLimits = warmup.rateLimitHeaders;

    for (let i = 0; i < N_BASELINE; i += 1) {
      const r = await listModels(baseUrl, apiKey, instr.agent);
      originSamples.push(r.elapsedMs);
      if (r.cfRayLocation) edgeLocation = r.cfRayLocation;
      if (Object.keys(r.rateLimitHeaders).length > 0) {
        rateLimits = { ...rateLimits, ...r.rateLimitHeaders };
      }
    }

    const baseline: HostBaseline = {
      host,
      edgeLocation,
      edgeRttMs: summarize(edgeSamples),
      originRttMs: summarize(originSamples),
      protocol: instr.getLastProtocol(),
      connectionSetup,
      rateLimitHeaders: rateLimits,
    };

    console.log(
      `[Baseline:${label}] host=${host} edge=${edgeLocation ?? "none"} proto=${baseline.protocol} ` +
        `connect(dns=${formatMs(connectionSetup.dnsMs)}, tcp=${formatMs(connectionSetup.tcpMs)}, tls=${formatMs(connectionSetup.tlsMs)}) ` +
        `edgeRTT(med=${formatMs(baseline.edgeRttMs.median)}, p90=${formatMs(baseline.edgeRttMs.p90)}) ` +
        `/models control-plane RTT (not the inference path)(med=${formatMs(baseline.originRttMs.median)}, p90=${formatMs(baseline.originRttMs.p90)})`,
    );
    return { baseline, modelIds: warmup.modelIds };
  } finally {
    await instr.close();
  }
}

type ToolChoiceOption = "auto" | "required" | "none";

interface ChatRequestOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly keyAlias?: string;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly prompt?: string;
  readonly messages?: readonly ChatMessage[];
  readonly tools: readonly OpenAiToolDefinition[] | undefined;
  readonly toolChoice?: ToolChoiceOption;
  readonly reasoningEffort?: ReasoningEffort | "default" | undefined;
  readonly reasoningFormat?: "parsed" | "default" | undefined;
  readonly serviceTier?: GroqServiceTier | undefined;
  readonly instr: InstrumentedAgent;
  readonly maxTokens?: number;
  readonly abortOnFirstContent?: boolean;
  readonly timeoutMs?: number;
  readonly maxRateLimitRetries?: number;
}

interface ChatStreamOutcome {
  readonly parsed: ParsedStreamResult;
  readonly startTimestampMs: number;
  readonly firstContentTimestampMs: number | null;
  readonly firstContentMs: number | null;
  readonly firstReasoningMs: number | null;
  readonly firstToolCallMs: number | null;
  readonly firstAnyTokenMs: number | null;
  readonly ttftMs: number | null;
  readonly reasoningFormatSent: "parsed" | "not sent";
  readonly toolCallAssembledMs: number | null;
  readonly firstSentenceAbsMs: number | null;
  readonly firstSentenceRelMs: number | null;
  readonly totalMs: number;
  readonly rateLimitWaitMs: number;
  readonly deltasAfterAbort: number;
  readonly aborted: boolean;
  readonly connection: RequestConnectionMetrics;
  readonly cfRayLocation: string | null;
  readonly groqRegion: string | null;
  readonly serverTimingHeader: string | null;
  readonly rateLimitHeaders: Record<string, string>;
}

function buildConnectionMetrics(
  events: readonly SocketConnectEvent[],
  fallbackProtocol: HttpProtocol,
): RequestConnectionMetrics {
  const first = events[0];
  if (first === undefined) {
    return {
      newSocket: false,
      socketsOpened: 0,
      dnsMs: 0,
      tcpMs: 0,
      tlsMs: 0,
      totalConnectMs: 0,
      protocol: fallbackProtocol,
      reusedTlsSession: false,
    };
  }
  return {
    newSocket: true,
    socketsOpened: events.length,
    dnsMs: first.dnsMs,
    tcpMs: first.tcpMs,
    tlsMs: first.tlsMs,
    totalConnectMs: first.totalConnectMs,
    protocol: first.protocol,
    reusedTlsSession: first.reusedTlsSession,
  };
}

function assertColdConnection(label: string, conn: RequestConnectionMetrics): void {
  if (!conn.newSocket || conn.socketsOpened !== 1) {
    throw new Error(
      `Cold connection bug (${label}): expected 1 new socket, got newSocket=${conn.newSocket} socketsOpened=${conn.socketsOpened}`,
    );
  }
  if (conn.tlsMs <= 0) {
    throw new Error(
      `Cold connection bug (${label}): expected non-zero TLS handshake ms, got tlsMs=${conn.tlsMs}`,
    );
  }
}

function assertWarmConnection(label: string, conn: RequestConnectionMetrics): void {
  if (conn.newSocket || conn.socketsOpened !== 0) {
    throw new Error(
      `Warm connection bug (${label}): expected socket reuse (0 new sockets), got newSocket=${conn.newSocket} socketsOpened=${conn.socketsOpened}`,
    );
  }
}

function buildChatRequestBody(
  opts: Pick<
    ChatRequestOptions,
    | "model"
    | "systemPrompt"
    | "prompt"
    | "messages"
    | "tools"
    | "toolChoice"
    | "reasoningEffort"
    | "reasoningFormat"
    | "serviceTier"
    | "maxTokens"
  >,
): Record<string, unknown> {
  const messages: readonly ChatMessage[] =
    opts.messages ?? [
      { role: "system", content: opts.systemPrompt ?? SYSTEM_PROMPT },
      { role: "user", content: opts.prompt ?? PLAIN_PROMPT },
    ];
  const bodyObj: Record<string, unknown> = {
    model: opts.model,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.2,
    max_tokens: opts.maxTokens ?? 512,
    messages,
  };
  if (opts.tools !== undefined) {
    bodyObj.tools = opts.tools;
    bodyObj.tool_choice = opts.toolChoice ?? "auto";
  }
  if (opts.reasoningEffort !== undefined) {
    bodyObj.reasoning_effort = opts.reasoningEffort;
  }
  if (opts.reasoningFormat === "parsed") {
    bodyObj.reasoning_format = "parsed";
  }
  if (opts.serviceTier !== undefined) {
    bodyObj.service_tier = opts.serviceTier;
  }
  return bodyObj;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * S5: records a chat request that got an HTTP error (for example a 429 retry) in the usage ledger
 * as one request with 0 tokens, so the RPD check counts it.
 */
function recordHttpErrorRequest(
  opts: Pick<ChatRequestOptions, "baseUrl" | "keyAlias" | "model">,
  status: number,
): void {
  if (opts.baseUrl !== GROQ_BASE_URL && opts.baseUrl !== GEMINI_BASE_URL) {
    return;
  }
  appendUsageLedgerEntry(USAGE_LEDGER_PATH, {
    ts: new Date().toISOString(),
    keyAlias: opts.keyAlias ?? (opts.baseUrl === GEMINI_BASE_URL ? "gemini:1" : "groq:1"),
    model: opts.model,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    http_status: status,
  });
}

async function runStreamingChat(opts: ChatRequestOptions): Promise<ChatStreamOutcome> {
  const controller = new AbortController();
  const bodyObj = buildChatRequestBody(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const armTimeout = (): void => {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
  };
  const disarmTimeout = (): void => {
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
  };

  let res: Response | null = null;
  let tStart = 0;
  let rateLimitWaitMs = 0;
  let connectEventsStartIdx = 0;
  const maxRetries = opts.maxRateLimitRetries ?? MAX_RATE_LIMIT_RETRIES;
  try {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      connectEventsStartIdx = opts.instr.getConnectEventsCount();
      tStart = performance.now();
      armTimeout();
      try {
        res = await fetch(`${opts.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${opts.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(bodyObj),
          dispatcher: opts.instr.agent,
          signal: controller.signal,
        });
      } catch (err) {
        disarmTimeout();
        if (timedOut) {
          throw new RequestTimeoutError(opts.model, timeoutMs);
        }
        throw err;
      }

      if (res.status !== 429) {
        break;
      }
      disarmTimeout();
      recordHttpErrorRequest(opts, 429);
      const errText = await res.text();
      const allHeaders = extractAllHeaders(res.headers);
      if (isDailyRateLimitBody(errText)) {
        throw new DailyQuotaError(opts.model, errText, allHeaders);
      }
      if (attempt === maxRetries) {
        throw new HttpStatusError(
          429,
          opts.model,
          errText,
          `POST ${opts.baseUrl}/chat/completions (${opts.model}) failed ${res.status}: ${errText}`,
          allHeaders,
        );
      }
      const waitMs = computeRateLimitWaitMs(res, errText);
      rateLimitWaitMs += waitMs;
      console.warn(
        `[RateLimit] 429 on ${opts.model} (attempt ${attempt + 1}/${maxRetries}), waiting ${waitMs} ms`,
      );
      await sleep(waitMs);
    }

    if (!res) {
      throw new Error("Fetch did not return a response");
    }
    if (!res.ok) {
      recordHttpErrorRequest(opts, res.status);
      const errText = await res.text();
      throw new HttpStatusError(
        res.status,
        opts.model,
        errText,
        `POST ${opts.baseUrl}/chat/completions (${opts.model}) failed ${res.status}: ${errText}`,
      );
    }
    if (!res.body) {
      throw new Error("Response body was null");
    }

    const cfRayLocation = extractCfRayLocation(res.headers);
    const groqRegion = extractGroqRegion(res.headers);
    const serverTimingHeader = res.headers.get("server-timing");
    const rateLimitHeaders = extractRateLimitHeaders(res.headers);

    const sse = new SseParser();
    const acc = new GroqStreamAccumulator();
    const splitter = new SentenceSplitter();

    let firstContentTimestampMs: number | null = null;
    let firstReasoningMs: number | null = null;
    let firstToolCallMs: number | null = null;
    let firstAnyTokenMs: number | null = null;
    let ttftMs: number | null = null;
    let toolCallAssembledMs: number | null = null;
    let lastToolDeltaTimestampMs: number | null = null;
    let firstSentenceAbsMs: number | null = null;
    let abortedAtMs: number | null = null;
    let deltasAfterAbort = 0;

    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const now = performance.now();
        const events = sse.push(value);
        for (const evt of events) {
          if (abortedAtMs !== null) {
            deltasAfterAbort += 1;
            continue;
          }
          const step = acc.pushEventData(evt.data, evt.event);
          if (step.done) continue;
          if (firstReasoningMs === null && step.reasoningDelta.length > 0) {
            firstReasoningMs = now - tStart;
          }
          if (firstToolCallMs === null && step.hasToolCallDelta) {
            firstToolCallMs = now - tStart;
          }
          if (
            firstAnyTokenMs === null &&
            (step.reasoningDelta.length > 0 || step.isFirstContentDelta || step.hasToolCallDelta)
          ) {
            firstAnyTokenMs = now - tStart;
          }
          if (step.hasToolCallDelta) {
            lastToolDeltaTimestampMs = now;
          }
          if (step.finishReason === "tool_calls" && toolCallAssembledMs === null) {
            toolCallAssembledMs = now - tStart;
          }
          if (step.isFirstContentDelta && ttftMs === null) {
            firstContentTimestampMs = now;
            ttftMs = now - tStart;
          }
          if (step.contentDelta.length > 0) {
            const sentences = splitter.push(step.contentDelta);
            if (sentences.length > 0 && firstSentenceAbsMs === null) {
              firstSentenceAbsMs = now - tStart;
            }
          }
          if (opts.abortOnFirstContent && step.isFirstContentDelta) {
            abortedAtMs = now;
            controller.abort();
            break;
          }
        }
        if (abortedAtMs !== null) {
          break;
        }
      }
    } catch (err) {
      if (timedOut) {
        throw new RequestTimeoutError(opts.model, timeoutMs);
      }
      if (!(abortedAtMs !== null && err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
    } finally {
      if (abortedAtMs !== null || timedOut) {
        await reader.cancel().catch(() => undefined);
      } else {
        const flushNow = performance.now();
        for (const evt of sse.flush()) {
          const step = acc.pushEventData(evt.data, evt.event);
          if (step.done) continue;
          if (firstReasoningMs === null && step.reasoningDelta.length > 0) {
            firstReasoningMs = flushNow - tStart;
          }
          if (firstToolCallMs === null && step.hasToolCallDelta) {
            firstToolCallMs = flushNow - tStart;
          }
          if (
            firstAnyTokenMs === null &&
            (step.reasoningDelta.length > 0 || step.isFirstContentDelta || step.hasToolCallDelta)
          ) {
            firstAnyTokenMs = flushNow - tStart;
          }
          if (step.hasToolCallDelta) {
            lastToolDeltaTimestampMs = flushNow;
          }
          if (step.finishReason === "tool_calls" && toolCallAssembledMs === null) {
            toolCallAssembledMs = flushNow - tStart;
          }
          if (step.isFirstContentDelta && ttftMs === null) {
            firstContentTimestampMs = flushNow;
            ttftMs = flushNow - tStart;
          }
          if (step.contentDelta.length > 0) {
            const sentences = splitter.push(step.contentDelta);
            if (sentences.length > 0 && firstSentenceAbsMs === null) {
              firstSentenceAbsMs = flushNow - tStart;
            }
          }
        }
        const remaining = splitter.flush();
        if (remaining.length > 0 && firstSentenceAbsMs === null && ttftMs !== null) {
          firstSentenceAbsMs = performance.now() - tStart;
        }
      }
    }

    const totalMs = performance.now() - tStart;
    const parsed = acc.result();
    if (toolCallAssembledMs === null && parsed.toolCalls.length > 0) {
      toolCallAssembledMs =
        lastToolDeltaTimestampMs !== null ? lastToolDeltaTimestampMs - tStart : totalMs;
    }

    const firstSentenceRelMs =
      firstSentenceAbsMs !== null && ttftMs !== null ? firstSentenceAbsMs - ttftMs : null;
    const connection = buildConnectionMetrics(
      opts.instr.getConnectEventsSince(connectEventsStartIdx),
      opts.instr.getLastProtocol(),
    );

    if (opts.baseUrl === GROQ_BASE_URL || opts.baseUrl === GEMINI_BASE_URL) {
      const keyAlias =
        opts.keyAlias ??
        (opts.baseUrl === GEMINI_BASE_URL ? "gemini:1" : "groq:1");
      if (
        parsed.usage.totalTokens !== null ||
        parsed.usage.promptTokens !== null ||
        parsed.usage.completionTokens !== null
      ) {
        const promptTokens = parsed.usage.promptTokens ?? 0;
        const completionTokens = parsed.usage.completionTokens ?? 0;
        const totalTokens = parsed.usage.totalTokens ?? promptTokens + completionTokens;
        appendUsageLedgerEntry(USAGE_LEDGER_PATH, {
          ts: new Date().toISOString(),
          keyAlias,
          model: opts.model,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
        });
      } else {
        const est = estimateMedianTokensForModel(readUsageLedger(USAGE_LEDGER_PATH), opts.model);
        appendUsageLedgerEntry(USAGE_LEDGER_PATH, {
          ts: new Date().toISOString(),
          keyAlias,
          model: opts.model,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: est.tokens,
          estimated: true,
        });
      }
    }

    const reasoningFormatSent: "parsed" | "not sent" =
      bodyObj.reasoning_format === "parsed" ? "parsed" : "not sent";

    return {
      parsed,
      startTimestampMs: tStart,
      firstContentTimestampMs,
      firstContentMs: ttftMs,
      firstReasoningMs,
      firstToolCallMs,
      firstAnyTokenMs,
      ttftMs,
      reasoningFormatSent,
      toolCallAssembledMs,
      firstSentenceAbsMs,
      firstSentenceRelMs,
      totalMs,
      rateLimitWaitMs,
      deltasAfterAbort,
      aborted: abortedAtMs !== null,
      connection,
      cfRayLocation,
      groqRegion,
      serverTimingHeader,
      rateLimitHeaders,
    };
  } finally {
    disarmTimeout();
  }
}

function executeLocalTool(
  toolCall: AssembledToolCall,
  sessionTimezone: string = DEFAULT_SESSION_TIMEZONE,
): {
  readonly output: string;
  readonly execMs: number;
} {
  const t0 = performance.now();
  let payload: Record<string, unknown>;
  if (toolCall.name === "get_current_time") {
    const parsed = CurrentTimeArgsSchema.safeParse(toolCall.parsedArguments);
    const requestedTz = parsed.success ? (parsed.data.timezone ?? sessionTimezone) : sessionTimezone;
    let usedTz = requestedTz;
    let formatted: string;
    try {
      formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: requestedTz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      }).format(new Date());
    } catch {
      usedTz = "UTC";
      formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      }).format(new Date());
    }
    payload = { time: formatted, timezone: usedTz };
  } else if (toolCall.name === "get_order_status") {
    const parsed = OrderStatusArgsSchema.safeParse(toolCall.parsedArguments);
    const orderId = parsed.success ? parsed.data.order_id : "unknown";
    payload = { order_id: orderId, status: "shipped", eta: "tomorrow by 6 PM" };
  } else {
    payload = { error: `Unknown tool: ${toolCall.name}` };
  }
  const output = JSON.stringify(payload);
  const execMs = performance.now() - t0;
  return { output, execMs };
}

async function probeReasoningSettings(
  baseUrl: string,
  apiKey: string,
  model: string,
  overrideEffort: ReasoningEffort | undefined,
  allowReasoningFormat: boolean,
  keyAlias?: string,
): Promise<ModelProbeWithBudget> {
  const instr = createInstrumentedAgent(false);
  let probeRequestsSpent = 0;
  let lastHeaders: Record<string, string> = {};

  const doProbe = async (
    prompt: string,
    maxTokens: number,
    reasoningEffort?: ReasoningEffort,
    reasoningFormat?: "parsed" | "default",
  ) => {
    probeRequestsSpent += 1;
    const outcome = await runStreamingChat({
      baseUrl,
      apiKey,
      ...(keyAlias !== undefined ? { keyAlias } : {}),
      model,
      prompt,
      tools: undefined,
      reasoningEffort,
      reasoningFormat,
      instr,
      maxTokens,
    });
    if (Object.keys(outcome.rateLimitHeaders).length > 0) {
      lastHeaders = outcome.rateLimitHeaders;
    }
    return outcome;
  };

  try {
    if (overrideEffort !== undefined) {
      let reasoningFormat: "parsed" | "default" = "default";
      if (allowReasoningFormat && overrideEffort !== "none") {
        try {
          await doProbe("Say ok.", 16, overrideEffort, "parsed");
          reasoningFormat = "parsed";
        } catch {
          await doProbe("Say ok.", 16, overrideEffort, undefined);
        }
      } else {
        await doProbe("Say ok.", 16, overrideEffort, undefined);
      }
      return {
        probe: {
          model,
          isReasoningModel: overrideEffort !== "none",
          reasoningEffort: overrideEffort,
          reasoningFormat,
        },
        probeRequestsSpent,
        rateLimitHeaders: lastHeaders,
      };
    }

    const defaultProbe = await doProbe("Reply with the word ok.", 24);
    const hasReasoning =
      defaultProbe.parsed.reasoningDeltaCount > 0 ||
      (defaultProbe.parsed.usage.reasoningTokens ?? 0) > 0 ||
      defaultProbe.parsed.content.includes("<think>");

    if (!hasReasoning) {
      if (!allowReasoningFormat) {
        for (const effort of ["none", "minimal", "low"] as const) {
          try {
            await doProbe("Reply with ok.", 16, effort);
            return {
              probe: {
                model,
                isReasoningModel: true,
                reasoningEffort: effort,
                reasoningFormat: "default",
              },
              probeRequestsSpent,
              rateLimitHeaders: lastHeaders,
            };
          } catch {
            // Try next lowest effort tier.
          }
        }
      }
      return {
        probe: {
          model,
          isReasoningModel: false,
          reasoningEffort: "not_applicable",
          reasoningFormat: "default",
        },
        probeRequestsSpent,
        rateLimitHeaders: lastHeaders,
      };
    }

    const efforts: readonly ReasoningEffort[] = ["none", "minimal", "low"];
    for (const effort of efforts) {
      if (allowReasoningFormat && effort !== "none") {
        try {
          await doProbe("Reply with ok.", 16, effort, "parsed");
          return {
            probe: {
              model,
              isReasoningModel: true,
              reasoningEffort: effort,
              reasoningFormat: "parsed",
            },
            probeRequestsSpent,
            rateLimitHeaders: lastHeaders,
          };
        } catch {
          // Fallback without reasoning_format below.
        }
      }
      try {
        await doProbe("Reply with ok.", 16, effort);
        return {
          probe: {
            model,
            isReasoningModel: effort !== "none",
            reasoningEffort: effort,
            reasoningFormat: "default",
          },
          probeRequestsSpent,
          rateLimitHeaders: lastHeaders,
        };
      } catch {
        // Try next effort tier.
      }
    }

    return {
      probe: {
        model,
        isReasoningModel: true,
        reasoningEffort: "not_applicable",
        reasoningFormat: "default",
      },
      probeRequestsSpent,
      rateLimitHeaders: lastHeaders,
    };
  } finally {
    await instr.close();
  }
}

function summarizeConnectionMetrics(conns: readonly RequestConnectionMetrics[]) {
  const newSocketConns = conns.filter((c) => c.newSocket);
  return {
    n: conns.length,
    newSockets: newSocketConns.length,
    newSocketRate: formatPct(newSocketConns.length, conns.length),
    dnsMs: summarize(newSocketConns.map((c) => c.dnsMs)),
    tcpMs: summarize(newSocketConns.map((c) => c.tcpMs)),
    tlsMs: summarize(newSocketConns.map((c) => c.tlsMs)),
    totalConnectMs: summarize(newSocketConns.map((c) => c.totalConnectMs)),
  };
}

function summarizePlainRuns(runs: readonly PlainRunSample[]) {
  const ttfts = runs.map((r) => r.ttftMs).filter((v): v is number => v !== null);
  const firstAnyTokens = runs.map((r) => r.firstAnyTokenMs).filter((v): v is number => v !== null);
  const absFirst = runs.map((r) => r.firstSentenceAbsMs).filter((v): v is number => v !== null);
  const relFirst = runs.map((r) => r.firstSentenceRelMs).filter((v): v is number => v !== null);
  const totals = runs.map((r) => r.totalMs);
  const reasoning = runs.map((r) => r.reasoningTokens);
  const serverQueues = runs.map((r) => r.serverQueueMs).filter((v): v is number => v !== null);
  const serverPrompts = runs.map((r) => r.serverPromptMs).filter((v): v is number => v !== null);
  const serverCompletions = runs.map((r) => r.serverCompletionMs).filter((v): v is number => v !== null);
  const serverPreFirstTokens = runs
    .map((r) => r.serverPreFirstTokenMs)
    .filter((v): v is number => v !== null);
  const serverPreContentEsts = runs
    .map((r) => r.serverPreContentEstMs)
    .filter((v): v is number => v !== null);
  const networkFirstTokens = runs
    .map((r) => r.networkFirstTokenMs)
    .filter((v): v is number => v !== null);
  const networkContentTtfts = runs
    .map((r) => r.networkContentTtftMs)
    .filter((v): v is number => v !== null);
  const wrongToolCalls = runs.filter((r) => r.wronglyCalledTool).length;
  const protocols = [...new Set(runs.map((r) => r.protocol))];
  const edgeLocations = [
    ...new Set(runs.map((r) => r.cfRayLocation).filter((v): v is string => v !== null)),
  ];
  const groqRegions = [
    ...new Set(runs.map((r) => r.groqRegion).filter((v): v is string => v !== null)),
  ];
  const serverTimingHeaders = [
    ...new Set(runs.map((r) => r.serverTimingHeader).filter((v): v is string => v !== null)),
  ];
  const rateLimits = Object.assign({}, ...runs.map((r) => r.rateLimitHeaders));

  return {
    n: runs.length,
    ttftMs: summarize(ttfts),
    firstAnyTokenMs: summarize(firstAnyTokens),
    firstSentenceAbsMs: summarize(absFirst),
    firstSentenceRelMs: summarize(relFirst),
    totalMs: summarize(totals),
    reasoningTokens: summarize(reasoning),
    serverTimings: {
      available: serverPreFirstTokens.length > 0,
      sampleCount: serverPreFirstTokens.length,
      queueTimeMs: summarize(serverQueues),
      promptTimeMs: summarize(serverPrompts),
      completionTimeMs: summarize(serverCompletions),
      serverPreFirstTokenMs: summarize(serverPreFirstTokens),
      serverPreContentEstMs: summarize(serverPreContentEsts),
      networkFirstTokenMs: summarize(networkFirstTokens),
      networkContentTtftMs: summarize(networkContentTtfts),
    },
    wrongToolCalls,
    wrongToolCallRate: formatPct(wrongToolCalls, runs.length),
    connection: summarizeConnectionMetrics(runs.map((r) => r.connection)),
    protocols,
    edgeLocations,
    groqRegions,
    serverTimingHeaders,
    rateLimitHeaders: rateLimits,
  };
}

function summarizeToolRuns(
  utterance: string,
  prompt: string,
  expectedTool: string,
  runs: readonly ToolRunSample[],
) {
  const passedCount = runs.filter((r) => r.passed).length;
  const fillerRuns = runs.filter((r) => r.emittedContentBeforeToolCall);
  const fillerTtfts = fillerRuns
    .map((r) => r.preToolContentTtftMs)
    .filter((v): v is number => v !== null);
  const followupSuccessCount = runs.filter((r) => r.followupSucceeded).length;
  const req1Ttfts = runs.map((r) => r.req1TtftMs).filter((v): v is number => v !== null);
  const req1FirstAnyTokens = runs
    .map((r) => r.req1FirstAnyTokenMs)
    .filter((v): v is number => v !== null);
  const tToolCalls = runs.map((r) => r.tToolCallMs).filter((v): v is number => v !== null);
  const tExecs = runs.map((r) => r.tExecMs).filter((v): v is number => v !== null);
  const followupTtfts = runs.map((r) => r.followupTtftMs).filter((v): v is number => v !== null);
  const e2es = runs.map((r) => r.e2eMs).filter((v): v is number => v !== null);
  const totals = runs.map((r) => r.totalMs);
  const reasoningReq1 = runs.map((r) => r.reasoningTokensReq1);
  const reasoningReq2 = runs.map((r) => r.reasoningTokensReq2);
  const protocols = [...new Set(runs.map((r) => r.protocol))];
  const edgeLocations = [
    ...new Set(runs.map((r) => r.cfRayLocation).filter((v): v is string => v !== null)),
  ];
  const groqRegions = [
    ...new Set(runs.map((r) => r.groqRegion).filter((v): v is string => v !== null)),
  ];
  const rateLimits = Object.assign({}, ...runs.map((r) => r.rateLimitHeaders));
  const req2Conns = runs
    .map((r) => r.connectionReq2)
    .filter((c): c is RequestConnectionMetrics => c !== null);

  return {
    utterance,
    prompt,
    expectedTool,
    n: runs.length,
    passedCount,
    toolCorrectnessRate: formatPct(passedCount, runs.length),
    followupSucceededCount: followupSuccessCount,
    followupSuccessRate: formatPct(followupSuccessCount, runs.length),
    fillerCount: fillerRuns.length,
    fillerRate: formatPct(fillerRuns.length, runs.length),
    preToolContentTtftMs: summarize(fillerTtfts),
    req1TtftMs: summarize(req1Ttfts),
    req1FirstAnyTokenMs: summarize(req1FirstAnyTokens),
    tToolCallMs: summarize(tToolCalls),
    tExecMs: summarize(tExecs),
    followupTtftMs: summarize(followupTtfts),
    e2eMs: summarize(e2es),
    totalMs: summarize(totals),
    reasoningTokensReq1: summarize(reasoningReq1),
    reasoningTokensReq2: summarize(reasoningReq2),
    connectionReq1: summarizeConnectionMetrics(runs.map((r) => r.connectionReq1)),
    connectionReq2: summarizeConnectionMetrics(req2Conns),
    protocols,
    edgeLocations,
    groqRegions,
    rateLimitHeaders: rateLimits,
    failureReasons: runs.filter((r) => !r.passed).map((r) => r.reason),
    plainTextSamples: runs
      .filter((r) => !r.calledAnyTool && r.req1Content.length > 0)
      .slice(0, 3)
      .map((r) => ({
        content: r.req1Content,
        finishReason: r.req1FinishReason,
        ttftMs: r.req1TtftMs,
      })),
  };
}

function summarizeCancelRuns(
  runs: readonly CancelCycleSample[],
  warmBaselineLabel: string,
  normalWarmTtftMedian: number | null,
) {
  const postTtfts = runs.map((r) => r.postAbortTtftMs).filter((v): v is number => v !== null);
  const reconnects = runs.filter((r) => r.newSocketConnects > 0 || r.newAgentConnections > 0).length;
  const maxDeltasAfterAbort = Math.max(0, ...runs.map((r) => r.deltasAfterAbort));
  const protocols = [...new Set(runs.map((r) => r.protocol))];
  const edgeLocations = [
    ...new Set(runs.map((r) => r.cfRayLocation).filter((v): v is string => v !== null)),
  ];
  const postStats = summarize(postTtfts);
  const deltaVsWarmMedianMs =
    postStats.median !== null && normalWarmTtftMedian !== null
      ? postStats.median - normalWarmTtftMedian
      : null;

  return {
    n: runs.length,
    warmBaselineLabel,
    maxDeltasAfterAbort,
    reconnects,
    reconnectRate: formatPct(reconnects, runs.length),
    postAbortTtftMs: postStats,
    normalWarmTtftMedianMs: normalWarmTtftMedian,
    deltaVsWarmMedianMs,
    followUpConnection: summarizeConnectionMetrics(runs.map((r) => r.followUpConnection)),
    protocols,
    edgeLocations,
  };
}

async function runToolTurn(
  apiKey: string,
  probe: ModelProbeResult,
  warmInstr: InstrumentedAgent,
  prompt: string,
  validate: (
    toolCalls: readonly AssembledToolCall[],
    streamError?: StreamErrorInfo | null,
  ) => ToolValidationResult,
  label: string,
  toolChoiceReq1: ToolChoiceOption = "auto",
  options: {
    readonly baseUrl?: string;
    readonly keyAlias?: string;
    readonly systemPrompt?: string;
    readonly tools?: readonly OpenAiToolDefinition[];
    readonly serviceTier?: GroqServiceTier;
    readonly sessionTimezone?: string;
  } = {},
): Promise<ToolRunSample> {
  const baseUrl = options.baseUrl ?? GROQ_BASE_URL;
  const reasoningEffort =
    probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;
  const systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT;
  const tools = options.tools ?? VOICE_TOOLS;
  const sessionTimezone = options.sessionTimezone ?? DEFAULT_SESSION_TIMEZONE;

  const req1 = await runStreamingChat({
    baseUrl,
    apiKey,
    ...(options.keyAlias !== undefined ? { keyAlias: options.keyAlias } : {}),
    model: probe.model,
    systemPrompt,
    prompt,
    tools,
    toolChoice: toolChoiceReq1,
    reasoningEffort,
    reasoningFormat: probe.reasoningFormat,
    serviceTier: options.serviceTier,
    instr: warmInstr,
  });
  assertWarmConnection(`${label}:req1`, req1.connection);

  const validation = validate(req1.parsed.toolCalls, req1.parsed.streamError);
  let tExecMs: number | null = null;
  let followupTtftMs: number | null = null;
  let followupFirstSentenceAbsMs: number | null = null;
  let followupSucceeded = false;
  let e2eMs: number | null = null;
  let req2Connection: RequestConnectionMetrics | null = null;
  let req2Metrics: Task3dRequestMetrics | null = null;
  let req2ServerQueueMs: number | null = null;
  let reasoningTokensReq2 = 0;
  let totalMs = req1.totalMs;
  let cfRayLocation = req1.cfRayLocation;
  let groqRegion = req1.groqRegion;
  let rateLimitHeaders = req1.rateLimitHeaders;

  if (validation.passed && req1.parsed.toolCalls.length > 0) {
    const toolMessages: ChatMessage[] = [];
    let execAccum = 0;
    for (const tc of req1.parsed.toolCalls) {
      const exec = executeLocalTool(tc, sessionTimezone);
      execAccum += exec.execMs;
      toolMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: exec.output,
      });
    }
    tExecMs = execAccum;

    const followupMessages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt },
      {
        role: "assistant",
        content: req1.parsed.content.length > 0 ? req1.parsed.content : null,
        tool_calls: req1.parsed.toolCalls.map((tc) => ({
          id: tc.id,
          type: tc.type || "function",
          function: {
            name: tc.name,
            arguments: tc.rawArguments,
          },
        })),
      },
      ...toolMessages,
    ];

    const req2 = await runStreamingChat({
      baseUrl,
      apiKey,
      ...(options.keyAlias !== undefined ? { keyAlias: options.keyAlias } : {}),
      model: probe.model,
      messages: followupMessages,
      tools,
      toolChoice: "auto",
      reasoningEffort,
      reasoningFormat: probe.reasoningFormat,
      serviceTier: options.serviceTier,
      instr: warmInstr,
    });
    assertWarmConnection(`${label}:req2`, req2.connection);

    req2Connection = req2.connection;
    req2Metrics = toTask3dRequestMetrics(req2);
    req2ServerQueueMs = req2.parsed.usage.queueTimeMs;
    followupTtftMs = req2.ttftMs;
    followupFirstSentenceAbsMs = req2.firstSentenceAbsMs;
    followupSucceeded = req2.ttftMs !== null && req2.parsed.toolCalls.length === 0;
    e2eMs =
      req2.firstContentTimestampMs !== null
        ? req2.firstContentTimestampMs - req1.startTimestampMs - req2.rateLimitWaitMs
        : null;
    reasoningTokensReq2 = req2.parsed.usage.reasoningTokens ?? 0;
    totalMs = req1.totalMs + execAccum + req2.totalMs;
    if (req2.cfRayLocation) cfRayLocation = req2.cfRayLocation;
    if (req2.groqRegion) groqRegion = req2.groqRegion;
    rateLimitHeaders = { ...rateLimitHeaders, ...req2.rateLimitHeaders };
  }

  return {
    ...validation,
    emittedContentBeforeToolCall: req1.parsed.emittedContentBeforeToolCall,
    preToolContentTtftMs: req1.parsed.emittedContentBeforeToolCall ? req1.ttftMs : null,
    req1TtftMs: req1.ttftMs,
    req1FirstAnyTokenMs: req1.firstAnyTokenMs,
    req1Content: req1.parsed.content,
    req1FinishReason: req1.parsed.finishReason,
    req1StreamError: req1.parsed.streamError,
    req1ServerQueueMs: req1.parsed.usage.queueTimeMs,
    req2ServerQueueMs,
    req1ToolCalls: req1.parsed.toolCalls,
    req1Metrics: toTask3dRequestMetrics(req1),
    req2Metrics,
    tToolCallMs: req1.toolCallAssembledMs,
    tExecMs,
    followupTtftMs,
    followupFirstSentenceAbsMs,
    followupSucceeded,
    e2eMs,
    totalMs,
    reasoningTokensReq1: req1.parsed.usage.reasoningTokens ?? 0,
    reasoningTokensReq2,
    connectionReq1: req1.connection,
    connectionReq2: req2Connection,
    protocol: req1.connection.protocol,
    cfRayLocation,
    groqRegion,
    rateLimitHeaders,
  };
}

function toPlainRunSample(res: ChatStreamOutcome): PlainRunSample {
  const queueMs = res.parsed.usage.queueTimeMs;
  const promptMs = res.parsed.usage.promptTimeMs;
  const completionMs = res.parsed.usage.completionTimeMs;
  const reasoningTokens = res.parsed.usage.reasoningTokens ?? 0;
  const completionTokens = res.parsed.usage.completionTokens ?? 0;
  const serverPreFirstTokenMs =
    queueMs !== null && promptMs !== null ? queueMs + promptMs : null;
  const reasoningEstMs =
    reasoningTokens > 0 && completionTokens > 0 && completionMs !== null
      ? completionMs * (reasoningTokens / completionTokens)
      : 0;
  const serverPreContentEstMs =
    serverPreFirstTokenMs !== null ? serverPreFirstTokenMs + reasoningEstMs : null;
  const networkFirstTokenMs =
    res.firstAnyTokenMs !== null && serverPreFirstTokenMs !== null
      ? res.firstAnyTokenMs - serverPreFirstTokenMs
      : null;
  const networkContentTtftMs =
    res.ttftMs !== null && serverPreContentEstMs !== null
      ? res.ttftMs - serverPreContentEstMs
      : null;

  return {
    ttftMs: res.ttftMs,
    firstAnyTokenMs: res.firstAnyTokenMs,
    firstSentenceAbsMs: res.firstSentenceAbsMs,
    firstSentenceRelMs: res.firstSentenceRelMs,
    totalMs: res.totalMs,
    reasoningTokens,
    wronglyCalledTool: res.parsed.toolCalls.length > 0,
    serverQueueMs: queueMs,
    serverPromptMs: promptMs,
    serverCompletionMs: completionMs,
    serverPreFirstTokenMs,
    serverPreContentEstMs,
    networkFirstTokenMs,
    networkContentTtftMs,
    connection: res.connection,
    protocol: res.connection.protocol,
    cfRayLocation: res.cfRayLocation,
    groqRegion: res.groqRegion,
    serverTimingHeader: res.serverTimingHeader,
    rateLimitHeaders: res.rateLimitHeaders,
  };
}

async function runSingleCancelCycle(
  apiKey: string,
  probe: ModelProbeResult,
  instr: InstrumentedAgent,
  allowH2: boolean,
  iteration: number,
): Promise<CancelCycleSample> {
  const reasoningEffort =
    probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;

  const abortedRun = await runStreamingChat({
    baseUrl: GROQ_BASE_URL,
    apiKey,
    model: probe.model,
    prompt: PLAIN_PROMPT,
    tools: VOICE_TOOLS,
    reasoningEffort,
    reasoningFormat: probe.reasoningFormat,
    instr,
    abortOnFirstContent: true,
  });
  assertWarmConnection(
    `${probe.model}:D-${allowH2 ? "h2" : "h1"}[${iteration}]:aborted`,
    abortedRun.connection,
  );
  if (!abortedRun.aborted) {
    throw new Error(
      `${probe.model} D-${allowH2 ? "h2" : "h1"} cycle ${iteration + 1}: stream finished without emitting content before abort`,
    );
  }
  if (abortedRun.deltasAfterAbort > 0) {
    throw new Error(
      `${probe.model} D-${allowH2 ? "h2" : "h1"} cycle ${iteration + 1}: expected 0 deltas after abort, saw ${abortedRun.deltasAfterAbort}`,
    );
  }

  const agentConnBefore = instr.getConnectCount();
  const sockConnBefore = instr.getSocketCount();
  const followUp = await runStreamingChat({
    baseUrl: GROQ_BASE_URL,
    apiKey,
    model: probe.model,
    prompt: PLAIN_PROMPT,
    tools: VOICE_TOOLS,
    reasoningEffort,
    reasoningFormat: probe.reasoningFormat,
    instr,
  });

  // Yield briefly so undici returns the finished HTTP/1.1 keep-alive socket before the next iteration.
  await sleep(25);

  return {
    abortedTtftMs: abortedRun.ttftMs ?? abortedRun.totalMs,
    deltasAfterAbort: abortedRun.deltasAfterAbort,
    postAbortTtftMs: followUp.ttftMs,
    newAgentConnections: instr.getConnectCount() - agentConnBefore,
    newSocketConnects: instr.getSocketCount() - sockConnBefore,
    abortedConnection: abortedRun.connection,
    followUpConnection: followUp.connection,
    protocol: followUp.connection.protocol,
    cfRayLocation: followUp.cfRayLocation,
  };
}

interface GroqCandidateSpec {
  readonly role: "fast" | "reliable" | "noreason";
  readonly keyAlias?: string;
  readonly model: string;
  readonly probeWithBudget: ModelProbeWithBudget;
}

interface ModelBuckets {
  readonly coldRuns: PlainRunSample[];
  readonly warmH1Runs: PlainRunSample[];
  readonly warmH2Runs: PlainRunSample[];
  readonly toolTimeRuns: ToolRunSample[];
  readonly toolOrderRuns: ToolRunSample[];
  readonly cancelH1Runs: CancelCycleSample[];
  readonly cancelH2Runs: CancelCycleSample[];
}

function buildGroqModelReport(
  probe: ModelProbeResult,
  buckets: ModelBuckets,
) {
  const coldSummary = summarizePlainRuns(buckets.coldRuns);
  const warmSummary = summarizePlainRuns(buckets.warmH1Runs);
  const warmH2Summary = summarizePlainRuns(buckets.warmH2Runs);
  const toolTimeSummary = summarizeToolRuns(
    "time",
    TIME_TOOL_PROMPT,
    "get_current_time",
    buckets.toolTimeRuns,
  );
  const toolOrderSummary = summarizeToolRuns(
    "order",
    ORDER_TOOL_PROMPT,
    "get_order_status",
    buckets.toolOrderRuns,
  );
  const cancelH1 = summarizeCancelRuns(
    buckets.cancelH1Runs,
    "B: Warm H1",
    warmSummary.ttftMs.median,
  );
  const cancelH2 = summarizeCancelRuns(
    buckets.cancelH2Runs,
    "B-h2: Warm H2",
    warmH2Summary.ttftMs.median,
  );

  return {
    settings: probe,
    scenarioA_cold: coldSummary,
    scenarioB_warm: warmSummary,
    scenarioB_warmH2: warmH2Summary,
    scenarioC_tool_time: toolTimeSummary,
    scenarioC_tool_order: toolOrderSummary,
    scenarioD_cancelH1: cancelH1,
    scenarioD_cancelH2: cancelH2,
  };
}

async function runInterleavedGroqSuite(
  apiKey: string,
  candidates: readonly GroqCandidateSpec[],
) {
  const warmH1Instr = createInstrumentedAgent(false);
  const warmH2Instr = createInstrumentedAgent(true);
  const cancelH2Instr = createInstrumentedAgent(true);
  const pacer = new PerModelRatePacer();

  const bucketsByRole = new Map<string, ModelBuckets>();
  for (const c of candidates) {
    bucketsByRole.set(c.role, {
      coldRuns: [],
      warmH1Runs: [],
      warmH2Runs: [],
      toolTimeRuns: [],
      toolOrderRuns: [],
      cancelH1Runs: [],
      cancelH2Runs: [],
    });
  }

  try {
    await listModels(GROQ_BASE_URL, apiKey, warmH1Instr.agent);
    await listModels(GROQ_BASE_URL, apiKey, warmH2Instr.agent);
    await listModels(GROQ_BASE_URL, apiKey, cancelH2Instr.agent);

    for (let i = 0; i < N_RUNS; i += 1) {
      const iterStart = performance.now();

      // Scenario A: Cold (h1, fresh Agent + disabled TLS session cache per request)
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        const reasoningEffort =
          probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;
        await pacer.waitForModel(c.model);
        const coldInstr = createInstrumentedAgent(false, { disableSessionCache: true });
        try {
          const coldRes = await runStreamingChat({
            baseUrl: GROQ_BASE_URL,
            apiKey,
            model: probe.model,
            prompt: PLAIN_PROMPT,
            tools: VOICE_TOOLS,
            reasoningEffort,
            reasoningFormat: probe.reasoningFormat,
            instr: coldInstr,
          });
          assertColdConnection(`${probe.model}:A[${i}]`, coldRes.connection);
          bucketsByRole.get(c.role)?.coldRuns.push(toPlainRunSample(coldRes));
        } finally {
          await coldInstr.close();
        }
        pacer.recordRequests(c.model, 1, GROQ_PACING_MS);
      }

      // Scenario B: Warm H1
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        const reasoningEffort =
          probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;
        await pacer.waitForModel(c.model);
        const warmH1Res = await runStreamingChat({
          baseUrl: GROQ_BASE_URL,
          apiKey,
          model: probe.model,
          prompt: PLAIN_PROMPT,
          tools: VOICE_TOOLS,
          reasoningEffort,
          reasoningFormat: probe.reasoningFormat,
          instr: warmH1Instr,
        });
        assertWarmConnection(`${probe.model}:B-h1[${i}]`, warmH1Res.connection);
        bucketsByRole.get(c.role)?.warmH1Runs.push(toPlainRunSample(warmH1Res));
        pacer.recordRequests(c.model, 1, GROQ_PACING_MS);
      }

      // Scenario B-h2: Warm H2
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        const reasoningEffort =
          probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;
        await pacer.waitForModel(c.model);
        const warmH2Res = await runStreamingChat({
          baseUrl: GROQ_BASE_URL,
          apiKey,
          model: probe.model,
          prompt: PLAIN_PROMPT,
          tools: VOICE_TOOLS,
          reasoningEffort,
          reasoningFormat: probe.reasoningFormat,
          instr: warmH2Instr,
        });
        assertWarmConnection(`${probe.model}:B-h2[${i}]`, warmH2Res.connection);
        bucketsByRole.get(c.role)?.warmH2Runs.push(toPlainRunSample(warmH2Res));
        pacer.recordRequests(c.model, 1, GROQ_PACING_MS);
      }

      // Scenario C (time): "What time is it?" -> get_current_time + follow-up
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        await pacer.waitForModel(c.model);
        const sample = await runToolTurn(
          apiKey,
          probe,
          warmH1Instr,
          TIME_TOOL_PROMPT,
          validateCurrentTimeToolCalls,
          `${probe.model}:C-time[${i}]`,
        );
        bucketsByRole.get(c.role)?.toolTimeRuns.push(sample);
        pacer.recordRequests(c.model, sample.connectionReq2 ? 2 : 1, GROQ_PACING_MS);
      }

      // Scenario C (order): "order one zero four two" -> get_order_status + follow-up
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        await pacer.waitForModel(c.model);
        const sample = await runToolTurn(
          apiKey,
          probe,
          warmH1Instr,
          ORDER_TOOL_PROMPT,
          validateOrderStatusToolCalls,
          `${probe.model}:C-order[${i}]`,
        );
        bucketsByRole.get(c.role)?.toolOrderRuns.push(sample);
        pacer.recordRequests(c.model, sample.connectionReq2 ? 2 : 1, GROQ_PACING_MS);
      }

      // Scenario D-h1: Cancel H1 (fresh pre-warmed Agent per cycle so abort teardown doesn't pollute next cycle)
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        await pacer.waitForModel(c.model);
        const cancelH1Instr = createInstrumentedAgent(false);
        try {
          await listModels(GROQ_BASE_URL, apiKey, cancelH1Instr.agent);
          const sample = await runSingleCancelCycle(apiKey, probe, cancelH1Instr, false, i);
          bucketsByRole.get(c.role)?.cancelH1Runs.push(sample);
        } finally {
          await cancelH1Instr.close();
        }
        pacer.recordRequests(c.model, 2, GROQ_PACING_MS);
      }

      // Scenario D-h2: Cancel H2
      for (const c of candidates) {
        const probe = c.probeWithBudget.probe;
        await pacer.waitForModel(c.model);
        const sample = await runSingleCancelCycle(apiKey, probe, cancelH2Instr, true, i);
        bucketsByRole.get(c.role)?.cancelH2Runs.push(sample);
        pacer.recordRequests(c.model, 2, GROQ_PACING_MS);
      }

      const elapsedSec = ((performance.now() - iterStart) / 1000).toFixed(1);
      console.log(
        `[RoundRobin] completed iteration ${i + 1}/${N_RUNS} across ${candidates.length} Groq models in ${elapsedSec} s`,
      );
    }
  } finally {
    await Promise.all([
      warmH1Instr.close(),
      warmH2Instr.close(),
      cancelH2Instr.close(),
    ]);
  }

  const reports = new Map<string, ReturnType<typeof buildGroqModelReport>>();
  for (const c of candidates) {
    const buckets = bucketsByRole.get(c.role);
    if (!buckets) continue;
    reports.set(c.role, buildGroqModelReport(c.probeWithBudget.probe, buckets));
  }
  return reports;
}

async function benchmarkGeminiScenarioB(
  apiKey: string,
  probe: ModelProbeResult,
  nRuns: number = N_RUNS,
) {
  const instr = createInstrumentedAgent(false);
  const runs: PlainRunSample[] = [];
  const reasoningEffort =
    probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;

  try {
    await listModels(GEMINI_BASE_URL, apiKey, instr.agent);
    for (let i = 0; i < nRuns; i += 1) {
      const res = await runStreamingChat({
        baseUrl: GEMINI_BASE_URL,
        apiKey,
        model: probe.model,
        prompt: PLAIN_PROMPT,
        tools: VOICE_TOOLS,
        reasoningEffort,
        instr,
      });
      assertWarmConnection(`${probe.model}:B-h1[${i}]`, res.connection);
      runs.push(toPlainRunSample(res));
      if (i + 1 < nRuns) {
        await sleep(GEMINI_PACING_MS);
      }
    }
  } finally {
    await instr.close();
  }

  const warmSummary = summarizePlainRuns(runs);
  return {
    settings: probe,
    scenarioB_warm: warmSummary,
  };
}

function checkGroqTokenBudget(
  plans: readonly PlannedModelRequests[],
  ledgerPath: string = USAGE_LEDGER_PATH,
  assumedUsedByModel: ReadonlyMap<string, number> = new Map(),
): readonly ModelTokenBudget[] {
  const entries = readUsageLedger(ledgerPath);
  const coverage = getLedgerCoverageInfo(entries);
  const evaluation = evaluateGroqTokenBudgets(
    entries,
    plans,
    Date.now(),
    GROQ_TPD_LIMIT,
    assumedUsedByModel,
  );

  console.log(
    `\n=== Groq Token Budget Check (limit=${GROQ_TPD_LIMIT.toLocaleString("en-US")} TPD/model) ===`,
  );
  console.log(`  Ledger: ${ledgerPath} (${entries.length} recorded requests)`);
  if (coverage.isYoungerThan24h) {
    if (coverage.ageMs === null) {
      console.warn(
        "  [WARN] Usage ledger is empty (younger than 24 h) — earlier usage is not tracked; pass --assume-used <model>=<tokens> to include pre-ledger usage.",
      );
    } else {
      const hours = (coverage.ageMs / 3_600_000).toFixed(1);
      console.warn(
        `  [WARN] Usage ledger is younger than 24 h (${hours} h since ${coverage.oldestTs}) — earlier usage in the 24 h window is not tracked; pass --assume-used <model>=<tokens> to include it.`,
      );
    }
  }
  for (const b of evaluation.models) {
    const alias = b.keyAlias ?? inferDefaultKeyAlias(b.model);
    const estDetail =
      b.estimatedTokensSource === "ledger_median"
        ? `median=${b.medianTokensPerRequest} tok/req from ${b.ledgerSamples} ledger samples`
        : `default=${b.medianTokensPerRequest} tok/req (no ledger data)`;
    const assumedStr =
      b.assumedUsed !== undefined && b.assumedUsed > 0 ? ` (incl. assumed=${b.assumedUsed})` : "";
    console.log(
      `  [${alias}] ${b.model}: planned=${b.plannedRequests} reqs | est=${b.estimatedTokens} tok (${estDetail}) | ` +
        `used_24h=${b.usedLast24h} tok${assumedStr} | projected=${b.projectedTotalTokens}/${b.limitTpd} -> ${b.withinLimit ? "OK" : "STOP"}`,
    );
  }

  if (!evaluation.ok) {
    const over = evaluation.models
      .filter((m) => !m.withinLimit)
      .map(
        (m) =>
          `[${m.keyAlias ?? inferDefaultKeyAlias(m.model)}] ${m.model}: used_24h=${m.usedLast24h} + est=${m.estimatedTokens} = ${m.projectedTotalTokens} > ${m.limitTpd}`,
      )
      .join("; ");
    throw new Error(
      `Stopping before live run: estimated token usage would exceed Groq 200,000 TPD limit (${over})`,
    );
  }

  return evaluation.models;
}

function checkGroqRequestBudget(
  modelsBaselineHeaders: Record<string, string>,
  candidates: readonly GroqCandidateSpec[],
  plannedRequestsByRole?: ReadonlyMap<string, number>,
  budgetNote?: string,
): {
  readonly modelsEndpointHasRateLimitHeaders: boolean;
  readonly entries: readonly RequestBudgetEntry[];
} {
  const modelsEndpointRemainingRaw = modelsBaselineHeaders["x-ratelimit-remaining-requests"];
  const modelsEndpointHasRateLimitHeaders = modelsEndpointRemainingRaw !== undefined;
  const defaultPlanned = N_RUNS * GROQ_REQUESTS_PER_ITERATION;

  console.log("\n=== Groq Request Budget Check ===");
  console.log(
    `  /models x-ratelimit-remaining-requests: ${modelsEndpointRemainingRaw ?? "not returned by Groq GET /models (per-model limits are returned on POST /chat/completions)"}`,
  );
  console.log(
    budgetNote ??
      `  Planned per Groq model: N=${N_RUNS} x ${GROQ_REQUESTS_PER_ITERATION} req/iter ` +
        `(A=1, B=1, B-h2=1, C-time=2, C-order=2, D-h1=2, D-h2=2) = ${defaultPlanned} loop requests`,
  );

  const entries: RequestBudgetEntry[] = [];
  const insufficient: RequestBudgetEntry[] = [];

  for (const c of candidates) {
    const plannedLoopRequests = plannedRequestsByRole?.get(c.role) ?? defaultPlanned;
    const hdrs = c.probeWithBudget.rateLimitHeaders;
    const remStr = modelsEndpointRemainingRaw ?? hdrs["x-ratelimit-remaining-requests"];
    const limStr = hdrs["x-ratelimit-limit-requests"];
    const resetStr = hdrs["x-ratelimit-reset-requests"] ?? null;
    const remainingRequests =
      remStr !== undefined && /^\d+$/.test(remStr) ? Number(remStr) : null;
    const limitRequests =
      limStr !== undefined && /^\d+$/.test(limStr) ? Number(limStr) : null;
    const remainingRequestsSource: RequestBudgetEntry["remainingRequestsSource"] =
      modelsEndpointRemainingRaw !== undefined
        ? "/models"
        : remStr !== undefined
          ? "/chat/completions"
          : "unavailable";
    const enoughForRun =
      remainingRequests !== null && remainingRequests >= plannedLoopRequests;

    const entry: RequestBudgetEntry = {
      role: c.role,
      ...(c.keyAlias !== undefined ? { keyAlias: c.keyAlias } : {}),
      model: c.model,
      plannedLoopRequests,
      probeRequestsSpent: c.probeWithBudget.probeRequestsSpent,
      totalRequests: plannedLoopRequests + c.probeWithBudget.probeRequestsSpent,
      remainingRequestsSource,
      remainingRequests,
      limitRequests,
      resetRequests: resetStr,
      enoughForRun,
    };
    entries.push(entry);

    const aliasLabel = c.keyAlias ? `[${c.keyAlias}] ` : "";
    console.log(
      `  [${c.role.toUpperCase()}] ${aliasLabel}${c.model}: loop=${plannedLoopRequests}, probe=${c.probeWithBudget.probeRequestsSpent}, ` +
        `total=${entry.totalRequests} | remaining=${remainingRequests ?? "unknown"}/${limitRequests ?? "?"} ` +
        `(source=${remainingRequestsSource}, reset=${resetStr ?? "n/a"}) -> ${enoughForRun ? "OK" : "STOP"}`,
    );

    if (!enoughForRun) {
      insufficient.push(entry);
    }
  }

  if (insufficient.length > 0) {
    const detail = insufficient
      .map(
        (e) =>
          `${e.model}: needs ${e.plannedLoopRequests} loop requests, remaining=${e.remainingRequests ?? "unknown"} (reset=${e.resetRequests ?? "unknown"})`,
      )
      .join("; ");
    throw new Error(
      `Insufficient daily request budget for N=${N_RUNS} (refusing to silently lower N): ${detail}`,
    );
  }

  return { modelsEndpointHasRateLimitHeaders, entries };
}

function formatConnectionLine(c: ReturnType<typeof summarizeConnectionMetrics>): string {
  if (c.newSockets === 0) {
    return `NewSocket: ${c.newSocketRate}`;
  }
  return (
    `NewSocket: ${c.newSocketRate} | ` +
    `DNS med=${formatMs(c.dnsMs.median)} p90=${formatMs(c.dnsMs.p90)} | ` +
    `TCP med=${formatMs(c.tcpMs.median)} p90=${formatMs(c.tcpMs.p90)} | ` +
    `TLS med=${formatMs(c.tlsMs.median)} p90=${formatMs(c.tlsMs.p90)}`
  );
}

function printPlainSummary(label: string, s: ReturnType<typeof summarizePlainRuns>): void {
  const regionTag = s.groqRegions.length > 0 ? `, region=${s.groqRegions.join(",")}` : "";
  console.log(
    `  ${label} (n=${s.n}, proto=${s.protocols.join(",") || "unknown"}, edge=${s.edgeLocations.join(",") || "none"}${regionTag}):`,
  );
  console.log(
    `    TTFT(content): med=${formatMs(s.ttftMs.median)} p90=${formatMs(s.ttftMs.p90)} | ` +
      `FirstToken(any): med=${formatMs(s.firstAnyTokenMs.median)} p90=${formatMs(s.firstAnyTokenMs.p90)} | ` +
      `FirstSent(abs): med=${formatMs(s.firstSentenceAbsMs.median)} p90=${formatMs(s.firstSentenceAbsMs.p90)} | ` +
      `FirstSent(rel): med=${formatMs(s.firstSentenceRelMs.median)} p90=${formatMs(s.firstSentenceRelMs.p90)}`,
  );
  if (s.serverTimings.available) {
    console.log(
      `    ServerTimings(usage): queue med=${formatMs(s.serverTimings.queueTimeMs.median)} | ` +
        `prompt med=${formatMs(s.serverTimings.promptTimeMs.median)} | ` +
        `completion med=${formatMs(s.serverTimings.completionTimeMs.median)} | ` +
        `preToken(queue+prompt) med=${formatMs(s.serverTimings.serverPreFirstTokenMs.median)} p90=${formatMs(s.serverTimings.serverPreFirstTokenMs.p90)} | ` +
        `preContentEst med=${formatMs(s.serverTimings.serverPreContentEstMs.median)}`,
    );
    console.log(
      `    NetworkSplit: net(FirstToken - queue+prompt) med=${formatMs(s.serverTimings.networkFirstTokenMs.median)} p90=${formatMs(s.serverTimings.networkFirstTokenMs.p90)} | ` +
        `net(TTFT - preContentEst) med=${formatMs(s.serverTimings.networkContentTtftMs.median)} p90=${formatMs(s.serverTimings.networkContentTtftMs.p90)}`,
    );
  } else {
    console.log(
      `    ServerTimings: unavailable in usage (server-timing header: ${s.serverTimingHeaders.join(", ") || "none"})`,
    );
  }
  console.log(
    `    Total: med=${formatMs(s.totalMs.median)} p90=${formatMs(s.totalMs.p90)} | ` +
      `ReasoningTok: med=${s.reasoningTokens.median ?? 0} p90=${s.reasoningTokens.p90 ?? 0} | ` +
      `WrongToolCalls: ${s.wrongToolCallRate}`,
  );
  console.log(`    Conn: ${formatConnectionLine(s.connection)}`);
  if (Object.keys(s.rateLimitHeaders).length > 0) {
    console.log(`    x-ratelimit: ${JSON.stringify(s.rateLimitHeaders)}`);
  }
}

function printToolSummary(label: string, c: ReturnType<typeof summarizeToolRuns>): void {
  const regionTag = c.groqRegions.length > 0 ? `, region=${c.groqRegions.join(",")}` : "";
  console.log(
    `  ${label} (n=${c.n}, proto=${c.protocols.join(",") || "unknown"}, edge=${c.edgeLocations.join(",") || "none"}${regionTag}):`,
  );
  console.log(
    `    Correct(${c.expectedTool}): ${c.toolCorrectnessRate} | ` +
      `FollowupOK: ${c.followupSuccessRate} | ` +
      `PreToolFiller: ${c.fillerRate}`,
  );
  console.log(
    `    req1_first_token: med=${formatMs(c.req1FirstAnyTokenMs.median)} p90=${formatMs(c.req1FirstAnyTokenMs.p90)} | ` +
      `req1_ttft(content): med=${formatMs(c.req1TtftMs.median)} p90=${formatMs(c.req1TtftMs.p90)} | ` +
      `t_toolcall: med=${formatMs(c.tToolCallMs.median)} p90=${formatMs(c.tToolCallMs.p90)}`,
  );
  console.log(
    `    t_exec: med=${formatMs(c.tExecMs.median)} p90=${formatMs(c.tExecMs.p90)} | ` +
      `followup_ttft: med=${formatMs(c.followupTtftMs.median)} p90=${formatMs(c.followupTtftMs.p90)} | ` +
      `e2e: med=${formatMs(c.e2eMs.median)} p90=${formatMs(c.e2eMs.p90)}`,
  );
  console.log(
    `    ReasoningTok(req1/req2): med=${c.reasoningTokensReq1.median ?? 0}/${c.reasoningTokensReq2.median ?? 0} | ` +
      `ConnReq1(${c.connectionReq1.newSocketRate}) ConnReq2(${c.connectionReq2.newSocketRate})`,
  );
  if (c.failureReasons.length > 0) {
    console.log(`    ToolFailures: ${c.failureReasons.join(", ")}`);
  }
}

function printModelReport(
  role: string,
  report: ReturnType<typeof buildGroqModelReport>,
): void {
  console.log(
    `\n=== Groq [${role}] model=${report.settings.model} reasoning=${report.settings.reasoningEffort} format=${report.settings.reasoningFormat} ===`,
  );
  printPlainSummary("Scenario A (Cold)", report.scenarioA_cold);
  printPlainSummary("Scenario B (Warm H1)", report.scenarioB_warm);
  printPlainSummary("Scenario B-h2 (Warm H2)", report.scenarioB_warmH2);
  printToolSummary("Scenario C (Tool: time)", report.scenarioC_tool_time);
  printToolSummary("Scenario C (Tool: order)", report.scenarioC_tool_order);

  for (const [tag, d] of [
    ["Scenario D (Cancel H1)", report.scenarioD_cancelH1],
    ["Scenario D (Cancel H2)", report.scenarioD_cancelH2],
  ] as const) {
    console.log(
      `  ${tag} (n=${d.n}, proto=${d.protocols.join(",") || "unknown"}, edge=${d.edgeLocations.join(",") || "none"}):`,
    );
    console.log(
      `    PostAbortTTFT: med=${formatMs(d.postAbortTtftMs.median)} p90=${formatMs(d.postAbortTtftMs.p90)} ` +
        `(vs ${d.warmBaselineLabel} med ${formatMs(d.normalWarmTtftMedianMs)}, delta=${d.deltaVsWarmMedianMs !== null ? `${d.deltaVsWarmMedianMs.toFixed(1)} ms` : "n/a"}) | ` +
        `Reconnects: ${d.reconnectRate} | DeltasAfterAbortMax: ${d.maxDeltasAfterAbort}`,
    );
    console.log(`    FollowUpConn: ${formatConnectionLine(d.followUpConnection)}`);
  }
}

function assertModelsPresent(
  provider: string,
  requested: readonly string[],
  available: readonly string[],
): void {
  for (const id of requested) {
    if (!available.includes(id)) {
      throw new Error(
        `${provider} model '${id}' not found in live /models list. Available (${available.length}): ${available.join(", ")}`,
      );
    }
  }
}

async function printAvailableModels(): Promise<void> {
  loadEnvFromRoot();
  const argv = process.argv.slice(2);
  const groqAlias = parseGroqKeyAlias(argv);
  const geminiAlias = parseGeminiKeyAlias(argv);
  const keys = loadApiKeysConfig(process.env, { groqAlias, geminiAlias });
  const instr = createInstrumentedAgent(false);
  try {
    const groq = await listModels(GROQ_BASE_URL, keys.groqApiKey, instr.agent);
    console.log(`Groq models (${groq.models.length}, ${formatMs(groq.elapsedMs)}):`);
    for (const m of groq.models) {
      const meta = [
        m.ownedBy ? `owner=${m.ownedBy}` : null,
        m.contextWindow !== undefined ? `ctx=${m.contextWindow}` : null,
        m.active !== undefined ? `active=${m.active}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(" ");
      console.log(`  - ${m.id}${meta ? ` (${meta})` : ""}`);
    }

    if (keys.geminiApiKey) {
      const gem = await listModels(GEMINI_BASE_URL, keys.geminiApiKey, instr.agent);
      console.log(`\nGemini models (${gem.models.length}, ${formatMs(gem.elapsedMs)}):`);
      for (const m of gem.models) {
        console.log(`  - ${m.id}`);
      }
    } else {
      console.log("\nGemini models: skipped (GEMINI_API_KEY not set)");
    }
  } finally {
    await instr.close();
  }
}

/** E1: prints the request and token limits of each model in `--quota-models` (1 chat request each). */
async function runQuotaReport(): Promise<void> {
  loadEnvFromRoot();
  const argv = process.argv.slice(2);
  const models = parseQuotaModelsFlag(parseCliStringFlag(argv, "--quota-models"));
  const groqAlias = parseGroqKeyAlias(argv);
  console.log(
    `Quota report: ${models.length} model(s), 1 chat request for each model, key alias groq:${groqAlias}`,
  );
  if (argv.includes("--dry-run")) {
    for (const model of models) {
      console.log(`  dry run, no request: ${model}`);
    }
    return;
  }
  const keys = loadApiKeysConfig(process.env, { groqAlias });
  const rows = await collectQuotaReport({
    fetchImpl: globalThis.fetch,
    baseUrl: GROQ_BASE_URL,
    apiKey: keys.groqApiKey,
    keyAlias: keys.groqKeyAlias,
    models,
    recordLedger: (entry) => appendUsageLedgerEntry(USAGE_LEDGER_PATH, entry),
  });
  console.log(`Time: ${new Date().toISOString()}`);
  for (const line of formatQuotaReport(rows)) {
    console.log(line);
  }
}

async function runTask3cDiagnosis(): Promise<void> {
  loadEnvFromRoot();
  const cfg: SpikeEnvConfig = loadSpikeConfig(process.env);
  if (!cfg.groqModelNoReason) {
    throw new Error("GROQ_MODEL_NOREASON is required for --task3c");
  }
  const qwenModel = cfg.groqModelNoReason;

  const assumedUsed = parseAssumeUsedArgs(process.argv.slice(2));
  checkGroqTokenBudget(
    [
      { model: cfg.groqModelFast, plannedRequests: N_TASK3C + 2 },
      { model: cfg.groqModelReliable, plannedRequests: N_TASK3C + 2 },
      { model: qwenModel, plannedRequests: N_TASK3C + 3 * 2 * N_TASK3C * 2 + 4 },
    ],
    USAGE_LEDGER_PATH,
    assumedUsed,
  );

  const groqBase = await measureBaseline("Groq", GROQ_BASE_URL, cfg.groqApiKey);
  const requestedGroqModels = [cfg.groqModelFast, cfg.groqModelReliable, qwenModel];
  assertModelsPresent("Groq", requestedGroqModels, groqBase.modelIds);

  const fastProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    cfg.groqModelFast,
    cfg.groqFastReasoningEffort,
    true,
  );
  const reliableProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    cfg.groqModelReliable,
    cfg.groqReliableReasoningEffort,
    true,
  );
  const qwenNoneProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    qwenModel,
    cfg.groqNoReasonReasoningEffort ?? "none",
    true,
  );
  // Probe lowest non-none active reasoning setting ("low"; "minimal" -> 400, "default" -> 0 reasoning tokens).
  const qwenLowProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    qwenModel,
    "low",
    true,
  );

  const groqCandidates: GroqCandidateSpec[] = [
    { role: "fast", model: cfg.groqModelFast, probeWithBudget: fastProbe },
    { role: "reliable", model: cfg.groqModelReliable, probeWithBudget: reliableProbe },
    {
      role: "noreason",
      model: qwenModel,
      probeWithBudget: {
        probe: qwenNoneProbe.probe,
        probeRequestsSpent: qwenNoneProbe.probeRequestsSpent + qwenLowProbe.probeRequestsSpent,
        rateLimitHeaders: qwenLowProbe.rateLimitHeaders,
      },
    },
  ];

  // Planned requests: N=10 warm H2 per model, plus 3 variants x 2 scenarios x N=10 x up to 2 reqs on qwen.
  const plannedMap = new Map<string, number>([
    ["fast", N_TASK3C],
    ["reliable", N_TASK3C],
    ["noreason", N_TASK3C + 3 * 2 * N_TASK3C * 2],
  ]);
  const budget = checkGroqRequestBudget(
    groqBase.baseline.rateLimitHeaders,
    groqCandidates,
    plannedMap,
    `  Planned Task 3c: fast=${N_TASK3C} (warm H2), reliable=${N_TASK3C} (warm H2), noreason=${N_TASK3C + 120} (10 warm H2 + max 120 across 3 qwen tool variants x 2 utterances x N=${N_TASK3C})`,
  );

  // Part 2b: Fresh N=10 interleaved warm H2 run per Groq model to extract server-side timings.
  const warmH2Instr = createInstrumentedAgent(true);
  const pacer = new PerModelRatePacer();
  const warmH2Buckets = new Map<string, PlainRunSample[]>([
    ["fast", []],
    ["reliable", []],
    ["noreason", []],
  ]);

  try {
    await listModels(GROQ_BASE_URL, cfg.groqApiKey, warmH2Instr.agent);
    for (let i = 0; i < N_TASK3C; i += 1) {
      for (const c of groqCandidates) {
        const probe = c.probeWithBudget.probe;
        const reasoningEffort =
          probe.reasoningEffort === "not_applicable" ? undefined : probe.reasoningEffort;
        await pacer.waitForModel(c.model);
        const res = await runStreamingChat({
          baseUrl: GROQ_BASE_URL,
          apiKey: cfg.groqApiKey,
          model: probe.model,
          prompt: PLAIN_PROMPT,
          tools: VOICE_TOOLS,
          reasoningEffort,
          reasoningFormat: probe.reasoningFormat,
          instr: warmH2Instr,
        });
        assertWarmConnection(`${probe.model}:3c-B-h2[${i}]`, res.connection);
        warmH2Buckets.get(c.role)?.push(toPlainRunSample(res));
        pacer.recordRequests(c.model, 1, GROQ_PACING_MS);
      }
      console.log(`[Task3c:WarmH2] completed iteration ${i + 1}/${N_TASK3C}`);
    }
  } finally {
    await warmH2Instr.close();
  }

  console.log("\n=== Task 3c Part 2: Server-Side Timing Split (Fresh N=10 Warm H2 per Groq model) ===");
  const warmH2Summaries = new Map<string, ReturnType<typeof summarizePlainRuns>>();
  for (const c of groqCandidates) {
    const summary = summarizePlainRuns(warmH2Buckets.get(c.role) ?? []);
    warmH2Summaries.set(c.role, summary);
    console.log(`\n  [${c.role.toUpperCase()}] ${c.model} (reasoning=${c.probeWithBudget.probe.reasoningEffort})`);
    printPlainSummary("Scenario B-h2 (Warm H2)", summary);
  }

  let geminiBaseline: HostBaseline | null = null;
  let geminiWarmB: Awaited<ReturnType<typeof benchmarkGeminiScenarioB>> | null = null;
  if (cfg.geminiApiKey && cfg.geminiModel) {
    const gemBase = await measureBaseline("Gemini", GEMINI_BASE_URL, cfg.geminiApiKey);
    geminiBaseline = gemBase.baseline;
    assertModelsPresent("Gemini", [cfg.geminiModel], gemBase.modelIds);
    const gemProbe = await probeReasoningSettings(
      GEMINI_BASE_URL,
      cfg.geminiApiKey,
      cfg.geminiModel,
      cfg.geminiReasoningEffort,
      false,
    );
    geminiWarmB = await benchmarkGeminiScenarioB(cfg.geminiApiKey, gemProbe.probe, N_TASK3C);
    console.log(`\n  [GEMINI] ${cfg.geminiModel} (thinking=${gemProbe.probe.reasoningEffort})`);
    printPlainSummary("Scenario B (Warm H1)", geminiWarmB.scenarioB_warm);
  }

  // Part 1a: Exact request body for one tool-path request to qwen (no headers, no key).
  const sampleToolBody = buildChatRequestBody({
    model: qwenModel,
    prompt: TIME_TOOL_PROMPT,
    tools: VOICE_TOOLS,
    toolChoice: "auto",
    reasoningEffort: qwenNoneProbe.probe.reasoningEffort === "not_applicable" ? undefined : qwenNoneProbe.probe.reasoningEffort,
    reasoningFormat: qwenNoneProbe.probe.reasoningFormat,
  });
  console.log("\n=== Task 3c Part 1a: Exact Request Body (qwen tool-path, no headers, no key) ===");
  console.log(JSON.stringify(sampleToolBody, null, 2));

  // Part 1d: Rerun C-time and C-order on qwen only, N=10 each, in 3 variants.
  const variants: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly probe: ModelProbeResult;
    readonly toolChoiceReq1: ToolChoiceOption;
  }> = [
    {
      id: "v1_as_before",
      label: "(i) as before (reasoning=none, tool_choice=auto)",
      probe: qwenNoneProbe.probe,
      toolChoiceReq1: "auto",
    },
    {
      id: "v2_tool_choice_required",
      label: "(ii) tool_choice=required (reasoning=none)",
      probe: qwenNoneProbe.probe,
      toolChoiceReq1: "required",
    },
    {
      id: "v3_reasoning_low",
      label: "(iii) reasoning_effort=low (lowest non-none, tool_choice=auto)",
      probe: qwenLowProbe.probe,
      toolChoiceReq1: "auto",
    },
  ];

  const qwenVariantResults: Array<{
    readonly id: string;
    readonly label: string;
    readonly settings: ModelProbeResult;
    readonly toolChoiceReq1: ToolChoiceOption;
    readonly cTime: ReturnType<typeof summarizeToolRuns>;
    readonly cOrder: ReturnType<typeof summarizeToolRuns>;
  }> = [];

  const qwenInstr = createInstrumentedAgent(true);
  // Tool turns send ~950 tokens across req1+req2; pace at 4000 ms/req (8000 ms/turn) to stay under Groq's 8,000 TPM free-tier cap.
  const qwenToolPacingMs = 4000;
  try {
    await listModels(GROQ_BASE_URL, cfg.groqApiKey, qwenInstr.agent);
    for (const variant of variants) {
      const timeRuns: ToolRunSample[] = [];
      const orderRuns: ToolRunSample[] = [];
      for (let i = 0; i < N_TASK3C; i += 1) {
        await pacer.waitForModel(qwenModel);
        const tSample = await runToolTurn(
          cfg.groqApiKey,
          variant.probe,
          qwenInstr,
          TIME_TOOL_PROMPT,
          validateCurrentTimeToolCalls,
          `${qwenModel}:${variant.id}:C-time[${i}]`,
          variant.toolChoiceReq1,
        );
        timeRuns.push(tSample);
        pacer.recordRequests(qwenModel, tSample.connectionReq2 ? 2 : 1, qwenToolPacingMs);

        await pacer.waitForModel(qwenModel);
        const oSample = await runToolTurn(
          cfg.groqApiKey,
          variant.probe,
          qwenInstr,
          ORDER_TOOL_PROMPT,
          validateOrderStatusToolCalls,
          `${qwenModel}:${variant.id}:C-order[${i}]`,
          variant.toolChoiceReq1,
        );
        orderRuns.push(oSample);
        pacer.recordRequests(qwenModel, oSample.connectionReq2 ? 2 : 1, qwenToolPacingMs);
      }

      const cTime = summarizeToolRuns("time", TIME_TOOL_PROMPT, "get_current_time", timeRuns);
      const cOrder = summarizeToolRuns("order", ORDER_TOOL_PROMPT, "get_order_status", orderRuns);
      qwenVariantResults.push({
        id: variant.id,
        label: variant.label,
        settings: variant.probe,
        toolChoiceReq1: variant.toolChoiceReq1,
        cTime,
        cOrder,
      });

      console.log(`\n=== Task 3c Part 1d [${variant.label}] ===`);
      printToolSummary("Scenario C-time", cTime);
      printToolSummary("Scenario C-order", cOrder);

      if (variant.id === "v1_as_before") {
        console.log("\n=== Task 3c Part 1b: Full text of 3 plain-text replies per utterance (variant i) ===");
        console.log("  C-time plain-text samples:");
        cTime.plainTextSamples.forEach((s, idx) => {
          console.log(`    [${idx + 1}] finish_reason=${s.finishReason} ttft=${formatMs(s.ttftMs)} text=${JSON.stringify(s.content)}`);
        });
        console.log("  C-order plain-text samples:");
        cOrder.plainTextSamples.forEach((s, idx) => {
          console.log(`    [${idx + 1}] finish_reason=${s.finishReason} ttft=${formatMs(s.ttftMs)} text=${JSON.stringify(s.content)}`);
        });
      }
      if (variant.id === "v3_reasoning_low") {
        const orderFillers = orderRuns.filter((r) => r.emittedContentBeforeToolCall).slice(0, 3);
        if (orderFillers.length > 0) {
          console.log("  C-order pre-tool filler samples (variant iii):");
          orderFillers.forEach((s, idx) => {
            console.log(`    [${idx + 1}] preToolTtft=${formatMs(s.preToolContentTtftMs)} text=${JSON.stringify(s.req1Content)}`);
          });
        }
      }
    }
  } finally {
    await qwenInstr.close();
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const payload = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    promptVersion: PROMPT_VERSION,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V1,
    nTask3c: N_TASK3C,
    budget,
    baselines: {
      groqControlPlane: groqBase.baseline,
      geminiControlPlane: geminiBaseline,
    },
    warmH2ServerTimingSplit: {
      fast: warmH2Summaries.get("fast") ?? null,
      reliable: warmH2Summaries.get("reliable") ?? null,
      noreason: warmH2Summaries.get("noreason") ?? null,
      geminiWarmB,
    },
    qwenDiagnosis: {
      sampleToolRequestBody: sampleToolBody,
      variants: qwenVariantResults,
    },
  };
  writeFileSync(TASK3C_RESULTS_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`\nSaved Task 3c results to ${TASK3C_RESULTS_PATH}`);
}

interface Task3dPromptSpec {
  readonly id: "c_time" | "c_order" | "plain" | "near_miss_1" | "near_miss_2";
  readonly label: string;
  readonly prompt: string;
  readonly expectTool: string | null;
  readonly validate?: (toolCalls: readonly AssembledToolCall[]) => ToolValidationResult;
}

interface Task3dModelSpec {
  readonly id: Task3dModelId;
  readonly provider: "groq" | "gemini";
  readonly keyAlias: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly label: string;
  readonly model: string;
  readonly probe: ModelProbeResult;
  readonly pacingMs: number;
}

interface Task3dCellSample {
  readonly correct: boolean;
  readonly thinkLeak: boolean;
  readonly errorClass: Task3dErrorClass | null;
  readonly calledAnyTool: boolean;
  readonly wrongOrUnwantedToolCall: boolean;
  readonly claimedToCheckWithoutToolCall: boolean;
  readonly emittedPreToolFiller: boolean;
  readonly followupSucceeded: boolean | null;
  readonly failureReason: string | null;
  readonly req1Content: string;
  readonly req1FinishReason: string | null;
  readonly req1FirstAnyTokenMs: number | null;
  readonly req1TtftMs: number | null;
  readonly req1FirstContentMs: number | null;
  readonly req1FirstReasoningMs: number | null;
  readonly req1FirstToolCallMs: number | null;
  readonly tToolCallMs: number | null;
  readonly followupTtftMs: number | null;
  readonly e2eMs: number | null;
  readonly req1ServerQueueMs: number | null;
  readonly req2ServerQueueMs: number | null;
  readonly groqRegion: string | null;
  readonly cfRayLocation: string | null;
  readonly req1: Task3dRequestMetrics | null;
  readonly req2: Task3dRequestMetrics | null;
}

interface ServiceTierProbeResult {
  readonly tier: GroqServiceTier;
  readonly allowed: boolean;
  readonly detail: string;
}

function summarizeTask3dCell(
  modelSpec: Task3dModelSpec,
  promptSpec: Task3dPromptSpec,
  runs: readonly Task3dCellSample[],
) {
  const errorCounts: Record<Task3dErrorClass, number> = {
    http_429: 0,
    http_5xx: 0,
    stream_error_event: 0,
    malformed_tool_args: 0,
    timeout: 0,
  };
  for (const r of runs) {
    if (r.errorClass !== null) {
      errorCounts[r.errorClass] += 1;
    }
  }
  const streamErrorTotal = TASK3D_ERROR_CLASSES.reduce((sum, cls) => sum + errorCounts[cls], 0);
  const evaluatedCount = runs.length - streamErrorTotal;

  const correctCount = runs.filter((r) => r.errorClass === null && r.correct).length;
  const thinkLeakCount = runs.filter((r) => r.errorClass === null && r.thinkLeak).length;
  const wrongOrUnwantedCount = runs.filter((r) => r.errorClass === null && r.wrongOrUnwantedToolCall).length;
  const claimedToCheckRuns = runs.filter((r) => r.errorClass === null && r.claimedToCheckWithoutToolCall);
  const fillerRuns = runs.filter((r) => r.errorClass === null && r.emittedPreToolFiller);
  const followupTotal = runs.filter((r) => r.errorClass === null && r.followupSucceeded !== null).length;
  const followupOk = runs.filter((r) => r.errorClass === null && r.followupSucceeded === true).length;

  const req1FirstTokens = runs
    .map((r) => r.req1FirstAnyTokenMs)
    .filter((v): v is number => v !== null);
  const req1FirstContents = runs
    .map((r) => r.req1FirstContentMs)
    .filter((v): v is number => v !== null);
  const req1FirstReasonings = runs
    .map((r) => r.req1FirstReasoningMs)
    .filter((v): v is number => v !== null);
  const req1FirstToolCalls = runs
    .map((r) => r.req1FirstToolCallMs)
    .filter((v): v is number => v !== null);
  const req1Ttfts = runs.map((r) => r.req1TtftMs).filter((v): v is number => v !== null);
  const tToolCalls = runs.map((r) => r.tToolCallMs).filter((v): v is number => v !== null);
  const followupTtfts = runs.map((r) => r.followupTtftMs).filter((v): v is number => v !== null);
  const e2es = runs.map((r) => r.e2eMs).filter((v): v is number => v !== null);
  const req1QueueTimes = runs
    .map((r) => r.req1ServerQueueMs)
    .filter((v): v is number => v !== null);

  return {
    modelId: modelSpec.id,
    modelLabel: modelSpec.label,
    model: modelSpec.model,
    reasoningEffort: modelSpec.probe.reasoningEffort,
    promptId: promptSpec.id,
    promptLabel: promptSpec.label,
    prompt: promptSpec.prompt,
    expectTool: promptSpec.expectTool,
    n: runs.length,
    evaluatedCount,
    correctCount,
    correctRate: formatPct(correctCount, evaluatedCount),
    thinkLeakCount,
    thinkLeakRate: formatPct(thinkLeakCount, evaluatedCount),
    wrongOrUnwantedToolCallCount: wrongOrUnwantedCount,
    wrongOrUnwantedToolCallRate: formatPct(wrongOrUnwantedCount, evaluatedCount),
    claimedToCheckCount: claimedToCheckRuns.length,
    claimedToCheckRate: formatPct(claimedToCheckRuns.length, evaluatedCount),
    claimedToCheckSamples: claimedToCheckRuns.map((r) => r.req1Content),
    preToolFillerCount: fillerRuns.length,
    preToolFillerRate: formatPct(fillerRuns.length, evaluatedCount),
    preToolFillerSamples: fillerRuns.map((r) => r.req1Content),
    followupSucceededCount: followupOk,
    followupSuccessRate: followupTotal > 0 ? formatPct(followupOk, followupTotal) : null,
    req1FirstContentMs: summarize(req1FirstContents),
    req1FirstAnyMs: summarize(req1FirstTokens),
    req1FirstReasoningMs: summarize(req1FirstReasonings),
    req1FirstToolCallMs: summarize(req1FirstToolCalls),
    req1FirstAnyTokenMs: summarize(req1FirstTokens),
    req1TtftMs: summarize(req1Ttfts),
    tToolCallMs: summarize(tToolCalls),
    followupTtftMs: summarize(followupTtfts),
    e2eMs: summarize(e2es),
    req1QueueTimeMs: summarize(req1QueueTimes),
    streamErrors: {
      total: streamErrorTotal,
      ...errorCounts,
    },
    failureReasons: runs
      .map((r) => r.failureReason)
      .filter((v): v is string => v !== null),
    noToolReplySamples: runs
      .filter((r) => !r.calledAnyTool && r.req1Content.length > 0)
      .map((r) => ({
        content: r.req1Content,
        finishReason: r.req1FinishReason,
        claimedToCheck: r.claimedToCheckWithoutToolCall,
        hasThinkTag: hasThinkTag(r.req1Content),
      })),
    runs: runs.map((r, idx) => ({
      runIndex: idx,
      correct: r.correct,
      thinkLeak: r.thinkLeak,
      errorClass: r.errorClass,
      failureReason: r.failureReason,
      req1: r.req1,
      req2: r.req2,
      tToolCallMs: r.tToolCallMs,
      e2eMs: r.e2eMs,
      followupSucceeded: r.followupSucceeded,
      groqRegion: r.groqRegion,
      cfRayLocation: r.cfRayLocation,
    })),
  };
}

function printTask3dCellSummary(c: ReturnType<typeof summarizeTask3dCell>): void {
  const e2eStr =
    c.expectTool !== null
      ? `e2e(med/p90)=${formatMs(c.e2eMs.median)} / ${formatMs(c.e2eMs.p90)} | ` +
        `t_toolcall=${formatMs(c.tToolCallMs.median)} | followup_ttft=${formatMs(c.followupTtftMs.median)} | FollowupOK=${c.followupSuccessRate ?? "n/a"}`
      : `e2e=n/a (no-tool path)`;
  console.log(
    `  [${c.modelLabel}] ${c.promptLabel} (n=${c.n}, evaluated=${c.evaluatedCount}, expect=${c.expectTool ?? "none"}):`,
  );
  console.log(
    `    Correct=${c.correctRate} | Wrong/UnwantedTool=${c.wrongOrUnwantedToolCallRate} | ` +
      `ClaimedCheckNoTool=${c.claimedToCheckRate} | PreToolFiller=${c.preToolFillerRate} | ThinkLeak=${c.thinkLeakRate}`,
  );
  console.log(
    `    req1_first_content(med/p90)=${formatMs(c.req1FirstContentMs.median)} / ${formatMs(c.req1FirstContentMs.p90)} | ` +
      `req1_first_any(med/p90)=${formatMs(c.req1FirstAnyMs.median)} / ${formatMs(c.req1FirstAnyMs.p90)} | ${e2eStr}`,
  );
  if (c.streamErrors.total > 0) {
    console.log(
      `    StreamErrors(total=${c.streamErrors.total}): 429=${c.streamErrors.http_429}, 5xx=${c.streamErrors.http_5xx}, ` +
        `stream_error_event=${c.streamErrors.stream_error_event}, malformed_tool_args=${c.streamErrors.malformed_tool_args}, timeout=${c.streamErrors.timeout}`,
    );
  }
  if (c.preToolFillerSamples.length > 0) {
    c.preToolFillerSamples.slice(0, 3).forEach((sample, idx) => {
      console.log(`    PreToolFillerSample[${idx + 1}]: ${JSON.stringify(sample)}`);
    });
  }
  if (c.claimedToCheckSamples.length > 0) {
    c.claimedToCheckSamples.slice(0, 3).forEach((sample, idx) => {
      console.log(`    ClaimedCheckSample[${idx + 1}]: ${JSON.stringify(sample)}`);
    });
  }
  if (c.failureReasons.length > 0) {
    console.log(`    Failures: ${c.failureReasons.join(", ")}`);
  }
}

async function probeGroqServiceTiers(
  apiKey: string,
  reliableProbe: ModelProbeResult,
  keyAlias?: string,
): Promise<{
  readonly probes: readonly ServiceTierProbeResult[];
  readonly latestHeaders: Record<string, string>;
}> {
  const instr = createInstrumentedAgent(true);
  const probes: ServiceTierProbeResult[] = [];
  let latestHeaders: Record<string, string> = {};
  const reasoningEffort =
    reliableProbe.reasoningEffort === "not_applicable" ? undefined : reliableProbe.reasoningEffort;

  try {
    await listModels(GROQ_BASE_URL, apiKey, instr.agent);
    for (const tier of GROQ_SERVICE_TIERS) {
      try {
        const res = await runStreamingChat({
          baseUrl: GROQ_BASE_URL,
          apiKey,
          ...(keyAlias !== undefined ? { keyAlias } : {}),
          model: reliableProbe.model,
          systemPrompt: SYSTEM_PROMPT_V2,
          prompt: PLAIN_PROMPT,
          tools: undefined,
          reasoningEffort,
          reasoningFormat: reliableProbe.reasoningFormat,
          serviceTier: tier,
          instr,
          maxTokens: 16,
        });
        if (Object.keys(res.rateLimitHeaders).length > 0) {
          latestHeaders = res.rateLimitHeaders;
        }
        probes.push({ tier, allowed: true, detail: "HTTP 200 OK" });
      } catch (err) {
        if (err instanceof DailyQuotaError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        probes.push({ tier, allowed: false, detail: msg });
      }
      await sleep(2500);
    }
  } finally {
    await instr.close();
  }
  return { probes, latestHeaders };
}

function checkGeminiBudgetBlock(params: {
  readonly keyAlias: string;
  readonly model: string;
  readonly plannedLoopRequests: number;
  readonly probeRequests: number;
  readonly plannedRequests: number;
  readonly rpdLimit: number;
  readonly rpmLimit: number;
  readonly tpmLimit: number;
  readonly ledgerPath?: string;
}): GeminiBudgetEvaluation {
  const ledgerPath = params.ledgerPath ?? USAGE_LEDGER_PATH;
  const entries = readUsageLedger(ledgerPath);
  const coverage = getLedgerCoverageInfo(entries);
  const evaluation = evaluateGeminiBudget(entries, {
    keyAlias: params.keyAlias,
    model: params.model,
    plannedRequests: params.plannedRequests,
    rpdLimit: params.rpdLimit,
    rpmLimit: params.rpmLimit,
    tpmLimit: params.tpmLimit,
  });

  console.log(
    `\n=== Gemini Budget Check (RPM=${evaluation.rpmLimit}, TPM=${evaluation.tpmLimit.toLocaleString("en-US")}, RPD=${evaluation.rpdLimit}) ===`,
  );
  console.log(`  Ledger: ${ledgerPath} (${entries.length} recorded requests)`);
  if (coverage.isYoungerThan24h) {
    if (coverage.ageMs === null) {
      console.warn("  [WARN] Usage ledger is empty (younger than 24 h) — earlier usage is not tracked.");
    } else {
      const hours = (coverage.ageMs / 3_600_000).toFixed(1);
      console.warn(
        `  [WARN] Usage ledger is younger than 24 h (${hours} h since ${coverage.oldestTs}) — earlier usage in the 24 h window is not tracked.`,
      );
    }
  }
  const estSourceDetail =
    evaluation.estimatedTokensSource === "ledger_median"
      ? `median=${evaluation.medianTokensPerRequest} tok/req from ${evaluation.ledgerSamples} ledger samples`
      : `default=${evaluation.medianTokensPerRequest} tok/req (no ledger data)`;
  console.log(
    `  [${evaluation.keyAlias}] ${evaluation.model}: planned=${evaluation.plannedRequests} reqs (loop=${params.plannedLoopRequests}, probe=${params.probeRequests}) | ` +
      `used_24h=${evaluation.usedRequests24h} reqs (${evaluation.usedTokens24h} tok) | ` +
      `remaining_rpd=${evaluation.remainingRpd}/${evaluation.rpdLimit} | ` +
      `est_tpm=${evaluation.estimatedTokensPerMinute}/${evaluation.tpmLimit} tok/min (${estSourceDetail}) | ` +
      `pacing=${evaluation.pacingMs} ms/req -> ${evaluation.withinRpdLimit && evaluation.withinTpmLimit ? "OK" : "STOP"}`,
  );

  if (!evaluation.withinTpmLimit) {
    throw new Error(
      `Stopping before live run: [${evaluation.keyAlias}] ${evaluation.model} estimated TPM=${evaluation.estimatedTokensPerMinute} exceeds --gemini-tpm=${evaluation.tpmLimit}`,
    );
  }
  if (!evaluation.withinRpdLimit) {
    throw new Error(
      `Stopping before live run (refusing to lower N silently): [${evaluation.keyAlias}] ${evaluation.model} planned=${evaluation.plannedRequests} exceeds remaining RPD=${evaluation.remainingRpd} (limit=${evaluation.rpdLimit}, used_24h=${evaluation.usedRequests24h})`,
    );
  }
  return evaluation;
}

async function runTask3dExperiment(): Promise<void> {
  loadEnvFromRoot();
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const nTask3d = parseCliIntFlag(argv, "--n", N_TASK3D);
  const selectedIds = parseTask3dModelFilter(argv);
  const groqAlias = parseGroqKeyAlias(argv);
  const geminiAlias = parseGeminiKeyAlias(argv);
  const geminiThinking = parseGeminiThinkingLevel(argv);
  const runQwenNone = selectedIds.includes("qwen_none");
  const runQwenLow = selectedIds.includes("qwen_low");
  const runQwen = runQwenNone || runQwenLow;
  const run120b = selectedIds.includes("gpt_oss_120b_low");
  const runGemini = selectedIds.includes("gemini_flash_lite");
  const needGroq = runQwen || run120b;

  const cfg = loadTask3dEnvConfig(process.env, {
    needGroq,
    needGemini: runGemini,
    groqAlias,
    geminiAlias,
  });

  if (runQwen && !cfg.groqModelNoReason) {
    throw new Error("GROQ_MODEL_NOREASON is required when running qwen in --task3d");
  }
  const geminiLimits = runGemini ? parseRequiredGeminiLimits(argv) : null;

  const groqApiKey = cfg.groqApiKey ?? "";
  const geminiApiKey = cfg.geminiApiKey ?? "";
  const qwenModel = cfg.groqModelNoReason ?? "";
  const reliableModel = cfg.groqModelReliable;
  const geminiModel = cfg.geminiModel;

  const qwenNonePlanned = runQwenNone ? 7 * nTask3d : 0;
  const qwenLowPlanned = runQwenLow ? 7 * nTask3d : 0;
  const qwenPlannedMax = qwenNonePlanned + qwenLowPlanned;
  const reliableMatrixPlannedMax = run120b ? 7 * nTask3d : 0;
  const geminiPlannedMax = runGemini ? 7 * nTask3d : 0;
  const geminiProbeEst = runGemini ? 1 : 0;
  const geminiTotalPlanned = geminiPlannedMax + geminiProbeEst;

  const tokenPlans: PlannedModelRequests[] = [];
  if (runQwen) {
    const qwenProbeEst = (runQwenNone ? 1 : 0) + (runQwenLow ? 1 : 0);
    tokenPlans.push({
      keyAlias: cfg.groqKeyAlias,
      model: qwenModel,
      plannedRequests: qwenPlannedMax + qwenProbeEst,
    });
  }
  if (run120b) {
    tokenPlans.push({
      keyAlias: cfg.groqKeyAlias,
      model: reliableModel,
      plannedRequests: reliableMatrixPlannedMax + 1 + GROQ_SERVICE_TIERS.length,
    });
  }

  const assumedUsed = parseAssumeUsedArgs(argv);
  const tokenBudget = needGroq
    ? checkGroqTokenBudget(tokenPlans, USAGE_LEDGER_PATH, assumedUsed)
    : [];
  const geminiBudget =
    runGemini && geminiLimits !== null
      ? checkGeminiBudgetBlock({
          keyAlias: cfg.geminiKeyAlias,
          model: geminiModel,
          plannedLoopRequests: geminiPlannedMax,
          probeRequests: geminiProbeEst,
          plannedRequests: geminiTotalPlanned,
          rpdLimit: geminiLimits.rpd,
          rpmLimit: geminiLimits.rpm,
          tpmLimit: geminiLimits.tpm,
          ledgerPath: USAGE_LEDGER_PATH,
        })
      : null;

  console.log("\n=== Task 3d Planned Request Count (before probes and loops) ===");
  const thinkingHdr = runGemini ? `, gemini_thinking=${geminiThinking}` : "";
  console.log(
    `  Matrix (voice-v2, tool_choice=auto, N=${nTask3d}/cell, selected=${selectedIds.join(",")}${thinkingHdr} x 5 prompts):`,
  );
  if (runQwen) {
    const labelParts = [runQwenNone ? "none" : null, runQwenLow ? "low" : null]
      .filter((v): v is string => v !== null)
      .join(" + ");
    console.log(`    - [${cfg.groqKeyAlias}] ${qwenModel} (${labelParts}): max ${qwenPlannedMax} reqs`);
  }
  if (run120b) {
    console.log(
      `    - [${cfg.groqKeyAlias}] ${reliableModel} (low): max ${reliableMatrixPlannedMax} reqs`,
    );
  }
  if (runGemini) {
    console.log(
      `    - [${cfg.geminiKeyAlias}] ${geminiModel} (thinking=${geminiThinking}): loop=${geminiPlannedMax}, probe=${geminiProbeEst}, total=${geminiTotalPlanned} reqs`,
    );
  }
  console.log(
    `  Total planned loop requests: ${qwenPlannedMax + reliableMatrixPlannedMax + geminiPlannedMax} max` +
      (runGemini ? ` (with Gemini probe: ${qwenPlannedMax + reliableMatrixPlannedMax + geminiTotalPlanned})` : ""),
  );

  if (dryRun) {
    console.log("\n=== Task 3d Dry Run ===");
    console.log("  protocol: not measured");
    if (needGroq) {
      console.log(`  Groq [${cfg.groqKeyAlias}]: probe skipped`);
    }
    if (runGemini) {
      console.log(`  Gemini [${cfg.geminiKeyAlias}]: probe skipped`);
    }
    console.log("  probe skipped (0 live requests sent)");
    return;
  }

  const groqBase = needGroq
    ? await measureBaseline("Groq", GROQ_BASE_URL, groqApiKey)
    : null;
  if (groqBase) {
    const requiredGroqModels = [
      ...(runQwen ? [qwenModel] : []),
      ...(run120b ? [reliableModel] : []),
    ];
    assertModelsPresent("Groq", requiredGroqModels, groqBase.modelIds);
  }

  const geminiBase = runGemini
    ? await measureBaseline("Gemini", GEMINI_BASE_URL, geminiApiKey)
    : null;
  if (geminiBase) {
    assertModelsPresent("Gemini", [geminiModel], geminiBase.modelIds);
  }

  const qwenNoneProbe = runQwenNone
    ? await probeReasoningSettings(GROQ_BASE_URL, groqApiKey, qwenModel, "none", true, cfg.groqKeyAlias)
    : null;
  const qwenLowProbe = runQwenLow
    ? await probeReasoningSettings(GROQ_BASE_URL, groqApiKey, qwenModel, "low", true, cfg.groqKeyAlias)
    : null;
  const reliableProbe = run120b
    ? await probeReasoningSettings(
        GROQ_BASE_URL,
        groqApiKey,
        reliableModel,
        cfg.groqReliableReasoningEffort ?? "low",
        true,
        cfg.groqKeyAlias,
      )
    : null;
  const geminiProbe = runGemini
    ? await probeReasoningSettings(
        GEMINI_BASE_URL,
        geminiApiKey,
        geminiModel,
        geminiThinking,
        false,
        cfg.geminiKeyAlias,
      )
    : null;

  // Preliminary budget guard before running service_tier probes.
  const latestQwenHeaders = qwenLowProbe?.rateLimitHeaders ?? qwenNoneProbe?.rateLimitHeaders ?? {};
  const qwenRemainingRaw = latestQwenHeaders["x-ratelimit-remaining-requests"];
  const reliableRemainingRaw = reliableProbe?.rateLimitHeaders["x-ratelimit-remaining-requests"];
  const qwenPreliminaryRem = qwenRemainingRaw && /^\d+$/.test(qwenRemainingRaw) ? Number(qwenRemainingRaw) : null;
  const reliablePreliminaryRem =
    reliableRemainingRaw && /^\d+$/.test(reliableRemainingRaw) ? Number(reliableRemainingRaw) : null;

  if (runQwen && qwenPreliminaryRem !== null && qwenPreliminaryRem < qwenPlannedMax) {
    throw new Error(
      `Stopping before Task 3d: ${qwenModel} needs up to ${qwenPlannedMax} requests, remaining=${qwenPreliminaryRem}`,
    );
  }
  if (run120b && reliablePreliminaryRem !== null && reliablePreliminaryRem < reliableMatrixPlannedMax + 4) {
    throw new Error(
      `Stopping before Task 3d: ${reliableModel} needs at least ${reliableMatrixPlannedMax + 4} requests, remaining=${reliablePreliminaryRem}`,
    );
  }

  let tierProbeResult: {
    readonly probes: readonly ServiceTierProbeResult[];
    readonly latestHeaders: Record<string, string>;
  } = { probes: [], latestHeaders: {} };
  let allowedTiers: GroqServiceTier[] = [];
  let tiersToBenchmark: GroqServiceTier[] = [];

  if (run120b && reliableProbe) {
    console.log("\n=== Task 3d Part 3b: Probing Groq service_tier values on free tier ===");
    tierProbeResult = await probeGroqServiceTiers(groqApiKey, reliableProbe.probe, cfg.groqKeyAlias);
    for (const tp of tierProbeResult.probes) {
      console.log(`  service_tier="${tp.tier}": ${tp.allowed ? "ALLOWED" : "REJECTED"} (${tp.detail})`);
    }
    allowedTiers = tierProbeResult.probes.filter((p) => p.allowed).map((p) => p.tier);
    const extraAllowedTiers = allowedTiers.filter((t) => t !== "on_demand");
    tiersToBenchmark = extraAllowedTiers.length > 0 ? allowedTiers : [];
  }

  const serviceTierPlannedReqs = tiersToBenchmark.length * nTask3d;
  const reliableTotalPlannedMax = reliableMatrixPlannedMax + serviceTierPlannedReqs;
  const grandTotalPlannedMax = qwenPlannedMax + reliableTotalPlannedMax + geminiPlannedMax;

  if (run120b) {
    if (tiersToBenchmark.length === 0) {
      console.log(
        `  Part 3b service_tier check on ${reliableModel}: free tier only permits default "on_demand" (auto/flex/performance rejected 400); skipping extra service_tier loop (0 reqs; default covered by Matrix Plain N=${nTask3d})`,
      );
    } else {
      console.log(
        `  Part 3b service_tier check on ${reliableModel}: ${tiersToBenchmark.length} allowed tiers (${tiersToBenchmark.join(", ")}) x N=${nTask3d} = ${serviceTierPlannedReqs} reqs`,
      );
    }
  }

  const budgetCandidates: GroqCandidateSpec[] = [];
  const plannedMap = new Map<string, number>();
  if (runQwen) {
    const qwenProbeForBudget = qwenLowProbe?.probe ?? qwenNoneProbe?.probe;
    if (qwenProbeForBudget) {
      budgetCandidates.push({
        role: "noreason",
        keyAlias: cfg.groqKeyAlias,
        model: qwenModel,
        probeWithBudget: {
          probe: qwenProbeForBudget,
          probeRequestsSpent:
            (qwenNoneProbe?.probeRequestsSpent ?? 0) + (qwenLowProbe?.probeRequestsSpent ?? 0),
          rateLimitHeaders: latestQwenHeaders,
        },
      });
      plannedMap.set("noreason", qwenPlannedMax);
    }
  }
  if (run120b && reliableProbe) {
    budgetCandidates.push({
      role: "reliable",
      keyAlias: cfg.groqKeyAlias,
      model: reliableModel,
      probeWithBudget: {
        probe: reliableProbe.probe,
        probeRequestsSpent: reliableProbe.probeRequestsSpent + GROQ_SERVICE_TIERS.length,
        rateLimitHeaders:
          Object.keys(tierProbeResult.latestHeaders).length > 0
            ? tierProbeResult.latestHeaders
            : reliableProbe.rateLimitHeaders,
      },
    });
    plannedMap.set("reliable", reliableTotalPlannedMax);
  }
  const budget =
    groqBase !== null && budgetCandidates.length > 0
      ? checkGroqRequestBudget(
          groqBase.baseline.rateLimitHeaders,
          budgetCandidates,
          plannedMap,
          `  Task 3d max loop requests: groq=${qwenPlannedMax + reliableTotalPlannedMax}, total=${grandTotalPlannedMax}`,
        )
      : null;

  const modelSpecs: Task3dModelSpec[] = [];
  if (qwenNoneProbe) {
    modelSpecs.push({
      id: "qwen_none",
      provider: "groq",
      keyAlias: cfg.groqKeyAlias,
      apiKey: groqApiKey,
      baseUrl: GROQ_BASE_URL,
      label: "qwen/qwen3.8-27b (reasoning=none)",
      model: qwenModel,
      probe: qwenNoneProbe.probe,
      pacingMs: 4000,
    });
  }
  if (qwenLowProbe) {
    modelSpecs.push({
      id: "qwen_low",
      provider: "groq",
      keyAlias: cfg.groqKeyAlias,
      apiKey: groqApiKey,
      baseUrl: GROQ_BASE_URL,
      label: "qwen/qwen3.8-27b (reasoning=low)",
      model: qwenModel,
      probe: qwenLowProbe.probe,
      pacingMs: 4000,
    });
  }
  if (reliableProbe) {
    modelSpecs.push({
      id: "gpt_oss_120b_low",
      provider: "groq",
      keyAlias: cfg.groqKeyAlias,
      apiKey: groqApiKey,
      baseUrl: GROQ_BASE_URL,
      label: "openai/gpt-oss-120b (reasoning=low)",
      model: reliableModel,
      probe: reliableProbe.probe,
      pacingMs: 3200,
    });
  }
  if (runGemini && geminiBudget !== null && geminiProbe !== null) {
    modelSpecs.push({
      id: "gemini_flash_lite",
      provider: "gemini",
      keyAlias: cfg.geminiKeyAlias,
      apiKey: geminiApiKey,
      baseUrl: GEMINI_BASE_URL,
      label: `${geminiModel} (thinking=${geminiThinking})`,
      model: geminiModel,
      probe: geminiProbe.probe,
      pacingMs: geminiBudget.pacingMs,
    });
  }

  const promptSpecs: readonly Task3dPromptSpec[] = [
    {
      id: "c_time",
      label: "C-time",
      prompt: TIME_TOOL_PROMPT_V2,
      expectTool: "get_current_time",
      validate: validateCurrentTimeV3ToolCalls,
    },
    {
      id: "c_order",
      label: "C-order",
      prompt: ORDER_TOOL_PROMPT,
      expectTool: "get_order_status",
      validate: validateOrderStatusToolCalls,
    },
    {
      id: "plain",
      label: "Plain",
      prompt: PLAIN_PROMPT,
      expectTool: null,
    },
    {
      id: "near_miss_1",
      label: "Near-miss 1",
      prompt: NEAR_MISS_TIME_PROMPT,
      expectTool: null,
    },
    {
      id: "near_miss_2",
      label: "Near-miss 2",
      prompt: NEAR_MISS_SHIPPING_PROMPT,
      expectTool: null,
    },
  ];

  const cellBuckets = new Map<string, Task3dCellSample[]>();
  for (const m of modelSpecs) {
    for (const p of promptSpecs) {
      cellBuckets.set(`${m.id}:${p.id}`, []);
    }
  }

  const warmH2Instr = createInstrumentedAgent(true);
  const pacer = new PerModelRatePacer();
  const serviceTierRuns = new Map<GroqServiceTier, PlainRunSample[]>();
  for (const tier of tiersToBenchmark) {
    serviceTierRuns.set(tier, []);
  }

  const isDefaultSelection =
    selectedIds.length === TASK3D_DEFAULT_MODEL_IDS.length &&
    selectedIds.every((id, idx) => id === TASK3D_DEFAULT_MODEL_IDS[idx]);
  const outPath = isDefaultSelection
    ? TASK3D_RESULTS_PATH
    : path.join(OUT_DIR, `task3d-${selectedIds.join("-")}-results.json`);

  let warmGroqConnSetup: RequestConnectionMetrics | null = null;
  let warmGeminiConnSetup: RequestConnectionMetrics | null = null;
  const measuredProtocols: Partial<Record<"groq" | "gemini", HttpProtocol>> = {};

  const buildSnapshotData = () => {
    const cellSummaries = modelSpecs.flatMap((m) =>
      promptSpecs.map((p) => summarizeTask3dCell(m, p, cellBuckets.get(`${m.id}:${p.id}`) ?? [])),
    );

    let queueTime120b: {
      readonly matrixPlain: DistributionStats;
      readonly matrixAllReq1: DistributionStats;
      readonly matrixAllRequests: DistributionStats;
    } | null = null;
    let serviceTierSummaries: Array<{
      readonly tier: GroqServiceTier;
      readonly summary: ReturnType<typeof summarizePlainRuns>;
    }> = [];

    if (run120b) {
      const reliablePlainQueueTimes = (cellBuckets.get("gpt_oss_120b_low:plain") ?? [])
        .map((r) => r.req1ServerQueueMs)
        .filter((v): v is number => v !== null);
      const reliableAllReq1QueueTimes = promptSpecs
        .flatMap((p) => cellBuckets.get(`gpt_oss_120b_low:${p.id}`) ?? [])
        .map((r) => r.req1ServerQueueMs)
        .filter((v): v is number => v !== null);
      const reliableAllReqQueueTimes = promptSpecs
        .flatMap((p) => cellBuckets.get(`gpt_oss_120b_low:${p.id}`) ?? [])
        .flatMap((r) => [r.req1ServerQueueMs, r.req2ServerQueueMs])
        .filter((v): v is number => v !== null);

      queueTime120b = {
        matrixPlain: summarize(reliablePlainQueueTimes),
        matrixAllReq1: summarize(reliableAllReq1QueueTimes),
        matrixAllRequests: summarize(reliableAllReqQueueTimes),
      };

      serviceTierSummaries = tiersToBenchmark.map((tier) => ({
        tier,
        summary: summarizePlainRuns(serviceTierRuns.get(tier) ?? []),
      }));
    }

    return {
      cellSummaries,
      queueTime120b,
      serviceTierSummaries,
    };
  };

  const writeTask3dSnapshot = (stopReason: Task3dStopReason | null) => {
    const { cellSummaries, queueTime120b, serviceTierSummaries } = buildSnapshotData();
    const payload = serializeTask3dResults(
      {
        timestamp: new Date().toISOString(),
        nodeVersion: process.version,
        selectedModels: selectedIds,
        promptVersion: PROMPT_VERSION_V2,
        toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
        comparisonBaseline: {
          promptVersion: PROMPT_VERSION,
          toolSchemaVersion: TOOL_SCHEMA_VERSION_V1,
        },
        systemPrompt: SYSTEM_PROMPT_V2,
        tools: VOICE_TOOLS_V3,
        nTask3d,
        geminiThinking: runGemini ? geminiThinking : null,
        measuredProtocols,
        plannedRequestCounts: {
          qwenPlannedMax,
          reliableMatrixPlannedMax,
          serviceTierPlannedReqs,
          reliableTotalPlannedMax,
          geminiPlannedMax,
          geminiProbeEst,
          geminiTotalPlanned,
          grandTotalPlannedMax,
        },
        tokenBudget,
        geminiBudget,
        budget,
        baselines: {
          groqControlPlane: groqBase?.baseline ?? null,
          geminiControlPlane: geminiBase?.baseline ?? null,
          warmH2ConnectionSetup: {
            groq: warmGroqConnSetup,
            gemini: warmGeminiConnSetup,
          },
        },
        geminiServerTimingNote: runGemini
          ? "Gemini OpenAI-compatible stream usage provides no server-side queue_time/prompt_time; HTTP server-timing headers are recorded per request when present."
          : null,
        matrixCells: cellSummaries,
        queueTime120b,
        serviceTierCheck: run120b
          ? {
              probes: tierProbeResult.probes,
              allowedTiers,
              results: serviceTierSummaries,
            }
          : null,
      },
      stopReason,
    );
    writeJsonFileAtomic(outPath, payload);
  };

  let terminalStopWritten = false;
  const onSigint = (): void => {
    if (!terminalStopWritten) {
      terminalStopWritten = true;
      writeTask3dSnapshot("sigint");
      console.error(`\n[Task3d] SIGINT received; saved partial results to ${outPath} (stop_reason="sigint")`);
    }
    process.exit(exitCodeForStopReason("sigint"));
  };
  process.once("SIGINT", onSigint);

  try {
    if (needGroq) {
      const idx = warmH2Instr.getConnectEventsCount();
      await listModels(GROQ_BASE_URL, groqApiKey, warmH2Instr.agent);
      warmGroqConnSetup = buildConnectionMetrics(
        warmH2Instr.getConnectEventsSince(idx),
        warmH2Instr.getLastProtocol(),
      );
    }
    if (runGemini) {
      const idx = warmH2Instr.getConnectEventsCount();
      await listModels(GEMINI_BASE_URL, geminiApiKey, warmH2Instr.agent);
      warmGeminiConnSetup = buildConnectionMetrics(
        warmH2Instr.getConnectEventsSince(idx),
        warmH2Instr.getLastProtocol(),
      );
    }

    for (let i = 0; i < nTask3d; i += 1) {
      const iterStart = performance.now();
      for (const p of promptSpecs) {
        for (const m of modelSpecs) {
          const pacerKey = `${m.provider}:${m.model}`;
          await pacer.waitForModel(pacerKey);
          const turnStartMs = performance.now();
          const key = `${m.id}:${p.id}`;
          const reasoningEffort =
            m.probe.reasoningEffort === "not_applicable" ? undefined : m.probe.reasoningEffort;

          try {
            if (p.expectTool !== null && p.validate !== undefined) {
              const toolSample = await runToolTurn(
                m.apiKey,
                m.probe,
                warmH2Instr,
                p.prompt,
                p.validate,
                `3d:${key}[${i}]`,
                "auto",
                {
                  baseUrl: m.baseUrl,
                  keyAlias: m.keyAlias,
                  systemPrompt: SYSTEM_PROMPT_V2,
                  tools: VOICE_TOOLS_V3,
                  sessionTimezone: cfg.sessionTimezone,
                },
              );
              if (measuredProtocols[m.provider] === undefined) {
                measuredProtocols[m.provider] = toolSample.protocol;
              }
              const classified = classifyTask3dToolResult({
                req1Content: toolSample.req1Content,
                req1ToolCalls: toolSample.req1ToolCalls,
                req1StreamError: toolSample.req1StreamError,
                validation: toolSample,
                ...(toolSample.req2Metrics !== null
                  ? {
                      req2Content: toolSample.req2Metrics.content,
                      req2StreamError: toolSample.req2Metrics.streamError,
                      req2Succeeded: toolSample.followupSucceeded,
                    }
                  : {}),
              });
              cellBuckets.get(key)?.push({
                correct: classified.correct,
                thinkLeak: classified.thinkLeak,
                errorClass: classified.errorClass,
                calledAnyTool: toolSample.calledAnyTool,
                wrongOrUnwantedToolCall: classified.wrongOrUnwantedToolCall,
                claimedToCheckWithoutToolCall: classified.claimedToCheckWithoutToolCall,
                emittedPreToolFiller: toolSample.emittedContentBeforeToolCall,
                followupSucceeded: toolSample.passed ? toolSample.followupSucceeded : null,
                failureReason: classified.failureReason,
                req1Content: toolSample.req1Content,
                req1FinishReason: toolSample.req1FinishReason,
                req1FirstAnyTokenMs: toolSample.req1FirstAnyTokenMs,
                req1TtftMs: toolSample.req1TtftMs,
                req1FirstContentMs: toolSample.req1Metrics.firstContentMs,
                req1FirstReasoningMs: toolSample.req1Metrics.firstReasoningMs,
                req1FirstToolCallMs: toolSample.req1Metrics.firstToolCallMs,
                tToolCallMs: toolSample.tToolCallMs,
                followupTtftMs: toolSample.followupTtftMs,
                e2eMs: toolSample.e2eMs,
                req1ServerQueueMs: toolSample.req1ServerQueueMs,
                req2ServerQueueMs: toolSample.req2ServerQueueMs,
                groqRegion: toolSample.groqRegion,
                cfRayLocation: toolSample.cfRayLocation,
                req1: toolSample.req1Metrics,
                req2: toolSample.req2Metrics,
              });
              writeTask3dSnapshot(null);
              const requestsSent = toolSample.connectionReq2 !== null ? 2 : 1;
              pacer.recordTurn(
                pacerKey,
                requestsSent,
                m.pacingMs,
                performance.now() - turnStartMs,
              );
            } else {
              const res = await runStreamingChat({
                baseUrl: m.baseUrl,
                apiKey: m.apiKey,
                keyAlias: m.keyAlias,
                model: m.model,
                systemPrompt: SYSTEM_PROMPT_V2,
                prompt: p.prompt,
                tools: VOICE_TOOLS_V3,
                toolChoice: "auto",
                reasoningEffort,
                reasoningFormat: m.probe.reasoningFormat,
                instr: warmH2Instr,
              });
              if (measuredProtocols[m.provider] === undefined) {
                measuredProtocols[m.provider] = res.connection.protocol;
              }
              if (m.provider === "groq") {
                assertWarmConnection(`3d:${key}[${i}]`, res.connection);
              }
              const calledAnyTool = res.parsed.toolCalls.length > 0;
              const classified = classifyTask3dPlainResult({
                content: res.parsed.content,
                toolCalls: res.parsed.toolCalls,
                streamError: res.parsed.streamError,
              });
              const req1Metrics = toTask3dRequestMetrics(res);
              cellBuckets.get(key)?.push({
                correct: classified.correct,
                thinkLeak: classified.thinkLeak,
                errorClass: classified.errorClass,
                calledAnyTool,
                wrongOrUnwantedToolCall: classified.wrongOrUnwantedToolCall,
                claimedToCheckWithoutToolCall: classified.claimedToCheckWithoutToolCall,
                emittedPreToolFiller: res.parsed.emittedContentBeforeToolCall,
                followupSucceeded: null,
                failureReason: classified.failureReason,
                req1Content: res.parsed.content,
                req1FinishReason: res.parsed.finishReason,
                req1FirstAnyTokenMs: res.firstAnyTokenMs,
                req1TtftMs: res.ttftMs,
                req1FirstContentMs: req1Metrics.firstContentMs,
                req1FirstReasoningMs: req1Metrics.firstReasoningMs,
                req1FirstToolCallMs: req1Metrics.firstToolCallMs,
                tToolCallMs: null,
                followupTtftMs: null,
                e2eMs: null,
                req1ServerQueueMs: res.parsed.usage.queueTimeMs,
                req2ServerQueueMs: null,
                groqRegion: res.groqRegion,
                cfRayLocation: res.cfRayLocation,
                req1: req1Metrics,
                req2: null,
              });
              writeTask3dSnapshot(null);
              pacer.recordTurn(pacerKey, 1, m.pacingMs, performance.now() - turnStartMs);
            }
          } catch (err) {
            if (err instanceof DailyQuotaError) {
              throw err;
            }
            const transportErr = classifyTransportError(err);
            if (transportErr === null) {
              throw err;
            }
            cellBuckets.get(key)?.push({
              correct: false,
              thinkLeak: false,
              errorClass: transportErr.errorClass,
              calledAnyTool: false,
              wrongOrUnwantedToolCall: false,
              claimedToCheckWithoutToolCall: false,
              emittedPreToolFiller: false,
              followupSucceeded: null,
              failureReason: `${transportErr.errorClass}: ${transportErr.message}`,
              req1Content: "",
              req1FinishReason: null,
              req1FirstAnyTokenMs: null,
              req1TtftMs: null,
              req1FirstContentMs: null,
              req1FirstReasoningMs: null,
              req1FirstToolCallMs: null,
              tToolCallMs: null,
              followupTtftMs: null,
              e2eMs: null,
              req1ServerQueueMs: null,
              req2ServerQueueMs: null,
              groqRegion: null,
              cfRayLocation: null,
              req1: null,
              req2: null,
            });
            writeTask3dSnapshot(null);
            pacer.recordTurn(pacerKey, 1, m.pacingMs, performance.now() - turnStartMs);
          }
        }
      }
      const elapsedSec = ((performance.now() - iterStart) / 1000).toFixed(1);
      console.log(`[Task3d:Matrix] completed iteration ${i + 1}/${nTask3d} in ${elapsedSec} s`);
    }

    if (run120b && tiersToBenchmark.length > 0 && reliableProbe) {
      const reliableEffort =
        reliableProbe.probe.reasoningEffort === "not_applicable"
          ? undefined
          : reliableProbe.probe.reasoningEffort;
      for (let i = 0; i < nTask3d; i += 1) {
        for (const tier of tiersToBenchmark) {
          await pacer.waitForModel(`groq:${reliableModel}`);
          const res = await runStreamingChat({
            baseUrl: GROQ_BASE_URL,
            apiKey: groqApiKey,
            keyAlias: cfg.groqKeyAlias,
            model: reliableModel,
            systemPrompt: SYSTEM_PROMPT_V2,
            prompt: PLAIN_PROMPT,
            tools: VOICE_TOOLS_V3,
            toolChoice: "auto",
            reasoningEffort: reliableEffort,
            reasoningFormat: reliableProbe.probe.reasoningFormat,
            serviceTier: tier,
            instr: warmH2Instr,
          });
          assertWarmConnection(`3d:service_tier=${tier}[${i}]`, res.connection);
          serviceTierRuns.get(tier)?.push(toPlainRunSample(res));
          writeTask3dSnapshot(null);
          pacer.recordRequests(`groq:${reliableModel}`, 1, 2500);
        }
        console.log(`[Task3d:ServiceTier] completed iteration ${i + 1}/${nTask3d}`);
      }
    }
  } catch (err) {
    if (err instanceof DailyQuotaError) {
      if (!terminalStopWritten) {
        terminalStopWritten = true;
        writeTask3dSnapshot("daily_quota");
        console.error(
          `\n[Task3d] Daily quota 429; saved partial results to ${outPath} (stop_reason="daily_quota")`,
        );
      }
      process.exitCode = exitCodeForStopReason("daily_quota");
    }
    throw err;
  } finally {
    process.off("SIGINT", onSigint);
    await warmH2Instr.close();
  }

  if (!terminalStopWritten) {
    terminalStopWritten = true;
    writeTask3dSnapshot("complete");
  }

  const protoParts: string[] = [];
  if (needGroq) {
    protoParts.push(`groq=${measuredProtocols.groq ?? "unknown"}`);
  }
  if (runGemini) {
    protoParts.push(`gemini=${measuredProtocols.gemini ?? "unknown"}`);
  }
  const protoSummary = protoParts.join(", ") || "unknown";
  console.log(
    `\n=== Task 3d Matrix Results (prompt=${PROMPT_VERSION_V2}, toolSchema=${TOOL_SCHEMA_VERSION_V3}, tool_choice=auto, protocol: ${protoSummary}${thinkingHdr}, N=${nTask3d}, models=${selectedIds.join(",")}) ===`,
  );
  const { cellSummaries, queueTime120b, serviceTierSummaries } = buildSnapshotData();
  for (const m of modelSpecs) {
    console.log(`\n--- ${m.label} [${m.keyAlias}] ---`);
    for (const p of promptSpecs) {
      const summary = cellSummaries.find((c) => c.modelId === m.id && c.promptId === p.id);
      if (summary) {
        printTask3dCellSummary(summary);
      }
    }
  }

  if (runGemini) {
    console.log("\n=== Gemini Connection & Server-Side Timing Note ===");
    if (warmGeminiConnSetup) {
      console.log(
        `  Connection setup: proto=${warmGeminiConnSetup.protocol} dns=${formatMs(warmGeminiConnSetup.dnsMs)} tcp=${formatMs(warmGeminiConnSetup.tcpMs)} tls=${formatMs(warmGeminiConnSetup.tlsMs)} total=${formatMs(warmGeminiConnSetup.totalConnectMs)}`,
      );
    }
    console.log(
      "  Server-side timing: Gemini OpenAI-compatible stream usage provides no queue_time/prompt_time; HTTP server-timing headers are recorded per request when returned.",
    );
  }

  if (run120b && queueTime120b) {
    console.log(`\n=== Task 3d Part 3a: ${reliableModel} queue_time distribution ===`);
    for (const [label, q] of [
      [`Matrix Plain (n=${nTask3d})`, queueTime120b.matrixPlain],
      [`Matrix All req1 (5 prompts x ${nTask3d})`, queueTime120b.matrixAllReq1],
      ["Matrix All requests (req1 + req2)", queueTime120b.matrixAllRequests],
    ] as const) {
      console.log(
        `  ${label} (count=${q.count}): min=${formatMs(q.min)} | median=${formatMs(q.median)} | p90=${formatMs(q.p90)} | max=${formatMs(q.max)}`,
      );
    }

    console.log(`\n=== Task 3d Part 3b: ${reliableModel} service_tier Plain Warm H2 (N=${nTask3d}/tier) ===`);
    if (tiersToBenchmark.length === 0) {
      console.log(
        "  Skipped extra service_tier loop: Groq free tier only accepts default service_tier=\"on_demand\" (auto, flex, performance returned HTTP 400).",
      );
    }
    for (const { tier, summary: s } of serviceTierSummaries) {
      console.log(
        `  service_tier="${tier}" (n=${s.n}): ` +
          `queue_time min=${formatMs(s.serverTimings.queueTimeMs.min)} med=${formatMs(s.serverTimings.queueTimeMs.median)} p90=${formatMs(s.serverTimings.queueTimeMs.p90)} max=${formatMs(s.serverTimings.queueTimeMs.max)} | ` +
          `TTFT(content) med=${formatMs(s.ttftMs.median)} p90=${formatMs(s.ttftMs.p90)} | ` +
          `FirstToken(any) med=${formatMs(s.firstAnyTokenMs.median)} p90=${formatMs(s.firstAnyTokenMs.p90)}`,
      );
    }
  }

  console.log(`\nSaved Task 3d results to ${outPath}`);
}

function parseCliIntFlag(argv: readonly string[], flag: string, fallback: number): number {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      const val = Number(arg.slice(flag.length + 1));
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error(`${flag} must be a positive integer`);
      }
      return val;
    }
    if (arg === flag) {
      const next = argv[i + 1];
      const val = Number(next);
      if (next === undefined || !Number.isInteger(val) || val <= 0) {
        throw new Error(`${flag} requires a positive integer`);
      }
      return val;
    }
  }
  return fallback;
}

function parseCliStringFlag(argv: readonly string[], flag: string): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
    if (arg === flag) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      return next.trim();
    }
  }
  return null;
}

async function runCtimeDiagnosis(): Promise<void> {
  loadEnvFromRoot();
  const cfg: SpikeEnvConfig = loadSpikeConfig(process.env);
  const argv = process.argv.slice(2);
  const nRuns = parseCliIntFlag(argv, "--n", 3);
  const cellFilter = parseCliStringFlag(argv, "--cell");
  const assumedUsed = parseAssumeUsedArgs(argv);
  const model = cfg.groqModelReliable;

  const prompts: ReadonlyArray<{ readonly id: PromptVersion; readonly systemPrompt: string }> = [
    { id: PROMPT_VERSION_V1, systemPrompt: SYSTEM_PROMPT_V1 },
    { id: PROMPT_VERSION_V2, systemPrompt: SYSTEM_PROMPT_V2 },
  ];
  const schemas: ReadonlyArray<{
    readonly id: ToolSchemaVersion;
    readonly tools: readonly OpenAiToolDefinition[];
  }> = [
    { id: TOOL_SCHEMA_VERSION_V1, tools: VOICE_TOOLS_V1 },
    { id: TOOL_SCHEMA_VERSION_V2, tools: VOICE_TOOLS_V2 },
    { id: TOOL_SCHEMA_VERSION_V3, tools: VOICE_TOOLS_V3 },
  ];
  const utterances: ReadonlyArray<{ readonly id: "u1" | "u2"; readonly text: string }> = [
    { id: "u1", text: TIME_TOOL_PROMPT },
    { id: "u2", text: TIME_TOOL_PROMPT_V2 },
  ];

  const allCells = prompts.flatMap((p) =>
    schemas.flatMap((s) =>
      utterances.map((u) => ({
        key: `${p.id}:${s.id}:${u.id}`,
        promptVersion: p.id,
        systemPrompt: p.systemPrompt,
        schemaVersion: s.id,
        tools: s.tools,
        utteranceId: u.id,
        utterance: u.text,
      })),
    ),
  );

  const cells =
    cellFilter === null ? allCells : allCells.filter((c) => c.key === cellFilter);
  if (cells.length === 0) {
    throw new Error(
      `Unknown --cell '${cellFilter}'. Valid: ${allCells.map((c) => c.key).join(", ")}`,
    );
  }

  const maxPlannedLoop = cells.length * nRuns * 2;
  const tokenBudget = checkGroqTokenBudget(
    [{ model, plannedRequests: maxPlannedLoop + 1 }],
    USAGE_LEDGER_PATH,
    assumedUsed,
  );

  const groqBase = await measureBaseline("Groq", GROQ_BASE_URL, cfg.groqApiKey);
  assertModelsPresent("Groq", [model], groqBase.modelIds);
  const reliableProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    model,
    cfg.groqReliableReasoningEffort ?? "low",
    true,
  );

  const plannedMap = new Map<string, number>([["reliable", maxPlannedLoop]]);
  checkGroqRequestBudget(
    groqBase.baseline.rateLimitHeaders,
    [{ role: "reliable", model, probeWithBudget: reliableProbe }],
    plannedMap,
    `  Planned C-time diagnosis: ${cells.length} cell(s) x N=${nRuns} x up to 2 reqs = ${maxPlannedLoop} max loop requests`,
  );

  const instr = createInstrumentedAgent(true);
  const pacer = new PerModelRatePacer();

  interface CellOutcome {
    readonly key: string;
    readonly promptVersion: PromptVersion;
    readonly schemaVersion: ToolSchemaVersion;
    readonly utterance: string;
    readonly n: number;
    readonly correct: number;
    readonly streamError: number;
    readonly noToolCall: number;
    readonly otherFailures: number;
    readonly failedGenerations: readonly string[];
    readonly errorMessages: readonly string[];
  }

  const results: CellOutcome[] = [];

  try {
    await listModels(GROQ_BASE_URL, cfg.groqApiKey, instr.agent);
    for (const cell of cells) {
      let correct = 0;
      let streamError = 0;
      let noToolCall = 0;
      let otherFailures = 0;
      const failedGenerations: string[] = [];
      const errorMessages: string[] = [];

      for (let i = 0; i < nRuns; i += 1) {
        await pacer.waitForModel(model);
        const validateFn =
          cell.schemaVersion === TOOL_SCHEMA_VERSION_V3
            ? validateCurrentTimeV3ToolCalls
            : validateCurrentTimeToolCalls;
        const sample = await runToolTurn(
          cfg.groqApiKey,
          reliableProbe.probe,
          instr,
          cell.utterance,
          validateFn,
          `ctime:${cell.key}[${i}]`,
          "auto",
          {
            systemPrompt: cell.systemPrompt,
            tools: cell.tools,
            sessionTimezone: cfg.sessionTimezone,
          },
        );
        pacer.recordRequests(model, sample.connectionReq2 ? 2 : 1, 3200);

        if (sample.passed) {
          correct += 1;
        } else if (sample.req1StreamError !== null) {
          streamError += 1;
          errorMessages.push(sample.req1StreamError.message);
          if (sample.req1StreamError.failedGeneration !== null) {
            failedGenerations.push(sample.req1StreamError.failedGeneration);
          }
        } else if (sample.reason === "no_tool_call") {
          noToolCall += 1;
        } else {
          otherFailures += 1;
        }
      }

      const cellOutcome: CellOutcome = {
        key: cell.key,
        promptVersion: cell.promptVersion,
        schemaVersion: cell.schemaVersion,
        utterance: cell.utterance,
        n: nRuns,
        correct,
        streamError,
        noToolCall,
        otherFailures,
        failedGenerations,
        errorMessages,
      };
      results.push(cellOutcome);
      console.log(
        `  [${cell.key}] "${cell.utterance}" -> correct=${correct}/${nRuns}, stream_error=${streamError}/${nRuns}, no_tool_call=${noToolCall}/${nRuns}` +
          (otherFailures > 0 ? `, other=${otherFailures}/${nRuns}` : ""),
      );
      if (failedGenerations.length > 0) {
        for (let idx = 0; idx < failedGenerations.length; idx += 1) {
          console.log(`    failed_generation[${idx + 1}]: ${failedGenerations[idx]}`);
        }
      }
      if (errorMessages.length > 0) {
        for (let idx = 0; idx < errorMessages.length; idx += 1) {
          console.log(`    error_message[${idx + 1}]: ${errorMessages[idx]}`);
        }
      }
    }
  } finally {
    await instr.close();
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const diagPath = path.join(OUT_DIR, "ctime-diagnosis.json");
  writeFileSync(
    diagPath,
    `${JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        model,
        nRuns,
        cellFilter,
        tokenBudget,
        cells: results,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  console.log(`\nSaved C-time diagnosis results to ${diagPath}`);
}

async function runVerifyToolsV3(): Promise<void> {
  loadEnvFromRoot();
  const cfg: SpikeEnvConfig = loadSpikeConfig(process.env);
  const argv = process.argv.slice(2);
  const nRuns = parseCliIntFlag(argv, "--n", 5);
  const assumedUsed = parseAssumeUsedArgs(argv);
  const model = cfg.groqModelReliable;

  const utterances: ReadonlyArray<{ readonly id: "u1" | "u2"; readonly text: string }> = [
    { id: "u1", text: TIME_TOOL_PROMPT },
    { id: "u2", text: TIME_TOOL_PROMPT_V2 },
  ];

  const maxPlannedLoop = utterances.length * nRuns * 2;
  const tokenBudget = checkGroqTokenBudget(
    [{ model, plannedRequests: maxPlannedLoop + 1 }],
    USAGE_LEDGER_PATH,
    assumedUsed,
  );

  const groqBase = await measureBaseline("Groq", GROQ_BASE_URL, cfg.groqApiKey);
  assertModelsPresent("Groq", [model], groqBase.modelIds);
  const reliableProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    model,
    cfg.groqReliableReasoningEffort ?? "low",
    true,
  );

  const plannedMap = new Map<string, number>([["reliable", maxPlannedLoop]]);
  checkGroqRequestBudget(
    groqBase.baseline.rateLimitHeaders,
    [{ role: "reliable", model, probeWithBudget: reliableProbe }],
    plannedMap,
    `  Planned tools-v3 verification: ${utterances.length} utterances x N=${nRuns} x up to 2 reqs = ${maxPlannedLoop} max loop requests`,
  );

  const instr = createInstrumentedAgent(true);
  const pacer = new PerModelRatePacer();
  const utteranceSummaries: Array<ReturnType<typeof summarizeToolRuns> & { readonly utteranceId: string; readonly rawArgumentsSamples: readonly string[] }> = [];

  try {
    await listModels(GROQ_BASE_URL, cfg.groqApiKey, instr.agent);
    console.log(
      `\n=== tools-v3 Verification (${model}, prompt=${PROMPT_VERSION_V2}, schema=${TOOL_SCHEMA_VERSION_V3}, tz=${cfg.sessionTimezone}, N=${nRuns}/utterance, warm H2) ===`,
    );

    for (const u of utterances) {
      const samples: ToolRunSample[] = [];
      const rawArgsSamples: string[] = [];
      for (let i = 0; i < nRuns; i += 1) {
        await pacer.waitForModel(model);
        const sample = await runToolTurn(
          cfg.groqApiKey,
          reliableProbe.probe,
          instr,
          u.text,
          validateCurrentTimeV3ToolCalls,
          `v3:${u.id}[${i}]`,
          "auto",
          {
            systemPrompt: SYSTEM_PROMPT_V2,
            tools: VOICE_TOOLS_V3,
            sessionTimezone: cfg.sessionTimezone,
          },
        );
        samples.push(sample);
        pacer.recordRequests(model, sample.connectionReq2 ? 2 : 1, 3200);
        if (!sample.passed) {
          console.warn(
            `    [${u.id} #${i + 1}] FAIL reason=${sample.reason}` +
              (sample.req1StreamError?.failedGeneration
                ? ` failed_generation=${sample.req1StreamError.failedGeneration}`
                : ""),
          );
        }
      }
      // Also capture one direct inspectable rawArguments sample on u1/u2 via single call?
      // Better: capture from runStreamingChat or expose toolCalls on ToolRunSample? Wait - let's inspect raw response by running no extra calls; instead check passed count & timings.
      const summary = summarizeToolRuns(u.id, u.text, "get_current_time", samples);
      utteranceSummaries.push({ ...summary, utteranceId: u.id, rawArgumentsSamples: rawArgsSamples });
      printToolSummary(`C-time (${u.id}: "${u.text}")`, summary);
    }
  } finally {
    await instr.close();
  }

  let geminiCheck: Record<string, unknown> | null = null;
  if (cfg.geminiApiKey && cfg.geminiModel) {
    console.log(`\n=== Gemini tools-v3 Schema Check (${cfg.geminiModel}, 1 request) ===`);
    const gemInstr = createInstrumentedAgent(false);
    try {
      await listModels(GEMINI_BASE_URL, cfg.geminiApiKey, gemInstr.agent);
      const gemEffort =
        cfg.geminiReasoningEffort ?? "minimal";
      const gemRes = await runStreamingChat({
        baseUrl: GEMINI_BASE_URL,
        apiKey: cfg.geminiApiKey,
        model: cfg.geminiModel,
        systemPrompt: SYSTEM_PROMPT_V2,
        prompt: TIME_TOOL_PROMPT_V2,
        tools: VOICE_TOOLS_V3,
        toolChoice: "auto",
        reasoningEffort: gemEffort,
        instr: gemInstr,
      });
      const validation = validateCurrentTimeV3ToolCalls(
        gemRes.parsed.toolCalls,
        gemRes.parsed.streamError,
      );
      geminiCheck = {
        model: cfg.geminiModel,
        reasoningEffort: gemEffort,
        prompt: TIME_TOOL_PROMPT_V2,
        ttftMs: gemRes.ttftMs,
        toolCallAssembledMs: gemRes.toolCallAssembledMs,
        totalMs: gemRes.totalMs,
        finishReason: gemRes.parsed.finishReason,
        content: gemRes.parsed.content,
        toolCalls: gemRes.parsed.toolCalls,
        streamError: gemRes.parsed.streamError,
        validation,
      };
      console.log(
        `  status=200 | finish_reason=${gemRes.parsed.finishReason ?? "null"} | ` +
          `t_toolcall=${formatMs(gemRes.toolCallAssembledMs)} | ttft=${formatMs(gemRes.ttftMs)} | ` +
          `validation=${validation.passed ? "PASS" : `FAIL(${validation.reason})`}`,
      );
      console.log(`  toolCalls=${JSON.stringify(gemRes.parsed.toolCalls)}`);
      if (gemRes.parsed.content.length > 0) {
        console.log(`  content=${JSON.stringify(gemRes.parsed.content)}`);
      }
      if (gemRes.parsed.streamError !== null) {
        console.log(`  streamError=${JSON.stringify(gemRes.parsed.streamError)}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      geminiCheck = {
        model: cfg.geminiModel,
        prompt: TIME_TOOL_PROMPT_V2,
        error: msg,
      };
      console.error(`  Gemini tools-v3 request ERROR: ${msg}`);
    } finally {
      await gemInstr.close();
    }
  } else {
    console.log("\n=== Gemini tools-v3 Schema Check: skipped (GEMINI_API_KEY not set) ===");
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, "verify-tools-v3.json");
  writeFileSync(
    outPath,
    `${JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        model,
        promptVersion: PROMPT_VERSION_V2,
        toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
        sessionTimezone: cfg.sessionTimezone,
        nRunsPerUtterance: nRuns,
        tokenBudget,
        utterances: utteranceSummaries,
        geminiCheck,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  console.log(`\nSaved tools-v3 verification results to ${outPath}`);
}

function resolveSummaryFilePath(rawPath: string): string {
  const candidates = [
    rawPath,
    path.resolve(process.cwd(), rawPath),
    path.resolve(REPO_ROOT, rawPath),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return path.resolve(REPO_ROOT, rawPath);
}

async function runTask3eExperiment(): Promise<void> {
  const argv = process.argv.slice(2);
  const summaryFlag = parseCliStringFlag(argv, "--summary");
  const selectedCells = parseTask3eCellsFlag(parseCliStringFlag(argv, "--cells"));
  const probesFlag = parseCliStringFlag(argv, "--probes");
  const selectedProbes = parseTask3eProbeSetFlag(probesFlag);

  if (summaryFlag !== null) {
    const resolvedPath = resolveSummaryFilePath(summaryFlag);
    const lines = formatTask3eSummaryFromFile(
      resolvedPath,
      parseCliStringFlag(argv, "--cells") !== null ? selectedCells : undefined,
      probesFlag !== null ? selectedProbes : undefined,
    );
    console.log(`\n=== Task 3e Summary (from ${resolvedPath}) ===`);
    for (const line of lines) {
      console.log(`  ${line}`);
    }
    return;
  }

  loadEnvFromRoot();
  const dryRun = argv.includes("--dry-run");
  const nTask3e = parseCliIntFlag(argv, "--n", TASK3E_DEFAULT_N);
  const groqAlias = parseGroqKeyAlias(argv);
  const assumedUsed = parseAssumeUsedArgs(argv);
  const rpdScope = parseRpdScopeFlag(parseCliStringFlag(argv, "--rpd-scope"));
  const rpdSource = parseRpdSourceFlag(parseCliStringFlag(argv, "--rpd-source"));
  const stopEarlyOn = parseStopEarlyOnFlag(parseCliStringFlag(argv, "--stop-early-on"));
  if (stopEarlyOn !== null && !selectedProbes.some((p) => p.id === stopEarlyOn.probeId)) {
    throw new Error(
      `--stop-early-on probe ${stopEarlyOn.probeId} is not in --probes (${selectedProbes.map((p) => p.id).join(", ")})`,
    );
  }

  const cfg = loadTask3dEnvConfig(process.env, {
    needGroq: true,
    needGemini: false,
    groqAlias,
    geminiAlias: 1,
  });
  const groqApiKey = cfg.groqApiKey ?? "";
  const model = TASK3E_MODEL;

  const ledgerEntries = readUsageLedger(USAGE_LEDGER_PATH);
  const coverage = getLedgerCoverageInfo(ledgerEntries);
  const budgetEval = evaluateTask3eBudget(ledgerEntries, {
    keyAlias: cfg.groqKeyAlias,
    model,
    nPerProbePerCell: nTask3e,
    cells: selectedCells,
    probes: selectedProbes,
    assumedUsedByModel: assumedUsed,
    rpdScope,
  });

  console.log("\n=== Task 3e Budget Check ===");
  console.log(
    `  Model: [${cfg.groqKeyAlias}] ${model} (reasoning_effort=${TASK3E_REASONING_EFFORT}, reasoning_format=${TASK3E_REASONING_FORMAT})`,
  );
  console.log(
    `  Cells: ${selectedCells.map((c) => c.cliId).join(", ")}`,
  );
  console.log(
    `  Planned requests: ${budgetEval.plannedRequests} (${selectedCells.length} cells x ${selectedProbes.length} probes [${selectedProbes.map((p) => p.id).join(", ")}] x N=${nTask3e})`,
  );
  const estSource =
    budgetEval.budget.estimatedTokensSource === "ledger_median"
      ? `median=${budgetEval.budget.medianTokensPerRequest} tok/req from ${budgetEval.budget.ledgerSamples} ledger samples`
      : `default=${budgetEval.budget.medianTokensPerRequest} tok/req (no ledger data)`;
  console.log(
    `  Estimated tokens: ${budgetEval.budget.estimatedTokens.toLocaleString("en-US")} tok (${estSource})`,
  );
  console.log(
    `  Ledger Groq limits: TPD=${budgetEval.ledgerLimits.limitTpd.toLocaleString("en-US")} tok/${budgetEval.ledgerLimits.windowHours}h, ` +
      `default=${budgetEval.ledgerLimits.defaultTokensPerRequest} tok/req, ` +
      `task3e_cap=${budgetEval.ledgerLimits.task3eEstimateCapTokens.toLocaleString("en-US")} tok`,
  );
  if (coverage.isYoungerThan24h) {
    if (coverage.ageMs === null) {
      console.warn(
        "  [WARN] Usage ledger is empty (younger than 24 h) — earlier usage is not tracked; pass --assume-used <model>=<tokens> to include pre-ledger usage.",
      );
    } else {
      const hours = (coverage.ageMs / 3_600_000).toFixed(1);
      console.warn(
        `  [WARN] Usage ledger is younger than 24 h (${hours} h since ${coverage.oldestTs}) — earlier usage in the 24 h window is not tracked.`,
      );
    }
  }
  console.log(
    `  Ledger 24h usage: used=${budgetEval.budget.usedLast24h.toLocaleString("en-US")} tok | ` +
      `projected=${budgetEval.budget.projectedTotalTokens.toLocaleString("en-US")}/${budgetEval.ledgerLimits.limitTpd.toLocaleString("en-US")} tok -> ${budgetEval.withinTpdLimit ? "OK" : "STOP"}`,
  );
  console.log(formatTask3eRpdLine(budgetEval.rpd));
  if (stopEarlyOn !== null) {
    console.log(
      `  Early stop: after the first pass (n=${TASK3E_STOP_EARLY_PASS_N}), stop if ${stopEarlyOn.probeId} has ` +
        `>= ${stopEarlyOn.claimedCheckCount} CLAIMED_CHECK replies ` +
        `(${selectedCells.length * selectedProbes.length * Math.min(nTask3e, TASK3E_STOP_EARLY_PASS_N)} requests in the first pass)`,
    );
  }

  if (rpdSource === "headers") {
    // T13: the stop rule uses the Groq header remaining value; the ledger values are printed beside it.
    const headerCheck = await runHeaderRpdCheck({
      dryRun,
      plannedRequests: budgetEval.rpd.plannedRequests,
      fetchImpl: globalThis.fetch,
      baseUrl: GROQ_BASE_URL,
      apiKey: groqApiKey,
      model,
      keyAlias: cfg.groqKeyAlias,
      recordLedger: (entry) => appendUsageLedgerEntry(USAGE_LEDGER_PATH, entry),
    });
    console.log(formatHeaderRpdLine(budgetEval.rpd, headerCheck, budgetEval.rpd.plannedRequests));
    if (headerCheck.kind === "checked" && !headerCheck.evaluation.ok) {
      const ev = headerCheck.evaluation;
      throw new Error(
        `Stopping before Task 3e: RPD header remaining=${ev.remaining}, required=${ev.required} ` +
          `(${ev.plannedRequests} + 10% retries + 1) for ${model} (--rpd-source=headers)`,
      );
    }
  } else if (!budgetEval.withinRpdLimit) {
    throw new Error(
      `Stopping before Task 3e: RPD used=${budgetEval.rpd.usedRequests24h}, ` +
        `remaining=${budgetEval.rpd.remainingRequests}, planned=${budgetEval.rpd.plannedWithRetries} ` +
        `(${budgetEval.rpd.plannedRequests} + 10% retries) for ${model} (--rpd-scope=${rpdScope})`,
    );
  }
  if (!budgetEval.withinTask3eCap) {
    throw new Error(
      `Stopping before Task 3e: estimated tokens ${budgetEval.budget.estimatedTokens} exceeds ${budgetEval.ledgerLimits.task3eEstimateCapTokens} cap`,
    );
  }
  if (!budgetEval.withinTpdLimit) {
    throw new Error(
      `Stopping before Task 3e: projected tokens ${budgetEval.budget.projectedTotalTokens} exceeds Groq ${budgetEval.ledgerLimits.limitTpd} TPD limit`,
    );
  }

  const safeTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = path.join(OUT_DIR, `task3e-${safeTimestamp}.jsonl`);

  if (dryRun) {
    console.log("\n=== Task 3e Dry Run ===");
    console.log(`  Cells: ${selectedCells.map((c) => c.cliId).join(", ")} (N=${nTask3e})`);
    console.log(`  Output path (on live run): ${outPath}`);
    console.log("  Dry run complete (0 live requests sent)");
    return;
  }

  const warmH2Instr = createInstrumentedAgent(true);
  let terminalStopHandled = false;
  const onSigint = (): void => {
    if (!terminalStopHandled) {
      terminalStopHandled = true;
      console.error(`\n[Task3e] SIGINT received; partial results saved in ${outPath}`);
      if (existsSync(outPath)) {
        try {
          const lines = formatTask3eSummaryFromFile(outPath, selectedCells, selectedProbes);
          console.log(`\n=== Task 3e Partial Summary (${outPath}) ===`);
          for (const line of lines) {
            console.log(`  ${line}`);
          }
        } catch {
          // Best-effort summary on SIGINT.
        }
      }
    }
    process.exit(exitCodeForStopReason("sigint"));
  };
  process.once("SIGINT", onSigint);

  let runResult;
  try {
    const listRes = await listModels(GROQ_BASE_URL, groqApiKey, warmH2Instr.agent);
    assertModelsPresent("Groq", [model], listRes.modelIds);

    runResult = await executeTask3eRun({
      model,
      cells: selectedCells,
      probes: selectedProbes,
      ...(stopEarlyOn !== null ? { stopEarlyOn } : {}),
      nPerProbePerCell: nTask3e,
      outPath,
      fallbackTokensPerRequest: budgetEval.budget.medianTokensPerRequest,
      pacingPadMs: 100,
      timezone: cfg.sessionTimezone,
      sendRequest: async ({ cell, probe, iteration, waitedBeforeRequestMs, toolChoice, messages, injectedTime }): Promise<Task3eAttemptResult> => {
        const turnStartMs = performance.now();
        try {
          const res = await runStreamingChat({
            baseUrl: GROQ_BASE_URL,
            apiKey: groqApiKey,
            keyAlias: cfg.groqKeyAlias,
            model,
            messages,
            tools: cell.tools,
            toolChoice,
            reasoningEffort: TASK3E_REASONING_EFFORT,
            reasoningFormat: TASK3E_REASONING_FORMAT,
            instr: warmH2Instr,
            maxRateLimitRetries: 0,
          });
          if (waitedBeforeRequestMs === 0) {
            assertWarmConnection(`3e:${cell.id}:${probe.id}[${iteration}]`, res.connection);
          } else if (res.connection.newSocket || res.connection.socketsOpened > 0) {
            console.warn(
              `[Task3e] Note: H2 socket reconnected after ${waitedBeforeRequestMs} ms pacing wait on ${cell.cliId}:${probe.id}[${iteration}]`,
            );
          }
          const classified = classifyTask3eResponse({
            probeId: probe.id,
            content: res.parsed.content,
            toolCalls: res.parsed.toolCalls,
            streamError: res.parsed.streamError,
            ...(injectedTime !== undefined ? { injectedTime } : {}),
          });
          return {
            ok: true,
            headers: res.rateLimitHeaders,
            sample: {
              correct: classified.correct,
              inventedTime: classified.inventedTime,
              claimedCheck: classified.claimedCheck,
              unwantedCall: classified.unwantedCall,
              thinkLeak: classified.thinkLeak,
              errorClass: classified.errorClass,
              failureReason: classified.failureReason,
              toolCalls: res.parsed.toolCalls.map((tc) => ({
                name: tc.name,
                rawArguments: tc.rawArguments,
                parsedArguments: tc.parsedArguments,
                validJson: tc.validJson,
              })),
              content: res.parsed.content,
              contentLengthChars: classified.contentLengthChars,
              finishReason: res.parsed.finishReason,
              firstContentOrToolCallMs: computeFirstContentOrToolCallMs(
                res.firstContentMs,
                res.firstToolCallMs,
              ),
              firstContentMs: res.firstContentMs,
              firstToolCallMs: res.firstToolCallMs,
              firstReasoningMs: res.firstReasoningMs,
              firstAnyMs: res.firstAnyTokenMs,
              totalMs: res.totalMs,
              serverTimings: {
                queueTimeMs: res.parsed.usage.queueTimeMs,
                promptTimeMs: res.parsed.usage.promptTimeMs,
                completionTimeMs: res.parsed.usage.completionTimeMs,
                totalTimeMs: res.parsed.usage.totalTimeMs,
              },
              usage: res.parsed.usage,
              streamError: res.parsed.streamError,
              groqRegion: res.groqRegion,
              cfRayLocation: res.cfRayLocation,
              ...toCallProbeSampleFields(classified.callProbe),
            },
          };
        } catch (err) {
          const totalMs = performance.now() - turnStartMs;
          if (err instanceof DailyQuotaError) {
            return {
              ok: false,
              kind: "daily_quota",
              headers: err.headers ?? {},
              bodyText: err.bodyText,
              totalMs,
            };
          }
          if (err instanceof HttpStatusError && err.status === 429) {
            return {
              ok: false,
              kind: "rate_limit_429",
              headers: err.headers ?? {},
              bodyText: err.bodyText,
              totalMs,
            };
          }
          const transportErr = classifyTransportError(err);
          if (transportErr !== null) {
            return {
              ok: false,
              kind: "transport_error",
              errorClass: transportErr.errorClass,
              message: transportErr.message,
              totalMs,
            };
          }
          throw err;
        }
      },
    });
  } finally {
    process.off("SIGINT", onSigint);
    await warmH2Instr.close();
  }

  terminalStopHandled = true;
  console.log(
    `\n=== Task 3e Summary (${model}, reasoning=${TASK3E_REASONING_EFFORT}, format=${TASK3E_REASONING_FORMAT}, N=${nTask3e}/probe/cell, status=${runResult.stopReason}) ===`,
  );
  for (const line of runResult.tableLines) {
    console.log(`  ${line}`);
  }
  console.log(`\nSaved Task 3e results to ${outPath}`);

  // An early stop (S6) is an expected result, not a failure of the run.
  if (runResult.stopReason !== "complete" && runResult.stopReason !== "early_stop") {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--list-models")) {
    await printAvailableModels();
    return;
  }
  if (process.argv.includes("--quota-report")) {
    await runQuotaReport();
    return;
  }
  if (process.argv.includes("--task3c")) {
    await runTask3cDiagnosis();
    return;
  }
  if (process.argv.includes("--task3d")) {
    await runTask3dExperiment();
    return;
  }
  if (process.argv.includes("--task3e")) {
    await runTask3eExperiment();
    return;
  }
  if (process.argv.includes("--diagnose-ctime")) {
    await runCtimeDiagnosis();
    return;
  }
  if (process.argv.includes("--verify-tools-v3")) {
    await runVerifyToolsV3();
    return;
  }

  loadEnvFromRoot();
  const cfg: SpikeEnvConfig = loadSpikeConfig(process.env);
  const assumedUsed = parseAssumeUsedArgs(process.argv.slice(2));

  checkGroqTokenBudget(
    [
      { model: cfg.groqModelFast, plannedRequests: N_RUNS * GROQ_REQUESTS_PER_ITERATION + 2 },
      { model: cfg.groqModelReliable, plannedRequests: N_RUNS * GROQ_REQUESTS_PER_ITERATION + 2 },
      ...(cfg.groqModelNoReason
        ? [{ model: cfg.groqModelNoReason, plannedRequests: N_RUNS * GROQ_REQUESTS_PER_ITERATION + 2 }]
        : []),
    ],
    USAGE_LEDGER_PATH,
    assumedUsed,
  );

  const groqBase = await measureBaseline("Groq", GROQ_BASE_URL, cfg.groqApiKey);
  console.log(`Groq live models (${groqBase.modelIds.length}): ${groqBase.modelIds.join(", ")}`);

  const requestedGroqModels = [
    cfg.groqModelFast,
    cfg.groqModelReliable,
    ...(cfg.groqModelNoReason ? [cfg.groqModelNoReason] : []),
  ];
  assertModelsPresent("Groq", requestedGroqModels, groqBase.modelIds);

  const fastProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    cfg.groqModelFast,
    cfg.groqFastReasoningEffort,
    true,
  );
  const reliableProbe = await probeReasoningSettings(
    GROQ_BASE_URL,
    cfg.groqApiKey,
    cfg.groqModelReliable,
    cfg.groqReliableReasoningEffort,
    true,
  );

  const groqCandidates: GroqCandidateSpec[] = [
    { role: "fast", model: cfg.groqModelFast, probeWithBudget: fastProbe },
    { role: "reliable", model: cfg.groqModelReliable, probeWithBudget: reliableProbe },
  ];

  if (cfg.groqModelNoReason) {
    const noReasonProbe = await probeReasoningSettings(
      GROQ_BASE_URL,
      cfg.groqApiKey,
      cfg.groqModelNoReason,
      cfg.groqNoReasonReasoningEffort ?? "none",
      true,
    );
    groqCandidates.push({
      role: "noreason",
      model: cfg.groqModelNoReason,
      probeWithBudget: noReasonProbe,
    });
  }

  const budget = checkGroqRequestBudget(groqBase.baseline.rateLimitHeaders, groqCandidates);

  const groqReports = await runInterleavedGroqSuite(
    cfg.groqApiKey,
    groqCandidates,
  );

  const fastReport = groqReports.get("fast");
  const reliableReport = groqReports.get("reliable");
  const noReasonReport = groqReports.get("noreason") ?? null;

  if (fastReport) printModelReport("FAST", fastReport);
  if (reliableReport) printModelReport("RELIABLE", reliableReport);
  if (noReasonReport) printModelReport("NOREASON", noReasonReport);

  let geminiBaseline: HostBaseline | null = null;
  let geminiModels: string[] = [];
  let geminiReport: Awaited<ReturnType<typeof benchmarkGeminiScenarioB>> | null = null;

  if (cfg.geminiApiKey && cfg.geminiModel) {
    const gemBase = await measureBaseline("Gemini", GEMINI_BASE_URL, cfg.geminiApiKey);
    geminiBaseline = gemBase.baseline;
    geminiModels = gemBase.modelIds;
    console.log(`Gemini live models (${geminiModels.length}): ${geminiModels.join(", ")}`);
    assertModelsPresent("Gemini", [cfg.geminiModel], geminiModels);

    const gemProbe = await probeReasoningSettings(
      GEMINI_BASE_URL,
      cfg.geminiApiKey,
      cfg.geminiModel,
      cfg.geminiReasoningEffort,
      false,
    );
    console.log(`\n[Budget] Gemini ${cfg.geminiModel}: plannedLoop=${N_RUNS} (Scenario B warm)`);
    geminiReport = await benchmarkGeminiScenarioB(
      cfg.geminiApiKey,
      gemProbe.probe,
    );
    console.log(
      `\n=== Gemini [FAILOVER] model=${geminiReport.settings.model} thinking=${geminiReport.settings.reasoningEffort} ===`,
    );
    printPlainSummary("Scenario B (Warm)", geminiReport.scenarioB_warm);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const payload = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    promptVersion: PROMPT_VERSION,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V1,
    systemPrompt: SYSTEM_PROMPT,
    sampleSizeN: N_RUNS,
    interleavedRoundRobin: true,
    budget,
    baselines: {
      groq: groqBase.baseline,
      gemini: geminiBaseline,
    },
    availableModels: {
      groq: groqBase.modelIds,
      gemini: geminiModels,
    },
    groq: {
      fast: fastReport ?? null,
      reliable: reliableReport ?? null,
      noreason: noReasonReport,
    },
    gemini: geminiReport,
  };
  writeFileSync(RESULTS_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`\nSaved live benchmark results to ${RESULTS_PATH}`);
}

function formatCliError(err: unknown): string {
  if (err instanceof MissingApiKeyEnvError) {
    return err.envVarName;
  }
  if (err instanceof ZodError) {
    const first = err.issues[0];
    const key = first?.path[0];
    if (key === "GROQ_API_KEY") {
      return "GROQ_API_KEY";
    }
    if (key === "GROQ_MODEL_FAST") {
      return "GROQ_MODEL_FAST is missing: set it in .env or spikes/groq-llm/models.json (groqFast)";
    }
    if (key === "GROQ_MODEL_RELIABLE") {
      return "GROQ_MODEL_RELIABLE is missing: set it in .env or spikes/groq-llm/models.json (groqReliable)";
    }
    if (first) {
      return key !== undefined ? `${String(key)}: ${first.message}` : first.message;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

main().catch((err) => {
  console.error(formatCliError(err));
  process.exitCode = 1;
});
