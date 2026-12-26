/**
 * The config of the signed session token. The variable is SESSION_TOKEN_SECRET.
 * With no value, the token is off. A value that is too short stops the server
 * start, so that a typing error does not give a weak secret.
 */

export const SESSION_TOKEN_SECRET_MIN_LENGTH = 32;

export interface SessionTokenConfig {
  /** The secret of the token signature. null = the token is off. */
  readonly secret: string | null;
}

/**
 * Removes the spaces at the start and at the end. No value, an empty value and a
 * value of spaces only give null. A value shorter than 32 characters throws. The
 * error message does not contain the value.
 */
export function parseSessionTokenSecret(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const value = raw.trim();
  if (value.length === 0) {
    return null;
  }
  if (value.length < SESSION_TOKEN_SECRET_MIN_LENGTH) {
    throw new Error(
      `SESSION_TOKEN_SECRET must have ${SESSION_TOKEN_SECRET_MIN_LENGTH} characters or more, or no value.`,
    );
  }
  return value;
}

export function loadSessionTokenConfig(
  env: Record<string, string | undefined> = process.env,
): SessionTokenConfig {
  return { secret: parseSessionTokenSecret(env.SESSION_TOKEN_SECRET) };
}
