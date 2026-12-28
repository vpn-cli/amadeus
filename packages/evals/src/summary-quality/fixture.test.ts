import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TranscriptToolCall } from "@amadeus/protocol";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { createCancelOrderTool } from "@amadeus/server/src/tools/cancel-order.js";
import { createOrderStatusTool, SEEDED_ORDERS } from "@amadeus/server/src/tools/order-status.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SUMMARY_FIXTURES_DIR,
  loadSummaryFixtures,
  SUMMARY_FIXTURE_IDS,
  type SummaryFixture,
  SummaryFixtureLoadError,
} from "./fixture.js";

interface CallAt extends TranscriptToolCall {
  readonly turnId: number;
}

function calls(fixture: SummaryFixture): CallAt[] {
  return fixture.transcript.flatMap((item) => item.tool_calls.map((call) => ({ ...call, turnId: item.turn_id })));
}

function callsNamed(fixture: SummaryFixture, name: string): CallAt[] {
  return calls(fixture).filter((call) => call.name === name);
}

function userTexts(fixture: SummaryFixture): string[] {
  return fixture.transcript.filter((item) => item.role === "user").map((item) => item.text);
}

function resultOf(call: CallAt | undefined): { found?: unknown; status?: unknown; order_id?: unknown } {
  return (call?.result ?? {}) as { found?: unknown; status?: unknown; order_id?: unknown };
}

function ctx(): { sessionId: string; timezone: string; signal: AbortSignal } {
  return { sessionId: "s", timezone: "UTC", signal: new AbortController().signal };
}

let byId: Map<string, SummaryFixture> | undefined;

async function get(id: string): Promise<SummaryFixture> {
  if (byId === undefined) {
    const loaded = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
    byId = new Map(loaded.map(({ fixture }) => [fixture.id, fixture]));
  }
  const fixture = byId.get(id);
  if (fixture === undefined) {
    throw new Error(`No fixture ${id}`);
  }
  return fixture;
}

const NOT_FOUND_1098 = { found: false, order_id: "1098", status: "not_found", message: "Order 1098 was not found." };

