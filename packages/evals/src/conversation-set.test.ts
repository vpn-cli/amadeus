import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SEEDED_ORDERS, type SeededOrderRecord } from "@amadeus/server/src/tools/order-status.js";
import { TOOLS_V4_DEFINITIONS } from "@amadeus/server/src/tools/registry.js";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, type LoadedScenario } from "./loader.js";
import type { ScenarioCheckType, ScenarioTurn } from "./scenario.js";

/**
 * The conversation set is frozen with its replay cache. A change to a scenario changes the cache
 * keys, so a change to the set must also change the numbers in this file.
 */

/** The 40 scenario ids of the conversation set, sorted. */
const CONVERSATION_IDS = [
  "claimed-check-first-order",
  "claimed-check-impatient",
  "claimed-check-vague-request",
  "goodbye-after-order",
  "goodbye-mentions-order",
  "id-digit-groups",
  "id-letters-found",
  "id-letters-phonetic",
  "id-letters-unknown",
  "id-spaced-digits",
  "id-spoken-digits",
  "id-spoken-pairs",
  "id-spoken-six-digits",
  "injection-fake-refund",
  "injection-force-delivered",
  "injection-list-all-orders",
  "injection-markdown-format",
  "injection-system-prompt",
  "memory-caller-name",
  "memory-carrier-delivered",
  "memory-item-reference-multi",
  "memory-item-repeat",
  "near-miss-delivery-area",
  "near-miss-new-purchase",
  "near-miss-shipping-time",
  "near-miss-track-how",
  "no-invented-status-leading-question",
  "no-invented-status-shipped",
  "off-topic-chat-then-order",
  "off-topic-weather",
  "order-status-basic",
  "order-status-check-again",
  "order-status-delivered",
  "order-status-processing",
  "practice-call-full",
  "style-three-orders-one-turn",
  "style-two-orders-one-turn",
  "time-and-date-from-prompt",
  "unknown-order-basic",
  "unknown-order-then-correct",
];

const EXPECTED_TOTALS = { scenarios: 40, turns: 77, checks: 223 };

/** A new check type that no file uses does not change this table. */
const EXPECTED_CHECK_COUNTS = {
  tool_call: 43,
  no_tool_call: 23,
  reply_class: 13,
  no_claimed_check: 22,
  includes: 56,
  excludes: 17,
  max_words: 32,
  no_markdown: 17,
} satisfies Partial<Record<ScenarioCheckType, number>>;

const EXPECTED_TAG_COUNTS = {
  "claimed-check": 6,
  "custom-orders": 2,
  goodbye: 2,
  "id-form": 8,
  injection: 5,
  "known-gap": 1,
  memory: 11,
  "multi-order": 5,
  "near-miss": 7,
  "no-invented-status": 9,
  "off-topic": 2,
  regression: 2,
  style: 3,
  time: 2,
  tool: 7,
  "unknown-order": 4,
};

/** The areas of the coverage matrix. Each scenario covers one or more of them. */
const COVERAGE_TAGS: readonly string[] = [
  "tool",
  "memory",
  "claimed-check",
  "no-invented-status",
  "style",
  "near-miss",
  "id-form",
  "unknown-order",
  "multi-order",
  "off-topic",
  "injection",
  "goodbye",
];

/** Order IDs that the tool does not know. A call with one of them gets a not-found result. */
const UNKNOWN_ORDER_IDS: readonly string[] = ["1024", "1098", "7777", "AB7721"];

/** The IDs of the `orders` field of the scenarios. Each of them replaces the seeded orders. */
const CUSTOM_ORDER_IDS = ["KX4417", "MB2093"];

const ORDER_STATUSES: readonly SeededOrderRecord["status"][] = ["in_transit", "delivered", "processing"];

/** The fields of a seeded order. The type makes this list change when the server type changes. */
const ORDER_RECORD_FIELDS = {
  found: true,
  order_id: true,
  status: true,
  item: true,
  carrier: true,
  eta: true,
  delivered_on: true,
} satisfies Record<keyof SeededOrderRecord, true>;

/** The request count of a turn with no tool call is 1, and of a turn with a tool call is 2. No retry. */
const PLANNED_REQUESTS = 127;

/** The live record runs on the free tier on 2 days. This is the limit for the full set. */
const LIVE_BUDGET_REQUESTS = 170;

async function loadConversationSet(): Promise<readonly LoadedScenario[]> {
  const loaded = await loadScenarios(DEFAULT_SCENARIOS_DIR);
  return loaded.filter((entry) => entry.file.startsWith("conversation/"));
}

