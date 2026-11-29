import { SessionModeSchema, type SessionMode } from "@amadeus/protocol";
import { z } from "zod";

export const LogLevelSchema = z.enum([
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
]);

const ServerEnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  LOG_LEVEL: LogLevelSchema.default("info"),
  SESSION_CONNECT_TTL_MS: z.coerce.number().int().positive().default(60_000),
});

export interface ServerConfig {
  readonly port: number;
  readonly host: string;
  readonly logLevel: z.infer<typeof LogLevelSchema>;
  readonly sessionConnectTtlMs: number;
}

/**
 * Parses and validates server runtime configuration from environment variables.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const parsed = ServerEnvSchema.parse({
    PORT: env.PORT === "" ? undefined : env.PORT,
    HOST: env.HOST === "" ? undefined : env.HOST,
    LOG_LEVEL: env.LOG_LEVEL === "" ? undefined : env.LOG_LEVEL,
    SESSION_CONNECT_TTL_MS:
      env.SESSION_CONNECT_TTL_MS === ""
        ? undefined
        : env.SESSION_CONNECT_TTL_MS,
  });

  return {
    port: parsed.PORT,
    host: parsed.HOST,
    logLevel: parsed.LOG_LEVEL,
    sessionConnectTtlMs: parsed.SESSION_CONNECT_TTL_MS,
  };
}

const VoiceModeEnvSchema = z.object({
  VOICE_MODE: SessionModeSchema.default("echo"),
});

/**
 * Parses VOICE_MODE from environment variables, defaulting to "echo".
 */
export function loadVoiceMode(
  env: Record<string, string | undefined> = process.env,
): SessionMode {
  return VoiceModeEnvSchema.parse({
    VOICE_MODE: env.VOICE_MODE === "" ? undefined : env.VOICE_MODE,
  }).VOICE_MODE;
}
