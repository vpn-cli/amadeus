import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "../adapters/types.js";
import {
  CANCEL_ORDER_DEFINITION,
  CANCEL_ORDER_TOOL_NAME,
  CancelOrderArgsSchema,
  cancelOrderConfirmationRequired,
  createCancelOrderTool,
} from "./cancel-order.js";
import type { HelpRetriever } from "./help/retriever.js";
import { SEEDED_ORDERS, type SeededOrderRecord } from "./order-status.js";
import {
  AppToolExecutor,
  TOOL_SCHEMA_VERSION_ACTION,
  TOOL_SCHEMA_VERSION_HELP_ACTION,
  TOOLS_V4_ACTION_DEFINITIONS,
  TOOLS_V4_DEFINITIONS,
  TOOLS_V4_HELP_ACTION_DEFINITIONS,
  TOOLS_V4_HELP_DEFINITIONS,
  toolDefinitionsFor,
  toolSchemaVersionOf,
} from "./registry.js";
import { SEARCH_HELP_DEFINITION } from "./search-help.js";

// Locked test of the verifier (run 20261225-0820-action, subtask S2). Do not change it.
// The texts and SHA-256 values come from out/plan-action-texts.json of the plan step.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const Q = "You want to cancel order 451289. Say yes to confirm.";
const YES = { previousAgentReply: Q, userText: "Yes." } as const;
const questionFor = (id: string) => ({
  previousAgentReply: `You want to cancel order ${id}. Say yes to confirm.`,
  userText: "Yes.",
});
const args = (id: string) => JSON.stringify({ order_id: id });

const ctxOf = (signal: AbortSignal = new AbortController().signal): ToolContext => ({
  sessionId: "s-verify-action",
  timezone: "UTC",
  signal,
});
const abortedSignal = (): AbortSignal => {
  const ac = new AbortController();
  ac.abort();
  return ac.signal;
};

const CANCEL_JSON =
  "{\"name\":\"cancel_order\",\"description\":\"Cancel one order by its order ID. Only an order with the status processing can be cancelled. Call it only after you said the order ID again and the user said yes.\",\"parametersJsonSchema\":{\"type\":\"object\",\"properties\":{\"order_id\":{\"type\":\"string\",\"description\":\"The order identifier that the user confirmed, e.g. '1042'.\"}},\"required\":[\"order_id\"],\"additionalProperties\":false}}";

const NO_QUESTION_451289 = {
  cancelled: false,
  order_id: "451289",
  status: "confirmation_required",
  reason: "no_question",
  message:
    "Order 451289 is not cancelled. First say the order ID 451289 again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.",
};
const OTHER_ORDER_1042 = {
  cancelled: false,
  order_id: "1042",
  status: "confirmation_required",
  reason: "order_id_not_in_question",
  message:
    "Order 1042 is not cancelled. First say the order ID 1042 again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.",
};
const NOT_YES_451289 = {
  cancelled: false,
  order_id: "451289",
  status: "confirmation_required",
  reason: "not_yes",
  message:
    "Order 451289 is not cancelled, because the user did not say yes. Tell the user that the order is not cancelled. If the user wants to cancel it, say the order ID 451289 again and ask the user to say yes.",
};
const DONE_451289 =
  "{\"cancelled\":true,\"order_id\":\"451289\",\"status\":\"cancelled\",\"item\":\"Mechanical Keyboard\",\"message\":\"Order 451289 is cancelled.\"}";
const RECORD_AFTER_CANCEL_451289 =
  "{\"found\":true,\"order_id\":\"451289\",\"status\":\"cancelled\",\"item\":\"Mechanical Keyboard\",\"carrier\":\"BlueDart\"}";
