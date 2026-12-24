import { createServer, type IncomingMessage } from "node:http";
import { Agent } from "undici";
import { describe, expect, it } from "vitest";
import { AdapterError } from "../types.js";
import {
  type GroqFetch,
  type GroqHttpResponse,
  parseGroqRequestLimits,
  readGroqRequestLimits,
} from "./groq.js";

const API_KEY = "test-key";
const MODEL = "test-org/test-model";
const DEFAULT_URL = "https://api.groq.com/openai/v1/chat/completions";
const LIMIT_BODY = {
  model: MODEL,
  messages: [{ role: "user", content: "Reply with OK." }],
  max_completion_tokens: 8,
  stream: false,
};
const OK_BODY = JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] });

/** Headers whose `get` knows only the exact lower-case names, as rule 1 says. */
function strictHeaders(values: Readonly<Record<string, string>>): { get(name: string): string | null } {
  return { get: (name: string) => values[name] ?? null };
}

function rateLimitHeaders(limit: string, remaining: string): Record<string, string> {
  return { "x-ratelimit-limit-requests": limit, "x-ratelimit-remaining-requests": remaining };
}

function response(status: number, headers: Readonly<Record<string, string>>, body: string = OK_BODY): GroqHttpResponse {
  return { status, headers: strictHeaders(headers), text: async () => body };
}

interface FetchCall {
  readonly url: string;
  readonly init: Parameters<GroqFetch>[1];
}

/** A mocked fetch that keeps each call. It rejects like a real fetch when the signal of the call is aborted. */
function mockFetch(respond: () => GroqHttpResponse): { readonly fetchImpl: GroqFetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: GroqFetch = async (url, init) => {
    calls.push({ url, init });
    if (init.signal?.aborted === true) {
      throw new DOMException("This operation was aborted", "AbortError");
    }
    return respond();
  };
  return { fetchImpl, calls };
}

/** Gives the rejection of a promise, or throws if the promise resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (value) => {
      throw new Error(`Expected a rejection, got ${JSON.stringify(value)}`);
    },
    (error: unknown) => error,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function headerOf(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

describe("parseGroqRequestLimits", () => {
  it("reads the limit and the remaining requests from the rate-limit headers", () => {
    expect(parseGroqRequestLimits(strictHeaders(rateLimitHeaders("100", "99")))).toEqual({
      limitRequests: 100,
      remainingRequests: 99,
    });
  });

  it("gives null when a header is absent", () => {
    expect(parseGroqRequestLimits(strictHeaders({}))).toBeNull();
    expect(parseGroqRequestLimits(strictHeaders({ "x-ratelimit-limit-requests": "100" }))).toBeNull();
    expect(parseGroqRequestLimits(strictHeaders({ "x-ratelimit-remaining-requests": "99" }))).toBeNull();
  });

  it.each(["", "12.5", "-1", "abc"])("gives null for the header value %j", (value) => {
    expect(parseGroqRequestLimits(strictHeaders(rateLimitHeaders("100", value)))).toBeNull();
    expect(parseGroqRequestLimits(strictHeaders(rateLimitHeaders(value, "99")))).toBeNull();
  });
});

describe("readGroqRequestLimits with a mocked fetch", () => {
  it("gives the limits of a response with status 200 and sends exactly 1 request", async () => {
    const { fetchImpl, calls } = mockFetch(() => response(200, rateLimitHeaders("100", "99")));

    const limits = await readGroqRequestLimits({ apiKey: API_KEY, model: MODEL, fetchImpl });

    expect(limits).toEqual({ limitRequests: 100, remainingRequests: 99 });
    expect(calls).toHaveLength(1);
  });

  it("sends a POST request with the key and a short chat body to the default URL", async () => {
    const { fetchImpl, calls } = mockFetch(() => response(200, rateLimitHeaders("100", "99")));

    await readGroqRequestLimits({ apiKey: API_KEY, model: MODEL, fetchImpl });

    const call = calls[0];
    expect(call?.url).toBe(DEFAULT_URL);
    expect(call?.init.method).toBe("POST");
    expect(headerOf(call?.init.headers ?? {}, "authorization")).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(call?.init.body ?? "null")).toEqual(LIMIT_BODY);
  });

  it("rejects with the code llm_error when a response with status 200 has no rate-limit header", async () => {
    const { fetchImpl, calls } = mockFetch(() => response(200, {}));

    const error = await rejectionOf(readGroqRequestLimits({ apiKey: API_KEY, model: MODEL, fetchImpl }));

    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe("llm_error");
    expect(messageOf(error)).not.toContain(API_KEY);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [401, "llm_auth_error"],
    [429, "llm_rate_limit"],
  ] as const)("rejects status %i with the code %s after exactly 1 request", async (status, code) => {
    const body = JSON.stringify({ error: { message: `Error of status ${status}.` } });
    const { fetchImpl, calls } = mockFetch(() => response(status, rateLimitHeaders("100", "0"), body));

    const error = await rejectionOf(readGroqRequestLimits({ apiKey: API_KEY, model: MODEL, fetchImpl }));

    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe(code);
    expect(messageOf(error)).not.toContain(API_KEY);
    expect(calls).toHaveLength(1);
  });

  it("rejects with the code llm_network_error when the fetch rejects", async () => {
    const calls: string[] = [];
    const fetchImpl: GroqFetch = async (url) => {
      calls.push(url);
      throw new TypeError("fetch failed");
    };

    const error = await rejectionOf(readGroqRequestLimits({ apiKey: API_KEY, model: MODEL, fetchImpl }));

    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe("llm_network_error");
    expect(messageOf(error)).not.toContain(API_KEY);
    expect(calls).toHaveLength(1);
  });

  it("rejects and sends no second request when the signal is aborted before the call", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetchImpl, calls } = mockFetch(() => response(200, rateLimitHeaders("100", "99")));

    const error = await rejectionOf(
      readGroqRequestLimits({ apiKey: API_KEY, model: MODEL, signal: controller.signal, fetchImpl }),
    );

    expect(error).toBeDefined();
    expect(messageOf(error)).not.toContain(API_KEY);
    expect(calls.length).toBeLessThanOrEqual(1);
  });
});

describe("readGroqRequestLimits with the default fetch", () => {
  it("reads the limits from a local HTTP server", async () => {
    const requests: { method: string | undefined; url: string | undefined; authorization: string | undefined }[] = [];
    const server = createServer((req: IncomingMessage, res) => {
      req.resume();
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
        res.writeHead(200, {
          "content-type": "application/json",
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": "998",
        });
        res.end(OK_BODY);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a numeric listen port");
    }
    const dispatcher = new Agent({ allowH2: false });

    try {
      const limits = await readGroqRequestLimits({
        apiKey: API_KEY,
        model: MODEL,
        baseUrl: `http://127.0.0.1:${address.port}/openai/v1`,
        dispatcher,
      });

      expect(limits).toEqual({ limitRequests: 1000, remainingRequests: 998 });
      expect(requests).toEqual([{ method: "POST", url: "/openai/v1/chat/completions", authorization: `Bearer ${API_KEY}` }]);
    } finally {
      await dispatcher.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
