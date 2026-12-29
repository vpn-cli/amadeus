// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  describeCallCost,
  formatUsd,
  parseCallCostBody,
  type CallCostBody,
  type CallCostLine,
} from "./call-cost.js";
import { COST_EMPTY, COST_KNOWN, COST_UNKNOWN } from "./CallCost.fixtures.js";

const NO_USAGE = { stt_audio_ms: 0, llm_prompt_tokens: 0, llm_completion_tokens: 0, llm_requests: 0, llm_requests_without_usage: 0, tts_chars: 0 };

function makeLine(patch: Partial<CallCostLine>): CallCostLine {
  return { stage: "stt", adapter: "x-stt", model: "", cost_usd: 0.001, unknown_reason: null, ...NO_USAGE, ...patch };
}

function makeBody(patch: Partial<CallCostBody>): CallCostBody {
  return { ...COST_KNOWN, ...patch };
}

/** COST_KNOWN as plain JSON data, as the fetcher gives it. */
function json(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(COST_KNOWN)) as Record<string, unknown>;
}

function jsonWithLine(patch: Record<string, unknown>): Record<string, unknown> {
  const raw = json();
  const lines = raw.lines as Array<Record<string, unknown>>;
  lines[0] = { ...lines[0], ...patch };
  return raw;
}

/** COST_KNOWN as plain JSON data, with a first line that does not have the key. */
function jsonWithLineWithout(key: string): Record<string, unknown> {
  const raw = json();
  delete (raw.lines as Array<Record<string, unknown>>)[0]![key];
  return raw;
}

function jsonWithout(key: string): Record<string, unknown> {
  const raw = json();
  delete raw[key];
  return raw;
}

describe("formatUsd", () => {
  const FORMAT_CASES: ReadonlyArray<readonly [number | null, string]> = [
    [null, "unknown"],
    [0.002229, "0.002229 USD"],
    [0.004, "0.004000 USD"],
    [0, "0.000000 USD"],
    [4e-7, "less than 0.000001 USD"],
    [0.000001, "0.000001 USD"],
    [2.5, "2.500000 USD"],
  ];
  it.each(FORMAT_CASES)("formats %s as %j", (value, expected) => {
    expect(formatUsd(value)).toBe(expected);
  });
});