const ALREADY_451289 = {
  cancelled: false,
  order_id: "451289",
  status: "already_cancelled",
  message: "Order 451289 is already cancelled.",
};
const NOT_CANCELLABLE_1042 = {
  cancelled: false,
  order_id: "1042",
  status: "not_cancellable",
  order_status: "in_transit",
  message:
    "Order 1042 cannot be cancelled, because its status is in_transit. Only an order with the status processing can be cancelled.",
};
const NOT_CANCELLABLE_1089 = {
  cancelled: false,
  order_id: "1089",
  status: "not_cancellable",
  order_status: "delivered",
  message:
    "Order 1089 cannot be cancelled, because its status is delivered. Only an order with the status processing can be cancelled.",
};
const NOT_FOUND_9999 = {
  cancelled: false,
  order_id: "9999",
  status: "not_found",
  message: "Order 9999 was not found.",
};

const same = (value: unknown, expected: unknown) => expect(JSON.stringify(value)).toBe(JSON.stringify(expected));

async function statusOf(executor: AppToolExecutor, id: string): Promise<string> {
  const result = (await executor.execute("get_order_status", args(id), ctxOf())) as { status: string };
  return result.status;
}

async function seededStatuses(executor: AppToolExecutor): Promise<string[]> {
  return [await statusOf(executor, "1042"), await statusOf(executor, "1089"), await statusOf(executor, "451289")];
}
const MAIN_STATUSES = ["in_transit", "delivered", "processing"];

const stubRetriever: HelpRetriever = {
  name: "stub",
  async search() {
    return [];
  },
};

function idKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) idKeys(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key !== "order_id" && (key === "id" || key.endsWith("_id") || key.endsWith("Id"))) out.push(key);
      idKeys(item, out);
    }
  }
  return out;
}