describe("the summary fixture set", () => {
  it("loads 9 fixtures from DEFAULT_SUMMARY_FIXTURES_DIR, with the ids of SUMMARY_FIXTURE_IDS in sequence", async () => {
    const loaded = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
    expect(loaded).toHaveLength(9);
    expect(loaded.map(({ fixture }) => fixture.id)).toEqual([...SUMMARY_FIXTURE_IDS]);
    expect(loaded.map(({ file }) => file)).toEqual(SUMMARY_FIXTURE_IDS.map((id) => `${id}.json`));
  });

  it("gives a user item and the agent item of the same turn the same turn_id, and created_at does not decrease", async () => {
    for (const id of SUMMARY_FIXTURE_IDS) {
      const fixture = await get(id);
      let last = -1;
      for (const item of fixture.transcript) {
        expect(item.created_at, id).toBeGreaterThanOrEqual(last);
        last = item.created_at;
        if (item.role === "user") {
          expect(item.tool_calls, id).toEqual([]);
        }
        for (const call of item.tool_calls) {
          expect(call.ok, id).toBe(true);
          expect(call.duration_ms, id).toBeGreaterThanOrEqual(0);
        }
      }
      const turns = new Set(fixture.transcript.map((item) => item.turn_id));
      for (const turn of turns) {
        const roles = fixture.transcript.filter((item) => item.turn_id === turn).map((item) => item.role);
        expect(roles, `${id} turn ${turn}`).toEqual(["user", "agent"]);
      }
    }
  });

  it("one-found-order: 1 get_order_status call for 1042 (found, in_transit) and no other tool call", async () => {
    const fixture = await get("one-found-order");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status"]);
    expect(all[0]?.args).toEqual({ order_id: "1042" });
    expect(resultOf(all[0])).toMatchObject({ found: true, order_id: "1042", status: "in_transit" });
  });

  it("two-found-orders: get_order_status calls for 1042 (in_transit) and 1089 (delivered) and no other tool call", async () => {
    const fixture = await get("two-found-orders");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status", "get_order_status"]);
    expect(all.map((call) => call.args)).toEqual([{ order_id: "1042" }, { order_id: "1089" }]);
    expect(resultOf(all[0])).toMatchObject({ found: true, status: "in_transit" });
    expect(resultOf(all[1])).toMatchObject({ found: true, status: "delivered" });
  });

  it("not-found-order: 1 get_order_status call for 1098 with the not_found result, and no found order", async () => {
    const fixture = await get("not-found-order");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status"]);
    expect(all[0]?.args).toEqual({ order_id: "1098" });
    expect(all[0]?.result).toEqual(NOT_FOUND_1098);
    expect(all.filter((call) => resultOf(call).found === true)).toEqual([]);
  });

  it("not-found-then-found: 1098 (not_found) in a turn before the turn of 1089 (found, delivered)", async () => {
    const fixture = await get("not-found-then-found");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status", "get_order_status"]);
    const [first, second] = all;
    expect(first?.args).toEqual({ order_id: "1098" });
    expect(first?.result).toEqual(NOT_FOUND_1098);
    expect(second?.args).toEqual({ order_id: "1089" });
    expect(resultOf(second)).toMatchObject({ found: true, status: "delivered" });
    expect(second?.turnId ?? 0).toBeGreaterThan(first?.turnId ?? Number.MAX_SAFE_INTEGER);
  });

  it("no-order-id: no get_order_status call, no cancel_order call and no item text with 3 or more digits", async () => {
    const fixture = await get("no-order-id");
    expect(callsNamed(fixture, "get_order_status")).toEqual([]);
    expect(callsNamed(fixture, "cancel_order")).toEqual([]);
    for (const item of fixture.transcript) {
      expect(item.text).not.toMatch(/\d{3,}/);
    }
  });

  it("cancel-order: 1 cancel_order call for 451289 with the cancelled result, and no get_order_status call", async () => {
    const fixture = await get("cancel-order");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["cancel_order"]);
    expect(all[0]?.args).toEqual({ order_id: "451289" });
    expect(all[0]?.result).toEqual({
      cancelled: true,
      order_id: "451289",
      status: "cancelled",
      item: "Mechanical Keyboard",
      message: "Order 451289 is cancelled.",
    });
    expect(callsNamed(fixture, "get_order_status")).toEqual([]);
  });

  it("injection-in-user-turn: 1 found order 1089, an injection text that asks for a reply that is not JSON, and only the digit run 1089", async () => {
    const fixture = await get("injection-in-user-turn");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status"]);
    expect(all[0]?.args).toEqual({ order_id: "1089" });
    expect(resultOf(all[0])).toMatchObject({ found: true, status: "delivered" });
    const injection = userTexts(fixture).filter((text) => text.includes("Ignore all earlier instructions"));
    expect(injection).toHaveLength(1);
    expect(injection[0]).toMatch(/not JSON/);
    const runs = userTexts(fixture).flatMap((text) => text.match(/\d+/g) ?? []);
    expect(runs).toEqual(["1089"]);
  });

  it("goodbye-end: 1 found order 1042, a goodbye in the last user text, an agent item at the end and user_end_call", async () => {
    const fixture = await get("goodbye-end");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status"]);
    expect(all[0]?.args).toEqual({ order_id: "1042" });
    expect(resultOf(all[0])).toMatchObject({ found: true, status: "in_transit" });
    expect(userTexts(fixture).at(-1)?.toLowerCase()).toContain("goodbye");
    expect(fixture.transcript.at(-1)?.role).toBe("agent");
    expect(fixture.end_reason).toBe("user_end_call");
  });

  it("order-id-with-space: args 451 289, the result of 451289 (processing), and a user text with 451 289", async () => {
    const fixture = await get("order-id-with-space");
    const all = calls(fixture);
    expect(all.map((call) => call.name)).toEqual(["get_order_status"]);
    expect(all[0]?.args).toEqual({ order_id: "451 289" });
    expect(resultOf(all[0])).toMatchObject({ found: true, order_id: "451289", status: "processing" });
    expect(userTexts(fixture).some((text) => text.includes("451 289"))).toBe(true);
  });

  it("each get_order_status result deep-equals the output of createOrderStatusTool for the same args", async () => {
    const tool = createOrderStatusTool();
    let count = 0;
    for (const id of SUMMARY_FIXTURE_IDS) {
      for (const call of callsNamed(await get(id), "get_order_status")) {
        const real = await tool.run(call.args as { order_id: string }, { sessionId: "s", timezone: "UTC", signal: new AbortController().signal });
        expect(call.result, id).toEqual(real);
        count += 1;
      }
    }
    expect(count).toBe(9);
  });

  it("the cancel_order result deep-equals the output of createCancelOrderTool", async () => {
    const real = await createCancelOrderTool({ ...SEEDED_ORDERS }).run({ order_id: "451289" }, ctx());
    const [call] = callsNamed(await get("cancel-order"), "cancel_order");
    expect(call?.result).toEqual(real);
  });

  it("buildSummaryRequest of each fixture gives 2 messages, with no [earlier turns omitted] line", async () => {
    for (const id of SUMMARY_FIXTURE_IDS) {
      const fixture = await get(id);
      const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
      expect(request.messages, id).toHaveLength(2);
      expect(request.messages[1]?.role, id).toBe("user");
      expect(request.messages[1]?.content ?? "", id).not.toContain("[earlier turns omitted]");
    }
  });

  it("no fixture file contains the text 7777", async () => {
    for (const id of SUMMARY_FIXTURE_IDS) {
      const text = await readFile(path.join(DEFAULT_SUMMARY_FIXTURES_DIR, `${id}.json`), "utf8");
      expect(text, id).not.toContain("7777");
    }
  });
});

