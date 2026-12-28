// @vitest-environment node
// Locked test of the verifier (run 20261228-1747-inspsum, subtask S2).
// It tests the interfaces of the plan: parseCallCostBody, formatUsd, describeCallCost and the 3 fixtures.
// The worker copies this file into the work tree and does not change it.
import { describe, expect, it } from "vitest";
import { describeCallCost, formatUsd, parseCallCostBody, type CallCostBody, type CallCostLine } from "./call-cost.js";
import { COST_EMPTY, COST_KNOWN, COST_SESSION_ID, COST_UNKNOWN } from "./CallCost.fixtures.js";

const ZERO = { stt_audio_ms: 0, llm_prompt_tokens: 0, llm_completion_tokens: 0, llm_requests: 0, llm_requests_without_usage: 0, tts_chars: 0 };

function line(patch: Partial<CallCostLine>): CallCostLine {
  return { stage: "stt", adapter: "a-stt", model: "", cost_usd: 0.001, unknown_reason: null, ...ZERO, ...patch };
}

function body(patch: Partial<CallCostBody>): CallCostBody {
  return {
    session_id: COST_SESSION_ID,
    currency: "USD",
    total_usd: 0.001,
    usd_per_minute: 0.002,
    call_duration_ms: 30_000,
    lines: [line({})],
    ...patch,
  };
}

/** A copy of COST_KNOWN as plain JSON data (as fetch gives it). */
function knownJson(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(COST_KNOWN)) as Record<string, unknown>;
}

function withLine(index: number, patch: Record<string, unknown>): Record<string, unknown> {
  const raw = knownJson();
  const lines = raw.lines as Array<Record<string, unknown>>;
  lines[index] = { ...lines[index], ...patch };
  return raw;
}

function withoutKey(key: string): Record<string, unknown> {
  const raw = knownJson();
  delete raw[key];
  return raw;
}

function withoutLineKey(key: string): Record<string, unknown> {
  const raw = knownJson();
  const lines = raw.lines as Array<Record<string, unknown>>;
  delete lines[0]![key];
  return raw;
}

