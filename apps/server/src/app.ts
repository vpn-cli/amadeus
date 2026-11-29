import { CreateSessionBodySchema, type SessionMode } from "@amadeus/protocol";
import websocket from "@fastify/websocket";
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from "fastify";
import {
  handleAgentVoiceConnection,
  type AgentHandlerOptions,
} from "./agent/handler.js";
import { loadConfig, loadVoiceMode, type ServerConfig } from "./config.js";
import { handleEchoVoiceConnection } from "./echo/handler.js";
import { SessionStore } from "./session-store.js";

const MAX_WS_PAYLOAD_BYTES = 64 * 1024; // 64 KiB

export interface BuildAppOptions {
  readonly config?: Partial<ServerConfig>;
  readonly voiceMode?: SessionMode;
  readonly agentOptions?: AgentHandlerOptions;
  readonly logger?: FastifyServerOptions["logger"];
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
  const defaultVoiceMode = options.voiceMode ?? loadVoiceMode();
  const sessions = new SessionStore(config.sessionConnectTtlMs);

  const app = Fastify({
    logger:
      options.logger === undefined
        ? {
            level: config.logLevel,
          }
        : options.logger,
  });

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
  });

  app.get("/healthz", async () => {
    return { ok: true };
  });

  app.post("/sessions", async (request, reply) => {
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

  app.get<{ Querystring: { session_id?: string } }>(
    "/ws/voice",
    { websocket: true },
    (socket, request) => {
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
          options.agentOptions,
        );
        return;
      }

      handleEchoVoiceConnection(socket, sessionId, sessions, app.log);
    },
  );

  return app;
}
