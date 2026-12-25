import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "../adapters/types.js";
import {
  CANCEL_ORDER_DEFINITION,
  CancelOrderArgsSchema,
  cancelOrderConfirmationRequired,
  createCancelOrderTool,
} from "./cancel-order.js";
import type { HelpRetriever } from "./help/retriever.js";
import { SEEDED_ORDERS, type SeededOrderRecord } from "./order-status.js";
import {
  AppToolExecutor,
  TOOLS_V4_ACTION_DEFINITIONS,
  TOOLS_V4_DEFINITIONS,
  TOOLS_V4_HELP_ACTION_DEFINITIONS,
  TOOLS_V4_HELP_DEFINITIONS,
  toolDefinitionsFor,
  toolSchemaVersionOf,
} from "./registry.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const ctx = (signal: AbortSignal = new AbortController().signal): ToolContext => ({
  sessionId: "s-cancel-order",
  timezone: "UTC",
  signal,
});
const aborted = (): AbortSignal => {
  const ac = new AbortController();
  ac.abort();
  return ac.signal;
};
const args = (id: string): string => JSON.stringify({ order_id: id });
const question = (id: string): string => `You want to cancel order ${id}. Say yes to confirm.`;
const confirmed = (id: string) => ({ previousAgentReply: question(id), userText: "Yes." });
const jsonOf = (value: unknown): string => JSON.stringify(value);

async function statusOf(executor: AppToolExecutor, id: string): Promise<string> {
  return ((await executor.execute("get_order_status", args(id), ctx())) as { status: string }).status;
}
async function seededStatuses(executor: AppToolExecutor): Promise<string[]> {
  return [await statusOf(executor, "1042"), await statusOf(executor, "1089"), await statusOf(executor, "451289")];
}
const MAIN_STATUSES = ["in_transit", "delivered", "processing"];

const retriever: HelpRetriever = {
  name: "test-retriever",
  async search() {
    return [];
  },
};

const confirmationRequired = (id: string, reason: string, message: string) => ({
  cancelled: false,
  order_id: id,
  status: "confirmation_required",
  reason,
  message,
});
const askAgain = (id: string): string =>
  `Order ${id} is not cancelled. First say the order ID ${id} again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.`;
const notYes = (id: string): string =>
  `Order ${id} is not cancelled, because the user did not say yes. Tell the user that the order is not cancelled. If the user wants to cancel it, say the order ID ${id} again and ask the user to say yes.`;