describe("the fixtures of the plan (verifier, S2)", () => {
  it("has COST_SESSION_ID of the inspector fixtures", () => {
    expect(COST_SESSION_ID).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("has COST_KNOWN with the hand values of the plan", () => {
    expect(COST_KNOWN).toEqual({
      session_id: COST_SESSION_ID,
      currency: "USD",
      total_usd: 0.002229,
      usd_per_minute: 0.02325913043478261,
      call_duration_ms: 5750,
      lines: [
        { stage: "stt", adapter: "fake-stt", model: "", cost_usd: 0.00024, unknown_reason: null, ...ZERO, stt_audio_ms: 2400 },
        {
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-qwen",
          cost_usd: 0.000129,
          unknown_reason: null,
          ...ZERO,
          llm_prompt_tokens: 65,
          llm_completion_tokens: 32,
          llm_requests: 3,
        },
        { stage: "tts", adapter: "fake-tts", model: "", cost_usd: 0.00186, unknown_reason: null, ...ZERO, tts_chars: 62 },
      ],
    });
  });

  it("has COST_UNKNOWN with the same 3 lines, each with no price entry", () => {
    expect(COST_UNKNOWN).toEqual({
      ...COST_KNOWN,
      total_usd: null,
      usd_per_minute: null,
      call_duration_ms: 5750,
      lines: COST_KNOWN.lines.map((l) => ({ ...l, cost_usd: null, unknown_reason: "no_price_entry" })),
    });
  });

  it("has COST_EMPTY with no line", () => {
    expect(COST_EMPTY).toEqual({
      session_id: COST_SESSION_ID,
      currency: "USD",
      total_usd: 0,
      usd_per_minute: 0,
      call_duration_ms: 5000,
      lines: [],
    });
  });
});

describe("formatUsd (verifier, S2)", () => {
  const CASES: ReadonlyArray<readonly [number | null, string]> = [
    [null, "unknown"],
    [0.002229, "0.002229 USD"],
    [0.004, "0.004000 USD"],
    [0, "0.000000 USD"],
    [4e-7, "less than 0.000001 USD"],
    [0.0567, "0.056700 USD"],
    [0.02325913043478261, "0.023259 USD"],
    [1.5, "1.500000 USD"],
  ];
  it.each(CASES)("formats %s as %j", (value, expected) => {
    expect(formatUsd(value)).toBe(expected);
  });
});

describe("describeCallCost (verifier, S2)", () => {
  it("describes COST_KNOWN with the display texts of the plan", () => {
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

  it("describes COST_UNKNOWN in plain words", () => {
    const view = describeCallCost(COST_UNKNOWN);
    expect(view.total).toBe("unknown: no price for an adapter of this call");
    expect(view.totalKnown).toBe(false);
    expect(view.perMinute).toBe("unknown: the total is unknown");
    expect(view.lines.map((l) => l.cost)).toEqual([
      "unknown: no price for this adapter",
      "unknown: no price for this adapter",
      "unknown: no price for this adapter",
    ]);
    expect(view.lines.map((l) => l.known)).toEqual([false, false, false]);
  });

  it("describes COST_EMPTY with an unknown total and no line", () => {
    expect(describeCallCost(COST_EMPTY)).toEqual({ total: "unknown: no usage is stored", totalKnown: false, perMinute: "unknown: the total is unknown", lines: [] });
  });

  const TOTALS: ReadonlyArray<readonly [string, CallCostBody, string, string]> = [
    [
      "a null total with no_price_entry",
      body({ total_usd: null, usd_per_minute: null, lines: [line({}), line({ cost_usd: null, unknown_reason: "no_price_entry" })] }),
      "unknown: no price for an adapter of this call",
      "unknown: the total is unknown",
    ],
    [
      "a null total with price_not_confirmed",
      body({ total_usd: null, usd_per_minute: null, lines: [line({ cost_usd: null, unknown_reason: "price_not_confirmed" })] }),
      "unknown: a price of this call is not confirmed",
      "unknown: the total is unknown",
    ],
    [
      "a null total with a null reason",
      body({ total_usd: null, usd_per_minute: null, lines: [line({ cost_usd: null, unknown_reason: null })] }),
      "unknown",
      "unknown: the total is unknown",
    ],
    [
      "a null total: the reason of the first line with no cost wins",
      body({
        total_usd: null,
        usd_per_minute: null,
        lines: [
          line({ cost_usd: 0.003 }),
          line({ cost_usd: null, unknown_reason: "price_not_confirmed" }),
          line({ cost_usd: null, unknown_reason: "no_price_entry" }),
        ],
      }),
      "unknown: a price of this call is not confirmed",
      "unknown: the total is unknown",
    ],
    [
      "a known total below 0.01 USD and a duration of null",
      body({ total_usd: 0.004, usd_per_minute: null, call_duration_ms: null }),
      "0.004000 USD",
      "unknown: the call has no end time",
    ],
    [
      "a known total, a known duration and a null cost for each minute",
      body({ total_usd: 0.004, usd_per_minute: null, call_duration_ms: 0 }),
      "0.004000 USD",
      "unknown",
    ],
    [
      "a total above 0 that is below 0.000001 USD",
      body({ total_usd: 4e-7, usd_per_minute: 4e-7 }),
      "less than 0.000001 USD",
      "less than 0.000001 USD",
    ],
  ];
  it.each(TOTALS)("gives the total and the cost for each minute of %s", (_label, input, total, perMinute) => {
    const view = describeCallCost(input);
    expect(view.total).toBe(total);
    expect(view.perMinute).toBe(perMinute);
    expect(view.totalKnown).toBe(input.total_usd !== null);
  });

  const LINES: ReadonlyArray<readonly [string, CallCostLine, Record<string, unknown>]> = [
    [
      "an stt line",
      line({ stage: "stt", adapter: "deepgram-nova-3", stt_audio_ms: 85_000, cost_usd: 0.0109083 }),
      { stage: "STT", name: "deepgram-nova-3", quantity: "85.000 s of audio", cost: "0.010908 USD", known: true },
    ],
    [
      "an llm line with 1 of each count (singular words)",
      line({ stage: "llm", adapter: "groq", model: "openai/gpt-oss-20b", llm_prompt_tokens: 1, llm_completion_tokens: 1, llm_requests: 1 }),
      { stage: "LLM", name: "groq openai/gpt-oss-20b", quantity: "1 prompt token, 1 completion token, 1 request", cost: "0.001000 USD", known: true },
    ],
    [
      "an llm line with 0 of each count (plural words)",
      line({ stage: "llm", adapter: "groq", model: "m", cost_usd: 0 }),
      { stage: "LLM", name: "groq m", quantity: "0 prompt tokens, 0 completion tokens, 0 requests", cost: "0.000000 USD", known: true },
    ],
    [
      "an llm line with no model",
      line({ stage: "llm", adapter: "local-llm", model: "", llm_prompt_tokens: 2, llm_completion_tokens: 3, llm_requests: 2 }),
      { stage: "LLM", name: "local-llm", quantity: "2 prompt tokens, 3 completion tokens, 2 requests", cost: "0.001000 USD", known: true },
    ],
    [
      "a tts line with 1 character",
      line({ stage: "tts", adapter: "deepgram-aura-2", tts_chars: 1, cost_usd: null, unknown_reason: "price_not_confirmed" }),
      { stage: "TTS", name: "deepgram-aura-2", quantity: "1 character", cost: "unknown: the price is not confirmed", known: false },
    ],
    [
      "a tts line with no price entry",
      line({ stage: "tts", adapter: "fake-tts", tts_chars: 62, cost_usd: null, unknown_reason: "no_price_entry" }),
      { stage: "TTS", name: "fake-tts", quantity: "62 characters", cost: "unknown: no price for this adapter", known: false },
    ],
    [
      "a line with a null cost and a null reason",
      line({ stage: "stt", adapter: "x-stt", stt_audio_ms: 1, cost_usd: null, unknown_reason: null }),
      { stage: "STT", name: "x-stt", quantity: "0.001 s of audio", cost: "unknown", known: false },
    ],
  ];
  it.each(LINES)("describes %s", (_label, input, expected) => {
    expect(describeCallCost(body({ lines: [input] })).lines).toEqual([expected]);
  });

  it("keeps the order of the lines of the body", () => {
    const lines = [line({ stage: "tts", adapter: "t" }), line({ stage: "stt", adapter: "s" }), line({ stage: "llm", adapter: "l", model: "m" })];
    expect(describeCallCost(body({ lines })).lines.map((l) => l.stage)).toEqual(["TTS", "STT", "LLM"]);
  });
});

describe("parseCallCostBody (verifier, S2)", () => {
  it("gives an object equal to COST_KNOWN, COST_UNKNOWN and COST_EMPTY", () => {
    for (const fixture of [COST_KNOWN, COST_UNKNOWN, COST_EMPTY]) {
      const raw = JSON.parse(JSON.stringify(fixture)) as unknown;
      const parsed = parseCallCostBody(raw);
      expect(parsed).toEqual(fixture);
      expect(parsed).not.toBe(raw);
    }
  });

  it("drops each key that the plan does not name, in the body and in a line", () => {
    const raw = withLine(0, { source: "pipeline", price: { unit: "x" } });
    raw.llm_requests_without_usage = 2;
    raw.usage = [];
    const parsed = parseCallCostBody(raw);
    expect(parsed).toEqual(COST_KNOWN);
    expect(Object.keys(parsed as object).sort()).toEqual(
      ["call_duration_ms", "currency", "lines", "session_id", "total_usd", "usd_per_minute"],
    );
    expect(Object.keys((parsed as CallCostBody).lines[0] as object).sort()).toEqual(
      [
        "adapter",
        "cost_usd",
        "llm_completion_tokens",
        "llm_prompt_tokens",
        "llm_requests",
        "llm_requests_without_usage",
        "model",
        "stage",
        "stt_audio_ms",
        "tts_chars",
        "unknown_reason",
      ],
    );
  });

  it("accepts each null value of the plan and the 2 unknown reasons", () => {
    const raw = {
      ...knownJson(),
      total_usd: null,
      usd_per_minute: null,
      call_duration_ms: null,
      lines: [
        { ...(knownJson().lines as unknown[])[0] as object, cost_usd: null, unknown_reason: "no_price_entry" },
        { ...(knownJson().lines as unknown[])[1] as object, cost_usd: null, unknown_reason: "price_not_confirmed" },
      ],
    };
    const parsed = parseCallCostBody(raw);
    expect(parsed?.total_usd).toBeNull();
    expect(parsed?.lines.map((l) => l.unknown_reason)).toEqual(["no_price_entry", "price_not_confirmed"]);
  });

  const BAD: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "cost"],
    ["a number", 0.002229],
    ["an array", [knownJson()]],
    ["a body with no session_id", withoutKey("session_id")],
    ["a body with no currency", withoutKey("currency")],
    ["a body with no total_usd", withoutKey("total_usd")],
    ["a body with no usd_per_minute", withoutKey("usd_per_minute")],
    ["a body with no call_duration_ms", withoutKey("call_duration_ms")],
    ["a body with no lines", withoutKey("lines")],
    ["an empty session_id", { ...knownJson(), session_id: "" }],
    ["an empty currency", { ...knownJson(), currency: "" }],
    ["total_usd as a string number", { ...knownJson(), total_usd: "0.002229" }],
    ["total_usd NaN", { ...knownJson(), total_usd: Number.NaN }],
    ["total_usd Infinity", { ...knownJson(), total_usd: Number.POSITIVE_INFINITY }],
    ["a negative total_usd", { ...knownJson(), total_usd: -0.001 }],
    ["a negative usd_per_minute", { ...knownJson(), usd_per_minute: -1 }],
    ["call_duration_ms as a string", { ...knownJson(), call_duration_ms: "5750" }],
    ["lines that is not an array", { ...knownJson(), lines: "x" }],
    ["lines that is an object", { ...knownJson(), lines: {} }],
    ["a line that is null", { ...knownJson(), lines: [null] }],
    ["a line that is an array", { ...knownJson(), lines: [[]] }],
    ["an unknown stage", withLine(0, { stage: "vad" })],
    ["an unknown unknown_reason", withLine(0, { cost_usd: null, unknown_reason: "free_tier" })],
    ["a line with no unknown_reason", withoutLineKey("unknown_reason")],
    ["a line with no tts_chars", withoutLineKey("tts_chars")],
    ["a cost_usd as a string", withLine(1, { cost_usd: "0.000129" })],
    ["a cost_usd NaN", withLine(1, { cost_usd: Number.NaN })],
    ["a negative cost_usd", withLine(1, { cost_usd: -0.000129 })],
    ["an adapter that is not a string", withLine(2, { adapter: 7 })],
    ["a model that is not a string", withLine(2, { model: null })],
    ["a negative counter", withLine(0, { stt_audio_ms: -1 })],
    ["a counter as a string", withLine(1, { llm_prompt_tokens: "65" })],
    ["a counter Infinity", withLine(1, { llm_requests: Number.POSITIVE_INFINITY })],
  ];
  it.each(BAD)("gives null and does not throw for %s", (_label, raw) => {
    expect(() => parseCallCostBody(raw)).not.toThrow();
    expect(parseCallCostBody(raw)).toBeNull();
  });
});
