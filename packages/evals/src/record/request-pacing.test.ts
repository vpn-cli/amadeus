import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter, type LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it, vi } from "vitest";
import {
  pacedAdapter,
  providerRetryMs,
  RECORD_MIN_REQUEST_INTERVAL_MS,
  RECORD_RATE_LIMIT_EXTRA_WAIT_MS,
  RECORD_RATE_LIMIT_MAX_RETRIES,
  RECORD_RATE_LIMIT_MAX_WAIT_MS,
  rateLimitWaitMs,
  realRecordSleep,
  RequestPacer,
} from "./request-pacing.js";

/** The text of the HTTP 429 message of day 1 of the E7 live record run, without the organization. */
const DAY_1_MESSAGE =
  "Rate limit reached for model `qwen/qwen3.8-27b` service tier `on_demand` on requests per minute (RPM): " +
  "Limit 10, Used 10, Requested 1. Please try again in 6s.";

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function http429(message: string): AdapterError {
  return new AdapterError({ stage: "llm", code: "llm_rate_limit", message, retryable: true, statusCode: 429 });
}

interface FakeClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** The value of each sleep, in sequence. */
  readonly sleeps: number[];
}

/** A fake clock: each sleep moves it by its value, with no real wait. */
function fakeClock(): FakeClock {
  let time = 0;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

async function collect(stream: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function fakeLlm(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, model: "fake-model", responses });
}

describe("request pacing constants", () => {
  it("has 6500 ms between requests, 2 retries, 1000 ms extra wait and a maximum wait of 65000 ms", () => {
    expect(RECORD_MIN_REQUEST_INTERVAL_MS).toBe(6500);
    expect(RECORD_RATE_LIMIT_MAX_RETRIES).toBe(2);
    expect(RECORD_RATE_LIMIT_EXTRA_WAIT_MS).toBe(1000);
    expect(RECORD_RATE_LIMIT_MAX_WAIT_MS).toBe(65_000);
  });
});

describe("providerRetryMs", () => {
  it.each([
    [DAY_1_MESSAGE, 6000],
    ["Please try again in 7.66s.", 7660],
    ["Please try again in 1m2.5s.", 62_500],
    ["Please try again in 520ms.", 520],
    ["Please try again in 2m.", 120_000],
  ])("reads the time of %j as %d ms", (message, expected) => {
    expect(providerRetryMs(message)).toBe(expected);
  });

  it("gives null for a message with no time", () => {
    expect(providerRetryMs("Rate limit reached.")).toBeNull();
  });
});

describe("rateLimitWaitMs", () => {
  it("gives the time of the provider + 1000 ms for an HTTP 429 error", () => {
    expect(rateLimitWaitMs(http429(DAY_1_MESSAGE))).toBe(7000);
    expect(rateLimitWaitMs(http429("Please try again in 7.66s."))).toBe(8660);
  });

  it("gives a maximum of 65000 ms, also when the message gives no time", () => {
    expect(rateLimitWaitMs(http429("Please try again in 1m30s."))).toBe(65_000);
    expect(rateLimitWaitMs(http429("Please try again in 64.5s."))).toBe(65_000);
    expect(rateLimitWaitMs(http429("Rate limit reached."))).toBe(65_000);
  });

  it("gives null for an error that is not HTTP 429", () => {
    expect(
      rateLimitWaitMs(new AdapterError({ stage: "llm", code: "llm_error", message: "x", retryable: true, statusCode: 500 })),
    ).toBeNull();
    expect(
      rateLimitWaitMs(new AdapterError({ stage: "llm", code: "llm_rate_limit", message: DAY_1_MESSAGE, retryable: true })),
    ).toBeNull();
    expect(rateLimitWaitMs(new Error("429 rate limit"))).toBeNull();
  });
});