describe("the definitions of cancel_order", () => {
  it("CANCEL_ORDER_DEFINITION has the exact JSON text of 415 characters", () => {
    const expected =
      "{\"name\":\"cancel_order\",\"description\":\"Cancel one order by its order ID. Only an order with the status processing can be cancelled. Call it only after you said the order ID again and the user said yes.\",\"parametersJsonSchema\":{\"type\":\"object\",\"properties\":{\"order_id\":{\"type\":\"string\",\"description\":\"The order identifier that the user confirmed, e.g. '1042'.\"}},\"required\":[\"order_id\"],\"additionalProperties\":false}}";
    expect(expected).toHaveLength(415);
    expect(JSON.stringify(CANCEL_ORDER_DEFINITION)).toBe(expected);
  });

  it("the 2 new lists have the lengths, SHA-256 values and names of the plan", () => {
    const action = JSON.stringify(TOOLS_V4_ACTION_DEFINITIONS);
    expect(action).toHaveLength(762);
    expect(sha256(action)).toBe("dba25fb96075f8781d3e2dc1cb3515839bdce5ec5352d6a2228e04cb277788e0");
    expect(TOOLS_V4_ACTION_DEFINITIONS.map((d) => d.name)).toEqual(["get_order_status", "cancel_order"]);
    const helpAction = JSON.stringify(TOOLS_V4_HELP_ACTION_DEFINITIONS);
    expect(helpAction).toHaveLength(1204);
    expect(sha256(helpAction)).toBe("c040a4ba78b9b01606635f3bd6e8060caf30327bc40892c791d5e6142eef7a53");
    expect(TOOLS_V4_HELP_ACTION_DEFINITIONS.map((d) => d.name)).toEqual([
      "get_order_status",
      "search_help",
      "cancel_order",
    ]);
  });

  it("toolDefinitionsFor gives the 4 constant lists", () => {
    const off = toolDefinitionsFor({ helpSearch: false, actionTool: false });
    expect(off).toBe(TOOLS_V4_DEFINITIONS);
    expect(sha256(JSON.stringify(off))).toBe("9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7");
    expect(toolDefinitionsFor({ helpSearch: true, actionTool: false })).toBe(TOOLS_V4_HELP_DEFINITIONS);
    expect(toolDefinitionsFor({ helpSearch: false, actionTool: true })).toBe(TOOLS_V4_ACTION_DEFINITIONS);
    expect(toolDefinitionsFor({ helpSearch: true, actionTool: true })).toBe(TOOLS_V4_HELP_ACTION_DEFINITIONS);
  });

  it("toolSchemaVersionOf gives the label of each list", () => {
    expect(toolSchemaVersionOf(TOOLS_V4_DEFINITIONS)).toBe("tools-v4");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_DEFINITIONS)).toBe("tools-v4+help-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_ACTION_DEFINITIONS)).toBe("tools-v4+action-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_ACTION_DEFINITIONS)).toBe("tools-v4+help-v1+action-v1");
    expect(toolSchemaVersionOf([])).toBe("tools-v4");
    expect(toolSchemaVersionOf([CANCEL_ORDER_DEFINITION])).toBe("tools-v4+action-v1");
  });
});

