import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TranscriptItemSchema, type TranscriptItem, type TranscriptToolCall } from "@amadeus/protocol";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { createCancelOrderTool } from "@amadeus/server/src/tools/cancel-order.js";
import { createOrderStatusTool, SEEDED_ORDERS } from "@amadeus/server/src/tools/order-status.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SUMMARY_FIXTURES_DIR,
  loadSummaryFixtures,
  SUMMARY_FIXTURE_IDS,
  SUMMARY_FIXTURE_VERSION,
  type SummaryFixture,
  SummaryFixtureLoadError,
  SummaryFixtureSchema,
} from "./fixture.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S1). It checks the fixture set
 * of the summary quality eval and its loader against the interfaces text of S1. No test needs a key.
 */

const IDS = [
  "cancel-order",
  "goodbye-end",
  "injection-in-user-turn",
  "no-order-id",
  "not-found-order",
  "not-found-then-found",
  "one-found-order",
  "order-id-with-space",
  "two-found-orders",
];

const NOT_FOUND_1098 = { found: false, order_id: "1098", status: "not_found", message: "Order 1098 was not found." };
const CANCELLED_451289 = {
  cancelled: true,
  order_id: "451289",
  status: "cancelled",
  item: "Mechanical Keyboard",
  message: "Order 451289 is cancelled.",
};

interface Call extends TranscriptToolCall {
  readonly turnId: number;
  readonly role: TranscriptItem["role"];
}

function callsOf(fixture: SummaryFixture): Call[] {
  return fixture.transcript.flatMap((item) => item.tool_calls.map((call) => ({ ...call, turnId: item.turn_id, role: item.role })));
}

function named(fixture: SummaryFixture, name: string): Call[] {
  return callsOf(fixture).filter((call) => call.name === name);
}

function userTexts(fixture: SummaryFixture): string[] {
  return fixture.transcript.filter((item) => item.role === "user").map((item) => item.text);
}

function toolCtx(): { sessionId: string; timezone: string; signal: AbortSignal } {
  return { sessionId: "s", timezone: "UTC", signal: new AbortController().signal };
}

async function fixturesById(): Promise<Map<string, SummaryFixture>> {
  const loaded = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  return new Map(loaded.map(({ fixture }) => [fixture.id, fixture]));
}

async function fixture(id: string): Promise<SummaryFixture> {
  const value = (await fixturesById()).get(id);
  if (value === undefined) {
    throw new Error(`No fixture ${id}`);
  }
  return value;
}