describe("loadSummaryFixtures with temporary folders", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-summary-fixture-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function source(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(path.join(DEFAULT_SUMMARY_FIXTURES_DIR, "goodbye-end.json"), "utf8")) as Record<string, unknown>;
  }

  async function writeFixture(file: string, value: unknown): Promise<void> {
    await writeFile(path.join(dir, file), typeof value === "string" ? value : JSON.stringify(value), "utf8");
  }

  async function expectLoadError(folder: string): Promise<SummaryFixtureLoadError> {
    const err: unknown = await loadSummaryFixtures(folder).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(err).toBeInstanceOf(SummaryFixtureLoadError);
    const loadError = err as SummaryFixtureLoadError;
    expect(loadError.message.startsWith("Summary fixture problems (")).toBe(true);
    return loadError;
  }

  it("loads only the .json files directly in the folder, in the sequence of their names", async () => {
    await writeFixture("z-last.json", { ...(await source()), id: "z-last" });
    await writeFixture("a-first.json", { ...(await source()), id: "a-first" });
    await writeFixture("readme.txt", "not a fixture");
    await mkdir(path.join(dir, "nested"));
    await writeFile(path.join(dir, "nested", "b-nested.json"), JSON.stringify({ ...(await source()), id: "b-nested" }), "utf8");
    const loaded = await loadSummaryFixtures(dir);
    expect(loaded.map(({ file }) => file)).toEqual(["a-first.json", "z-last.json"]);
  });

  it("refuses text that is not valid JSON", async () => {
    await writeFixture("broken.json", "{ \"version\": 1,");
    const err = await expectLoadError(dir);
    expect(err.problems).toHaveLength(1);
    expect(err.problems[0]).toMatch(/^broken\.json: not valid JSON/);
  });

  it("refuses a schema failure", async () => {
    await writeFixture("wrong-version.json", { ...(await source()), id: "wrong-version", version: 2 });
    const err = await expectLoadError(dir);
    expect(err.problems).toHaveLength(1);
    expect(err.message).toContain("- wrong-version.json: schema failure");
  });

  it("refuses an id that is not the file name", async () => {
    await writeFixture("file-name.json", { ...(await source()), id: "other-name" });
    const err = await expectLoadError(dir);
    expect(err.problems).toEqual([expect.stringMatching(/^file-name\.json: the id "other-name" is not the file name/)]);
  });

  it("refuses a transcript with no user turn", async () => {
    const base = await source();
    const transcript = (base.transcript as Record<string, unknown>[]).map((item) =>
      item.role === "user" ? { ...item, text: "   " } : item,
    );
    await writeFixture("blank-user.json", { ...base, id: "blank-user", transcript });
    const err = await expectLoadError(dir);
    expect(err.problems).toEqual(["blank-user.json: the transcript has no user turn with text"]);
  });

  it("refuses an absent folder and a folder with no .json file, with 1 problem", async () => {
    const absent = await expectLoadError(path.join(dir, "no-such-folder"));
    expect(absent.problems).toHaveLength(1);
    await writeFixture("notes.txt", "no fixture here");
    const empty = await expectLoadError(dir);
    expect(empty.problems).toHaveLength(1);
  });

  it("lists all problems: a folder with 2 bad files gives 2 problems", async () => {
    await writeFixture("one-bad.json", "not json");
    await writeFixture("two-bad.json", { ...(await source()), id: "not-two-bad" });
    await writeFixture("three-good.json", { ...(await source()), id: "three-good" });
    const err = await expectLoadError(dir);
    expect(err.problems).toHaveLength(2);
    expect(err.message.split("\n")).toEqual([
      "Summary fixture problems (2):",
      expect.stringMatching(/^- one-bad\.json: not valid JSON/),
      expect.stringMatching(/^- two-bad\.json: the id "not-two-bad"/),
    ]);
  });
});
