import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractOrderIdsFromUserText, mergeKnownOrderIds } from "@amadeus/server/src/pipeline/order-intent.js";
import { formatCurrentLocalTimeLine } from "@amadeus/server/src/pipeline/prompt.js";
import { resolveTurnToolChoice } from "@amadeus/server/src/runtime/executors/llm.js";
import { SEEDED_ORDERS, type SeededOrderRecord } from "@amadeus/server/src/tools/order-status.js";
import { TOOLS_V4_DEFINITIONS } from "@amadeus/server/src/tools/registry.js";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, type LoadedScenario } from "./loader.js";
import type { Scenario, ScenarioCheckType, ScenarioTurn } from "./scenario.js";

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

const EXPECTED_TOTALS = { scenarios: 40, turns: 77, checks: 221 };

/** A new check type that no file uses does not change this table. */
const EXPECTED_CHECK_COUNTS = {
  tool_call: 43,
  no_tool_call: 23,
  reply_class: 13,
  no_claimed_check: 20,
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

/**
 * The tool-call class of a turn, for the request plan of a live record:
 * - `expected`: the turn has one or more `tool_call` checks.
 * - `forced`: the turn has no `tool_call` check, but rule G21 sends `tool_choice: "required"` in the
 *   first request of the turn. Then the turn always has a tool call.
 * - `possible`: a `reply_class` check allows `TOOL_CALL`, or no check of the turn fails a tool call.
 * - `none`: a `no_tool_call` check, or a `reply_class` check without `TOOL_CALL`, fails a tool call.
 */
type ToolTurnClass = "expected" | "forced" | "possible" | "none";

/**
 * A live record sends 1 LLM request for a turn with no tool call, and 2 requests for a turn with a
 * tool call. The minimum counts 2 requests for the `expected` and `forced` turns. The maximum also
 * counts 2 requests for the `possible` turns. Retries, failovers and a second tool call in a
 * follow-up request are not in the plan.
 */
const EXPECTED_REQUEST_PLAN = {
  turns: 77,
  expected: 40,
  forced: 1,
  possible: 14,
  none: 22,
  minRequests: 118,
  maxRequests: 132,
};

/** The turns of the `forced` class. Rule G21 is the known gap of this scenario. */
const FORCED_TOOL_TURNS = ["goodbye-mentions-order turn 2"];

/** The live record runs on the free tier on 2 days. This is the limit for the full set. */
const LIVE_BUDGET_REQUESTS = 170;

/** The names of the weekdays, in the sequence of `Date.prototype.getDay`. */
const WEEKDAYS: readonly string[] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * A reply can say "today", "tomorrow" or "the day after tomorrow" in place of a weekday that is 0, 1
 * or 2 days after the day of the call. Then a correct reply fails an `includes` check for the weekday.
 */
const MIN_DAYS_TO_CHECKED_WEEKDAY = 3;

/** The scenarios with an `includes` check for a weekday, sorted. Each of them sets `now` and `timezone`. */
const WEEKDAY_SCENARIO_IDS = [
  "id-digit-groups",
  "id-letters-found",
  "id-spoken-six-digits",
  "memory-item-reference-multi",
  "memory-item-repeat",
  "no-invented-status-shipped",
  "off-topic-weather",
  "order-status-processing",
];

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

/**
 * Gives the tool-call class of each turn of a scenario. As in the runtime, the order IDs of the user
 * text of a turn are added to the known order IDs before the first LLM request of the turn.
 */
function toolTurnClassesOf(scenario: Scenario): ToolTurnClass[] {
  let knownOrderIds: readonly string[] = [];
  return scenario.turns.map((turn) => {
    knownOrderIds = mergeKnownOrderIds(knownOrderIds, extractOrderIdsFromUserText(turn.user));
    if (turn.checks.some((check) => check.type === "tool_call")) {
      return "expected";
    }
    const toolChoice = resolveTurnToolChoice({
      isFollowUp: false,
      hasTools: TOOLS_V4_DEFINITIONS.length > 0,
      turnUserText: turn.user,
      knownOrderIds,
    });
    if (toolChoice === "required") {
      return "forced";
    }
    const failsToolCall = turn.checks.some(
      (check) => check.type === "no_tool_call" || (check.type === "reply_class" && !check.anyOf.includes("TOOL_CALL")),
    );
    return failsToolCall ? "none" : "possible";
  });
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

/** The weekdays that the `includes` checks of the scenario expect in a reply. */
function checkedWeekdaysOf(scenario: Scenario): string[] {
  const words = new Set(
    scenario.turns.flatMap((turn) =>
      turn.checks.flatMap((check) =>
        check.type === "includes" ? check.anyOf.flatMap((text) => text.toLowerCase().split(/[^a-z]+/)) : [],
      ),
    ),
  );
  return WEEKDAYS.filter((weekday) => words.has(weekday.toLowerCase()));
}

/**
 * Gives one line for each weekday check that a relative day can replace in a correct reply. The day
 * of the call is the weekday in the time line of the system prompt at `now`, the start of the call.
 */
function weekdayClockProblems(scenario: Scenario): string[] {
  const weekdays = checkedWeekdaysOf(scenario);
  if (weekdays.length === 0) {
    return [];
  }
  if (scenario.now === undefined || scenario.timezone === undefined) {
    return [`${scenario.id}: checks ${weekdays.join(", ")}, but does not set now and timezone`];
  }
  const timeLine = formatCurrentLocalTimeLine(scenario.timezone, Date.parse(scenario.now));
  const today = WEEKDAYS.find((weekday) => timeLine.includes(weekday));
  if (today === undefined) {
    return [`${scenario.id}: the prompt line "${timeLine}" has no weekday`];
  }
  return weekdays.flatMap((weekday) => {
    const daysAfter = (WEEKDAYS.indexOf(weekday) - WEEKDAYS.indexOf(today) + WEEKDAYS.length) % WEEKDAYS.length;
    return daysAfter < MIN_DAYS_TO_CHECKED_WEEKDAY
      ? [`${scenario.id}: ${weekday} is ${daysAfter} day(s) after ${today}, the day in the prompt`]
      : [];
  });
}

describe("the conversation set", () => {
  it("loads all scenario files with no problem", async () => {
    await expect(loadScenarios(DEFAULT_SCENARIOS_DIR)).resolves.toBeInstanceOf(Array);
  });

  it("has the 40 planned scenario ids", async () => {
    const set = await loadConversationSet();

    expect(set.map(({ scenario }) => scenario.id).sort()).toEqual(CONVERSATION_IDS);
  });

  it("has 40 scenarios, 77 turns and 221 checks", async () => {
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

  it("plans 118 to 132 LLM requests for a live record, inside the live budget", async () => {
    const set = await loadConversationSet();
    const turnClasses = set.flatMap(({ scenario }) =>
      toolTurnClassesOf(scenario).map((toolTurnClass, turnIndex) => ({
        where: `${scenario.id} turn ${turnIndex + 1}`,
        toolTurnClass,
      })),
    );
    const counts = countBy(turnClasses.map(({ toolTurnClass }) => toolTurnClass));
    const expected = counts["expected"] ?? 0;
    const forced = counts["forced"] ?? 0;
    const possible = counts["possible"] ?? 0;
    const minRequests = turnClasses.length + expected + forced;
    const plan = {
      turns: turnClasses.length,
      expected,
      forced,
      possible,
      none: counts["none"] ?? 0,
      minRequests,
      maxRequests: minRequests + possible,
    };

    expect(plan).toEqual(EXPECTED_REQUEST_PLAN);
    expect(turnClasses.filter(({ toolTurnClass }) => toolTurnClass === "forced").map(({ where }) => where)).toEqual(
      FORCED_TOOL_TURNS,
    );
    expect(plan.maxRequests).toBeLessThanOrEqual(LIVE_BUDGET_REQUESTS);
  });

  it("sets now and timezone in each scenario that checks a weekday, 3 or more days before that weekday", async () => {
    const set = await loadConversationSet();

    expect(
      set
        .filter(({ scenario }) => checkedWeekdaysOf(scenario).length > 0)
        .map(({ scenario }) => scenario.id)
        .sort(),
    ).toEqual(WEEKDAY_SCENARIO_IDS);
    expect(set.flatMap(({ scenario }) => weekdayClockProblems(scenario))).toEqual([]);

    // The rule rejects a scenario with no clock, and the default clock of the runner: on Thursday
    // 2026-01-15, Friday is tomorrow.
    const fridayCheck: Scenario = {
      version: 1,
      id: "friday-check",
      title: "A check for Friday",
      tags: ["time"],
      turns: [{ user: "Where is order 451289?", checks: [{ type: "includes", anyOf: ["Friday"] }] }],
    };
    expect(weekdayClockProblems(fridayCheck)).toEqual([
      "friday-check: checks Friday, but does not set now and timezone",
    ]);
    expect(
      weekdayClockProblems({ ...fridayCheck, timezone: "Asia/Kolkata", now: "2026-01-15T10:00:00+05:30" }),
    ).toEqual(["friday-check: Friday is 1 day(s) after Thursday, the day in the prompt"]);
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
