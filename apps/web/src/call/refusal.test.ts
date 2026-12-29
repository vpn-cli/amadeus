import { describe, expect, it } from "vitest";
import {
  connectionFailedView,
  describeRefusal,
  parseRetryAfterSeconds,
  type RefusalInput,
  type RefusalKind,
} from "./refusal.js";

// 18:29:30 UTC, thus 23:59:30 in Asia/Kolkata (UTC+05:30).
const NOW = Date.UTC(2026, 11, 29, 18, 29, 30);
const SECONDS_TO_MIDNIGHT = 5 * 3600 + 30 * 60 + 30;
const MIDNIGHT = Date.UTC(2026, 11, 30, 0, 0, 0);

function input(patch: Partial<RefusalInput>): RefusalInput {
  return {
    status: 503,
    body: null,
    retryAfter: null,
    nowMs: NOW,
    timeZone: "Asia/Kolkata",
    ...patch,
  };
}

interface Row {
  readonly name: string;
  readonly given: Partial<RefusalInput>;
  readonly kind: RefusalKind;
  readonly title: string;
  readonly sentence: string;
  readonly retryAtMs: number | null;
}

const ROWS: readonly Row[] = [
  {
    name: "origin_not_allowed",
    given: { status: 403, body: { error: "origin_not_allowed", message: "x" } },
    kind: "origin_not_allowed",
    title: "Calls can't start from this address",
    sentence:
      "This page is not on the list of sites that can start a call. Open the demo at its own address and try again there.",
    retryAtMs: null,
  },
  {
    name: "rate_limited with retry-after",
    given: { status: 429, body: { error: "rate_limited", message: "x" }, retryAfter: "45" },
    kind: "rate_limited",
    title: "Too many calls just now",
    sentence: "The demo permits only a few calls each minute. Wait 45 seconds, then try again.",
    retryAtMs: NOW + 45_000,
  },
  {
    name: "rate_limited with 1 second",
    given: { status: 429, body: { error: "rate_limited", message: "x" }, retryAfter: "1" },
    kind: "rate_limited",
    title: "Too many calls just now",
    sentence: "The demo permits only a few calls each minute. Wait 1 second, then try again.",
    retryAtMs: NOW + 1_000,
  },
  {
    name: "rate_limited with no retry-after",
    given: { status: 429, body: { error: "rate_limited", message: "x" } },
    kind: "rate_limited",
    title: "Too many calls just now",
    sentence: "The demo permits only a few calls each minute. Try again later.",
    retryAtMs: null,
  },
  {
    name: "too_many_sessions",
    given: { body: { error: "too_many_sessions", message: "x" } },
    kind: "too_many_sessions",
    title: "The demo is busy",
    sentence: "Every call line is in use right now. Try again in a few minutes.",
    retryAtMs: null,
  },
  {
    name: "daily_limit_reached with retry-after",
    given: {
      body: { error: "daily_limit_reached", message: "x" },
      retryAfter: String(SECONDS_TO_MIDNIGHT),
    },
    kind: "daily_limit_reached",
    title: "No more calls today",
    sentence:
      "The demo is at its daily call limit. Try again after 00:00 UTC (05:30 your time).",
    retryAtMs: MIDNIGHT,
  },
  {
    name: "daily_limit_reached some seconds before the end of the day",
    given: {
      body: { error: "daily_limit_reached", message: "x" },
      retryAfter: "20",
      nowMs: MIDNIGHT - 20_000,
    },
    kind: "daily_limit_reached",
    title: "No more calls today",
    sentence:
      "The demo is at its daily call limit. Try again after 00:00 UTC (05:30 your time).",
    retryAtMs: MIDNIGHT,
  },
  {
    name: "daily_limit_reached with a browser clock that is 3 minutes fast",
    given: {
      body: { error: "daily_limit_reached", message: "x" },
      retryAfter: String(SECONDS_TO_MIDNIGHT),
      nowMs: NOW + 180_000,
    },
    kind: "daily_limit_reached",
    title: "No more calls today",
    sentence:
      "The demo is at its daily call limit. Try again after 00:00 UTC (05:30 your time).",
    retryAtMs: MIDNIGHT + 180_000,
  },
  {
    name: "daily_limit_reached with no retry-after",
    given: { body: { error: "daily_limit_reached", message: "x" } },
    kind: "daily_limit_reached",
    title: "No more calls today",
    sentence: "The demo is at its daily call limit. Try again later.",
    retryAtMs: null,
  },
  {
    name: "invalid_session_token",
    given: { status: 401, body: { error: "invalid_session_token", message: "x" } },
    kind: "invalid_session_token",
    title: "This call is no longer valid",
    sentence: "The server did not accept the pass for this call. Try again to start a new call.",
    retryAtMs: null,
  },
  {
    name: "server_draining",
    given: { body: { error: "server_draining", message: "x" }, retryAfter: "5" },
    kind: "server_draining",
    title: "The demo is restarting",
    sentence: "The server takes no new calls while it restarts. Wait 5 seconds, then try again.",
    retryAtMs: NOW + 5_000,
  },
  {
    name: "an unknown code with a 4xx status",
    given: { status: 400, body: { error: "bad_request", message: "x" } },
    kind: "unknown",
    title: "The call can't start",
    sentence: "The server did not accept the call. Try again later.",
    retryAtMs: null,
  },
  {
    name: "a code that is a name of Object.prototype",
    given: { status: 400, body: { error: "constructor" } },
    kind: "unknown",
    title: "The call can't start",
    sentence: "The server did not accept the call. Try again later.",
    retryAtMs: null,
  },
  {
    name: "a 4xx with a body that is not JSON (null)",
    given: { status: 404, body: null },
    kind: "unknown",
    title: "The call can't start",
    sentence: "The server did not accept the call. Try again later.",
    retryAtMs: null,
  },
  {
    name: "a JSON body that is not an object",
    given: { status: 404, body: "rate_limited" },
    kind: "unknown",
    title: "The call can't start",
    sentence: "The server did not accept the call. Try again later.",
    retryAtMs: null,
  },
  {
    name: "a 5xx with no body",
    given: { status: 500 },
    kind: "server_error",
    title: "The call can't start",
    sentence: "The server has a problem and can't start a call. Try again later.",
    retryAtMs: null,
  },
  {
    name: "a 5xx of a proxy with a long retry-after",
    given: { status: 503, retryAfter: "600" },
    kind: "server_error",
    title: "The call can't start",
    sentence:
      "The server has a problem and can't start a call. Try again after 18:40 UTC (00:10 your time).",
    retryAtMs: NOW + 600_000,
  },
  {
    name: "a 5xx of a proxy with a retry time near 00:00 UTC (no change to 00:00)",
    given: { status: 503, retryAfter: "900", nowMs: MIDNIGHT - 300_000 },
    kind: "server_error",
    title: "The call can't start",
    sentence:
      "The server has a problem and can't start a call. Try again after 00:10 UTC (05:40 your time).",
    retryAtMs: MIDNIGHT + 600_000,
  },
  {
    name: "a network failure of fetch",
    given: { status: null },
    kind: "network_error",
    title: "No connection to the server",
    sentence: "The server did not answer. Check your internet connection, then try again.",
    retryAtMs: null,
  },
];

