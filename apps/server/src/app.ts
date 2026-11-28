import Fastify, { type FastifyInstance } from "fastify";
import { loadConfig, type ServerConfig } from "./config.js";
import { SessionStore } from "./session-store.js";

export interface BuildAppOptions {
  readonly config?: Partial<ServerConfig>;
  readonly logger?: boolean;
}

export interface ServerAppContext {
  readonly app: FastifyInstance;
  readonly config: ServerConfig;
  readonly sessions: SessionStore;
}

/**
 * Constructs a configured Fastify server with health and session endpoints.
 */
export async function buildApp(
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const baseConfig = loadConfig();
  const config: ServerConfig = {
    ...baseConfig,
    ...options.config,
  };
  const sessions = new SessionStore(config.sessionConnectTtlMs);

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: config.logLevel,
          },
  });

  app.addHook("onClose", async () => {
    sessions.clear();
  });

  app.get("/healthz", async () => {
    return { ok: true };
  });

  app.post("/sessions", async (_request, reply) => {
    const session = sessions.create();
    return reply.code(201).send({ session_id: session.id });
  });

  return app;
}
