import { z } from "zod";
import { normalizeOrigin } from "./origin.js";

/**
 * Abuse guard config from the environment. Each limit is off when its variable has
 * no value. A wrong value throws, so that a typing error does not turn a limit off.
 */
export interface AbuseConfig {
  /** Allowed origins, each a value from normalizeOrigin. null = the origin check is off. */
  readonly allowedOrigins: readonly string[] | null;
  /** Maximum number of requests from one client address in 60 s. null = off. */
  readonly rateLimitPerMinute: number | null;
  /** Maximum number of sessions in the session store. null = off. */
  readonly maxConcurrentSessions: number | null;
  /** Maximum number of sessions that POST /sessions makes in one UTC day. null = off. */
  readonly dailyCallLimit: number | null;
  /** Number of trusted proxies in front of the server. 0 = off: use the socket address. */
  readonly trustedProxyHops: number;
}

export const ABUSE_CONFIG_OFF: AbuseConfig = Object.freeze({
  allowedOrigins: null,
  rateLimitPerMinute: null,
  maxConcurrentSessions: null,
  dailyCallLimit: null,
  trustedProxyHops: 0,
});

/** A whole number written only with digits. "1.5", "-1", "1e2" and "abc" do not match. */
const DIGITS = /^\d+$/;

function integerAtLeast(min: number) {
  return z
    .string()
    .regex(DIGITS, "must be a whole number")
    .transform((value) => Number(value))
    .pipe(z.number().int().min(min).max(Number.MAX_SAFE_INTEGER));
}

const AllowedOriginsSchema = z.string().transform((value, ctx) => {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) {
    ctx.addIssue({ code: "custom", message: "must hold at least one origin" });
    return z.NEVER;
  }
  const origins: string[] = [];
  for (const entry of entries) {
    const origin = normalizeOrigin(entry);
    if (origin === null) {
      ctx.addIssue({
        code: "custom",
        message: `"${entry}" is not an http or https origin`,
      });
      return z.NEVER;
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
});

const AbuseEnvSchema = z.object({
  ALLOWED_ORIGINS: AllowedOriginsSchema.optional(),
  RATE_LIMIT_PER_MINUTE: integerAtLeast(1).optional(),
  MAX_CONCURRENT_SESSIONS: integerAtLeast(1).optional(),
  DAILY_CALL_LIMIT: integerAtLeast(1).optional(),
  TRUSTED_PROXY_HOPS: integerAtLeast(0).optional(),
});

/** Returns undefined for a variable that is not set, is "" or has only spaces. */
function valueOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Parses the abuse guard config from environment variables. Throws a ZodError for a
 * wrong value.
 */
export function loadAbuseConfig(
  env: Record<string, string | undefined> = process.env,
): AbuseConfig {
  const parsed = AbuseEnvSchema.parse({
    ALLOWED_ORIGINS: valueOf(env.ALLOWED_ORIGINS),
    RATE_LIMIT_PER_MINUTE: valueOf(env.RATE_LIMIT_PER_MINUTE),
    MAX_CONCURRENT_SESSIONS: valueOf(env.MAX_CONCURRENT_SESSIONS),
    DAILY_CALL_LIMIT: valueOf(env.DAILY_CALL_LIMIT),
    TRUSTED_PROXY_HOPS: valueOf(env.TRUSTED_PROXY_HOPS),
  });

  return {
    allowedOrigins: parsed.ALLOWED_ORIGINS ?? null,
    rateLimitPerMinute: parsed.RATE_LIMIT_PER_MINUTE ?? null,
    maxConcurrentSessions: parsed.MAX_CONCURRENT_SESSIONS ?? null,
    dailyCallLimit: parsed.DAILY_CALL_LIMIT ?? null,
    trustedProxyHops: parsed.TRUSTED_PROXY_HOPS ?? 0,
  };
}