describe("AppToolExecutor with the default options", () => {
  it.each([
    ["no option", () => new AppToolExecutor()],
    ["actionTool false", () => new AppToolExecutor({ actionTool: false })],
  ])("is as on main for %s", async (_label, make) => {
    const executor = make();
    expect(executor.definitions).toBe(TOOLS_V4_DEFINITIONS);
    expect(executor.requiresConfirmation("cancel_order")).toBe(false);
    await expect(executor.execute("cancel_order", args("451289"), ctx())).rejects.toThrow(
      "Unknown tool: cancel_order",
    );
    await expect(
      executor.executeWithConfirmation("cancel_order", args("451289"), ctx(), confirmed("451289")),
    ).rejects.toThrow("Unknown tool: cancel_order");
    expect(await seededStatuses(executor)).toEqual(MAIN_STATUSES);
  });

  it("has the help definitions with only a help retriever", () => {
    expect(new AppToolExecutor({ helpRetriever: retriever }).definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
  });
});

describe("AppToolExecutor with actionTool true", () => {
  it("has the action definitions and needs a confirmation only for cancel_order", () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(executor.definitions).toBe(TOOLS_V4_ACTION_DEFINITIONS);
    expect(new AppToolExecutor({ actionTool: true, helpRetriever: retriever }).definitions).toBe(
      TOOLS_V4_HELP_ACTION_DEFINITIONS,
    );
    expect(executor.requiresConfirmation("cancel_order")).toBe(true);
    for (const name of ["get_order_status", "search_help", "x"]) {
      expect(executor.requiresConfirmation(name)).toBe(false);
    }
  });

  it("refuses a plain execute call with no_question and changes no order", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(jsonOf(await executor.execute("cancel_order", args("451289"), ctx()))).toBe(
      jsonOf(confirmationRequired("451289", "no_question", askAgain("451289"))),
    );
    expect(await statusOf(executor, "451289")).toBe("processing");
  });

  it("refuses a no, a yes for a different order ID and a yes with no question", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(
      jsonOf(
        await executor.executeWithConfirmation("cancel_order", args("451289"), ctx(), {
          previousAgentReply: question("451289"),
          userText: "No.",
        }),
      ),
    ).toBe(jsonOf(confirmationRequired("451289", "not_yes", notYes("451289"))));
    expect(
      jsonOf(await executor.executeWithConfirmation("cancel_order", args("1042"), ctx(), confirmed("451289"))),
    ).toBe(jsonOf(confirmationRequired("1042", "order_id_not_in_question", askAgain("1042"))));
    expect(
      jsonOf(
        await executor.executeWithConfirmation("cancel_order", args("451289"), ctx(), {
          previousAgentReply: "Order 451289 is still processing.",
          userText: "Yes.",
        }),
      ),
    ).toBe(jsonOf(confirmationRequired("451289", "no_question", askAgain("451289"))));
    expect(await seededStatuses(executor)).toEqual(MAIN_STATUSES);
  });

  it("runs the guard before the tool, also for an order ID that is not in the data", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(jsonOf(await executor.execute("cancel_order", args("9999"), ctx()))).toBe(
      jsonOf(confirmationRequired("9999", "no_question", askAgain("9999"))),
    );
  });

  it("cancels 451289 after the question and a yes, then gives already_cancelled", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(
      jsonOf(await executor.executeWithConfirmation("cancel_order", args("451289"), ctx(), confirmed("451289"))),
    ).toBe(
      '{"cancelled":true,"order_id":"451289","status":"cancelled","item":"Mechanical Keyboard","message":"Order 451289 is cancelled."}',
    );
    expect(jsonOf(await executor.execute("get_order_status", args("451289"), ctx()))).toBe(
      '{"found":true,"order_id":"451289","status":"cancelled","item":"Mechanical Keyboard","carrier":"BlueDart"}',
    );
    expect(
      jsonOf(await executor.executeWithConfirmation("cancel_order", args("451289"), ctx(), confirmed("451289"))),
    ).toBe(
      jsonOf({
        cancelled: false,
        order_id: "451289",
        status: "already_cancelled",
        message: "Order 451289 is already cancelled.",
      }),
    );
    expect(await statusOf(executor, "1042")).toBe("in_transit");
    expect(await statusOf(executor, "1089")).toBe("delivered");
  });

  it("gives not_cancellable for 1042 and 1089 and not_found for 9999 after a confirmation", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    for (const [id, status] of [
      ["1042", "in_transit"],
      ["1089", "delivered"],
    ] as const) {
      expect(jsonOf(await executor.executeWithConfirmation("cancel_order", args(id), ctx(), confirmed(id)))).toBe(
        jsonOf({
          cancelled: false,
          order_id: id,
          status: "not_cancellable",
          order_status: status,
          message: `Order ${id} cannot be cancelled, because its status is ${status}. Only an order with the status processing can be cancelled.`,
        }),
      );
    }
    expect(
      jsonOf(await executor.executeWithConfirmation("cancel_order", args("9999"), ctx(), confirmed("9999"))),
    ).toBe(jsonOf({ cancelled: false, order_id: "9999", status: "not_found", message: "Order 9999 was not found." }));
    expect(await seededStatuses(executor)).toEqual(MAIN_STATUSES);
  });

  it("changes only the data of its own executor", async () => {
    const own: Record<string, SeededOrderRecord> = { "451289": SEEDED_ORDERS["451289"]! };
    const ownBefore = structuredClone(own);
    const a = new AppToolExecutor({ actionTool: true, orders: own });
    const result = (await a.executeWithConfirmation("cancel_order", args("451289"), ctx(), confirmed("451289"))) as {
      cancelled: boolean;
    };
    expect(result.cancelled).toBe(true);
    expect(await statusOf(a, "451289")).toBe("cancelled");
    expect(own).toEqual(ownBefore);
    expect(SEEDED_ORDERS["451289"]!.status).toBe("processing");
    expect(await statusOf(new AppToolExecutor({ actionTool: true }), "451289")).toBe("processing");
  });

  it("rejects with an aborted signal and does not cancel", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    await expect(executor.execute("cancel_order", args("451289"), ctx(aborted()))).rejects.toThrow(
      "Tool cancel_order aborted",
    );
    await expect(
      executor.executeWithConfirmation("cancel_order", args("451289"), ctx(aborted()), confirmed("451289")),
    ).rejects.toThrow("Tool cancel_order aborted");
    expect(await statusOf(executor, "451289")).toBe("processing");
  });

  it("rejects bad arguments for execute and for a permitted confirmation", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    for (const bad of ["{}", '{"order_id":""}', '{"order_id":"451289","x":1}']) {
      await expect(executor.execute("cancel_order", bad, ctx())).rejects.toThrow(/^Invalid arguments for cancel_order/);
      await expect(
        executor.executeWithConfirmation("cancel_order", bad, ctx(), confirmed("451289")),
      ).rejects.toThrow(/^Invalid arguments for cancel_order/);
    }
    await expect(executor.execute("cancel_order", "not json", ctx())).rejects.toThrow(
      /^Invalid JSON arguments for cancel_order/,
    );
    await expect(
      executor.executeWithConfirmation("cancel_order", "not json", ctx(), confirmed("451289")),
    ).rejects.toThrow(/^Invalid JSON arguments for cancel_order/);
    expect(await statusOf(executor, "451289")).toBe("processing");
  });
});