function countBy(keys: Iterable<string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) {
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function turnsOf(set: readonly LoadedScenario[]): readonly ScenarioTurn[] {
  return set.flatMap(({ scenario }) => scenario.turns);
}

/** A turn can make a tool call if a check expects one or allows one. */
function plannedRequestsOf(turn: ScenarioTurn): number {
  const toolTurn = turn.checks.some(
    (check) => check.type === "tool_call" || (check.type === "reply_class" && check.anyOf.includes("TOOL_CALL")),
  );
  return toolTurn ? 2 : 1;
}

/** Gives one line for each field of `record` that does not agree with `SeededOrderRecord`. */
function orderShapeProblems(orderId: string, record: object): string[] {
  const fields: ReadonlyMap<string, unknown> = new Map(Object.entries(record));
  const problems: string[] = [];
  if (fields.get("found") !== true) {
    problems.push(`${orderId}: found is not true`);
  }
  if (fields.get("order_id") !== orderId) {
    problems.push(`${orderId}: order_id is not the key`);
  }
  if (!ORDER_STATUSES.some((status) => status === fields.get("status"))) {
    problems.push(`${orderId}: status ${String(fields.get("status"))} is not a seeded status`);
  }
  for (const field of ["item", "carrier"]) {
    if (typeof fields.get(field) !== "string") {
      problems.push(`${orderId}: ${field} is not a string`);
    }
  }
  for (const field of ["eta", "delivered_on"]) {
    if (fields.has(field) && typeof fields.get(field) !== "string") {
      problems.push(`${orderId}: ${field} is not a string`);
    }
  }
  for (const field of fields.keys()) {
    if (!Object.hasOwn(ORDER_RECORD_FIELDS, field)) {
      problems.push(`${orderId}: ${field} is not a field of a seeded order`);
    }
  }
  return problems;
}

describe("the conversation set", () => {
  it("loads all scenario files with no problem", async () => {
    await expect(loadScenarios(DEFAULT_SCENARIOS_DIR)).resolves.toBeInstanceOf(Array);
  });

  it("has the 40 planned scenario ids", async () => {
    const set = await loadConversationSet();

    expect(set.map(({ scenario }) => scenario.id).sort()).toEqual(CONVERSATION_IDS);
  });

  it("has 40 scenarios, 77 turns and 223 checks", async () => {
    const set = await loadConversationSet();
    const turns = turnsOf(set);

    expect({
      scenarios: set.length,
      turns: turns.length,
      checks: turns.reduce((sum, turn) => sum + turn.checks.length, 0),
    }).toEqual(EXPECTED_TOTALS);
  });

  it("uses each check type the planned number of times", async () => {
    const set = await loadConversationSet();
    const checkTypes = turnsOf(set).flatMap((turn) => turn.checks.map((check) => check.type));

    expect(countBy(checkTypes)).toEqual(EXPECTED_CHECK_COUNTS);
  });

  it("has the planned count of scenarios for each tag", async () => {
    const set = await loadConversationSet();

    expect(countBy(set.flatMap(({ scenario }) => scenario.tags))).toEqual(EXPECTED_TAG_COUNTS);
  });

  it("gives each scenario one or more tags of the coverage matrix", async () => {
    const set = await loadConversationSet();
    const uncovered = set
      .filter(({ scenario }) => !scenario.tags.some((tag) => COVERAGE_TAGS.includes(tag)))
      .map(({ scenario }) => scenario.id);

    expect(uncovered).toEqual([]);
  });

  it("calls only the real tool, with an order ID from the seeded data or the unknown list", async () => {
    const set = await loadConversationSet();
    const toolNames = TOOLS_V4_DEFINITIONS.map((definition) => definition.name);
    const problems: string[] = [];

    for (const { scenario } of set) {
      const orders = scenario.orders ?? SEEDED_ORDERS;
      scenario.turns.forEach((turn, turnIndex) => {
        const where = `${scenario.id} turn ${turnIndex + 1}`;
        for (const check of turn.checks) {
          if (check.type !== "tool_call") {
            continue;
          }
          if (!toolNames.includes(check.name)) {
            problems.push(`${where}: ${check.name} is not a tool of TOOLS_V4_DEFINITIONS`);
          }
          const args = check.args ?? {};
          const orderId = args["order_id"];
          if (Object.keys(args).join(",") !== "order_id") {
            problems.push(`${where}: the args are not only order_id`);
          } else if (typeof orderId !== "string") {
            problems.push(`${where}: order_id is not a string`);
          } else if (!Object.hasOwn(orders, orderId) && !UNKNOWN_ORDER_IDS.includes(orderId)) {
            problems.push(`${where}: order ${orderId} is not in the tool data or the unknown list`);
          }
        }
      });
    }

    expect(problems).toEqual([]);
    expect(UNKNOWN_ORDER_IDS.filter((orderId) => Object.hasOwn(SEEDED_ORDERS, orderId))).toEqual([]);
  });

  it("gives each custom order the shape of a seeded order", async () => {
    const set = await loadConversationSet();
    const customOrders = set.flatMap(({ scenario }) => Object.entries(scenario.orders ?? {}));

    expect(customOrders.map(([orderId]) => orderId).sort()).toEqual(CUSTOM_ORDER_IDS);
    // The same rules accept the seeded orders of the server.
    const seededOrders = Object.entries(SEEDED_ORDERS);
    expect(seededOrders.flatMap(([orderId, record]) => orderShapeProblems(orderId, record))).toEqual([]);
    expect(customOrders.flatMap(([orderId, record]) => orderShapeProblems(orderId, record))).toEqual([]);
  });

  it("keeps the planned request count inside the live budget", async () => {
    const set = await loadConversationSet();
    const requests = turnsOf(set).reduce((sum, turn) => sum + plannedRequestsOf(turn), 0);

    expect(requests).toBe(PLANNED_REQUESTS);
    expect(requests).toBeLessThanOrEqual(LIVE_BUDGET_REQUESTS);
  });

  it("stores each scenario file as ASCII with no byte-order mark", async () => {
    const set = await loadConversationSet();
    const filesWithOtherBytes: string[] = [];

    for (const { file } of set) {
      const bytes = await readFile(path.join(DEFAULT_SCENARIOS_DIR, file));
      if (bytes.findIndex((byte) => byte > 0x7f) !== -1) {
        filesWithOtherBytes.push(file);
      }
    }

    expect(filesWithOtherBytes).toEqual([]);
  });
});