describe("describeCallCost", () => {
  it("gives the display text of COST_KNOWN", () => {
    expect(describeCallCost(COST_KNOWN)).toEqual({
      total: "0.002229 USD",
      totalKnown: true,
      perMinute: "0.023259 USD",
      lines: [
        { stage: "STT", name: "fake-stt", quantity: "2.400 s of audio", cost: "0.000240 USD", known: true },
        {
          stage: "LLM",
          name: "fake-llm fake-qwen",
          quantity: "65 prompt tokens, 32 completion tokens, 3 requests",
          cost: "0.000129 USD",
          known: true,
        },
        { stage: "TTS", name: "fake-tts", quantity: "62 characters", cost: "0.001860 USD", known: true },
      ],
    });
  });

  it("gives plain words for COST_UNKNOWN", () => {
    const view = describeCallCost(COST_UNKNOWN);
    expect(view.total).toBe("unknown: no price for an adapter of this call");
    expect(view.totalKnown).toBe(false);
    expect(view.perMinute).toBe("unknown: the total is unknown");
    expect(view.lines.map((l) => [l.cost, l.known])).toEqual([
      ["unknown: no price for this adapter", false],
      ["unknown: no price for this adapter", false],
      ["unknown: no price for this adapter", false],
    ]);
  });

  it("gives an unknown total and no line for COST_EMPTY", () => {
    expect(describeCallCost(COST_EMPTY)).toEqual({
      total: "unknown: no usage is stored",
      totalKnown: false,
      perMinute: "unknown: the total is unknown",
      lines: [],
    });
  });

  const TOTAL_CASES: ReadonlyArray<readonly [string, CallCostBody, string, boolean, string]> = [
    ["a known total", COST_KNOWN, "0.002229 USD", true, "0.023259 USD"],
    [
      "a null total with no_price_entry",
      makeBody({ total_usd: null, usd_per_minute: null, lines: [makeLine({ cost_usd: null, unknown_reason: "no_price_entry" })] }),
      "unknown: no price for an adapter of this call",
      false,
      "unknown: the total is unknown",
    ],
    [
      "a null total with price_not_confirmed",
      makeBody({ total_usd: null, usd_per_minute: null, lines: [makeLine({ cost_usd: null, unknown_reason: "price_not_confirmed" })] }),
      "unknown: a price of this call is not confirmed",
      false,
      "unknown: the total is unknown",
    ],
    [
      "a null total with a null reason",
      makeBody({ total_usd: null, usd_per_minute: null, lines: [makeLine({ cost_usd: null, unknown_reason: null })] }),
      "unknown",
      false,
      "unknown: the total is unknown",
    ],
    [
      "a null total: the first line with no cost gives the reason",
      makeBody({
        total_usd: null,
        usd_per_minute: null,
        lines: [
          makeLine({ cost_usd: 0.002 }),
          makeLine({ cost_usd: null, unknown_reason: "price_not_confirmed" }),
          makeLine({ cost_usd: null, unknown_reason: "no_price_entry" }),
        ],
      }),
      "unknown: a price of this call is not confirmed",
      false,
      "unknown: the total is unknown",
    ],
    [
      "a total below 0.01 USD and a duration of null",
      makeBody({ total_usd: 0.004, usd_per_minute: null, call_duration_ms: null }),
      "0.004000 USD",
      true,
      "unknown: the call has no end time",
    ],
    [
      "a known total, a known duration and no cost for each minute",
      makeBody({ total_usd: 0.004, usd_per_minute: null, call_duration_ms: 0 }),
      "0.004000 USD",
      true,
      "unknown",
    ],
    [
      "a known total of 0 with 1 line",
      makeBody({ total_usd: 0, usd_per_minute: 0, lines: [makeLine({ cost_usd: 0 })] }),
      "0.000000 USD",
      true,
      "0.000000 USD",
    ],
    [
      "a total above 0 and below 0.000001 USD",
      makeBody({ total_usd: 4e-7, usd_per_minute: 4e-7 }),
      "less than 0.000001 USD",
      true,
      "less than 0.000001 USD",
    ],
  ];
  it.each(TOTAL_CASES)("gives the total and the cost for each minute of %s", (_label, body, total, totalKnown, perMinute) => {
    const view = describeCallCost(body);
    expect(view.total).toBe(total);
    expect(view.totalKnown).toBe(totalKnown);
    expect(view.perMinute).toBe(perMinute);
  });

  const LINE_CASES: ReadonlyArray<readonly [string, CallCostLine, Record<string, unknown>]> = [
    [
      "an stt line",
      makeLine({ stage: "stt", adapter: "deepgram-nova-3", stt_audio_ms: 1250, cost_usd: 0.00016 }),
      { stage: "STT", name: "deepgram-nova-3", quantity: "1.250 s of audio", cost: "0.000160 USD", known: true },
    ],
    [
      "an llm line with 1 of each count",
      makeLine({ stage: "llm", adapter: "groq", model: "m-1", llm_prompt_tokens: 1, llm_completion_tokens: 1, llm_requests: 1 }),
      { stage: "LLM", name: "groq m-1", quantity: "1 prompt token, 1 completion token, 1 request", cost: "0.001000 USD", known: true },
    ],
    [
      "an llm line with no model",
      makeLine({ stage: "llm", adapter: "local-llm", model: "", llm_prompt_tokens: 0, llm_completion_tokens: 2, llm_requests: 2 }),
      { stage: "LLM", name: "local-llm", quantity: "0 prompt tokens, 2 completion tokens, 2 requests", cost: "0.001000 USD", known: true },
    ],
    [
      "an llm line with 1 of 3 requests with no usage",
      makeLine({
        stage: "llm",
        adapter: "groq",
        model: "m-1",
        llm_prompt_tokens: 65,
        llm_completion_tokens: 32,
        llm_requests: 3,
        llm_requests_without_usage: 1,
      }),
      {
        stage: "LLM",
        name: "groq m-1",
        quantity: "65 prompt tokens, 32 completion tokens, 3 requests, 1 with no usage",
        cost: "0.001000 USD",
        known: true,
      },
    ],
    [
      "an llm line with a usage report for each request",
      makeLine({
        stage: "llm",
        adapter: "groq",
        model: "m-1",
        llm_prompt_tokens: 65,
        llm_completion_tokens: 32,
        llm_requests: 3,
        llm_requests_without_usage: 0,
      }),
      {
        stage: "LLM",
        name: "groq m-1",
        quantity: "65 prompt tokens, 32 completion tokens, 3 requests",
        cost: "0.001000 USD",
        known: true,
      },
    ],
    [
      "a tts line with 1 character and a price that is not confirmed",
      makeLine({ stage: "tts", adapter: "deepgram-aura-2", tts_chars: 1, cost_usd: null, unknown_reason: "price_not_confirmed" }),
      { stage: "TTS", name: "deepgram-aura-2", quantity: "1 character", cost: "unknown: the price is not confirmed", known: false },
    ],
    [
      "a tts line with no price entry",
      makeLine({ stage: "tts", adapter: "fake-tts", tts_chars: 2, cost_usd: null, unknown_reason: "no_price_entry" }),
      { stage: "TTS", name: "fake-tts", quantity: "2 characters", cost: "unknown: no price for this adapter", known: false },
    ],
    [
      "a line with no cost and a null reason",
      makeLine({ cost_usd: null, unknown_reason: null }),
      { stage: "STT", name: "x-stt", quantity: "0.000 s of audio", cost: "unknown", known: false },
    ],
  ];
  it.each(LINE_CASES)("describes %s", (_label, line, expected) => {
    expect(describeCallCost(makeBody({ lines: [line] })).lines).toEqual([expected]);
  });
});