describe("createCancelOrderTool", () => {
  it("gives not_found for constructor and __proto__ and does not change the orders", async () => {
    const orders: Record<string, SeededOrderRecord> = { ...SEEDED_ORDERS };
    const before = structuredClone(orders);
    const tool = createCancelOrderTool(orders);
    for (const id of ["constructor", "__proto__"]) {
      expect(jsonOf(await tool.run({ order_id: id }, ctx()))).toBe(
        jsonOf({ cancelled: false, order_id: id, status: "not_found", message: `Order ${id} was not found.` }),
      );
    }
    expect(orders).toEqual(before);
  });

  it("rejects with cancel_order aborted and does not change the orders", async () => {
    const orders: Record<string, SeededOrderRecord> = { ...SEEDED_ORDERS };
    await expect(createCancelOrderTool(orders).run({ order_id: "451289" }, ctx(aborted()))).rejects.toThrow(
      "cancel_order aborted",
    );
    expect(orders["451289"]).toBe(SEEDED_ORDERS["451289"]);
  });

  it("CancelOrderArgsSchema trims the order ID and is strict", () => {
    expect(CancelOrderArgsSchema.parse({ order_id: " 451289 " })).toEqual({ order_id: "451289" });
    expect(CancelOrderArgsSchema.safeParse({ order_id: "1", x: 1 }).success).toBe(false);
  });

  it("no result form has a key id, or a key that ends with _id or Id, other than order_id", async () => {
    const tool = createCancelOrderTool({ ...SEEDED_ORDERS });
    const results: Record<string, unknown>[] = [
      (await tool.run({ order_id: "451289" }, ctx())) as unknown as Record<string, unknown>,
      (await tool.run({ order_id: "451289" }, ctx())) as unknown as Record<string, unknown>,
      (await tool.run({ order_id: "1042" }, ctx())) as unknown as Record<string, unknown>,
      (await tool.run({ order_id: "9999" }, ctx())) as unknown as Record<string, unknown>,
      ...(["no_question", "order_id_not_in_question", "not_yes"] as const).map(
        (reason) => cancelOrderConfirmationRequired("451289", reason) as unknown as Record<string, unknown>,
      ),
    ];
    expect(results.map((r) => r.status)).toEqual([
      "cancelled",
      "already_cancelled",
      "not_cancellable",
      "not_found",
      "confirmation_required",
      "confirmation_required",
      "confirmation_required",
    ]);
    for (const result of results) {
      const idKeys = Object.keys(result).filter(
        (key) => key !== "order_id" && (key === "id" || key.endsWith("_id") || key.endsWith("Id")),
      );
      expect(idKeys).toEqual([]);
    }
  });
});
