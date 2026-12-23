/**
 * Origin rules of the abuse guard. Pure functions: no I/O and no config reads.
 */

/**
 * Returns the canonical origin (scheme, host and port) of an http or https value,
 * or null when the value is not a plain origin. A value with a path other than "/",
 * a query or a fragment is not a plain origin.
 */
export function normalizeOrigin(value: string): string | null {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.pathname !== "/") return null;
  if (url.search !== "") return null;
  if (url.hash !== "") return null;
  return url.origin;
}

/**
 * Applies the origin check. A null list turns the check off. With a list, an absent
 * header or a header that is not a plain origin is refused. The list must hold values
 * that normalizeOrigin returned.
 */
export function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins: readonly string[] | null,
): boolean {
  if (allowedOrigins === null) return true;
  if (originHeader === undefined) return false;
  const normalized = normalizeOrigin(originHeader);
  if (normalized === null) return false;
  return allowedOrigins.includes(normalized);
}
