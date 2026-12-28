import {
  CreateSessionBodySchema,
  VoiceWsQuerySchema,
  type CreateSessionResponse,
  type GetSessionResponse,
  type SessionMode,
} from "@amadeus/protocol";
import websocket from "@fastify/websocket";
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { z } from "zod";
import { resolveClientAddress } from "./abuse/client-address.js";
import { loadAbuseConfig, type AbuseConfig } from "./abuse/config.js";
import { msUntilNextUtcDay, utcDayKey } from "./abuse/daily-limit.js";
import { redactTokenInUrl } from "./abuse/log-redaction.js";
import { isOriginAllowed } from "./abuse/origin.js";
import { RATE_LIMIT_WINDOW_MS, RateLimiter } from "./abuse/rate-limit.js";
import { REFUSALS, refusalBody, type AbuseRefusal } from "./abuse/refusal.js";
import {
  checkSessionDataToken,
  checkSessionToken,
  createSessionToken,
} from "./abuse/session-token.js";
import {
  loadSessionTokenConfig,
  parseSessionTokenSecret,
  type SessionTokenConfig,
} from "./abuse/session-token-config.js";
import { createSummaryLlmAdapter, prepareAgentAdapters } from "./adapters/factory.js";
import type { LlmAdapter } from "./adapters/types.js";
import {
  handleAgentVoiceConnection,
  type AgentHandlerOptions,
} from "./agent/handler.js";
import {
  assertDataRetentionDays,
  assertSessionDataTtl,
  loadConfig,
  loadDatabasePath,
  loadVoiceMode,
  loadWebClientDir,
  type ServerConfig,
} from "./config.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { DailyCallRepository } from "./db/daily-call-repo.js";
import { TurnRepository } from "./db/repo.js";
import { SessionRetentionRepository } from "./db/retention-repo.js";
import { CallSummaryRepository } from "./db/summary-repo.js";
import { handleEchoVoiceConnection } from "./echo/handler.js";
import { ConnectionDrainer } from "./lifecycle/drain.js";
import { SystemClock, type Clock } from "./runtime/clock.js";
import { NodeTimerScheduler, type TimerScheduler } from "./runtime/timers.js";
import { DataRetentionJob, RETENTION_STOP_TIMEOUT_MS } from "./retention/job.js";
import { runRetentionSweep, type RetentionFs } from "./retention/sweep.js";
import { SessionStore } from "./session-store.js";
import { loadCallRecordConfig } from "./record/config.js";
import { registerCallRecordRoutes } from "./record/routes.js";
import { CallRecordRegistry, type CallRecordAppOptions } from "./record/registry.js";
import { loadSummaryConfig, type SummaryConfig } from "./summary/config.js";
import { SUMMARY_PROMPT_VERSION } from "./summary/prompt.js";
import { toSessionSummaryField } from "./summary/session-field.js";
import { CallSummarizer } from "./summary/summarizer.js";
import { indexWebClientDir, registerWebClient } from "./static/web-client.js";
import { loadPriceTableForApp, registerCallCostRoute } from "./usage/cost-route.js";
import { DEFAULT_PRICE_TABLE_PATH, type PriceTable } from "./usage/price-table.js";

const MAX_WS_PAYLOAD_BYTES = 64 * 1024; // 64 KiB
const SessionIdParamsSchema = z.object({
  id: z.string().uuid(),
});

/** The call summarizer of each app from buildApp. An app with the summary off has no entry. */
const summarizers = new WeakMap<FastifyInstance, CallSummarizer>();

/** The call summarizer of an app from buildApp, or null when the summary is off. */
export function getCallSummarizer(app: FastifyInstance): CallSummarizer | null {
  return summarizers.get(app) ?? null;
}

/** The data retention job of each app from buildApp. An app with DATA_RETENTION_DAYS 0 has no entry. */
const retentionJobs = new WeakMap<FastifyInstance, DataRetentionJob>();

