import { CreateSessionBodySchema, type SessionMode } from "@amadeus/protocol";
import websocket from "@fastify/websocket";
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from "fastify";
import { z } from "zod";
import { prepareAgentAdapters } from "./adapters/factory.js";
import {
  handleAgentVoiceConnection,
  type AgentHandlerOptions,
} from "./agent/handler.js";
import { loadConfig, loadDatabasePath, loadVoiceMode, type ServerConfig } from "./config.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { TurnRepository } from "./db/repo.js";
import { handleEchoVoiceConnection } from "./echo/handler.js";
import { ConnectionDrainer } from "./lifecycle/drain.js";
import { SystemClock } from "./runtime/clock.js";
import { NodeTimerScheduler } from "./runtime/timers.js";
import { SessionStore } from "./session-store.js";
import { loadCallRecordConfig } from "./record/config.js";
import { registerCallRecordRoutes } from "./record/routes.js";
import { CallRecordRegistry, type CallRecordAppOptions } from "./record/registry.js";

const MAX_WS_PAYLOAD_BYTES = 64 * 1024; // 64 KiB
const SessionIdParamsSchema = z.object({
  id: z.string().uuid(),
});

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
}

/**
 * Constructs a configured Fastify server with health, session, and WS voice endpoints.
 */
export async function buildApp(
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const baseConfig = loadConfig();
  const config: ServerConfig = {
    ...baseConfig,
    ...options.config,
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
  const dbHandle: DatabaseHandle = openDatabase(databasePath);
  const turnRepository = new TurnRepository(dbHandle.db);

  const defaultVoiceMode = options.voiceMode ?? loadVoiceMode();
  const sessions = new SessionStore(config.sessionConnectTtlMs);
  const drainer =
    options.drainer ??
    new ConnectionDrainer({
      scheduler: new NodeTimerScheduler(),
      clock: new SystemClock(),
    });

  const app = Fastify({
    logger:
      options.logger === undefined
        ? {
            level: config.logLevel,
          }
        : options.logger,
  });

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
      }
    : {
        ...options.agentOptions,
        turnRepository: options.agentOptions?.turnRepository ?? turnRepository,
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
    sessions.clear();
    // Complete the files of each open call record before the server stops.
    await callRecordRegistry?.closeAll();
    dbHandle.close();
  });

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

  app.post("/sessions", async (request, reply) => {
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
    const mode = parsed.data.mode ?? defaultVoiceMode;
    const session = sessions.create(mode);
    return reply.code(201).send({ session_id: session.id });
  });

  app.get<{ Params: { id: string } }>(
    "/sessions/:id",
    async (request, reply) => {
      const parsed = SessionIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "bad_request",
          message: "Malformed session id",
        });
      }
      const record = turnRepository.getSession(parsed.data.id);
      if (!record) {
        return reply.code(404).send({
          error: "not_found",
          message: "Session not found",
        });
      }
      return reply.code(200).send(record);
    },
  );

  if (callRecord.enabled) {
    registerCallRecordRoutes(app, { dir: callRecord.dir });
  }

  app.get<{ Querystring: { session_id?: string } }>(
    "/ws/voice",
    { websocket: true },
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

  return app;
}
