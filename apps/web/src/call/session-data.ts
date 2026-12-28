/**
 * The one place that makes the URL of a data route of a saved session: GET /sessions/:id,
 * the 3 read-only record routes of docs/call-record.md and GET /sessions/:id/cost of
 * docs/call-cost.md. The session token is in the query string of each URL (see
 * docs/abuse-protection.md, section 'Web client').
 *
 * The fetcher holds the session ID and the token in a closure. Thus the token is in each
 * request, but it is not in a React prop, in the DOM or in the snapshot of the controller.
 */

/** The path of a data route after `/sessions/:id`. */
export type SessionDataPath = "" | "/record" | "/record/mic.wav" | "/record/agent.wav" | "/cost";

/**
 * The 5 data paths: the saved session, the JSON file of the record, the caller file, the agent file
 * and the cost of the call (GET /sessions/:id/cost).
 */
export const SESSION_DATA_PATHS: readonly SessionDataPath[] = Object.freeze([
  "",
  "/record",
  "/record/mic.wav",
  "/record/agent.wav",
  "/cost",
] as const);

/**
 * The delay of the one automatic second GET /sessions/:id after a load that gave
 * `summary: null`, in ms. The server can store the call summary after the first load.
 * The controller uses it after a manual load, and the call inspector uses it in each run.
 * This is a design value: no live summary request was measured.
 */
export const SUMMARY_REFETCH_DELAY_MS = 3000;

/** The part of a fetch Response that the load functions read. A test can give a plain object. */
export type SessionDataResponse = Pick<Response, "status" | "json" | "blob">;

/** Sends one GET request to a data route of one session. */
export type SessionDataFetcher = (path: SessionDataPath, signal: AbortSignal) => Promise<SessionDataResponse>;

/** Gives the URL of a data route. If the token is not null, the URL has the encoded token in its query. */
export function buildSessionDataUrl(sessionId: string, path: SessionDataPath, token: string | null): string {
  const base = `/sessions/${encodeURIComponent(sessionId)}${path}`;
  return token === null ? base : `${base}?token=${encodeURIComponent(token)}`;
}

/**
 * Gives a fetcher for the data routes of one session. The fetcher reads the global fetch at
 * the time of each call, and gives the promise of fetch as its result.
 */
export function createSessionDataFetcher(sessionId: string, token: string | null): SessionDataFetcher {
  return (path, signal) => fetch(buildSessionDataUrl(sessionId, path, token), { signal });
}
