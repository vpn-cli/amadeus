import type { GroqFetch } from "@amadeus/server/src/adapters/llm/groq.js";
import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import {
  createRecordLive,
  RECORD_LIMIT_READ_TIMEOUT_MS,
  RECORD_NO_FAILOVER_MESSAGE,
  RECORD_NO_FAILOVER_NAME,
} from "./live.js";

/**
 * Tests of the live parts of a record run. No test calls the `stream` of the Groq adapter, and each
 * limit read uses a mocked fetch, so no test sends a request to a provider or needs a key.
 */

interface FetchCall {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly hasDispatcher: boolean;
}

function mockedFetch(headers: Readonly<Record<string, string>>, status = 200): { fetchImpl: GroqFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: GroqFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body, hasDispatcher: init.dispatcher !== undefined });
    return {
      status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      text: async () => "{}",
    };
  };
  return { fetchImpl, calls };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const event of stream) {
    expect(event).toBeUndefined();
  }
}

describe("createRecordLive", () => {
  it("makes one adapter for each model of the session config, in sequence", async () => {
    const live = createRecordLive({ fetchImpl: mockedFetch({}).fetchImpl });

    const adapters = live.createAdapters({ apiKey: "test-key", scenarioId: "order-status-basic" });

    expect(adapters.map((adapter) => adapter.model)).toEqual(DEFAULT_SESSION_CONFIG.llmModels.map((entry) => entry.model));
    expect(adapters.length).toBeGreaterThan(1);
    await live.close?.();
  });

  it("makes a GroqLlmAdapter for the first model and sends no request", async () => {
    const { fetchImpl, calls } = mockedFetch({});
    const live = createRecordLive({ fetchImpl });

    const [first] = live.createAdapters({ apiKey: "test-key", scenarioId: "order-status-basic" });

    expect(first).toBeInstanceOf(GroqLlmAdapter);
    expect(first?.name).toBe("groq");
    expect(calls).toHaveLength(0);
    await live.close?.();
  });

  it("gives the error of a failover model from the stream of each other adapter", async () => {
    const live = createRecordLive({ fetchImpl: mockedFetch({}).fetchImpl });

    const others = live.createAdapters({ apiKey: "test-key", scenarioId: "order-status-basic" }).slice(1);

    expect(others.length).toBe(DEFAULT_SESSION_CONFIG.llmModels.length - 1);
    for (const adapter of others) {
      expect(adapter).not.toBeInstanceOf(GroqLlmAdapter);
      expect(adapter.name).toBe(RECORD_NO_FAILOVER_NAME);
      await expect(drain(adapter.stream([], [], new AbortController().signal))).rejects.toThrow(
        "The record run sends no request to a failover model.",
      );
    }
    expect(RECORD_NO_FAILOVER_MESSAGE).toBe("The record run sends no request to a failover model.");
    await live.close?.();
  });

  it("has the pacing real", async () => {
    const live = createRecordLive({ fetchImpl: mockedFetch({}).fetchImpl });

    expect(live.pacing).toBe("real");
    await live.close?.();
  });

  it("reads the remaining requests from the header with a mocked fetch and the key of the run", async () => {
    const { fetchImpl, calls } = mockedFetch({
      "x-ratelimit-limit-requests": "1000",
      "x-ratelimit-remaining-requests": "37",
    });
    const live = createRecordLive({ fetchImpl });

    const remaining = await live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" });

    expect(remaining).toBe(37);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBe("Bearer test-key");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({ model: "qwen/test-model" });
    expect(calls[0]?.hasDispatcher).toBe(true);
    await live.close?.();
  });

  it("rejects the limit read when the response has no rate-limit header", async () => {
    const { fetchImpl, calls } = mockedFetch({});
    const live = createRecordLive({ fetchImpl });

    await expect(live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" })).rejects.toThrow(
      "request-limit headers",
    );
    expect(calls).toHaveLength(1);
    await live.close?.();
  });

  it("resolves close", async () => {
    const live = createRecordLive({ fetchImpl: mockedFetch({}).fetchImpl });

    await expect(live.close?.()).resolves.toBeUndefined();
  });
});

interface SignalCall {
  readonly signal: AbortSignal | undefined;
  readonly abortedAtCall: boolean | undefined;
}

const SIGNAL_TEST_HEADERS: Readonly<Record<string, string>> = {
  "x-ratelimit-limit-requests": "1000",
  "x-ratelimit-remaining-requests": "37",
};

/** A mocked fetch that keeps `init.signal` and answers at once with status 200 and the request-limit headers. */
function signalFetch(): { fetchImpl: GroqFetch; calls: SignalCall[] } {
  const calls: SignalCall[] = [];
  const fetchImpl: GroqFetch = async (_url, init) => {
    calls.push({ signal: init.signal, abortedAtCall: init.signal?.aborted });
    return {
      status: 200,
      headers: { get: (name) => SIGNAL_TEST_HEADERS[name.toLowerCase()] ?? null },
      text: async () => "{}",
    };
  };
  return { fetchImpl, calls };
}

/** A mocked fetch that gives no response. It rejects with `init.signal.reason` when `init.signal` aborts. */
function noResponseFetch(): { fetchImpl: GroqFetch; calls: SignalCall[] } {
  const calls: SignalCall[] = [];
  const fetchImpl: GroqFetch = (_url, init) => {
    calls.push({ signal: init.signal, abortedAtCall: init.signal?.aborted });
    return new Promise((_resolve, reject) => {
      const signal = init.signal;
      if (signal === undefined) {
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  return { fetchImpl, calls };
}

describe("the time limit of the limit read of createRecordLive", () => {
  it("has the default time limit 30000 ms", () => {
    expect(RECORD_LIMIT_READ_TIMEOUT_MS).toBe(30000);
  });

  it("gives an AbortSignal that is not aborted to the fetch of a limit read in time", async () => {
    const { fetchImpl, calls } = signalFetch();
    const live = createRecordLive({ fetchImpl });

    const remaining = await live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" });

    expect(remaining).toBe(37);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.abortedAtCall).toBe(false);
    await live.close?.();
  });

  it("rejects a limit read that gets no response in the time limit, with 1 fetch call", async () => {
    const { fetchImpl, calls } = noResponseFetch();
    const live = createRecordLive({ fetchImpl, limitReadTimeoutMs: 50 });

    const error = await live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("The limit read got no response in 50 ms.");
    expect((error as Error).cause).toBe(calls[0]?.signal?.reason);
    expect(calls).toHaveLength(1);
    await live.close?.();
  });
});
