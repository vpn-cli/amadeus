/**
 * Redaction of the session token in a URL before the URL goes into a log line.
 * Pure function: no I/O and no config reads.
 */

/** The text that replaces the value of each query parameter `token`. */
export const REDACTED_VALUE = "[redacted]";

const TOKEN_PARAMETER = "token";

/** Returns the decoded name of a query pair, or the name as written when it cannot be decoded. */
function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Replaces the value of each query parameter `token` with `[redacted]`.
 *
 * The query starts after the first `?`. The function divides the query at each `&`.
 * For each pair that has `=` and whose name is `token` after decodeURIComponent,
 * the text after the first `=` of the pair becomes `[redacted]`. The name stays as
 * written. A name that decodeURIComponent cannot read stays as it is. All other text
 * stays. The function does not throw.
 */
export function redactTokenInUrl(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return url;
  const pairs = url
    .slice(queryStart + 1)
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      if (equals === -1) return pair;
      const name = pair.slice(0, equals);
      return decodeName(name) === TOKEN_PARAMETER ? `${name}=${REDACTED_VALUE}` : pair;
    });
  return `${url.slice(0, queryStart + 1)}${pairs.join("&")}`;
}