/** The data retention job of an app from buildApp, or null when DATA_RETENTION_DAYS is 0. */
export function getDataRetentionJob(app: FastifyInstance): DataRetentionJob | null {
  return retentionJobs.get(app) ?? null;
}

export interface BuildAppOptions {
  readonly config?: Partial<ServerConfig>;
  readonly databasePath?: string;
  /** The optional local audio record of a call. Default: CALL_RECORD and CALL_RECORD_DIR. */
  readonly callRecord?: CallRecordAppOptions;
  readonly voiceMode?: SessionMode;
  readonly agentOptions?: AgentHandlerOptions;
  readonly logger?: FastifyServerOptions["logger"];
  /** Tracks the open /ws/voice sockets for the shutdown drain. main.ts passes its own. */
  readonly drainer?: ConnectionDrainer;
  /** Abuse limits. Each given field replaces the value that loadAbuseConfig() reads from process.env. */
  readonly abuse?: Partial<AbuseConfig>;
  /** Time source: now() for the rate limit, wallNow() for the daily limit. Default: new SystemClock(). */
  readonly clock?: Pick<Clock, "now" | "wallNow">;
  /** Call summary. Each given field replaces the value that loadSummaryConfig() reads from process.env. */
  readonly summary?: Partial<SummaryConfig>;
  /** Replaces the adapter of createSummaryLlmAdapter. The app uses it only when the summary is on. */
  readonly summaryLlm?: LlmAdapter;
  /** Folder of the built web client. null: no static file. Not given: loadWebClientDir(). */
  readonly webClientDir?: string | null;
  /**
   * The signed session token. When the option gives the field secret, it replaces
   * SESSION_TOKEN_SECRET (null = the token is off). A string goes through parseSessionTokenSecret.
   */
  readonly sessionToken?: Partial<SessionTokenConfig>;
  /**
   * The scheduler of the data retention job (DATA_RETENTION_DAYS). Default: a new
   * NodeTimerScheduler, whose timers are unref'd, so they do not keep the process alive.
   */
  readonly retentionScheduler?: Pick<TimerScheduler, "schedule">;
  /** The file functions of the data retention sweep. Default: node:fs. Tests can replace them. */
  readonly retentionFs?: RetentionFs;
  /**
   * A test price table for GET /sessions/:id/cost. When given, buildApp reads no
   * price table file and ignores priceTablePath.
   */
  readonly priceTable?: PriceTable;
  /** The price table file. buildApp reads it one time at the start. Default: DEFAULT_PRICE_TABLE_PATH. */
  readonly priceTablePath?: string;
}

type LoggerOption = Exclude<FastifyServerOptions["logger"], undefined>;

/**
 * The `req` serializer of Fastify, with the value of each query parameter `token`
 * replaced in `url`. The other fields are the same as the default serializer of Fastify.
 * A field with no value is not in the object: the JSON log line also omits it.
 */
function serializeRequestForLog(req: FastifyRequest): {
  method: string;
  url: string;
  version?: string;
  host: string;
  remoteAddress: string;
  remotePort?: number;
} {
  const version = req.headers["accept-version"];
  const remotePort = req.socket ? req.socket.remotePort : undefined;
  return {
    method: req.method,
    url: redactTokenInUrl(req.url),
    // Node joins repeated headers of this kind into one string.
    ...(typeof version === "string" ? { version } : {}),
    host: req.host,
    remoteAddress: req.ip,
    ...(remotePort !== undefined ? { remotePort } : {}),
  };
}

/** The `path` serializer: @fastify/websocket logs the raw upgrade URL with the key `path`. */
function serializePathForLog(value: unknown): unknown {
  return typeof value === "string" ? redactTokenInUrl(value) : value;
}

/** The log controller of Fastify, with the URL of the line "Route <METHOD>:<url> not found" redacted. */
class RedactingLogController extends LogController {
  override routeNotFound(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    const { url, method } = request.raw;
    request.log.info(`Route ${method}:${redactTokenInUrl(url ?? "")} not found`);
  }
}

