/**
 * The plain words for a call that cannot start (docs/abuse-protection.md, section
 * "Fallback view of the web client"). This file is pure: no I/O, no timer and no clock.
 */

/** The codes of the server: apps/server/src/abuse/refusal.ts, and server_draining of POST /sessions. */
type ServerRefusalCode =
  | "origin_not_allowed"
  | "rate_limited"
  | "too_many_sessions"
  | "daily_limit_reached"
  | "invalid_session_token"
  | "server_draining";

export type RefusalKind =
  | ServerRefusalCode
  /** A status that is not ok, with no known code. */
  | "unknown"
  /** A 5xx with no known code. */
  | "server_error"
  /** fetch got no answer. */
  | "network_error"
  /** The WebSocket failed before session_ready, with no reason that the page knows. */
  | "connection_failed"
  /** The server refused the protocol version of the page, so only a reload helps. */
  | "page_outdated";

export interface RefusalView {
  readonly kind: RefusalKind;
  readonly title: string;
  readonly sentence: string;
  /** The first time (epoch ms, browser clock) at which a new try can succeed, or null if not known. */
  readonly retryAtMs: number | null;
}

export interface RefusalInput {
  /** The HTTP status, or null if fetch got no answer. */
  readonly status: number | null;
  /** The parsed JSON body, or null if there is no body or it is not JSON. */
  readonly body: unknown;
  /** The retry-after header, or null. */
  readonly retryAfter: string | null;
  readonly nowMs: number;
  /** The IANA time zone of the visitor. */
  readonly timeZone: string;
}

interface RefusalText {
  readonly title: string;
  readonly reason: string;
  /** What to do when the server gives no usable retry-after. */
  readonly advice: string;
  /** False: a wait does not repair this refusal, so retry-after has no effect. */
  readonly canWait: boolean;
}

const TRY_LATER = "Try again later.";

const SERVER_DRAINING: RefusalText = {
  title: "The demo is restarting",
  reason: "The server takes no new calls while it restarts.",
  advice: TRY_LATER,
  canWait: true,
};

const TEXTS: ReadonlyMap<string, RefusalText> = new Map<ServerRefusalCode, RefusalText>([
  [
    "origin_not_allowed",
    {
      title: "Calls can't start from this address",
      reason: "This page is not on the list of sites that can start a call.",
      advice: "Open the demo at its own address and try again there.",
      canWait: false,
    },
  ],
  [
    "rate_limited",
    {
      title: "Too many calls just now",
      reason: "The demo permits only a few calls each minute.",
      advice: TRY_LATER,
      canWait: true,
    },
  ],
  [
    "too_many_sessions",
    {
      title: "The demo is busy",
      reason: "Every call line is in use right now.",
      advice: "Try again in a few minutes.",
      canWait: true,
    },
  ],
  [
    "daily_limit_reached",
    {
      title: "No more calls today",
      reason: "The demo is at its daily call limit.",
      advice: TRY_LATER,
      canWait: true,
    },
  ],
  [
    "invalid_session_token",
    {
      title: "This call is no longer valid",
      reason: "The server did not accept the pass for this call.",
      advice: "Try again to start a new call.",
      canWait: false,
    },
  ],
  ["server_draining", SERVER_DRAINING],
]);

const UNKNOWN: RefusalText = {
  title: "The call can't start",
  reason: "The server did not accept the call.",
  advice: TRY_LATER,
  canWait: true,
};

const SERVER_ERROR: RefusalText = {
  title: "The call can't start",
  reason: "The server has a problem and can't start a call.",
  advice: TRY_LATER,
  canWait: true,
};

const NETWORK_ERROR: RefusalText = {
  title: "No connection to the server",
  reason: "The server did not answer.",
  advice: "Check your internet connection, then try again.",
  canWait: false,
};

const PAGE_OUTDATED: RefusalText = {
  title: "This page is out of date",
  reason: "The server has a different version of the demo.",
  advice: "Reload the page, then try again.",
  canWait: false,
};