describe("describeRefusal", () => {
  it.each(ROWS)("gives the view for $name", ({ given, kind, title, sentence, retryAtMs }) => {
    expect(describeRefusal(input(given))).toEqual({ kind, title, sentence, retryAtMs });
  });

  it.each([
    ["UTC", "00:00"],
    ["Asia/Kolkata", "05:30"],
    ["America/New_York", "19:00"],
    ["Asia/Kathmandu", "05:45"],
  ])("gives the local time of 00:00 UTC in %s as %s", (timeZone, local) => {
    const view = describeRefusal(
      input({
        body: { error: "daily_limit_reached" },
        retryAfter: String(SECONDS_TO_MIDNIGHT),
        timeZone,
      }),
    );
    expect(view.sentence).toContain(`Try again after 00:00 UTC (${local} your time).`);
  });
});

describe("parseRetryAfterSeconds", () => {
  it.each([
    ["5", 5],
    [" 60 ", 60],
    ["86400", 86400],
    [null, null],
    ["", null],
    ["0", null],
    ["-5", null],
    ["1.5", null],
    ["1e3", null],
    ["soon", null],
    ["Wed, 30 Dec 2026 00:00:00 GMT", null],
    // No limit of the server is longer than 1 day.
    ["86401", null],
    ["99999999999999999999", null],
  ])("reads %j as %j", (value, expected) => {
    expect(parseRetryAfterSeconds(value)).toBe(expected);
  });
});

describe("connectionFailedView", () => {
  it("says that the call could not connect and gives no code and no time", () => {
    for (const code of [null, "internal_error", "unknown_session"]) {
      expect(connectionFailedView(code)).toEqual({
        kind: "connection_failed",
        title: "Couldn't connect",
        sentence: "The call could not connect. You can try again later.",
        retryAtMs: null,
      });
    }
  });

  it("says that the demo restarts when the server stated server_shutdown", () => {
    expect(connectionFailedView("server_shutdown")).toEqual({
      kind: "server_draining",
      title: "The demo is restarting",
      sentence: "The server takes no new calls while it restarts. Try again later.",
      retryAtMs: null,
    });
  });

  it("asks for a reload when the server stated protocol_mismatch", () => {
    expect(connectionFailedView("protocol_mismatch")).toEqual({
      kind: "page_outdated",
      title: "This page is out of date",
      sentence: "The server has a different version of the demo. Reload the page, then try again.",
      retryAtMs: null,
    });
  });
});