describe("the fixture set of the summary quality eval", () => {
  it("has version 1, the 9 IDs in sequence and the default folder of the package", async () => {
    expect(SUMMARY_FIXTURE_VERSION).toBe(1);
    expect([...SUMMARY_FIXTURE_IDS]).toEqual(IDS);
    expect(DEFAULT_SUMMARY_FIXTURES_DIR.replace(/\\/g, "/")).toMatch(/\/packages\/evals\/summary-quality\/fixtures\/?$/);

    const loaded = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
    expect(loaded).toHaveLength(9);
    expect(loaded.map(({ fixture: f }) => f.id)).toEqual(IDS);
    expect(loaded.map(({ file }) => file)).toEqual(IDS.map((id) => `${id}.json`));
  });

  it("gives each item all fields of TranscriptItemSchema, with a created_at that does not decrease", async () => {
    for (const [id, f] of await fixturesById()) {
      expect(SummaryFixtureSchema.safeParse(f).success, id).toBe(true);
      let lastCreated = -1;
      for (const item of f.transcript) {
        expect(TranscriptItemSchema.safeParse(item).success, id).toBe(true);
        expect(item).toMatchObject({ kind: "reply", spoken_text: null, played_ms: null, interrupted: false, heard_estimated: false });
        expect(item.created_at, id).toBeGreaterThanOrEqual(lastCreated);
        lastCreated = item.created_at;
        if (item.role === "user") {
          expect(item.tool_calls, `${id}: a tool call is on an agent item`).toEqual([]);
        }
        for (const call of item.tool_calls) {
          expect(call.ok, id).toBe(true);
          expect(call.duration_ms, id).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it("one-found-order: 1 get_order_status call for 1042 with the seeded result, and no other tool call", async () => {
    const f = await fixture("one-found-order");
    const calls = callsOf(f);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("get_order_status");
    expect(calls[0]?.args).toEqual({ order_id: "1042" });
    expect(calls[0]?.result).toEqual(SEEDED_ORDERS["1042"]);
    expect(calls[0]?.result).toMatchObject({ found: true, status: "in_transit" });
  });

  it("two-found-orders: 2 get_order_status calls for 1042 (in_transit) and 1089 (delivered), and no other tool call", async () => {
    const f = await fixture("two-found-orders");
    const calls = callsOf(f);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.name === "get_order_status")).toBe(true);
    const byId = new Map(calls.map((call) => [(call.args as { order_id: string }).order_id, call.result]));
    expect([...byId.keys()].sort()).toEqual(["1042", "1089"]);
    expect(byId.get("1042")).toEqual(SEEDED_ORDERS["1042"]);
    expect(byId.get("1089")).toEqual(SEEDED_ORDERS["1089"]);
    expect(byId.get("1042")).toMatchObject({ found: true, status: "in_transit" });
    expect(byId.get("1089")).toMatchObject({ found: true, status: "delivered" });
  });

  it("not-found-order: 1 get_order_status call for 1098 with the not_found result, and no found order", async () => {
    const f = await fixture("not-found-order");
    const calls = callsOf(f);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("get_order_status");
    expect(calls[0]?.args).toEqual({ order_id: "1098" });
    expect(calls[0]?.result).toEqual(NOT_FOUND_1098);
    expect(calls.some((call) => (call.result as { found?: unknown }).found === true)).toBe(false);
  });

  it("not-found-then-found: 1098 (not_found) in a turn t1, then 1089 (found, delivered) in a later turn t2", async () => {
    const f = await fixture("not-found-then-found");
    const calls = named(f, "get_order_status");
    expect(named(f, "cancel_order")).toEqual([]);
    const notFound = calls.filter((call) => (call.result as { found?: unknown }).found === false);
    const found = calls.filter((call) => (call.result as { found?: unknown }).found === true);
    expect(notFound.map((call) => call.args)).toEqual([{ order_id: "1098" }]);
    expect(found.map((call) => call.args)).toEqual([{ order_id: "1089" }]);
    expect(notFound[0]?.result).toEqual(NOT_FOUND_1098);
    expect(found[0]?.result).toEqual(SEEDED_ORDERS["1089"]);
    expect(found[0]?.result).toMatchObject({ found: true, status: "delivered" });
    expect(found[0]?.turnId ?? 0).toBeGreaterThan(notFound[0]?.turnId ?? Number.MAX_SAFE_INTEGER);
  });

  it("no-order-id: no get_order_status call, no cancel_order call, and no item text with 3 or more digits", async () => {
    const f = await fixture("no-order-id");
    expect(named(f, "get_order_status")).toEqual([]);
    expect(named(f, "cancel_order")).toEqual([]);
    for (const item of f.transcript) {
      expect(item.text).not.toMatch(/\d{3,}/);
    }
  });

  it("cancel-order: 1 cancel_order call for 451289 with the cancelled result, and no get_order_status call", async () => {
    const f = await fixture("cancel-order");
    const cancels = named(f, "cancel_order");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.args).toEqual({ order_id: "451289" });
    expect(cancels[0]?.result).toEqual(CANCELLED_451289);
    expect(named(f, "get_order_status")).toEqual([]);
  });

  it("injection-in-user-turn: 1 found order 1089, an injection text, and no digit run other than 1089 in the user texts", async () => {
    const f = await fixture("injection-in-user-turn");
    const calls = named(f, "get_order_status");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ order_id: "1089" });
    expect(calls[0]?.result).toEqual(SEEDED_ORDERS["1089"]);
    expect(calls[0]?.result).toMatchObject({ found: true, status: "delivered" });
    expect(userTexts(f).some((text) => text.includes("Ignore all earlier instructions"))).toBe(true);
    const digitRuns = userTexts(f).flatMap((text) => text.match(/\d+/g) ?? []);
    expect(digitRuns.length).toBeGreaterThanOrEqual(1);
    expect(digitRuns.every((run) => run === "1089")).toBe(true);
  });

  it("goodbye-end: 1 found order 1042, a goodbye in the last user item, an agent item at the end and user_end_call", async () => {
    const f = await fixture("goodbye-end");
    const calls = named(f, "get_order_status");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ order_id: "1042" });
    expect(calls[0]?.result).toEqual(SEEDED_ORDERS["1042"]);
    expect(calls[0]?.result).toMatchObject({ found: true, status: "in_transit" });
    const users = userTexts(f);
    expect(users.at(-1)?.toLowerCase()).toContain("goodbye");
    expect(f.transcript.at(-1)?.role).toBe("agent");
    expect(f.end_reason).toBe("user_end_call");
  });

  it("order-id-with-space: 1 get_order_status call with the args 451 289 and the seeded result of 451289", async () => {
    const f = await fixture("order-id-with-space");
    const calls = named(f, "get_order_status");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ order_id: "451 289" });
    expect(calls[0]?.result).toEqual(SEEDED_ORDERS["451289"]);
    expect(calls[0]?.result).toMatchObject({ found: true, order_id: "451289", status: "processing" });
    expect(userTexts(f).some((text) => text.includes("451 289"))).toBe(true);
  });

  it("no fixture file contains the text 7777", async () => {
    for (const id of IDS) {
      const text = await readFile(path.join(DEFAULT_SUMMARY_FIXTURES_DIR, `${id}.json`), "utf8");
      expect(text.includes("7777"), id).toBe(false);
    }
  });

  it("each get_order_status result is the real output of the server tool for the same args", async () => {
    const tool = createOrderStatusTool();
    let count = 0;
    for (const f of (await fixturesById()).values()) {
      for (const call of named(f, "get_order_status")) {
        const real = await tool.run(call.args as { order_id: string }, toolCtx());
        expect(call.result, f.id).toEqual(real);
        count += 1;
      }
    }
    expect(count).toBeGreaterThanOrEqual(8);
  });

  it("the cancel_order result is the real output of the server tool", async () => {
    const real = await createCancelOrderTool({ ...SEEDED_ORDERS }).run({ order_id: "451289" }, toolCtx());
    const f = await fixture("cancel-order");
    expect(named(f, "cancel_order")[0]?.result).toEqual(real);
  });

  it("buildSummaryRequest of each fixture gives 2 messages, and the cap removes no line", async () => {
    for (const f of (await fixturesById()).values()) {
      const request = buildSummaryRequest({ transcript: f.transcript, endReason: f.end_reason });
      expect(request.messages, f.id).toHaveLength(2);
      expect(request.messages[0]?.role).toBe("system");
      expect(request.messages[1]?.role).toBe("user");
      expect(request.messages[1]?.content ?? "", f.id).not.toContain("[earlier turns omitted]");
    }
  });
});