describe("verify S2: definitions and labels", () => {
  it("CANCEL_ORDER_DEFINITION has the exact JSON text of the plan", () => {
    expect(CANCEL_ORDER_TOOL_NAME).toBe("cancel_order");
    expect(CANCEL_JSON).toHaveLength(415);
    expect(JSON.stringify(CANCEL_ORDER_DEFINITION)).toBe(CANCEL_JSON);
  });

  it("the 4 definition lists have the lengths, SHA-256 values and names of the plan", () => {
    const cases = [
      [TOOLS_V4_DEFINITIONS, 346, "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7", ["get_order_status"]],
      [
        TOOLS_V4_HELP_DEFINITIONS,
        788,
        "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc",
        ["get_order_status", "search_help"],
      ],
      [
        TOOLS_V4_ACTION_DEFINITIONS,
        762,
        "dba25fb96075f8781d3e2dc1cb3515839bdce5ec5352d6a2228e04cb277788e0",
        ["get_order_status", "cancel_order"],
      ],
      [
        TOOLS_V4_HELP_ACTION_DEFINITIONS,
        1204,
        "c040a4ba78b9b01606635f3bd6e8060caf30327bc40892c791d5e6142eef7a53",
        ["get_order_status", "search_help", "cancel_order"],
      ],
    ] as const;
    for (const [list, length, hash, names] of cases) {
      expect(JSON.stringify(list)).toHaveLength(length);
      expect(sha256(JSON.stringify(list))).toBe(hash);
      expect(list.map((d) => d.name)).toEqual(names);
    }
    expect(TOOLS_V4_ACTION_DEFINITIONS[0]).toBe(TOOLS_V4_DEFINITIONS[0]);
    expect(TOOLS_V4_ACTION_DEFINITIONS[1]).toBe(CANCEL_ORDER_DEFINITION);
    expect(TOOLS_V4_HELP_ACTION_DEFINITIONS[1]).toBe(SEARCH_HELP_DEFINITION);
    expect(TOOLS_V4_HELP_ACTION_DEFINITIONS[2]).toBe(CANCEL_ORDER_DEFINITION);
  });

  it("toolDefinitionsFor gives the same constant list each time", () => {
    const off = toolDefinitionsFor({ helpSearch: false, actionTool: false });
    expect(off).toBe(TOOLS_V4_DEFINITIONS);
    expect(sha256(JSON.stringify(off))).toBe("9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7");
    expect(toolDefinitionsFor({ helpSearch: true, actionTool: false })).toBe(TOOLS_V4_HELP_DEFINITIONS);
    expect(toolDefinitionsFor({ helpSearch: false, actionTool: true })).toBe(TOOLS_V4_ACTION_DEFINITIONS);
    expect(toolDefinitionsFor({ helpSearch: true, actionTool: true })).toBe(TOOLS_V4_HELP_ACTION_DEFINITIONS);
    expect(toolDefinitionsFor({ helpSearch: false, actionTool: false })).toBe(off);
  });

  it("toolSchemaVersionOf gives the 4 labels", () => {
    expect(TOOL_SCHEMA_VERSION_ACTION).toBe("tools-v4+action-v1");
    expect(TOOL_SCHEMA_VERSION_HELP_ACTION).toBe("tools-v4+help-v1+action-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_DEFINITIONS)).toBe("tools-v4");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_DEFINITIONS)).toBe("tools-v4+help-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_ACTION_DEFINITIONS)).toBe("tools-v4+action-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_ACTION_DEFINITIONS)).toBe("tools-v4+help-v1+action-v1");
    expect(toolSchemaVersionOf([])).toBe("tools-v4");
    expect(toolSchemaVersionOf([CANCEL_ORDER_DEFINITION])).toBe("tools-v4+action-v1");
  });

  it("CancelOrderArgsSchema trims the order ID and is strict", () => {
    expect(CancelOrderArgsSchema.parse({ order_id: " 451289 " })).toEqual({ order_id: "451289" });
    for (const bad of [{}, { order_id: "" }, { order_id: "   " }, { order_id: 451289 }, { order_id: "1", x: 1 }]) {
      expect(CancelOrderArgsSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("verify S2: the default executor", () => {
  it("is as on main for no option and for actionTool false", async () => {
    for (const executor of [new AppToolExecutor(), new AppToolExecutor({ actionTool: false })]) {
      expect(executor.definitions).toBe(TOOLS_V4_DEFINITIONS);
      expect(executor.requiresConfirmation("cancel_order")).toBe(false);
      expect(executor.requiresConfirmation("get_order_status")).toBe(false);
      await expect(executor.execute("cancel_order", args("451289"), ctxOf())).rejects.toThrow(
        "Unknown tool: cancel_order",
      );
      await expect(executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), YES)).rejects.toThrow(
        "Unknown tool: cancel_order",
      );
      same(
        await executor.executeWithConfirmation("get_order_status", args("451289"), ctxOf(), YES),
        await executor.execute("get_order_status", args("451289"), ctxOf()),
      );
      expect(await seededStatuses(executor)).toEqual(MAIN_STATUSES);
    }
    expect(new AppToolExecutor({ helpRetriever: stubRetriever }).definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
  });
});

describe("verify S2: the executor with actionTool true", () => {
  it("has the action definitions and needs a confirmation only for cancel_order", () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(executor.definitions).toBe(TOOLS_V4_ACTION_DEFINITIONS);
    expect(new AppToolExecutor({ actionTool: true, helpRetriever: stubRetriever }).definitions).toBe(
      TOOLS_V4_HELP_ACTION_DEFINITIONS,
    );
    expect(executor.requiresConfirmation("cancel_order")).toBe(true);
    for (const name of ["get_order_status", "search_help", "x"]) {
      expect(executor.requiresConfirmation(name)).toBe(false);
    }
  });

  it("refuses a plain execute call with the no_question result and changes no order", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    same(await executor.execute("cancel_order", args("451289"), ctxOf()), NO_QUESTION_451289);
    expect(await statusOf(executor, "451289")).toBe("processing");
  });

  it("refuses a no, and a yes for a different order ID, and changes no order", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    same(
      await executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), {
        previousAgentReply: Q,
        userText: "No.",
      }),
      NOT_YES_451289,
    );
    same(await executor.executeWithConfirmation("cancel_order", args("1042"), ctxOf(), YES), OTHER_ORDER_1042);
    same(
      await executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), {
        previousAgentReply: null,
        userText: "Yes.",
      }),
      NO_QUESTION_451289,
    );
    expect(await seededStatuses(executor)).toEqual(MAIN_STATUSES);
  });

  it("runs the guard before the tool, also for an order ID that is not in the data", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    const result = (await executor.execute("cancel_order", args("9999"), ctxOf())) as Record<string, unknown>;
    expect(result.status).toBe("confirmation_required");
    expect(result.order_id).toBe("9999");
    expect(result.reason).toBe("no_question");
  });

  it("cancels 451289 after the question and a yes, then gives already_cancelled", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(JSON.stringify(await executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), YES))).toBe(
      DONE_451289,
    );
    expect(JSON.stringify(await executor.execute("get_order_status", args("451289"), ctxOf()))).toBe(
      RECORD_AFTER_CANCEL_451289,
    );
    same(await executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), YES), ALREADY_451289);
    expect(await statusOf(executor, "1042")).toBe("in_transit");
    expect(await statusOf(executor, "1089")).toBe("delivered");
  });

  it("cleans the order ID of the call: #451289 cancels order 451289", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(JSON.stringify(await executor.executeWithConfirmation("cancel_order", args("#451289"), ctxOf(), YES))).toBe(
      DONE_451289,
    );
  });

  it("gives not_cancellable for 1042 and 1089 and not_found for 9999 after a confirmation", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    same(
      await executor.executeWithConfirmation("cancel_order", args("1042"), ctxOf(), questionFor("1042")),
      NOT_CANCELLABLE_1042,
    );
    same(
      await executor.executeWithConfirmation("cancel_order", args("1089"), ctxOf(), questionFor("1089")),
      NOT_CANCELLABLE_1089,
    );
    same(
      await executor.executeWithConfirmation("cancel_order", args("9999"), ctxOf(), questionFor("9999")),
      NOT_FOUND_9999,
    );
    expect(await seededStatuses(executor)).toEqual(MAIN_STATUSES);
  });

  it("changes only the data of its own executor", async () => {
    const own: Record<string, SeededOrderRecord> = {
      "451289": SEEDED_ORDERS["451289"]!,
      "7001": { found: true, order_id: "7001", status: "processing", item: "Desk Lamp", carrier: "Delhivery", eta: "Monday" },
    };
    const ownBefore = structuredClone(own);
    const seededBefore = structuredClone(SEEDED_ORDERS);
    const a = new AppToolExecutor({ actionTool: true, orders: own });
    expect(JSON.parse(JSON.stringify(await a.executeWithConfirmation("cancel_order", args("7001"), ctxOf(), questionFor("7001"))))).toMatchObject({
      cancelled: true,
      order_id: "7001",
    });
    expect(JSON.stringify(await a.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), YES))).toBe(DONE_451289);
    expect(own).toEqual(ownBefore);
    expect(SEEDED_ORDERS).toEqual(seededBefore);
    expect(SEEDED_ORDERS["451289"]!.status).toBe("processing");
    expect(await statusOf(new AppToolExecutor({ actionTool: true }), "451289")).toBe("processing");
    expect(await statusOf(new AppToolExecutor({ actionTool: true, orders: own }), "7001")).toBe("processing");
    expect(await statusOf(new AppToolExecutor(), "451289")).toBe("processing");
  });

  it("rejects bad arguments before the guard, for execute and for a permitted confirmation", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    for (const bad of ["{}", '{"order_id":""}', '{"order_id":"   "}', '{"order_id":451289}', '{"order_id":"451289","x":1}']) {
      await expect(executor.execute("cancel_order", bad, ctxOf())).rejects.toThrow(/^Invalid arguments for cancel_order/);
      await expect(executor.executeWithConfirmation("cancel_order", bad, ctxOf(), YES)).rejects.toThrow(
        /^Invalid arguments for cancel_order/,
      );
    }
    await expect(executor.execute("cancel_order", "not json", ctxOf())).rejects.toThrow(
      /^Invalid JSON arguments for cancel_order/,
    );
    await expect(executor.executeWithConfirmation("cancel_order", "not json", ctxOf(), YES)).rejects.toThrow(
      /^Invalid JSON arguments for cancel_order/,
    );
    expect(await statusOf(executor, "451289")).toBe("processing");
  });

  it("rejects with an aborted signal and does not cancel", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    await expect(executor.execute("cancel_order", args("451289"), ctxOf(abortedSignal()))).rejects.toThrow(
      "Tool cancel_order aborted",
    );
    await expect(
      executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(abortedSignal()), YES),
    ).rejects.toThrow("Tool cancel_order aborted");
    expect(await statusOf(executor, "451289")).toBe("processing");
  });

  it("runs search_help and cancel_order in one executor with a help retriever", async () => {
    const executor = new AppToolExecutor({ actionTool: true, helpRetriever: stubRetriever });
    const help = (await executor.execute("search_help", '{"query":"refund time"}', ctxOf())) as { found: boolean };
    expect(help.found).toBe(false);
    expect(JSON.stringify(await executor.executeWithConfirmation("cancel_order", args("451289"), ctxOf(), YES))).toBe(
      DONE_451289,
    );
  });
});

