import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionModeSchema, type SessionMode } from "@amadeus/protocol";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
export const DEFAULT_DATABASE_PATH = "apps/server/data/amadeus.db";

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

const DatabasePathEnvSchema = z.object({
  DATABASE_PATH: z.string().trim().min(1).default(DEFAULT_DATABASE_PATH),
});

/**
 * Resolves DATABASE_PATH from environment variables relative to the repository root.
 */
export function loadDatabasePath(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = DatabasePathEnvSchema.parse({
    DATABASE_PATH:
      env.DATABASE_PATH === undefined || env.DATABASE_PATH.trim() === ""
        ? undefined
        : env.DATABASE_PATH,
  }).DATABASE_PATH;

  if (raw === ":memory:" || raw.startsWith("file::memory:")) {
    return raw;
  }
  return path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw);
}

/**
 * Resolves WEB_CLIENT_DIR, the folder of the built web client, relative to the repository root.
 * No value, an empty value or spaces only: null (the server gives no static file).
 * It does not read the disk.
 */
export function loadWebClientDir(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.WEB_CLIENT_DIR?.trim() ?? "";
  if (raw === "") {
    return null;
  }
  return path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw);
}