/**
 * Adds the token redaction to a logger value of Fastify. false stays false (no logger).
 * true and an object get the `req` and `path` serializers. The redaction is always on.
 */
function withLogRedaction(logger: LoggerOption): LoggerOption {
  if (logger === false) return false;
  const base = logger === true ? {} : logger;
  return {
    ...base,
    serializers: {
      ...base.serializers,
      req: serializeRequestForLog,
      path: serializePathForLog,
    },
  };
}

/** Sends a refusal of the abuse guard: the fixed status and the body { error, message }. */
function sendRefusal(
  reply: FastifyReply,
  refusal: AbuseRefusal,
  retryAfterSeconds?: number,
): FastifyReply {
  reply.code(refusal.status);
  if (retryAfterSeconds !== undefined) {
    reply.header("retry-after", String(retryAfterSeconds));
  }
  return reply.send(refusalBody(refusal));
}

/**
 * Constructs a configured Fastify server with health, session, and WS voice endpoints.
 */
export async function buildApp(
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  // Read the abuse config first: a wrong value stops the start before a database handle is open.
  const abuseConfig: AbuseConfig = {
    ...loadAbuseConfig(),
    ...options.abuse,
  };
  const summaryConfig: SummaryConfig = {
    ...loadSummaryConfig(),
    ...options.summary,
  };
  const clock = options.clock ?? new SystemClock();
  // Read the token secret before the database opens: a secret that is too short stops the start.
  const tokenSecret: string | null =
    options.sessionToken !== undefined && "secret" in options.sessionToken
      ? typeof options.sessionToken.secret === "string"
        ? parseSessionTokenSecret(options.sessionToken.secret)
        : null
      : loadSessionTokenConfig().secret;
  const rateLimiter =
    abuseConfig.rateLimitPerMinute === null
      ? null
      : new RateLimiter({
          rule: {
            limit: abuseConfig.rateLimitPerMinute,
            windowMs: RATE_LIMIT_WINDOW_MS,
          },
        });
  const baseConfig = loadConfig();
  const config: ServerConfig = {
    ...baseConfig,
    ...options.config,
  };
  // The option config can replace a life: examine the pair again before the database opens.
  assertSessionDataTtl(config.sessionConnectTtlMs, config.sessionDataTtlMs);
  // The option config can replace DATA_RETENTION_DAYS: examine it before the database opens.
  assertDataRetentionDays(config.dataRetentionDays);
  /**
   * The token check of the /ws/voice upgrade at the wall time of the clock. Token off:
   * always true. Token on: true only for a string token that checkSessionToken accepts.
   * The life is SESSION_CONNECT_TTL_MS.
   */
  const isConnectTokenValid = (sessionId: string, token: unknown): boolean => {
    if (tokenSecret === null) return true;
    if (typeof token !== "string") return false;
    return checkSessionToken({
      secret: tokenSecret,
      sessionId,
      token,
      nowMs: clock.wallNow(),
    }).ok;
  };
  /**
   * The token check of the 6 routes that return call data, at the wall time of the clock.
   * Token off: always true. Token on: true only for a string token that
   * checkSessionDataToken accepts. The life is SESSION_DATA_TTL_MS from the computed start time.
   */
  const isDataTokenValid = (sessionId: string, token: unknown): boolean => {
    if (tokenSecret === null) return true;
    if (typeof token !== "string") return false;
    return checkSessionDataToken({
      secret: tokenSecret,
      sessionId,
      token,
      nowMs: clock.wallNow(),
      connectTtlMs: config.sessionConnectTtlMs,
      dataTtlMs: config.sessionDataTtlMs,
    }).ok;
  };
  const callRecord: CallRecordAppOptions = options.callRecord ?? loadCallRecordConfig();
  const databasePath =
    options.databasePath ??
    (process.env.DATABASE_PATH !== undefined &&
    process.env.DATABASE_PATH.trim() !== ""
      ? loadDatabasePath()
      : process.env.VITEST
        ? ":memory:"
        : loadDatabasePath());
  // Read the folder of the web client before the database opens: a wrong folder stops the start.
  const webClientDir =
    options.webClientDir !== undefined ? options.webClientDir : loadWebClientDir();
  const webClientFiles =
    webClientDir === null ? null : indexWebClientDir(webClientDir);
  const dbHandle: DatabaseHandle = openDatabase(databasePath);
  const turnRepository = new TurnRepository(dbHandle.db);
  const dailyCalls = new DailyCallRepository(dbHandle.db);
  const callSummaries = new CallSummaryRepository(dbHandle.db);

  const defaultVoiceMode = options.voiceMode ?? loadVoiceMode();
  const sessions = new SessionStore(config.sessionConnectTtlMs);
  const drainer =
    options.drainer ??
    new ConnectionDrainer({
      scheduler: new NodeTimerScheduler(),
      clock: new SystemClock(),
    });

  // The URL in a log line never shows the value of a query parameter token.
  const app = Fastify({
    logger: withLogRedaction(
      options.logger === undefined
        ? {
            level: config.logLevel,
          }
        : options.logger,
    ),
    logController: new RedactingLogController(),
  });

  if (tokenSecret !== null) {
    // The line gives the 2 lives of the token only. It never has the secret.
    app.log.info(
      { ttl_ms: config.sessionConnectTtlMs, data_ttl_ms: config.sessionDataTtlMs },
      "session_token_on",
    );
  }

  // Read the price table one time. A file that cannot load does not stop the start:
  // the function logs one error line, and GET /sessions/:id/cost gives 503.
  const priceTable: PriceTable | null =
    options.priceTable ??
    loadPriceTableForApp(options.priceTablePath ?? DEFAULT_PRICE_TABLE_PATH, app.log);

  let summarizer: CallSummarizer | null = null;
  if (summaryConfig.enabled) {
    // The summarizer has its own scheduler: runtime.close() cancels each timer of a session.
    const scheduler = new NodeTimerScheduler();
    let llm: LlmAdapter;
    try {
      llm =
        options.summaryLlm ??
        createSummaryLlmAdapter({
          model: summaryConfig.model,
          provider: summaryConfig.provider,
          scheduler,
          promptVersion: SUMMARY_PROMPT_VERSION,
          logger: app.log,
        });
    } catch (err) {
      dbHandle.close();
      throw err;
    }
    summarizer = new CallSummarizer({
      llm,
      sessions: turnRepository,
      summaries: callSummaries,
      scheduler,
      clock,
      timeoutMs: summaryConfig.timeoutMs,
      log: app.log,
    });
    summarizers.set(app, summarizer);
    app.log.info(
      {
        model: summaryConfig.model,
        provider: summaryConfig.provider,
        prompt_version: SUMMARY_PROMPT_VERSION,
        timeout_ms: summaryConfig.timeoutMs,
      },
      "call_summary_on",
    );
  }
  const agentOnCallEnded = options.agentOptions?.onCallEnded;
  const onCallEnded = (info: { readonly sessionId: string }): void => {
    try {
      agentOnCallEnded?.(info);
    } finally {
      summarizer?.schedule(info.sessionId);
    }
  };

  const preparedAgent = options.agentOptions?.createAdapters
    ? null
    : prepareAgentAdapters({
        ...(options.agentOptions?.env !== undefined
          ? { env: options.agentOptions.env }
          : {}),
        ...(options.agentOptions?.sessionConfig !== undefined
          ? { baseConfig: options.agentOptions.sessionConfig }
          : {}),
        logger: app.log,
      });

  if (preparedAgent !== null) {
    // Load the models of a call now. Then the first call does not wait for the
    // load before session_ready. A failed load stops the start of the server.
    const loadStartedAt = performance.now();
    const models = await preparedAgent.preloadModels();
    if (models.length > 0) {
      app.log.info(
        { models, load_ms: Math.round(performance.now() - loadStartedAt) },
        "models_preloaded",
      );
    }
  }

  const resolvedAgentOptions: AgentHandlerOptions = preparedAgent
    ? {
        ...options.agentOptions,
        turnRepository: options.agentOptions?.turnRepository ?? turnRepository,
        adapterSelection: preparedAgent.selection,
        ttsVoice: preparedAgent.ttsVoice,
        sessionConfig: preparedAgent.sessionConfig,
        createAdapters: preparedAgent.createAdapters,
        onCallEnded,
      }
    : {
        ...options.agentOptions,
        turnRepository: options.agentOptions?.turnRepository ?? turnRepository,
        onCallEnded,
      };

  // The optional local audio record of agent-mode calls. Off: no registry, no recorder,
  // no folder and no file.
  const callRecordRegistry = callRecord.enabled
    ? new CallRecordRegistry({
        dir: callRecord.dir,
        log: app.log,
        ...(callRecord.createWriter !== undefined
          ? { createWriter: callRecord.createWriter }
          : {}),
        ...(callRecord.maxQueueBytes !== undefined
          ? { maxQueueBytes: callRecord.maxQueueBytes }
          : {}),
      })
    : null;
  const agentHandlerOptions: AgentHandlerOptions =
    callRecordRegistry !== null && resolvedAgentOptions.createCallRecorder === undefined
      ? {
          ...resolvedAgentOptions,
          createCallRecorder: (ctx) => callRecordRegistry.create(ctx.sessionId),
        }
      : resolvedAgentOptions;
  if (callRecordRegistry !== null) {
    app.log.info({ dir: callRecord.dir }, "call_record_on");
  }

  // The data retention rule (DATA_RETENTION_DAYS). 0: no job, no timer and no log line.
  // The sweep runs on its own timer after the app is ready. It runs on the main thread in short
  // delete batches, with one event loop turn before each batch (see RETENTION_DELETE_BATCH_SIZE).
  let retentionJob: DataRetentionJob | null = null;
  if (config.dataRetentionDays > 0) {
    const days = config.dataRetentionDays;
    const retentionRepo = new SessionRetentionRepository(dbHandle.db);
    const job = new DataRetentionJob({
      scheduler: options.retentionScheduler ?? new NodeTimerScheduler(),
      sweep: (signal) =>
        runRetentionSweep({
          days,
          nowMs: clock.wallNow(),
          repo: retentionRepo,
          recordDir: callRecord.enabled ? callRecord.dir : null,
          // The live sessions of the app and the open call records keep their data.
          openSessionIds: new Set([
            ...sessions.sessionIds(),
            ...(callRecordRegistry?.openSessionIds() ?? []),
          ]),
          log: app.log,
          signal,
          ...(options.retentionFs !== undefined ? { fs: options.retentionFs } : {}),
          // A delete batch stops the event loop, so the sweep deletes no rows while a call is open.
          callOpen: () => drainer.openCount > 0,
        }),
    });
    retentionJob = job;
    retentionJobs.set(app, job);
    app.log.info({ days }, "data_retention_on");
    app.addHook("onReady", async () => {
      job.start();
    });
  }

  await app.register(websocket, {
    options: {
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    },
    errorHandler(error, socket, request) {
      const code =
        "code" in error && typeof error.code === "string"
          ? error.code
          : undefined;
      request.log.warn({ err: error, code }, "WebSocket error");
      // When ws Receiver rejects a frame (e.g., maxPayload -> 1009), it queues
      // socket.close(code) before emitting 'error'. Only terminate if still OPEN
      // so the close frame can flush to the client instead of surfacing as 1006.
      if (socket.readyState === socket.OPEN) {
        socket.terminate();
      }
    },
  });

  app.addHook("onClose", async () => {
    try {
      // Abort a running retention sweep and wait for it for a maximum of 2000 ms. After an abort,
      // the sweep makes no database call, so the close can continue when the limit comes first.
      if (retentionJob !== null && !(await retentionJob.stopWithin(RETENTION_STOP_TIMEOUT_MS))) {
        app.log.warn({ timeout_ms: RETENTION_STOP_TIMEOUT_MS }, "data_retention_stop_timeout");
      }
      sessions.clear();
      // Complete the files of each open call record before the server stops.
      await callRecordRegistry?.closeAll();
      summarizer?.stop();
      dbHandle.close();
    } finally {
      // Stop the workers of the Silero pool (VAD_WORKERS), so that the process can exit.
      await preparedAgent?.close();
    }
  });

  /**
   * Abuse guard of POST /sessions and of the /ws/voice upgrade. It runs before the
   * body parser and before the route handler. A refused request does not count for
   * the rate limit. It logs no client address.
   */
  const abuseGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> => {
    if (!isOriginAllowed(request.headers.origin, abuseConfig.allowedOrigins)) {
      return sendRefusal(reply, REFUSALS.origin_not_allowed);
    }
    if (rateLimiter !== null) {
      const key = resolveClientAddress({
        remoteAddress: request.raw.socket.remoteAddress,
        forwardedFor: request.headers["x-forwarded-for"],
        trustedProxyHops: abuseConfig.trustedProxyHops,
      });
      const decision = rateLimiter.check(key, clock.now());
      if (!decision.allowed) {
        return sendRefusal(
          reply,
          REFUSALS.rate_limited,
          Math.max(1, Math.ceil(decision.retryAfterMs / 1000)),
        );
      }
    }
    return undefined;
  };

  /**
   * Token guard of the /ws/voice upgrade. It runs after the abuse guard, so a 401 counts
   * for the rate limit. Token off: it does nothing. Token on: the query must have one
   * session_id and one token that is valid for that session at the wall time of the clock.
   */
  const tokenGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> => {
    if (tokenSecret === null) return undefined;
    const query = VoiceWsQuerySchema.safeParse(request.query);
    if (!query.success || !isConnectTokenValid(query.data.session_id, query.data.token)) {
      return sendRefusal(reply, REFUSALS.invalid_session_token);
    }
    return undefined;
  };

  app.get("/healthz", async () => {
    return { ok: true };
  });

  app.get("/readyz", async (_request, reply) => {
    const draining = drainer.isDraining;
    return reply.code(draining ? 503 : 200).send({
      ready: !draining,
      draining,
      open_calls: drainer.openCount,
    });
  });

  app.post("/sessions", { onRequest: abuseGuard }, async (request, reply) => {
    if (drainer.isDraining) {
      return reply.code(503).header("retry-after", "5").send({
        error: "server_draining",
        message: "The server is restarting. Try again.",
      });
    }
    const parsed = CreateSessionBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "bad_request",
        message: "Invalid session creation body",
      });
    }
    // The concurrent check comes before the daily step, so a full store adds nothing to the count.
    if (
      abuseConfig.maxConcurrentSessions !== null &&
      sessions.size >= abuseConfig.maxConcurrentSessions
    ) {
      return sendRefusal(reply, REFUSALS.too_many_sessions);
    }
    if (abuseConfig.dailyCallLimit !== null) {
      // Synchronous SQLite read and write: atomic in one process, and not on the audio path of a call.
      const wallNow = clock.wallNow();
      const day = utcDayKey(wallNow);
      if (dailyCalls.getCount(day) >= abuseConfig.dailyCallLimit) {
        return sendRefusal(
          reply,
          REFUSALS.daily_limit_reached,
          Math.max(1, Math.ceil(msUntilNextUtcDay(wallNow) / 1000)),
        );
      }
      dailyCalls.increment(day);
    }
    const mode = parsed.data.mode ?? defaultVoiceMode;
    const session = sessions.create(mode);
    if (tokenSecret === null) {
      return reply.code(201).send({ session_id: session.id });
    }
    // The token life uses the wall time of the clock. The session store keeps its own connect timer.
    const tokenExpiresAt = Math.floor(clock.wallNow()) + config.sessionConnectTtlMs;
    const body: CreateSessionResponse = {
      session_id: session.id,
      token: createSessionToken({
        secret: tokenSecret,
        sessionId: session.id,
        expiresAtMs: tokenExpiresAt,
      }),
      token_expires_at: tokenExpiresAt,
    };
    return reply.code(201).send(body);
  });

  app.get<{ Params: { id: string }; Querystring: { token?: unknown } }>(
    "/sessions/:id",
    async (request, reply) => {
      const parsed = SessionIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "bad_request",
          message: "Malformed session id",
        });
      }
      // The token check comes before the database read, so a 401 does not show if the session exists.
      if (!isDataTokenValid(parsed.data.id, request.query.token)) {
        return sendRefusal(reply, REFUSALS.invalid_session_token);
      }
      const record = turnRepository.getSession(parsed.data.id);
      if (!record) {
        return reply.code(404).send({
          error: "not_found",
          message: "Session not found",
        });
      }
      // The body always has the key summary: the stored summary of the session, or null.
      const body: GetSessionResponse = {
        ...record,
        summary: toSessionSummaryField(callSummaries.get(parsed.data.id)),
      };
      return reply.code(200).send(body);
    },
  );

  if (callRecord.enabled) {
    registerCallRecordRoutes(app, {
      dir: callRecord.dir,
      isTokenValid: isDataTokenValid,
    });
  }
  app.get<{ Params: { id: string }; Querystring: { token?: unknown } }>(
    "/sessions/:id/summary",
    async (request, reply) => {
      const parsed = SessionIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "bad_request",
          message: "Malformed session id",
        });
      }
      // The token check comes before each read of turnRepository and callSummaries.
      if (!isDataTokenValid(parsed.data.id, request.query.token)) {
        return sendRefusal(reply, REFUSALS.invalid_session_token);
      }
      if (!turnRepository.getSession(parsed.data.id)) {
        return reply.code(404).send({
          error: "not_found",
          message: "Session not found",
        });
      }
      const summary = callSummaries.get(parsed.data.id);
      if (summary === null) {
        return reply.code(404).send({
          error: "summary_not_found",
          message: "No summary is stored for this session",
        });
      }
      return reply.code(200).send({
        session_id: summary.sessionId,
        status: summary.status,
        intent: summary.fields?.intent ?? null,
        orders: summary.fields?.orders ?? null,
        result: summary.fields?.result ?? null,
        follow_up: summary.fields?.follow_up ?? null,
        model: summary.model,
        prompt_version: summary.promptVersion,
        reason: summary.reason,
        created_at: summary.createdAt,
      });
    },
  );

  registerCallCostRoute(app, {
    repo: turnRepository,
    priceTable,
    isTokenValid: isDataTokenValid,
  });

  app.get<{ Querystring: { session_id?: string } }>(
    "/ws/voice",
    { websocket: true, onRequest: [abuseGuard, tokenGuard] },
    (socket, request) => {
      drainer.track(socket);
      const rawSessionId = request.query?.session_id;
      const sessionId =
        typeof rawSessionId === "string" && rawSessionId.length > 0
          ? rawSessionId
          : undefined;
      const mode = sessionId
        ? (sessions.getMode(sessionId) ?? defaultVoiceMode)
        : defaultVoiceMode;

      if (mode === "agent") {
        handleAgentVoiceConnection(
          socket,
          sessionId,
          sessions,
          app.log,
          agentHandlerOptions,
        );
        return;
      }

      handleEchoVoiceConnection(socket, sessionId, sessions, app.log);
    },
  );

  // The built web client, on the same origin as the API. The routes above win over "/*".
  if (webClientFiles !== null) {
    registerWebClient(app, webClientFiles);
  }

  return app;
}