describe("verify S2: createCancelOrderTool", () => {
  it("has the name cancel_order and replaces the record with a new object", async () => {
    const old = SEEDED_ORDERS["451289"]!;
    const orders: Record<string, SeededOrderRecord> = { "451289": old };
    const tool = createCancelOrderTool(orders);
    expect(tool.name).toBe("cancel_order");
    expect(JSON.stringify(await tool.run({ order_id: "451289" }, ctxOf()))).toBe(DONE_451289);
    expect(JSON.stringify(orders["451289"])).toBe(RECORD_AFTER_CANCEL_451289);
    expect(orders["451289"]).not.toBe(old);
    expect(old.status).toBe("processing");
    expect(old.eta).toBe("Friday");
    same(await tool.run({ order_id: "451289" }, ctxOf()), ALREADY_451289);
  });

  it("gives not_found for the keys of Object.prototype and does not change the orders", async () => {
    const orders: Record<string, SeededOrderRecord> = { ...SEEDED_ORDERS };
    const before = structuredClone(orders);
    const tool = createCancelOrderTool(orders);
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      same(await tool.run({ order_id: id }, ctxOf()), {
        cancelled: false,
        order_id: id,
        status: "not_found",
        message: `Order ${id} was not found.`,
      });
    }
    expect(orders).toEqual(before);
    expect(Object.keys(orders).sort()).toEqual(["1042", "1089", "451289"]);
  });

  it("rejects with cancel_order aborted for an aborted signal and changes no order", async () => {
    const orders: Record<string, SeededOrderRecord> = { ...SEEDED_ORDERS };
    const tool = createCancelOrderTool(orders);
    await expect(tool.run({ order_id: "451289" }, ctxOf(abortedSignal()))).rejects.toThrow("cancel_order aborted");
    expect(orders["451289"]).toBe(SEEDED_ORDERS["451289"]);
  });

  it("cancelOrderConfirmationRequired gives the 3 refusal results", () => {
    same(cancelOrderConfirmationRequired("451289", "no_question"), NO_QUESTION_451289);
    same(cancelOrderConfirmationRequired("1042", "order_id_not_in_question"), OTHER_ORDER_1042);
    same(cancelOrderConfirmationRequired("451289", "not_yes"), NOT_YES_451289);
  });

  it("no result form has a key id, or a key that ends with _id or Id, other than order_id", async () => {
    const orders: Record<string, SeededOrderRecord> = { ...SEEDED_ORDERS };
    const tool = createCancelOrderTool(orders);
    const results: unknown[] = [
      await tool.run({ order_id: "451289" }, ctxOf()),
      await tool.run({ order_id: "451289" }, ctxOf()),
      await tool.run({ order_id: "1042" }, ctxOf()),
      await tool.run({ order_id: "9999" }, ctxOf()),
      cancelOrderConfirmationRequired("451289", "no_question"),
      cancelOrderConfirmationRequired("451289", "order_id_not_in_question"),
      cancelOrderConfirmationRequired("451289", "not_yes"),
    ];
    expect(results.map((r) => (r as { status: string }).status)).toEqual([
      "cancelled",
      "already_cancelled",
      "not_cancellable",
      "not_found",
      "confirmation_required",
      "confirmation_required",
      "confirmation_required",
    ]);
    for (const result of results) {
      expect(idKeys(result)).toEqual([]);
    }
  });
});