describe("RequestPacer", () => {
  it("waits for the rest of the interval since the start of the previous request", async () => {
    const clock = fakeClock();
    const pacer = new RequestPacer({ now: clock.now, sleep: clock.sleep, minRequestIntervalMs: 6500 });
    const signal = new AbortController().signal;

    expect(await pacer.startRequest(signal)).toBe(true);
    await clock.sleep(2000);
    expect(await pacer.startRequest(signal)).toBe(true);
    await clock.sleep(8000);
    expect(await pacer.startRequest(signal)).toBe(true);

    expect(clock.sleeps).toEqual([2000, 4500, 8000]);
  });

  it("gives a session clock that does not move while the pacer waits", async () => {
    let time = 0;
    const seen: number[] = [];
    const pacer = new RequestPacer({
      now: () => time,
      sleep: async (ms) => {
        time += ms;
        seen.push(pacer.sessionNow());
      },
      minRequestIntervalMs: 0,
    });

    time = 100;
    await pacer.wait(7000);
    time += 50;

    expect(seen).toEqual([100]);
    expect(pacer.sessionNow()).toBe(150);
  });

  it("gives a session clock that does not go back after a wait, also with floating-point rounding", async () => {
    // With these times, (end - (7000 + (end - start))) is less than (start - 7000) by the rounding of numbers.
    let time = 0;
    const seen: number[] = [];
    const pacer = new RequestPacer({
      now: () => time,
      sleep: async (ms) => {
        time += ms;
        seen.push(pacer.sessionNow());
      },
      minRequestIntervalMs: 0,
    });

    await pacer.wait(7000);
    time = 7100.3;
    await pacer.wait(7000.2);
    seen.push(pacer.sessionNow());
    time += 0.0000001;
    seen.push(pacer.sessionNow());

    expect(seen).toHaveLength(4);
    for (const [index, value] of seen.entries()) {
      expect(value).toBeGreaterThanOrEqual(seen[index - 1] ?? Number.NEGATIVE_INFINITY);
    }
    expect(seen[3]).toBeGreaterThan(seen[2] ?? 0);
  });

  it("starts no request when the signal aborts in the wait", async () => {
    const controller = new AbortController();
    const pacer = new RequestPacer({
      now: () => 0,
      sleep: () => new Promise<void>(() => {}),
      minRequestIntervalMs: 6500,
    });
    expect(await pacer.startRequest(controller.signal)).toBe(true);

    const second = pacer.startRequest(controller.signal);
    controller.abort();

    expect(await second).toBe(false);
  });

  it("stops the timer of the real wait when the signal aborts", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const wait = realRecordSleep(60_000, controller.signal);
      expect(vi.getTimerCount()).toBe(1);

      controller.abort();
      await wait;

      expect(vi.getTimerCount()).toBe(0);
      await realRecordSleep(60_000, controller.signal);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

interface Paced {
  readonly adapter: LlmAdapter;
  readonly clock: FakeClock;
  readonly requests: () => number;
  readonly retries: { readonly waitMs: number; readonly retry: number }[];
}

describe("pacedAdapter", () => {
  function paced(inner: FakeLlmAdapter): Paced {
    const clock = fakeClock();
    let requests = 0;
    const retries: { readonly waitMs: number; readonly retry: number }[] = [];
    const adapter = pacedAdapter(inner, {
      pacer: new RequestPacer({ now: clock.now, sleep: clock.sleep, minRequestIntervalMs: 0 }),
      maxRateLimitRetries: RECORD_RATE_LIMIT_MAX_RETRIES,
      onRequest: () => {
        requests += 1;
      },
      onRateLimitRetry: (retry) => {
        retries.push({ ...retry });
      },
    });
    return { adapter, clock, requests: () => requests, retries };
  }

  it("sends the same request again after an HTTP 429, and gives one stream", async () => {
    const inner = fakeLlm([{ kind: "error", error: http429(DAY_1_MESSAGE) }, { kind: "reply", text: "Hello." }]);
    const { adapter, clock, requests, retries } = paced(inner);

    const events = await collect(adapter.stream([{ role: "user", content: "Hi" }], [], new AbortController().signal));

    expect(events.map((event) => event.type)).toEqual(["token", "done"]);
    expect(requests()).toBe(2);
    expect(clock.sleeps).toEqual([7000]);
    expect(retries).toEqual([{ waitMs: 7000, retry: 1 }]);
    expect(inner.recordedCalls.map((call) => call.messages)).toEqual([
      [{ role: "user", content: "Hi" }],
      [{ role: "user", content: "Hi" }],
    ]);
  });

  it("gives the third HTTP 429 of one request to the caller after 2 retries", async () => {
    const error = http429(DAY_1_MESSAGE);
    const inner = fakeLlm([
      { kind: "error", error },
      { kind: "error", error },
      { kind: "error", error },
    ]);
    const { adapter, clock, requests } = paced(inner);

    await expect(collect(adapter.stream([], [], new AbortController().signal))).rejects.toBe(error);
    expect(requests()).toBe(3);
    expect(clock.sleeps).toEqual([7000, 7000]);
  });

  it("does not send a request again after an error that is not HTTP 429", async () => {
    const error = new AdapterError({ stage: "llm", code: "llm_error", message: "HTTP 500", retryable: true, statusCode: 500 });
    const inner = fakeLlm([{ kind: "error", error }]);
    const { adapter, clock, requests } = paced(inner);

    await expect(collect(adapter.stream([], [], new AbortController().signal))).rejects.toBe(error);
    expect(requests()).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("does not send a request again after an HTTP 429 that comes after the first event", async () => {
    const error = http429(DAY_1_MESSAGE);
    const inner = fakeLlm([{ kind: "error", error, afterFirstToken: "It" }]);
    const { adapter, requests } = paced(inner);

    await expect(collect(adapter.stream([], [], new AbortController().signal))).rejects.toBe(error);
    expect(requests()).toBe(1);
  });

  it("gives an abort and sends no request when the signal aborts in the wait before a request", async () => {
    const inner = fakeLlm([{ kind: "reply", text: "One." }, { kind: "reply", text: "Two." }]);
    const controller = new AbortController();
    let requests = 0;
    const adapter = pacedAdapter(inner, {
      pacer: new RequestPacer({ now: () => 0, sleep: () => new Promise<void>(() => {}), minRequestIntervalMs: 6500 }),
      maxRateLimitRetries: RECORD_RATE_LIMIT_MAX_RETRIES,
      onRequest: () => {
        requests += 1;
      },
    });
    await collect(adapter.stream([], [], controller.signal));

    const second = collect(adapter.stream([], [], controller.signal));
    controller.abort();

    expect(await second).toEqual([{ type: "done", finishReason: "abort" }]);
    expect(requests).toBe(1);
    expect(inner.recordedCalls).toHaveLength(1);
  });
});
