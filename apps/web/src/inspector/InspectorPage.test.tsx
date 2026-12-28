import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionDataFetcher } from "../call/session-data.js";
import {
  INSPECTOR_EMPTY_SESSION,
  INSPECTOR_RECORD,
  INSPECTOR_RECORD_TIMELINE,
  INSPECTOR_RECORD_TRUNCATED,
  INSPECTOR_SESSION,
  INSPECTOR_SESSION_ID,
} from "./fixtures.js";
import { formatJson } from "./format.js";
import { InspectorPage } from "./InspectorPage.js";
import type { ObjectUrlPort } from "./useInspectorData.js";

const ID = INSPECTOR_SESSION_ID;
const EMPTY_ID = INSPECTOR_EMPTY_SESSION.session.id;
const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";
const CLOSE_LABEL = "Back to the call";
const MIC = new Blob(["mic"], { type: "audio/wav" });
const AGENT = new Blob(["agent"], { type: "audio/wav" });

type Suffix = "" | "/record" | "/record/mic.wav" | "/record/agent.wav";
type Answer =
  | { readonly status: number; readonly body?: unknown; readonly blob?: Blob }
  | "pending"
  | "reject";

/** Stubs the global fetch. Each path suffix has a queue of answers; the last answer repeats. */
function stubFetch(routes: Partial<Record<Suffix, Answer[]>>) {
  const used = new Map<string, number>();
  const fetchMock = vi.fn((input: unknown) => {
    const url = String(input);
    const match = /^\/sessions\/[^/?]+((?:\/[^?]*)?)(?:\?.*)?$/.exec(url);
    const suffix = (match?.[1] ?? "") as Suffix;
    const queue = routes[suffix];
    if (match === null || queue === undefined || queue.length === 0) {
      return Promise.reject(new TypeError(`unexpected URL ${url}`));
    }
    const index = Math.min(used.get(suffix) ?? 0, queue.length - 1);
    used.set(suffix, (used.get(suffix) ?? 0) + 1);
    const answer = queue[index] as Answer;
    if (answer === "pending") {
      return new Promise<never>(() => {});
    }
    if (answer === "reject") {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    return Promise.resolve({
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      json: async () => answer.body ?? null,
      blob: async () => answer.blob ?? new Blob(),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));
  return { fetchMock, urls };
}

const SESSION_OK: Answer = { status: 200, body: INSPECTOR_SESSION };
const NOT_FOUND: Answer = { status: 404, body: { error: "not_found" } };
const FULL_RECORD: Partial<Record<Suffix, Answer[]>> = {
  "": [SESSION_OK],
  "/record": [{ status: 200, body: INSPECTOR_RECORD }],
  "/record/mic.wav": [{ status: 200, blob: MIC }],
  "/record/agent.wav": [{ status: 200, blob: AGENT }],
};

function fakePort() {
  const create = vi.fn((blob: Blob) => (blob === MIC ? "blob:mic" : blob === AGENT ? "blob:agent" : "blob:other"));
  const revoke = vi.fn<(url: string) => void>();
  const port: ObjectUrlPort = { create, revoke };
  return { port, create, revoke };
}

function renderPage(sessionId: string, options: { token?: string | null; port?: ObjectUrlPort } = {}) {
  const onClose = vi.fn();
  const fetcher = createSessionDataFetcher(sessionId, options.token ?? null);
  const port = options.port ?? fakePort().port;
  const view = render(
    <InspectorPage sessionId={sessionId} fetcher={fetcher} onClose={onClose} closeLabel={CLOSE_LABEL} objectUrls={port} />,
  );
  return { ...view, onClose };
}

function all(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function one(root: ParentNode, testId: string): HTMLElement {
  const found = all(root, testId);
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function textOf(root: ParentNode, testId: string): string {
  return (one(root, testId).textContent ?? "").trim();
}

function page(): HTMLElement {
  return one(document, "inspector-page");
}

function turn(id: number): HTMLElement {
  const found = all(document, "inspector-turn").filter((t) => t.getAttribute("data-turn-id") === String(id));
  expect(found, `exactly 1 turn with data-turn-id ${id}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

async function waitForState(state: string): Promise<void> {
  await waitFor(() => expect(page().getAttribute("data-state")).toBe(state));
}

/** Waits until the page sent the request of the suffix, and lets the answer settle. */
async function waitForRequest(urls: () => string[], suffix: Suffix): Promise<void> {
  await waitFor(() => expect(urls().some((u) => u.split("?")[0]!.endsWith(`/sessions/${ID}${suffix}`))).toBe(true));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

function expectFrame(sessionId: string): void {
  const headings = Array.from(document.querySelectorAll("h1"));
  expect(headings).toHaveLength(1);
  expect((headings[0]?.textContent ?? "").trim()).toBe("Call inspector");
  const close = one(document, "inspector-close-btn");
  expect(close.tagName).toBe("BUTTON");
  expect(close.getAttribute("type")).toBe("button");
  expect((close.textContent ?? "").trim()).toBe(CLOSE_LABEL);
  expect(textOf(document, "inspector-session-id")).toBe(sessionId);
}

const STATE_IDS = ["inspector-loading", "inspector-malformed-id", "inspector-not-found", "inspector-load-error"];

function expectOnlyStateElement(testId: string | null): void {
  for (const id of STATE_IDS) {
    expect(all(document, id), id).toHaveLength(id === testId ? 1 : 0);
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("InspectorPage: states of the load", () => {
  it("shows the loading state while the load is in progress", () => {
    stubFetch({ "": ["pending"] });
    renderPage(ID);
    expect(page().getAttribute("data-state")).toBe("loading");
    const loading = one(document, "inspector-loading");
    expect(loading.getAttribute("role")).toBe("status");
    expect(loading.textContent).toContain("Loading the call");
    expectOnlyStateElement("inspector-loading");
    expect(all(document, "inspector-turn")).toHaveLength(0);
    expectFrame(ID);
  });

  it("shows the not-found state when the session is not found (HTTP 404)", async () => {
    stubFetch({ "": [NOT_FOUND] });
    renderPage(ID);
    await waitForState("not_found");
    expect(one(document, "inspector-not-found").textContent).toContain("No saved call");
    expectOnlyStateElement("inspector-not-found");
    expect(all(document, "inspector-turn")).toHaveLength(0);
    expect(document.querySelectorAll("audio")).toHaveLength(0);
    expectFrame(ID);
  });

  it("shows the malformed state and sends no request when the session ID is malformed", async () => {
    const { fetchMock } = stubFetch(FULL_RECORD);
    renderPage("abc");
    await waitForState("malformed_id");
    expect(one(document, "inspector-malformed-id").textContent).toContain("not a valid session ID");
    expectOnlyStateElement("inspector-malformed-id");
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(all(document, "inspector-turn")).toHaveLength(0);
    expectFrame("abc");
  });

  it("shows the malformed state when the session ID is malformed for the server (HTTP 400)", async () => {
    stubFetch({ "": [{ status: 400, body: { error: "bad_request" } }] });
    renderPage(ID);
    await waitForState("malformed_id");
    expectOnlyStateElement("inspector-malformed-id");
    expectFrame(ID);
  });

  it("shows the error state and a retry when the server gives an error (HTTP 500)", async () => {
    const { urls } = stubFetch({ "": [{ status: 500, body: { error: "x" } }, SESSION_OK], "/record": [NOT_FOUND] });
    renderPage(ID);
    await waitForState("error");
    const error = one(document, "inspector-load-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toContain("The server gave an error (HTTP 500).");
    expectOnlyStateElement("inspector-load-error");
    expect(all(document, "inspector-turn")).toHaveLength(0);
    expectFrame(ID);
    const retry = one(document, "inspector-retry-btn");
    expect(retry.tagName).toBe("BUTTON");
    expect(retry.getAttribute("type")).toBe("button");
    expect((retry.textContent ?? "").trim()).toBe("Try again");

    fireEvent.click(retry);

    await waitForState("loaded");
    expect(urls().filter((u) => u === `/sessions/${ID}`)).toHaveLength(2);
    expect(all(document, "inspector-turn")).toHaveLength(6);
    expectOnlyStateElement(null);
    expect(all(document, "inspector-retry-btn")).toHaveLength(0);
  });

  it("shows 'The server did not answer.' when the server gives an error with no answer (rejected fetch)", async () => {
    stubFetch({ "": ["reject"] });
    renderPage(ID);
    await waitForState("error");
    expect(one(document, "inspector-load-error").textContent).toContain("The server did not answer.");
    expectFrame(ID);
  });

  it("names the session token when the server gives an error with HTTP 401", async () => {
    stubFetch({ "": [{ status: 401, body: { error: "invalid_session_token" } }] });
    renderPage(ID);
    await waitForState("error");
    expect(one(document, "inspector-load-error").textContent).toContain("session token");
    expect(document.querySelectorAll("audio")).toHaveLength(0);
  });
});

describe("InspectorPage: a loaded call with no audio record (HTTP 404 on /record)", () => {
  async function renderLoaded() {
    const stub = stubFetch({ "": [SESSION_OK], "/record": [NOT_FOUND] });
    const view = renderPage(ID);
    await waitForState("loaded");
    await waitForRequest(stub.urls, "/record");
    return { ...stub, ...view };
  }

  it("shows the call info and no element of an other state", async () => {
    await renderLoaded();
    expectFrame(ID);
    expectOnlyStateElement(null);
    const info = one(document, "inspector-call-info");
    expect(textOf(info, "inspector-started")).toBe("2026-01-01T00:00:00.000Z");
    expect(textOf(info, "inspector-duration")).toBe("1:05.4");
    expect(textOf(info, "inspector-end-reason")).toBe("user_end_call");
    expect(textOf(info, "inspector-timezone")).toBe("Europe/Berlin");
    expect(textOf(info, "inspector-turn-count")).toBe("6");
    expect(all(document, "inspector-empty")).toHaveLength(0);
  });

  it("shows the 6 turns with their outcome, title, total, provider and texts", async () => {
    await renderLoaded();
    const turns = all(document, "inspector-turn");
    expect(turns.map((t) => t.getAttribute("data-turn-id"))).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(turns.map((t) => t.getAttribute("data-outcome"))).toEqual(["ok", "ok", "interrupted", "failed", "aborted", "unknown"]);
    expect(turns.map((t) => t.getAttribute("data-interrupted"))).toEqual(["false", "false", "true", "false", "false", "false"]);
    expect(turns.map((t) => textOf(t, "inspector-turn-title"))).toEqual(["Turn 1", "Turn 2", "Turn 3", "Turn 4", "Turn 5", "Turn 6"]);
    expect(turns.map((t) => textOf(t, "inspector-outcome"))).toEqual(["ok", "ok", "interrupted", "failed", "aborted", "unknown"]);

    expect(textOf(turn(1), "inspector-total")).toBe("1191.0 ms");
    expect(textOf(turn(2), "inspector-total")).toBe("1473.5 ms");
    expect(textOf(turn(3), "inspector-total")).toBe("916.0 ms");
    for (const id of [4, 5, 6]) {
      expect(all(turn(id), "inspector-total"), `turn ${id}`).toHaveLength(0);
    }

    expect(textOf(turn(1), "inspector-provider")).toBe("fake:plain-model");
    expect(textOf(turn(2), "inspector-provider")).toBe("fake:tool-model");
    expect(textOf(turn(3), "inspector-provider")).toBe("fake:plain-model");
    for (const id of [4, 5, 6]) {
      expect(all(turn(id), "inspector-provider"), `turn ${id}`).toHaveLength(0);
    }

    const texts: Array<[number, string, string, string]> = [
      [1, "Is the shop open today?", "Yes. The shop is open until 6 pm.", "reply"],
      [2, "Where is order 1042?", "Order 1042 is on its way. It arrives on Friday.", "reply"],
      [3, "What is the return policy?", "You can return an item in 30 days. The item must be unused. We pay the return shipping.", "reply"],
      [4, "Send me the invoice.", "Sorry, I had a problem. Please say that again.", "clip"],
      [5, "No user text", "No agent text", "none"],
      [6, "No user text", "No agent text", "none"],
    ];
    for (const [id, user, agent, kind] of texts) {
      expect(textOf(turn(id), "inspector-user-text"), `turn ${id}`).toBe(user);
      expect(textOf(turn(id), "inspector-agent-text"), `turn ${id}`).toBe(agent);
      expect(one(turn(id), "inspector-agent-text").getAttribute("data-kind"), `turn ${id}`).toBe(kind);
    }
  });

  it("shows the tool calls of turn 2 with name, ok, duration, arguments and result", async () => {
    await renderLoaded();
    const calls = all(turn(2), "inspector-tool-call");
    expect(calls).toHaveLength(2);
    const [first, second] = calls as [HTMLElement, HTMLElement];
    expect(textOf(first, "tool-name")).toBe("get_order_status");
    expect(first.getAttribute("data-ok")).toBe("true");
    expect(textOf(first, "tool-ok")).toBe("ok");
    expect(textOf(first, "tool-duration")).toBe("12.5 ms");
    expect(one(first, "tool-args").tagName).toBe("PRE");
    expect(one(first, "tool-args").textContent).toBe(formatJson({ order_id: "1042" }));
    expect(one(first, "tool-result").tagName).toBe("PRE");
    expect(one(first, "tool-result").textContent).toBe(formatJson({ order_id: "1042", status: "shipped", eta: "Friday" }));
    expect(textOf(second, "tool-name")).toBe("search_help");
    expect(second.getAttribute("data-ok")).toBe("false");
    expect(textOf(second, "tool-ok")).toBe("failed");
    expect(textOf(second, "tool-duration")).toBe("3000.0 ms");
    expect(one(second, "tool-args").textContent).toBe(formatJson({ query: "delivery times" }));
    expect(one(second, "tool-result").textContent).toBe(formatJson({ error: "timeout" }));
    for (const id of [1, 3, 4, 5, 6]) {
      expect(all(turn(id), "inspector-tool-call"), `turn ${id}`).toHaveLength(0);
    }
  });

  it("shows the spoken text and played_ms of the interrupted turn 3", async () => {
    await renderLoaded();
    const t3 = turn(3);
    expect(textOf(t3, "inspector-interrupted-badge")).toBe("Interrupted");
    const heard = one(t3, "inspector-heard");
    expect(textOf(heard, "inspector-spoken-text")).toBe("You can return an item in 30 days.");
    expect(textOf(heard, "inspector-played-ms")).toBe("1840.0 ms");
    expect(textOf(heard, "inspector-heard-estimated")).toBe("estimated");
    for (const id of [1, 2, 4, 5, 6]) {
      expect(all(turn(id), "inspector-heard"), `turn ${id}`).toHaveLength(0);
      expect(all(turn(id), "inspector-interrupted-badge"), `turn ${id}`).toHaveLength(0);
    }
  });

  it("shows the errors of each turn and the errors of the call", async () => {
    await renderLoaded();
    const e4 = one(turn(4), "inspector-error");
    expect(e4.getAttribute("data-recoverable")).toBe("true");
    expect(textOf(e4, "error-stage")).toBe("llm");
    expect(textOf(e4, "error-code")).toBe("llm_timeout");
    expect(textOf(e4, "error-message")).toBe("The LLM gave no token in 4000 ms.");
    expect(textOf(e4, "error-recoverable")).toBe("recoverable");
    expect(textOf(e4, "error-time")).toBe("+0:41.0");

    const e6 = one(turn(6), "inspector-error");
    expect(e6.getAttribute("data-recoverable")).toBe("false");
    expect(textOf(e6, "error-stage")).toBe("stt");
    expect(textOf(e6, "error-code")).toBe("stt_closed");
    expect(textOf(e6, "error-message")).toBe("The STT session closed.");
    expect(textOf(e6, "error-recoverable")).toBe("not recoverable");
    expect(textOf(e6, "error-time")).toBe("+1:00.0");

    for (const id of [1, 2, 3, 5]) {
      expect(all(turn(id), "inspector-error"), `turn ${id}`).toHaveLength(0);
    }

    const callErrors = one(document, "inspector-call-errors");
    expect(callErrors.closest('[data-testid="inspector-turn"]')).toBeNull();
    const e = one(callErrors, "inspector-error");
    expect(textOf(e, "error-stage")).toBe("ws");
    expect(textOf(e, "error-code")).toBe("slow_client");
    expect(textOf(e, "error-message")).toBe("The client read the audio too slowly.");
    expect(textOf(e, "error-time")).toBe("+0:50.0");
    expect(all(document, "inspector-error")).toHaveLength(3);
  });

  it("shows the timeline of each turn", async () => {
    await renderLoaded();
    const counts = [1, 2, 3, 4].map((id) => all(one(turn(id), "inspector-timeline"), "waterfall-bar").length);
    expect(counts).toEqual([6, 8, 7, 2]);
    expect(textOf(one(turn(5), "inspector-timeline"), "inspector-timeline-empty")).toBe("No stage times");
    expect(all(turn(5), "waterfall-bar")).toHaveLength(0);
    expect(textOf(one(turn(6), "inspector-timeline"), "inspector-timeline-none")).toBe("No stored metrics");
    expect(all(turn(6), "waterfall-bar")).toHaveLength(0);
  });

  it("shows no player, no replay error and no replay control when /record gives 404", async () => {
    await renderLoaded();
    expect(page().getAttribute("data-state")).toBe("loaded");
    for (const id of ["call-replay", "replay-error", "replay-turn-mic", "replay-turn-agent", "replay-mic-range", "replay-agent-range", "replay-played-end"]) {
      expect(all(document, id), id).toHaveLength(0);
    }
    expect(document.querySelectorAll("audio")).toHaveLength(0);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});

describe("InspectorPage: an empty call", () => {
  it("shows 'No turns recorded' and 'not ended' for a call with no turn", async () => {
    const { urls } = stubFetch({ "": [{ status: 200, body: INSPECTOR_EMPTY_SESSION }], "/record": [NOT_FOUND] });
    renderPage(EMPTY_ID);
    await waitForState("loaded");
    await waitFor(() => expect(urls().some((u) => u.endsWith("/record"))).toBe(true));
    expect(textOf(document, "inspector-empty")).toBe("No turns recorded");
    expect(all(document, "inspector-turn")).toHaveLength(0);
    expect(textOf(document, "inspector-duration")).toBe("not ended");
    expect(textOf(document, "inspector-end-reason")).toBe("not ended");
    expect(textOf(document, "inspector-turn-count")).toBe("0");
    expect(all(document, "inspector-call-errors")).toHaveLength(0);
  });
});

describe("InspectorPage: audio replay", () => {
  async function renderReady(routes: Partial<Record<Suffix, Answer[]>> = FULL_RECORD) {
    const stub = stubFetch(routes);
    const port = fakePort();
    const view = renderPage(ID, { port: port.port });
    await waitFor(() => expect(all(document, "call-replay")).toHaveLength(1));
    return { ...stub, ...view, ...port };
  }

  it("shows the 2 players and the replay controls of each turn", async () => {
    await renderReady();
    const mic = one(document, "replay-audio-mic");
    const agent = one(document, "replay-audio-agent");
    expect(mic.tagName).toBe("AUDIO");
    expect(agent.tagName).toBe("AUDIO");
    expect(mic.getAttribute("src")).toBe("blob:mic");
    expect(agent.getAttribute("src")).toBe("blob:agent");
    expect(mic.hasAttribute("controls")).toBe(true);
    expect(agent.hasAttribute("controls")).toBe(true);
    expect(mic.getAttribute("preload")).toBe("metadata");
    expect(agent.getAttribute("preload")).toBe("metadata");
    expect(mic.getAttribute("aria-label")).toBe("Caller audio");
    expect(agent.getAttribute("aria-label")).toBe("Agent audio");
    expect(document.querySelectorAll("audio")).toHaveLength(2);

    const replay = one(document, "call-replay");
    expect(textOf(replay, "replay-status")).toBe("complete");
    expect(textOf(replay, "replay-mic-duration")).toBe("1:05.0");
    expect(textOf(replay, "replay-agent-duration")).toBe("0:15.4");
    expect(replay.closest('[data-testid="inspector-turn"]')).toBeNull();

    const micButton = one(turn(2), "replay-turn-mic");
    expect(micButton.tagName).toBe("BUTTON");
    expect(micButton.getAttribute("type")).toBe("button");
    expect((micButton.textContent ?? "").trim()).toBe("Play caller audio");
    const agentButton = one(turn(2), "replay-turn-agent");
    expect(agentButton.tagName).toBe("BUTTON");
    expect(agentButton.getAttribute("type")).toBe("button");
    expect((agentButton.textContent ?? "").trim()).toBe("Play agent audio");
    expect(textOf(turn(2), "replay-mic-range")).toBe("0:10.0 to 0:11.9");
    expect(textOf(turn(2), "replay-agent-range")).toBe("0:02.6 to 0:07.1");
    expect(one(turn(3), "replay-played-end").textContent).toContain("0:08.9");
    for (const id of [1, 2, 4, 5, 6]) {
      expect(all(turn(id), "replay-played-end"), `turn ${id}`).toHaveLength(0);
    }

    expect(all(turn(5), "replay-turn-mic")).toHaveLength(1);
    expect(all(turn(5), "replay-turn-agent")).toHaveLength(0);
    for (const id of ["replay-turn-mic", "replay-turn-agent", "replay-mic-range", "replay-agent-range", "replay-played-end"]) {
      expect(all(turn(6), id), id).toHaveLength(0);
    }
    expect(all(document, "replay-error")).toHaveLength(0);
  });

  it("can go to the start of a turn in the caller file and in the agent file", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    await renderReady();
    const mic = one(document, "replay-audio-mic") as HTMLAudioElement;
    const agent = one(document, "replay-audio-agent") as HTMLAudioElement;

    fireEvent.click(one(turn(2), "replay-turn-mic"));

    expect(mic.currentTime).toBe(10);
    expect(play.mock.contexts).toEqual([mic]);
    expect(pause.mock.contexts).toContain(agent);
    expect(pause.mock.contexts).not.toContain(mic);

    play.mockClear();
    pause.mockClear();
    fireEvent.click(one(turn(3), "replay-turn-agent"));

    expect(agent.currentTime).toBe(7.1);
    expect(play.mock.contexts).toEqual([agent]);
    expect(pause.mock.contexts).toContain(mic);
    expect(pause.mock.contexts).not.toContain(agent);
  });

  it("shows the stop reason of a truncated record", async () => {
    await renderReady({ ...FULL_RECORD, "/record": [{ status: 200, body: INSPECTOR_RECORD_TRUNCATED }] });
    expect(textOf(document, "replay-status")).toBe("truncated (queue_overflow)");
  });

  it("shows a replay error and keeps the turns when /record gives HTTP 500", async () => {
    stubFetch({ ...FULL_RECORD, "/record": [{ status: 500, body: { error: "x" } }] });
    renderPage(ID);
    await waitFor(() => expect(all(document, "replay-error")).toHaveLength(1));
    const error = one(document, "replay-error");
    expect(error.getAttribute("role")).toBe("status");
    expect(error.textContent).toContain("The audio record did not load (HTTP 500).");
    expect(page().getAttribute("data-state")).toBe("loaded");
    expect(all(document, "inspector-turn")).toHaveLength(6);
    expect(document.querySelectorAll("audio")).toHaveLength(0);
    expect(all(document, "call-replay")).toHaveLength(0);
    expect(all(document, "replay-turn-mic")).toHaveLength(0);
    expect(all(document, "replay-turn-agent")).toHaveLength(0);
  });

  it("revokes the 2 object URLs at unmount", async () => {
    const { unmount, revoke } = await renderReady();
    expect(revoke).not.toHaveBeenCalled();
    unmount();
    expect(revoke.mock.calls.map((c) => c[0]).sort()).toEqual(["blob:agent", "blob:mic"]);
  });
});

describe("InspectorPage: one time line for the 2 files (agent_at_mic_ms)", () => {
  const TIMELINE_RECORD: Partial<Record<Suffix, Answer[]>> = {
    ...FULL_RECORD,
    "/record": [{ status: 200, body: INSPECTOR_RECORD_TIMELINE }],
  };
  /** INSPECTOR_RECORD with agent_at_mic_ms null for each turn. */
  const NULL_TIMELINE_RECORD: Partial<Record<Suffix, Answer[]>> = {
    ...FULL_RECORD,
    "/record": [
      {
        status: 200,
        body: { ...INSPECTOR_RECORD, turns: INSPECTOR_RECORD.turns.map((t) => ({ ...t, agent_at_mic_ms: null })) },
      },
    ],
  };
  const OLD_NOTE = "The 2 files have separate time lines. The buttons of a turn play its part of one file.";
  const NEW_NOTE =
    "The 2 files have separate time lines. The button Play the turn on one time line plays the 2 files of a turn together.";

  async function renderReady(routes: Partial<Record<Suffix, Answer[]>>) {
    const stub = stubFetch(routes);
    const view = renderPage(ID);
    await waitFor(() => expect(all(document, "call-replay")).toHaveLength(1));
    return { ...stub, ...view };
  }

  function note(): string {
    const paragraphs = Array.from(one(document, "call-replay").querySelectorAll("p"));
    return (paragraphs[paragraphs.length - 1]?.textContent ?? "").trim();
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows no replay-turn-both for an old file with no agent_at_mic_ms (INSPECTOR_RECORD)", async () => {
    await renderReady(FULL_RECORD);
    expect(all(document, "replay-turn-both")).toHaveLength(0);
    expect(all(document, "replay-both-start")).toHaveLength(0);
    expect(note()).toBe(OLD_NOTE);
    expect(all(turn(2), "replay-turn-mic")).toHaveLength(1);
    expect(all(turn(2), "replay-turn-agent")).toHaveLength(1);
  });

  it("shows no replay-turn-both when agent_at_mic_ms is null for each turn", async () => {
    await renderReady(NULL_TIMELINE_RECORD);
    expect(all(document, "replay-turn-both")).toHaveLength(0);
    expect(all(document, "replay-both-start")).toHaveLength(0);
    expect(note()).toBe(OLD_NOTE);
    expect(all(turn(2), "replay-turn-mic")).toHaveLength(1);
    expect(all(turn(2), "replay-turn-agent")).toHaveLength(1);
  });

  it("shows 1 replay-turn-both in each of turns 1 to 4 and 0 in turns 5 and 6 when agent_at_mic_ms is set", async () => {
    await renderReady(TIMELINE_RECORD);
    for (const id of [1, 2, 3, 4]) {
      expect(all(turn(id), "replay-turn-both"), `turn ${id}`).toHaveLength(1);
    }
    for (const id of [5, 6]) {
      expect(all(turn(id), "replay-turn-both"), `turn ${id}`).toHaveLength(0);
      expect(all(turn(id), "replay-both-start"), `turn ${id}`).toHaveLength(0);
    }
    expect(all(document, "replay-turn-both")).toHaveLength(4);

    const button = one(turn(1), "replay-turn-both");
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Play caller and agent audio of turn 1 on one time line");
    expect((button.textContent ?? "").trim()).toBe("Play the turn on one time line");
    expect(textOf(turn(1), "replay-both-start")).toBe("Agent starts at 0:05.6 in the caller file");
    expect(textOf(turn(2), "replay-both-start")).toBe("Agent starts at 0:12.5 in the caller file");
    expect(textOf(turn(3), "replay-both-start")).toBe("Agent starts at 0:20.4 in the caller file");
    expect(textOf(turn(4), "replay-both-start")).toBe("Agent starts at 0:39.8 in the caller file");
    expect(note()).toBe(NEW_NOTE);

    expect(textOf(turn(2), "replay-mic-range")).toBe("0:10.0 to 0:11.9");
    expect(textOf(turn(2), "replay-agent-range")).toBe("0:02.6 to 0:07.1");
    expect(one(turn(3), "replay-played-end").textContent).toContain("0:08.9");
  });

  it("plays the caller file of turn 2 from 10 s and starts the agent file at 2.6 s after 2500 ms", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    await renderReady(TIMELINE_RECORD);
    const mic = one(document, "replay-audio-mic") as HTMLAudioElement;
    const agent = one(document, "replay-audio-agent") as HTMLAudioElement;
    vi.useFakeTimers();

    fireEvent.click(one(turn(2), "replay-turn-both"));

    expect(mic.currentTime).toBe(10);
    expect(play.mock.contexts).toEqual([mic]);
    expect(pause.mock.contexts).toContain(agent);

    vi.advanceTimersByTime(2499);
    expect(play.mock.contexts).toEqual([mic]);
    vi.advanceTimersByTime(101);
    expect(agent.currentTime).toBe(2.6);
    expect(play.mock.contexts).toEqual([mic, agent]);

    pause.mockClear();
    vi.advanceTimersByTime(4400 - 1);
    expect(pause.mock.contexts).not.toContain(agent);
    vi.advanceTimersByTime(1);
    expect(pause.mock.contexts).toEqual([agent]);
  });

  it("cancels the pending agent start on a click of replay-turn-mic before the delay", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    await renderReady(TIMELINE_RECORD);
    const mic = one(document, "replay-audio-mic") as HTMLAudioElement;
    const agent = one(document, "replay-audio-agent") as HTMLAudioElement;
    vi.useFakeTimers();

    fireEvent.click(one(turn(2), "replay-turn-both"));
    vi.advanceTimersByTime(1000);
    fireEvent.click(one(turn(2), "replay-turn-mic"));
    vi.advanceTimersByTime(60000);

    expect(mic.currentTime).toBe(10);
    expect(play.mock.contexts).toEqual([mic, mic]);
    expect(play.mock.contexts).not.toContain(agent);
  });

  it("cancels the pending agent start at unmount", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const { unmount } = await renderReady(TIMELINE_RECORD);
    const mic = one(document, "replay-audio-mic") as HTMLAudioElement;
    vi.useFakeTimers();

    fireEvent.click(one(turn(3), "replay-turn-both"));
    unmount();
    vi.advanceTimersByTime(60000);

    expect(play.mock.contexts).toEqual([mic]);
  });
});

describe("InspectorPage: close, token and safe text", () => {
  it("calls onClose one time on a click of the close button", async () => {
    stubFetch({ "": [NOT_FOUND] });
    const { onClose } = renderPage(ID);
    await waitForState("not_found");
    fireEvent.click(one(document, "inspector-close-btn"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(textOf(document, "inspector-close-btn")).toBe(CLOSE_LABEL);
  });

  it("sends the token in each of the 5 requests and does not show it", async () => {
    const { urls } = stubFetch(FULL_RECORD);
    renderPage(ID, { token: TOKEN });
    await waitFor(() => expect(all(document, "call-replay")).toHaveLength(1));
    expect(urls()).toHaveLength(5);
    for (const url of urls()) {
      expect(url.endsWith(`?token=${ENCODED_TOKEN}`), url).toBe(true);
    }
    expect(urls().map((u) => u.split("?")[0])).toEqual([
      `/sessions/${ID}`,
      `/sessions/${ID}/cost`,
      `/sessions/${ID}/record`,
      `/sessions/${ID}/record/mic.wav`,
      `/sessions/${ID}/record/agent.wav`,
    ]);
    const html = document.body.innerHTML;
    const text = document.body.textContent ?? "";
    for (const secret of [TOKEN, ENCODED_TOKEN, "Ab+c/d=e", "Ab%2Bc"]) {
      expect(html.includes(secret), secret).toBe(false);
      expect(text.includes(secret), secret).toBe(false);
    }
  });

  it("shows a malformed ID with HTML characters as text and sends no request", async () => {
    const { fetchMock } = stubFetch(FULL_RECORD);
    const evil = "<img src=x onerror=alert(1)>";
    renderPage(evil);
    await waitForState("malformed_id");
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(textOf(document, "inspector-session-id")).toBe(evil);
  });
});
