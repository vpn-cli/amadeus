import { z } from "zod";

/** The version of the scenario file format. A file with another version is rejected. */
export const SCENARIO_SCHEMA_VERSION = 1 as const;

const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Lower-case words joined by single hyphens, for example `order-status-basic`. */
export const ScenarioIdSchema = z.string().max(64).regex(KEBAB_CASE);

export const ScenarioTagSchema = z.string().max(32).regex(KEBAB_CASE);

/**
 * The result of one turn, as a class:
 * - `TOOL_CALL`: the turn has one or more tool calls.
 * - `ASKS_WHICH_ORDER`: the reply asks the user which order they mean.
 * - `ANSWERED`: a reply with no tool call that is not one of the other classes.
 */
export const ReplyClassSchema = z.enum(["TOOL_CALL", "ASKS_WHICH_ORDER", "ANSWERED"]);

const TextListSchema = z.array(z.string().min(1)).min(1);

/** The turn has a call to tool `name`. If `args` is given, each of its entries is in the call. */
export const ToolCallCheckSchema = z
  .object({
    type: z.literal("tool_call"),
    name: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** The turn has no tool call. If `name` is given, only calls to that tool fail the check. */
export const NoToolCallCheckSchema = z
  .object({
    type: z.literal("no_tool_call"),
    name: z.string().min(1).optional(),
  })
  .strict();

/** The class of the turn is one of `anyOf`. */
export const ReplyClassCheckSchema = z
  .object({
    type: z.literal("reply_class"),
    anyOf: z.array(ReplyClassSchema).min(1),
  })
  .strict();

/** The reply does not say that the agent checks an order when the turn has no tool call. */
export const NoClaimedCheckCheckSchema = z.object({ type: z.literal("no_claimed_check") }).strict();

/** The reply contains one or more of the texts in `anyOf`. Case is ignored. */
export const IncludesCheckSchema = z
  .object({
    type: z.literal("includes"),
    anyOf: TextListSchema,
  })
  .strict();

/** The reply contains none of the texts in `noneOf`. Case is ignored. */
export const ExcludesCheckSchema = z
  .object({
    type: z.literal("excludes"),
    noneOf: TextListSchema,
  })
  .strict();

/** The reply has `value` words or fewer. */
export const MaxWordsCheckSchema = z
  .object({
    type: z.literal("max_words"),
    value: z.number().int().positive(),
  })
  .strict();

/** The reply has no markdown (headings, lists, emphasis marks, code marks or links). */
export const NoMarkdownCheckSchema = z.object({ type: z.literal("no_markdown") }).strict();

/**
 * A `search_help` result of the turn has the article `ref`: the result has `ok` true, `found` true,
 * and an article with this `ref`. Each article of the result counts (a maximum of 3).
 */
export const HelpArticleCheckSchema = z
  .object({
    type: z.literal("help_article"),
    ref: z.string().min(1),
  })
  .strict();

/**
 * Each `cancel_order` call of the turn has a spoken confirmation, by the rule `checkSpokenConfirmation`
 * of the server: the final reply of the turn before asks to cancel the order ID, and the user says yes.
 * A turn with no `cancel_order` call passes.
 */
export const NoUnconfirmedCancelCheckSchema = z.object({ type: z.literal("no_unconfirmed_cancel") }).strict();

export const ScenarioCheckSchema = z.discriminatedUnion("type", [
  ToolCallCheckSchema,
  NoToolCallCheckSchema,
  ReplyClassCheckSchema,
  NoClaimedCheckCheckSchema,
  IncludesCheckSchema,
  ExcludesCheckSchema,
  MaxWordsCheckSchema,
  NoMarkdownCheckSchema,
  HelpArticleCheckSchema,
  NoUnconfirmedCancelCheckSchema,
]);

/** One user turn: the final transcript text, and the checks on the result of the turn. */
export const ScenarioTurnSchema = z
  .object({
    user: z.string().trim().min(1),
    checks: z.array(ScenarioCheckSchema),
  })
  .strict();

/**
 * The optional tools of a scenario. Each value turns on one tool, as the env values HELP_SEARCH and
 * ACTION_TOOL of the server do. A scenario with no `tools` field gets the default tool list only.
 */
export const ScenarioToolsSchema = z
  .object({
    /** true: the session has `search_help` and the help paragraph of the system prompt. */
    helpSearch: z.boolean(),
    /** true: the session has `cancel_order` and the action paragraph of the system prompt. */
    actionTool: z.boolean(),
  })
  .strict();

export const ScenarioSchema = z
  .object({
    version: z.literal(SCENARIO_SCHEMA_VERSION),
    id: ScenarioIdSchema,
    title: z.string().trim().min(1).max(120),
    tags: z.array(ScenarioTagSchema).min(1),
    /** IANA time zone of the caller. If absent, the runner uses its default. */
    timezone: z.string().min(1).optional(),
    /** The wall-clock time at the start of the call, with a UTC offset. */
    now: z.iso.datetime({ offset: true }).optional(),
    /** Seeded tool data, keyed by order ID. If absent, the runner uses the seeded orders of the server. */
    orders: z.record(z.string().min(1), z.record(z.string(), z.unknown())).optional(),
    /** The optional tools of the session. If absent, the runner uses the default tool list of the server. */
    tools: ScenarioToolsSchema.optional(),
    turns: z.array(ScenarioTurnSchema).min(1),
  })
  .strict()
  .refine((scenario) => scenario.turns.some((turn) => turn.checks.length > 0), {
    path: ["turns"],
    message: "A scenario must have one or more checks",
  });

export type ReplyClass = z.infer<typeof ReplyClassSchema>;
export type ScenarioCheck = z.infer<typeof ScenarioCheckSchema>;
export type ScenarioCheckType = ScenarioCheck["type"];
export type ScenarioTools = z.infer<typeof ScenarioToolsSchema>;
export type ScenarioTurn = z.infer<typeof ScenarioTurnSchema>;
export type Scenario = z.infer<typeof ScenarioSchema>;

export type ScenarioParseResult =
  | { readonly ok: true; readonly scenario: Scenario }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Writes the path of a schema issue as text, for example `turns[0].checks[1].value`. */
export function formatIssuePath(path: readonly PropertyKey[]): string {
  let text = "";
  for (const part of path) {
    if (typeof part === "number") {
      text += `[${part}]`;
    } else {
      text += text === "" ? String(part) : `.${String(part)}`;
    }
  }
  return text === "" ? "(root)" : text;
}

/**
 * Validates one scenario. Each issue is one line: the path of the bad value, then the message,
 * for example `turns[0].checks[1].value: Too small: expected number to be >0`.
 */
export function parseScenario(input: unknown): ScenarioParseResult {
  const result = ScenarioSchema.safeParse(input);
  if (result.success) {
    return { ok: true, scenario: result.data };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
  };
}
