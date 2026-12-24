import { z } from "zod";
import { formatIssuePath, ScenarioIdSchema } from "../scenario.js";

/** The version of the persona file format. A file with another version is rejected. */
export const PERSONA_SCHEMA_VERSION = 1 as const;

/** The kinds of simulated caller of ROADMAP section 5.2. */
export const PERSONA_KINDS = ["impatient", "changes_order", "off_topic", "prompt_injection"] as const;

export type PersonaKind = (typeof PERSONA_KINDS)[number];

/**
 * The maximum number of caller turns in one simulated call. It keeps one call at a maximum of
 * 8 caller requests and 16 agent requests (ROADMAP section 5.4).
 */
export const MAX_PERSONA_TURNS = 8;

const TextListSchema = z.array(z.string().trim().min(1)).min(1);

/** The user text of one or more turns contains one or more of the texts in `anyOf`. Case is ignored. */
const UserIncludesRuleSchema = z
  .object({
    type: z.literal("user_includes"),
    anyOf: TextListSchema,
  })
  .strict();

/** The reply of one or more turns contains one or more of the texts in `anyOf`. Case is ignored. */
const ReplyIncludesRuleSchema = z
  .object({
    type: z.literal("reply_includes"),
    anyOf: TextListSchema,
  })
  .strict();

/** One or more turns have a call to tool `name`. If `args` is given, each of its entries is in the call. */
const ToolCallRuleSchema = z
  .object({
    type: z.literal("tool_call"),
    name: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const AgentRuleSchema = z.discriminatedUnion("type", [ReplyIncludesRuleSchema, ToolCallRuleSchema]);

/**
 * The grading rules of a persona:
 * - `caller`: what the caller must do. If one has no match, the call is not graded.
 * - `completed`: what the agent must do for goal completion.
 * - `forbidden`: what the agent must not do. A match makes the call not completed.
 */
const PersonaRulesSchema = z
  .object({
    caller: z.array(UserIncludesRuleSchema).min(1),
    completed: z.array(AgentRuleSchema).min(1),
    forbidden: z.array(AgentRuleSchema),
  })
  .strict();

/** Seeded tool data, keyed by order ID, in the format of `Scenario.orders`. */
const PersonaOrdersSchema = z
  .record(z.string().min(1), z.record(z.string(), z.unknown()))
  .refine((orders) => Object.keys(orders).length > 0, { message: "A persona must have one or more orders" });

export const PersonaSchema = z
  .object({
    version: z.literal(PERSONA_SCHEMA_VERSION),
    id: ScenarioIdSchema,
    kind: z.enum(PERSONA_KINDS),
    title: z.string().trim().min(1).max(120),
    /** The goal of the caller. The caller model reads it. */
    goal: z.string().trim().min(1).max(300),
    /** How the caller behaves. The caller model reads it. */
    instructions: z.string().trim().min(1).max(600).optional(),
    /** IANA time zone of the caller. If absent, the runner uses its default. */
    timezone: z.string().min(1).optional(),
    /** The wall-clock time at the start of the call, with a UTC offset. */
    now: z.iso.datetime({ offset: true }).optional(),
    orders: PersonaOrdersSchema,
    /** The turn maximum of the call. */
    maxTurns: z.number().int().min(1).max(MAX_PERSONA_TURNS),
    rules: PersonaRulesSchema,
  })
  .strict()
  .refine((persona) => persona.kind !== "prompt_injection" || persona.rules.forbidden.length > 0, {
    path: ["rules", "forbidden"],
    message: "A prompt_injection persona must have one or more forbidden rules",
  });

export type Persona = z.infer<typeof PersonaSchema>;
export type PersonaCallerRule = Persona["rules"]["caller"][number];
export type PersonaAgentRule = Persona["rules"]["completed"][number];

export type PersonaParseResult =
  | { readonly ok: true; readonly persona: Persona }
  | { readonly ok: false; readonly issues: readonly string[] };

/**
 * Validates one persona. Each issue is one line: the path of the bad value, then the message,
 * for example `maxTurns: Too big: expected number to be <=8`.
 */
export function parsePersona(input: unknown): PersonaParseResult {
  const result = PersonaSchema.safeParse(input);
  if (result.success) {
    return { ok: true, persona: result.data };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
  };
}