const CONNECTION_FAILED: RefusalText = {
  title: "Couldn't connect",
  reason: "The call could not connect.",
  advice: "You can try again later.",
  canWait: false,
};

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** No limit of the server is longer than 1 day, so a larger value is not valid. */
const MAX_RETRY_AFTER_SECONDS = DAY_MS / 1000;
/** Up to this wait, the text counts seconds. A longer wait gives the time of day. */
const MAX_WAIT_IN_SECONDS_TEXT = 90;
/** The daily limit ends at 00:00 UTC. A browser clock can be wrong by some minutes. */
const MIDNIGHT_TOLERANCE_MS = 15 * MINUTE_MS;

/** Reads a retry-after header in whole seconds (1 to 86400). Gives null for each other value. */
export function parseRetryAfterSeconds(value: string | null): number | null {
  const text = value?.trim() ?? "";
  if (!/^\d+$/.test(text)) {
    return null;
  }
  const seconds = Number(text);
  return seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : null;
}

function clockText(atMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(atMs);
}

/** The time of day to show: 00:00 UTC for a daily limit that ends near it, else the next full minute. */
function shownTime(kind: RefusalKind, retryAtMs: number): number {
  const midnight = Math.round(retryAtMs / DAY_MS) * DAY_MS;
  return kind === "daily_limit_reached" && Math.abs(retryAtMs - midnight) <= MIDNIGHT_TOLERANCE_MS
    ? midnight
    : Math.ceil(retryAtMs / MINUTE_MS) * MINUTE_MS;
}

function retryText(kind: RefusalKind, seconds: number, input: RefusalInput): string {
  if (kind !== "daily_limit_reached" && seconds <= MAX_WAIT_IN_SECONDS_TEXT) {
    return `Wait ${seconds} ${seconds === 1 ? "second" : "seconds"}, then try again.`;
  }
  const at = shownTime(kind, input.nowMs + seconds * 1000);
  return `Try again after ${clockText(at, "UTC")} UTC (${clockText(at, input.timeZone)} your time).`;
}

function selectText(status: number | null, body: unknown): readonly [RefusalKind, RefusalText] {
  if (status === null) {
    return ["network_error", NETWORK_ERROR];
  }
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
    const known = TEXTS.get(body.error);
    if (known !== undefined) {
      return [body.error as ServerRefusalCode, known];
    }
  }
  return status >= 500 ? ["server_error", SERVER_ERROR] : ["unknown", UNKNOWN];
}

/** Changes the failed answer of POST /sessions to the text for the visitor. */
export function describeRefusal(input: RefusalInput): RefusalView {
  const [kind, text] = selectText(input.status, input.body);
  const seconds = text.canWait ? parseRetryAfterSeconds(input.retryAfter) : null;
  return {
    kind,
    title: text.title,
    sentence: `${text.reason} ${seconds === null ? text.advice : retryText(kind, seconds, input)}`,
    retryAtMs: seconds === null ? null : input.nowMs + seconds * 1000,
  };
}

/** The reasons that the server can state on an open WebSocket before session_ready. */
function selectConnectionText(errorCode: string | null): readonly [RefusalKind, RefusalText] {
  switch (errorCode) {
    // The code of the error event in a drain: apps/server/src/lifecycle/drain.ts.
    case "server_shutdown":
      return ["server_draining", SERVER_DRAINING];
    case "protocol_mismatch":
      return ["page_outdated", PAGE_OUTDATED];
    default:
      return ["connection_failed", CONNECTION_FAILED];
  }
}

/**
 * The view for a /ws/voice connection that failed before session_ready. errorCode is the code of
 * the error event of the server, or null if none came. A browser does not show the status of a
 * refused upgrade to the page, so without an event the text names no cause.
 */
export function connectionFailedView(errorCode: string | null): RefusalView {
  const [kind, text] = selectConnectionText(errorCode);
  return { kind, title: text.title, sentence: `${text.reason} ${text.advice}`, retryAtMs: null };
}