describe("parseCallCostBody", () => {
  it("gives a new object equal to COST_KNOWN, COST_UNKNOWN and COST_EMPTY", () => {
    for (const fixture of [COST_KNOWN, COST_UNKNOWN, COST_EMPTY]) {
      const raw = JSON.parse(JSON.stringify(fixture)) as unknown;
      const parsed = parseCallCostBody(raw);
      expect(parsed).toEqual(fixture);
      expect(parsed).not.toBe(raw);
    }
  });

  it("drops an extra key of the body and of a line", () => {
    const raw = jsonWithLine({ source: "pipeline" });
    raw.extra = true;
    const parsed = parseCallCostBody(raw);
    expect(parsed).toEqual(COST_KNOWN);
    expect(parsed !== null && "extra" in parsed).toBe(false);
    expect(parsed !== null && "source" in (parsed.lines[0] as object)).toBe(false);
  });

  it("keeps the cost of a call with a negative length (the clock of the server went back during the call)", () => {
    const parsed = parseCallCostBody({ ...json(), call_duration_ms: -1200, usd_per_minute: null });
    expect(parsed).toEqual({ ...COST_KNOWN, call_duration_ms: -1200, usd_per_minute: null });
    const view = describeCallCost(parsed as CallCostBody);
    expect(view.total).toBe("0.002229 USD");
    expect(view.perMinute).toBe("unknown");
  });

  it("adds the lines with the same stage, adapter and model, and keeps the total", () => {
    const tts = (patch: Partial<CallCostLine>) => makeLine({ stage: "tts", adapter: "x-tts", ...patch });
    const view = describeCallCost(
      makeBody({
        total_usd: 0.05,
        lines: [
          tts({ tts_chars: 706, cost_usd: 0.02 }),
          makeLine({ stage: "llm", adapter: "x-llm", model: "a", llm_requests: 1 }),
          tts({ tts_chars: 169, cost_usd: 0.004 }),
          makeLine({ stage: "llm", adapter: "x-llm", model: "b", llm_requests: 2 }),
          makeLine({ stage: "llm", adapter: "x-llm", model: "a", llm_requests: 4, llm_requests_without_usage: 1 }),
        ],
      }),
    );
    expect(view.total).toBe("0.050000 USD");
    expect(view.lines.map((l) => [l.name, l.quantity, l.cost])).toEqual([
      ["x-tts", "875 characters", "0.024000 USD"],
      ["x-llm a", "0 prompt tokens, 0 completion tokens, 5 requests, 1 with no usage", "0.002000 USD"],
      ["x-llm b", "0 prompt tokens, 0 completion tokens, 2 requests", "0.001000 USD"],
    ]);
  });

  it("keeps the reason of an unknown cost when it adds 2 lines", () => {
    const known = makeLine({ cost_usd: 0.001, stt_audio_ms: 1000 });
    const unknown = makeLine({ cost_usd: null, unknown_reason: "price_not_confirmed", stt_audio_ms: 500 });
    for (const lines of [[known, unknown], [unknown, known]]) {
      expect(describeCallCost(makeBody({ total_usd: null, lines })).lines).toEqual([
        {
          stage: "STT",
          name: "x-stt",
          quantity: "1.500 s of audio",
          cost: "unknown: the price is not confirmed",
          known: false,
        },
      ]);
    }
  });

  const BAD_BODIES: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["a string", "0.002229"],
    ["an array", [json()]],
    ["a body with no total_usd", jsonWithout("total_usd")],
    ["a body with no lines", jsonWithout("lines")],
    ["an empty session_id", { ...json(), session_id: "" }],
    ["a string number", { ...json(), total_usd: "0.002229" }],
    ["NaN", { ...json(), usd_per_minute: Number.NaN }],
    ["Infinity", { ...json(), call_duration_ms: Number.POSITIVE_INFINITY }],
    ["a negative number", { ...json(), total_usd: -1 }],
    ["lines that is not an array", { ...json(), lines: "none" }],
    ["a line that is null", { ...json(), lines: [null] }],
    ["an unknown stage", jsonWithLine({ stage: "vad" })],
    ["an unknown unknown_reason", jsonWithLine({ cost_usd: null, unknown_reason: "free" })],
    ["a negative counter", jsonWithLine({ tts_chars: -0.5 })],
    ["a counter as a string", jsonWithLine({ stt_audio_ms: "2400" })],
    ["an adapter that is not a string", jsonWithLine({ adapter: 1 })],
    ["a line with no llm_requests_without_usage", jsonWithLineWithout("llm_requests_without_usage")],
    ["a negative llm_requests_without_usage", jsonWithLine({ llm_requests_without_usage: -1 })],
    ["llm_requests_without_usage as a string", jsonWithLine({ llm_requests_without_usage: "1" })],
  ];
  it.each(BAD_BODIES)("gives null and does not throw for %s", (_label, raw) => {
    expect(() => parseCallCostBody(raw)).not.toThrow();
    expect(parseCallCostBody(raw)).toBeNull();
  });
});
