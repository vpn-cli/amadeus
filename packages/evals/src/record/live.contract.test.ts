import type { GroqFetch } from "@amadeus/server/src/adapters/llm/groq.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import { createRecordLive, RECORD_LIMIT_READ_TIMEOUT_MS } from "./live.js";

/**
 * Contract of the time limit of the limit read of a record run (subtask F1.2 of run 20261224-0400-e7rec).
 * Each limit read uses a mocked fetch, so no test sends a request to a provider or needs a key.
 */

interface SignalCall {
  readonly signal: AbortSignal | undefined;
  readonly abortedAtCall: boolean | undefined;
}

const LIMIT_HEADERS: Readonly<Record<string, string>> = {
  "x-ratelimit-limit-requests": "1000",
  "x-ratelimit-remaining-requests": "37",
};

/** A mocked fetch that answers at once with status 200 and the request-limit headers. */
function answeringFetch(): { fetchImpl: GroqFetch; calls: SignalCall[] } {
  const calls: SignalCall[] = [];
  const fetchImpl: GroqFetch = async (_url, init) => {
    calls.push({ signal: init.signal, abortedAtCall: init.signal?.aborted });
    return {
      status: 200,
      headers: { get: (name) => LIMIT_HEADERS[name.toLowerCase()] ?? null },
      text: async () => "{}",
    };
  };
  return { fetchImpl, calls };
}

/** A mocked fetch that gives no response. It rejects with `init.signal.reason` when `init.signal` aborts. */
function silentFetch(): { fetchImpl: GroqFetch; calls: SignalCall[] } {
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

/** A mocked fetch that rejects at once with a network error that is not an abort. */
function failingFetch(): { fetchImpl: GroqFetch; calls: SignalCall[] } {
  const calls: SignalCall[] = [];
  const fetchImpl: GroqFetch = async (_url, init) => {
    calls.push({ signal: init.signal, abortedAtCall: init.signal?.aborted });
    throw new Error("socket hang up");
  };
  return { fetchImpl, calls };
}

describe("the time limit of the limit read", () => {
  it("has a default time limit of 30000 ms", () => {
    expect(RECORD_LIMIT_READ_TIMEOUT_MS).toBe(30000);
  });

  it("gives an AbortSignal that is not aborted to the fetch of a normal limit read", async () => {
    const { fetchImpl, calls } = answeringFetch();
    const live = createRecordLive({ fetchImpl });

    const remaining = await live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" });

    expect(remaining).toBe(37);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.abortedAtCall).toBe(false);
    await live.close?.();
  });

  it("gives a new signal to the fetch of each limit read", async () => {
    const { fetchImpl, calls } = answeringFetch();
    const live = createRecordLive({ fetchImpl, limitReadTimeoutMs: 5000 });

    await expect(live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" })).resolves.toBe(37);
    await expect(live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" })).resolves.toBe(37);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]?.signal).not.toBe(calls[0]?.signal);
    expect(calls[1]?.abortedAtCall).toBe(false);
    await live.close?.();
  });

  it("rejects a limit read with no response after the time limit, with no second try", async () => {
    const { fetchImpl, calls } = silentFetch();
    const live = createRecordLive({ fetchImpl, limitReadTimeoutMs: 50 });

    const error = await live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("The limit read got no response in 50 ms.");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(true);
    expect((error as Error).cause).toBe(calls[0]?.signal?.reason);
    await live.close?.();
  });

  it("gives the time limit in digits in the message of a different time limit", async () => {
    const { fetchImpl, calls } = silentFetch();
    const live = createRecordLive({ fetchImpl, limitReadTimeoutMs: 120 });

    await expect(live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" })).rejects.toThrow(
      /^The limit read got no response in 120 ms\.$/,
    );
    expect(calls).toHaveLength(1);
    await live.close?.();
  });

  it("gives a network error of the limit read to the caller with no change", async () => {
    const { fetchImpl, calls } = failingFetch();
    const live = createRecordLive({ fetchImpl, limitReadTimeoutMs: 5000 });

    const error = await live.readRemainingRequests({ apiKey: "test-key", model: "qwen/test-model" }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(AdapterError);
    expect((error as Error).message).toBe("socket hang up");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    await live.close?.();
  });
});
