// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_DATA_PATHS,
  buildSessionDataUrl,
  createSessionDataFetcher,
  type SessionDataPath,
} from "./session-data.js";

const ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";

describe("buildSessionDataUrl", () => {
  it("has the 5 data paths in the order of the plan", () => {
    expect(SESSION_DATA_PATHS).toEqual(["", "/record", "/record/mic.wav", "/record/agent.wav", "/cost"]);
  });

  it("gives the URL of the cost path with no token and with the encoded token", () => {
    expect(buildSessionDataUrl(ID, "/cost", null)).toBe(`/sessions/${ID}/cost`);
    expect(buildSessionDataUrl(ID, "/cost", TOKEN)).toBe(`/sessions/${ID}/cost?token=${ENCODED_TOKEN}`);
  });

  it.each([
    ["", `/sessions/${ID}`],
    ["/record", `/sessions/${ID}/record`],
    ["/record/mic.wav", `/sessions/${ID}/record/mic.wav`],
    ["/record/agent.wav", `/sessions/${ID}/record/agent.wav`],
  ] as const)("gives the URL of path %j with no token", (path, expected) => {
    expect(buildSessionDataUrl(ID, path, null)).toBe(expected);
  });

  it.each([
    ["", `/sessions/${ID}?token=${ENCODED_TOKEN}`],
    ["/record", `/sessions/${ID}/record?token=${ENCODED_TOKEN}`],
    ["/record/mic.wav", `/sessions/${ID}/record/mic.wav?token=${ENCODED_TOKEN}`],
    ["/record/agent.wav", `/sessions/${ID}/record/agent.wav?token=${ENCODED_TOKEN}`],
  ] as const)("gives the URL of path %j with the encoded token", (path, expected) => {
    expect(buildSessionDataUrl(ID, path, TOKEN)).toBe(expected);
  });

  it("encodes the session ID", () => {
    expect(buildSessionDataUrl("a b/c", "", null)).toBe("/sessions/a%20b%2Fc");
  });
});

describe("createSessionDataFetcher", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls fetch one time with the URL and an object equal to { signal }, and gives the response", async () => {
    const response = { status: 200, json: async () => ({}), blob: async () => new Blob() };
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    const fetcher = createSessionDataFetcher(ID, TOKEN);
    const signal = new AbortController().signal;

    const result = await fetcher("/record", signal);

    expect(result).toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const args = fetchMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(2);
    expect(args[0]).toBe(`/sessions/${ID}/record?token=${ENCODED_TOKEN}`);
    expect(args[1]).toEqual({ signal });
    expect((args[1] as { signal: AbortSignal }).signal).toBe(signal);
  });

  it("sends each of the 5 paths with no query when the token is null", async () => {
    const fetchMock = vi.fn(async () => ({ status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const fetcher = createSessionDataFetcher(ID, null);
    const signal = new AbortController().signal;
    for (const path of SESSION_DATA_PATHS) {
      await fetcher(path, signal);
    }
    expect(fetchMock.mock.calls.map((c) => (c as unknown[])[0])).toEqual(
      SESSION_DATA_PATHS.map((p: SessionDataPath) => `/sessions/${ID}${p}`),
    );
  });

  it("sends the cost path with the encoded token and the given signal", async () => {
    const fetchMock = vi.fn(async () => ({ status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;

    await createSessionDataFetcher(ID, TOKEN)("/cost", signal);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const args = fetchMock.mock.calls[0] as unknown[];
    expect(args[0]).toBe(`/sessions/${ID}/cost?token=${ENCODED_TOKEN}`);
    expect((args[1] as { signal: AbortSignal }).signal).toBe(signal);
  });

  it("reads the global fetch at the time of each call", async () => {
    const early = vi.fn(async () => ({ status: 500 }));
    vi.stubGlobal("fetch", early);
    const fetcher = createSessionDataFetcher(ID, null);
    const late = vi.fn(async () => ({ status: 200 }));
    vi.stubGlobal("fetch", late);

    await fetcher("", new AbortController().signal);

    expect(early).not.toHaveBeenCalled();
    expect(late).toHaveBeenCalledTimes(1);
    expect((late.mock.calls[0] as unknown[])[0]).toBe(`/sessions/${ID}`);
  });

  it("has no own property, so the token is not readable from the function object", () => {
    const fetcher = createSessionDataFetcher(ID, TOKEN);
    expect(Object.keys(fetcher)).toEqual([]);
  });
});