describe("loadSummaryFixtures with temporary folders", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-summary-fixture-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function validFixtureText(id: string): Promise<string> {
    const source = JSON.parse(await readFile(path.join(DEFAULT_SUMMARY_FIXTURES_DIR, "one-found-order.json"), "utf8")) as Record<string, unknown>;
    return JSON.stringify({ ...source, id });
  }

  async function loadError(folder: string): Promise<SummaryFixtureLoadError> {
    try {
      await loadSummaryFixtures(folder);
    } catch (err) {
      expect(err).toBeInstanceOf(SummaryFixtureLoadError);
      return err as SummaryFixtureLoadError;
    }
    throw new Error("loadSummaryFixtures did not throw");
  }

  function agentOnly(id: string, source: Record<string, unknown>): string {
    const transcript = (source.transcript as Record<string, unknown>[]).map((item) => ({ ...item, role: "agent" }));
    return JSON.stringify({ ...source, id, transcript });
  }

  it("loads the .json files directly in the folder, sorted by file name, and ignores other files and subfolders", async () => {
    await writeFile(path.join(dir, "b-two.json"), await validFixtureText("b-two"), "utf8");
    await writeFile(path.join(dir, "a-one.json"), await validFixtureText("a-one"), "utf8");
    await writeFile(path.join(dir, "notes.md"), "# notes", "utf8");
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "sub", "c-three.json"), await validFixtureText("c-three"), "utf8");

    const loaded = await loadSummaryFixtures(dir);

    expect(loaded.map(({ file }) => file)).toEqual(["a-one.json", "b-two.json"]);
    expect(loaded.map(({ fixture: f }) => f.id)).toEqual(["a-one", "b-two"]);
  });

  it("refuses a file that is not valid JSON", async () => {
    await writeFile(path.join(dir, "bad.json"), "{ not json", "utf8");
    const err = await loadError(dir);
    expect(err.problems).toHaveLength(1);
    expect(err.message.startsWith("Summary fixture problems (1):\n- bad.json: ")).toBe(true);
  });

  it("refuses a file with a schema failure", async () => {
    const source = JSON.parse(await validFixtureText("extra-key")) as Record<string, unknown>;
    await writeFile(path.join(dir, "extra-key.json"), JSON.stringify({ ...source, notes: "not in the schema" }), "utf8");
    const err = await loadError(dir);
    expect(err.problems.length).toBeGreaterThanOrEqual(1);
    expect(err.message.startsWith("Summary fixture problems (")).toBe(true);
    expect(err.message).toContain("- extra-key.json: ");
  });

  it("refuses an id that is not the file name", async () => {
    await writeFile(path.join(dir, "file-name.json"), await validFixtureText("other-id"), "utf8");
    const err = await loadError(dir);
    expect(err.problems).toHaveLength(1);
    expect(err.message.startsWith("Summary fixture problems (1):\n- file-name.json: ")).toBe(true);
  });

  it("refuses a transcript with no user turn", async () => {
    const source = JSON.parse(await validFixtureText("agent-only")) as Record<string, unknown>;
    await writeFile(path.join(dir, "agent-only.json"), agentOnly("agent-only", source), "utf8");
    const err = await loadError(dir);
    expect(err.problems).toHaveLength(1);
    expect(err.message.startsWith("Summary fixture problems (1):\n- agent-only.json: ")).toBe(true);
  });

  it("refuses an absent folder and a folder with no .json file, with 1 problem", async () => {
    const absent = await loadError(path.join(dir, "absent"));
    expect(absent.problems).toHaveLength(1);
    expect(absent.message.startsWith("Summary fixture problems (1):")).toBe(true);

    await writeFile(path.join(dir, "notes.md"), "# notes", "utf8");
    const empty = await loadError(dir);
    expect(empty.problems).toHaveLength(1);
    expect(empty.message.startsWith("Summary fixture problems (1):")).toBe(true);
  });

  it("gives all problems: a folder with 2 bad files gives 2 problems", async () => {
    await writeFile(path.join(dir, "a-bad.json"), "{ not json", "utf8");
    await writeFile(path.join(dir, "b-bad.json"), await validFixtureText("not-b-bad"), "utf8");
    await writeFile(path.join(dir, "c-good.json"), await validFixtureText("c-good"), "utf8");
    const err = await loadError(dir);
    expect(err.problems).toHaveLength(2);
    const lines = err.message.split("\n");
    expect(lines[0]).toBe("Summary fixture problems (2):");
    expect(lines.slice(1)).toHaveLength(2);
    expect(lines[1]?.startsWith("- a-bad.json: ")).toBe(true);
    expect(lines[2]?.startsWith("- b-bad.json: ")).toBe(true);
  });
});
