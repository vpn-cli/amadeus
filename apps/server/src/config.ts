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

/** The default of DATA_RETENTION_DAYS: 0, the server deletes nothing. */
export const DEFAULT_DATA_RETENTION_DAYS = 0;

export const DATA_RETENTION_DAYS_MESSAGE =
  "DATA_RETENTION_DAYS must be an integer of 0 or more, written with digits only, or no value.";

const ServerEnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  LOG_LEVEL: LogLevelSchema.default("info"),
  SESSION_CONNECT_TTL_MS: z.coerce.number().int().positive().default(60_000),
  DATA_RETENTION_DAYS: z
    .string()
    .trim()
    .regex(/^\d+$/, DATA_RETENTION_DAYS_MESSAGE)
    .transform(Number)
    .refine(Number.isSafeInteger, DATA_RETENTION_DAYS_MESSAGE)
    .optional(),
});

export interface ServerConfig {
  readonly port: number;
  readonly host: string;
  readonly logLevel: z.infer<typeof LogLevelSchema>;
  /** SESSION_CONNECT_TTL_MS: the life of an unconnected session and of the token at the /ws/voice upgrade. */
  readonly sessionConnectTtlMs: number;
  /** SESSION_DATA_TTL_MS: the life of the token at the routes that return call data. */
  readonly sessionDataTtlMs: number;
  /** DATA_RETENTION_DAYS: the days that the server keeps the data of a call. 0 = off. */
  readonly dataRetentionDays: number;
}

/** The default of SESSION_DATA_TTL_MS: 24 h. */
export const DEFAULT_SESSION_DATA_TTL_MS = 86_400_000;

const NOT_AN_INTEGER_MESSAGE =
  "SESSION_DATA_TTL_MS must be an integer in ms, written with digits only, or no value.";

/**
 * Reads SESSION_DATA_TTL_MS. No value, an empty value and spaces only give the default.
 * A value that is not written with digits only, or that is not a safe integer, throws.
 */
function parseSessionDataTtlMs(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") {
    return DEFAULT_SESSION_DATA_TTL_MS;
  }
  const ms = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(ms)) {
    throw new Error(NOT_AN_INTEGER_MESSAGE);
  }
  return ms;
}

/**
 * Throws when the data life is not a safe integer, or is smaller than the connect life.
 * loadConfig and buildApp use it, so a wrong value stops the server start.
 */
export function assertSessionDataTtl(sessionConnectTtlMs: number, sessionDataTtlMs: number): void {
  if (!Number.isSafeInteger(sessionDataTtlMs)) {
    throw new Error(NOT_AN_INTEGER_MESSAGE);
  }
  if (sessionDataTtlMs < sessionConnectTtlMs) {
    throw new Error(
      `SESSION_DATA_TTL_MS (${sessionDataTtlMs}) must be equal to or larger than SESSION_CONNECT_TTL_MS (${sessionConnectTtlMs}).`,
    );
  }
}

/**
 * Throws when the retention days are not a safe integer of 0 or more.
 * loadConfig uses it, so a wrong value stops the server start.
 */
export function assertDataRetentionDays(days: number): void {
  if (!Number.isSafeInteger(days) || days < 0) {
    throw new Error(DATA_RETENTION_DAYS_MESSAGE);
  }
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
    // No value, an empty value and spaces only give the default.
    DATA_RETENTION_DAYS:
      env.DATA_RETENTION_DAYS === undefined || env.DATA_RETENTION_DAYS.trim() === ""
        ? undefined
        : env.DATA_RETENTION_DAYS,
  });

  const sessionDataTtlMs = parseSessionDataTtlMs(env.SESSION_DATA_TTL_MS);
  assertSessionDataTtl(parsed.SESSION_CONNECT_TTL_MS, sessionDataTtlMs);
  const dataRetentionDays = parsed.DATA_RETENTION_DAYS ?? DEFAULT_DATA_RETENTION_DAYS;
  assertDataRetentionDays(dataRetentionDays);

  return {
    port: parsed.PORT,
    host: parsed.HOST,
    logLevel: parsed.LOG_LEVEL,
    sessionConnectTtlMs: parsed.SESSION_CONNECT_TTL_MS,
    sessionDataTtlMs,
    dataRetentionDays,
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
