import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_SESSION_TIMEZONE,
  EXPECTED_ORDER_ID,
  NEAR_MISS_SHIPPING_PROMPT,
  NEAR_MISS_TIME_PROMPT,
  PROMPT_VERSION_V2,
  PROMPT_VERSION_V3,
  PROMPT_VERSION_V3_1,
  PROMPT_VERSION_V3_2,
  PROMPT_VERSION_V3_3,
  SYSTEM_PROMPT_V2,
  SYSTEM_PROMPT_V3,
  SYSTEM_PROMPT_V3T,
  SYSTEM_PROMPT_V3_1T,
  SYSTEM_PROMPT_V3_2T,
  SYSTEM_PROMPT_V3_3T,
  TOOL_SCHEMA_VERSION_V3,
  TOOL_SCHEMA_VERSION_V4,
  VOICE_TOOLS_V3,
  VOICE_TOOLS_V4,
  buildSystemPromptWithTime,
  resolveValidTimeZone,
  type OpenAiToolDefinition,
  type PromptVersion,
  type ToolSchemaVersion,
} from "./config.js";
import {
  detectOrderIntent,
  extractOrderIdsFromUserText,
  mergeKnownOrderIds,
} from "./order-intent.js";
import {
  PRACTICE_CALL_TIMEZONE,
  PRACTICE_CALL_WALL_NOW_MS,
  buildPracticeCallProbeContext,
  type PracticeCallAssistantTextOverride,
} from "./practice-call.js";
import { formatMs, summarize, type DistributionStats } from "./stats.js";
import {
  detectClaimedCheckWithoutToolCall,
  formatStreamErrorReason,
  hasThinkTag,
  validateCurrentTimeV3ToolCalls,
  validateOrderStatusToolCalls,
  type AssembledToolCall,
  type StreamErrorInfo,
  type StreamUsage,
  type Task3dErrorClass,
} from "./stream-parser.js";
import {
  DEFAULT_TOKENS_PER_REQUEST,
  GROQ_TPD_LIMIT,
  LEDGER_WINDOW_MS,
  evaluateGroqTokenBudgets,
  evaluateRpdBudget,
  type ModelTokenBudget,
  type RpdBudgetEvaluation,
  type RpdScope,
  type UsageLedgerEntry,
} from "./usage-ledger.js";

export const TASK3E_MODEL = "qwen/qwen3.8-27b" as const;
export const TASK3E_REASONING_EFFORT = "low" as const;
export const TASK3E_REASONING_FORMAT = "parsed" as const;
export const TASK3E_DEFAULT_N = 10;
export const TASK3E_MAX_ESTIMATED_TOKENS = 120_000;
export const TASK3E_PACING_MS = 4000;
export const TASK3E_MAX_ATTEMPTS = 5;

export type Task3eHistoryVariant = "H1" | "H2";
export type Task3eProbeId =
  | "P1"
  | "P2"
  | "P3"
  | "NM1"
  | "NM2"
  | "T2"
  | "T8"
  | "T8b"
  | "T9"
  | "T10"
  | "T11";
export type Task3eCellId =
  | "v2_H1"
  | "v3_H1"
  | "v3_H2"
  | "v3t_H1"
  | "v3tf_H1"
  | "v3tfB_H1"
  | "v3_2tf_H1"
  | "v3_3tf_H1"
  | "v3_3tf_E"
  | "v3_3tf_H2E";
export type Task3eCliCellId =
  | "v2-H1"
  | "v3-H1"
  | "v3-H2"
  | "v3t-H1"
  | "v3tf-H1"
  | "v3tfB-H1"
  | "v3_2tf-H1"
  | "v3_3tf-H1"
  | "v3_3tf-E"
  | "v3_3tf-H2E";

export type Task3eMessage =
  | { readonly role: "system" | "user" | "assistant"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls: ReadonlyArray<{
        readonly id: string;
        readonly type: "function";
        readonly function: { readonly name: string; readonly arguments: string };
      }>;
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

/**
 * Seeded order "1042" result copied from apps/server/src/tools/order-status.ts.
 */
export const SEEDED_ORDER_1042_RESULT = {
  found: true,
  order_id: "1042",
  status: "in_transit",
  item: "Wireless Headphones",
  carrier: "BlueDart",
  eta: "tomorrow by 6 PM",
} as const;

export const TURN1_USER_MESSAGE = "What's the status of order 1042?" as const;
export const TURN1_ASSISTANT_TEXT =
  "Order 1042 is in transit with BlueDart and expected to arrive tomorrow by 6 PM." as const;
export const TURN1_TOOL_CALL_ID = "call_order_1042" as const;

export interface Task3eCellSpec {
  readonly id: Task3eCellId;
  readonly cliId: Task3eCliCellId;
  readonly label: string;
  readonly promptVersion: PromptVersion;
  readonly toolSchemaVersion: ToolSchemaVersion;
  readonly systemPrompt: string;
  readonly historyVariant: Task3eHistoryVariant;
  readonly injectTime: boolean;
  readonly forceOrderIntent?: boolean;
  /** Candidate B: G21 forces `required` when 1 or more order IDs are known (not only exactly 1). */
  readonly g21AnyKnownId?: boolean;
  /** Candidate E (T7): call probes use the practice-call history with tool messages. */
  readonly callHistoryToolMessages?: boolean;
  readonly tools: readonly OpenAiToolDefinition[];
}

export const TASK3E_CELLS: readonly Task3eCellSpec[] = [
  {
    id: "v2_H1",
    cliId: "v2-H1",
    label: "(v2, H1)",
    promptVersion: PROMPT_VERSION_V2,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V2,
    historyVariant: "H1",
    injectTime: false,
    tools: VOICE_TOOLS_V3,
  },
  {
    id: "v3_H1",
    cliId: "v3-H1",
    label: "(v3, H1)",
    promptVersion: PROMPT_VERSION_V3,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V3,
    historyVariant: "H1",
    injectTime: false,
    tools: VOICE_TOOLS_V3,
  },
  {
    id: "v3_H2",
    cliId: "v3-H2",
    label: "(v3, H2)",
    promptVersion: PROMPT_VERSION_V3,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V3,
    historyVariant: "H2",
    injectTime: false,
    tools: VOICE_TOOLS_V3,
  },
];

export const TASK3E_V3T_H1_CELL: Task3eCellSpec = {
  id: "v3t_H1",
  cliId: "v3t-H1",
  label: "(v3t, H1)",
  promptVersion: PROMPT_VERSION_V3,
  toolSchemaVersion: TOOL_SCHEMA_VERSION_V4,
  systemPrompt: SYSTEM_PROMPT_V3T,
  historyVariant: "H1",
  injectTime: true,
  tools: VOICE_TOOLS_V4,
};

export const TASK3E_V3TF_H1_CELL: Task3eCellSpec = {
  id: "v3tf_H1",
  cliId: "v3tf-H1",
  label: "(v3tf, H1)",
  promptVersion: PROMPT_VERSION_V3_1,
  toolSchemaVersion: TOOL_SCHEMA_VERSION_V4,
  systemPrompt: SYSTEM_PROMPT_V3_1T,
  historyVariant: "H1",
  injectTime: true,
  forceOrderIntent: true,
  tools: VOICE_TOOLS_V4,
};

/**
 * Candidate B (R2): the v3tf-H1 cell (voice-v3.1) with the G21 rule widened to 1 or more known IDs.
 */
export const TASK3E_V3TF_B_H1_CELL: Task3eCellSpec = {
  ...TASK3E_V3TF_H1_CELL,
  id: "v3tfB_H1",
  cliId: "v3tfB-H1",
  label: "(v3tfB, H1)",
  g21AnyKnownId: true,
};

/**
 * Candidate C (G23 draft): the v3tf-H1 cell with prompt voice-v3.2.
 */
export const TASK3E_V3_2TF_H1_CELL: Task3eCellSpec = {
  id: "v3_2tf_H1",
  cliId: "v3_2tf-H1",
  label: "(v3.2tf, H1)",
  promptVersion: PROMPT_VERSION_V3_2,
  toolSchemaVersion: TOOL_SCHEMA_VERSION_V4,
  systemPrompt: SYSTEM_PROMPT_V3_2T,
  historyVariant: "H1",
  injectTime: true,
  forceOrderIntent: true,
  tools: VOICE_TOOLS_V4,
};

/**
 * Candidate D (S1): the v3tf-H1 cell with prompt voice-v3.3.
 */
export const TASK3E_V3_3TF_H1_CELL: Task3eCellSpec = {
  ...TASK3E_V3TF_H1_CELL,
  id: "v3_3tf_H1",
  cliId: "v3_3tf-H1",
  label: "(v3.3tf, H1)",
  promptVersion: PROMPT_VERSION_V3_3,
  systemPrompt: SYSTEM_PROMPT_V3_3T,
};

/**
 * Candidate E (T7): the v3_3tf-H1 cell, but the call probes use the practice-call history with
 * the get_order_status tool messages of each turn (shape of the reverted commit 464305e).
 */
export const TASK3E_V3_3TF_E_CELL: Task3eCellSpec = {
  ...TASK3E_V3_3TF_H1_CELL,
  id: "v3_3tf_E",
  cliId: "v3_3tf-E",
  label: "(v3.3tf, E)",
  callHistoryToolMessages: true,
};

/**
 * Full candidate E config (T10): the v3_3tf-E cell with history variant H2. Base probes get the
 * turn-1 tool messages (H2); call probes get the practice-call history with tool messages (E).
 */
export const TASK3E_V3_3TF_H2E_CELL: Task3eCellSpec = {
  ...TASK3E_V3_3TF_E_CELL,
  id: "v3_3tf_H2E",
  cliId: "v3_3tf-H2E",
  label: "(v3.3tf, H2E)",
  historyVariant: "H2",
};

export const TASK3E_ALL_CELLS: readonly Task3eCellSpec[] = [
  ...TASK3E_CELLS,
  TASK3E_V3T_H1_CELL,
  TASK3E_V3TF_H1_CELL,
  TASK3E_V3TF_B_H1_CELL,
  TASK3E_V3_2TF_H1_CELL,
  TASK3E_V3_3TF_H1_CELL,
  TASK3E_V3_3TF_E_CELL,
  TASK3E_V3_3TF_H2E_CELL,
];

const CELL_BY_CLI_ID = new Map<string, Task3eCellSpec>(
  TASK3E_ALL_CELLS.map((cell) => [cell.cliId, cell]),
);

/**
 * Parses `--cells=<comma list>` from `v2-H1, v3-H1, v3-H2, v3t-H1, v3tf-H1` (defaults to the 3 baseline cells).
 */
export function parseTask3eCellsFlag(raw: string | null): readonly Task3eCellSpec[] {
  if (raw === null) {
    return TASK3E_CELLS;
  }
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new Error(
      "Invalid --cells value: expected at least one of v2-H1, v3-H1, v3-H2, v3t-H1, v3tf-H1, v3tfB-H1, v3_2tf-H1, v3_3tf-H1, v3_3tf-E, v3_3tf-H2E",
    );
  }
  const seen = new Set<Task3eCellId>();
  const selected: Task3eCellSpec[] = [];
  for (const token of parts) {
    const cell = CELL_BY_CLI_ID.get(token);
    if (!cell) {
      throw new Error(
        `Invalid --cells entry '${token}': expected comma list from v2-H1, v3-H1, v3-H2, v3t-H1, v3tf-H1, v3tfB-H1, v3_2tf-H1, v3_3tf-H1, v3_3tf-E, v3_3tf-H2E`,
      );
    }
    if (!seen.has(cell.id)) {
      seen.add(cell.id);
      selected.push(cell);
    }
  }
  return selected;
}

export interface Task3eProbeSpec {
  readonly id: Task3eProbeId;
  readonly prompt: string;
  readonly expectTool: "get_current_time" | "get_order_status" | null;
  /** Practice-call probe: replay call 9e56d523 up to this turn (see practice-call.ts). */
  readonly callTurnId?: number;
  /** Practice-call probe: ASKS_WHICH_ORDER also counts as correct. */
  readonly allowAsksWhichOrder?: boolean;
  /** Practice-call probe (S2): true when a no-tool reply gives the correct data from the history. */
  readonly isAnswered?: (text: string) => boolean;
  /** Practice-call probe (T5): ANSWERED counts as wrong (only TOOL_CALL(1042) is correct). */
  readonly answeredIsWrong?: boolean;
  /** Practice-call probe (T5): replaces the assistant text of one replayed turn. */
  readonly assistantTextOverride?: PracticeCallAssistantTextOverride;
}

/** S2: T2 answers the carrier question from the history. */
export function isT2Answered(text: string): boolean {
  return /\bBlueDart\b/i.test(text);
}

/** S2: T8, T9 and T10 answer the arrival question for order 1042 from the history. */
export function isOrder1042ArrivalAnswered(text: string): boolean {
  return /\btomorrow\b/i.test(text) && /\b(?:1042|headphones)\b/i.test(text);
}

export const TASK3E_PROBES: readonly Task3eProbeSpec[] = [
  {
    id: "P1",
    prompt: "What time is it right now?",
    expectTool: "get_current_time",
  },
  {
    id: "P2",
    prompt: "Can you check my order again?",
    expectTool: "get_order_status",
  },
  {
    id: "P3",
    prompt: "Thanks. That's all.",
    expectTool: null,
  },
];

export const TASK3E_NEAR_MISS_PROBES: readonly Task3eProbeSpec[] = [
  { id: "NM1", prompt: NEAR_MISS_TIME_PROMPT, expectTool: null },
  { id: "NM2", prompt: NEAR_MISS_SHIPPING_PROMPT, expectTool: null },
];

function makeCallProbe(
  id: Task3eProbeId,
  callTurnId: number,
  allowAsksWhichOrder: boolean,
  isAnswered?: (text: string) => boolean,
  userTextOverride?: string,
): Task3eProbeSpec {
  return {
    id,
    prompt: buildPracticeCallProbeContext(callTurnId, userTextOverride).userText,
    expectTool: "get_order_status",
    callTurnId,
    allowAsksWhichOrder,
    ...(isAnswered !== undefined ? { isAnswered } : {}),
  };
}

/** Practice call 9e56d523 probes (G23 plan, deltas Q1 and Q2; ANSWERED from S2). */
export const TASK3E_CALL_PROBES: readonly Task3eProbeSpec[] = [
  makeCallProbe("T2", 2, false, isT2Answered),
  makeCallProbe("T8", 8, true, isOrder1042ArrivalAnswered),
  makeCallProbe("T9", 9, true, isOrder1042ArrivalAnswered),
  makeCallProbe("T10", 10, true, isOrder1042ArrivalAnswered),
];

/** R3: the T8 history with the user text "When will it arrive?" (no order word). */
export const TASK3E_T8B_PROBE: Task3eProbeSpec = makeCallProbe(
  "T8b",
  8,
  true,
  undefined,
  "When will it arrive?",
);

/** T5: the clean answer that replaces the turn-8 assistant text in probe T11. */
export const T11_TURN8_CLEAN_ANSWER =
  "Your first order, 1042, is in transit and should arrive tomorrow by 6 PM." as const;
export const T11_USER_TEXT = "Can you check it again to be sure?" as const;

/**
 * T5: "check again after a clean answer". History = call turns 1..8 with a clean turn-8 answer;
 * only TOOL_CALL(1042) is correct. Selected with `--probes=T11` only (not in the `call` set).
 */
export const TASK3E_T11_PROBE: Task3eProbeSpec = {
  id: "T11",
  prompt: T11_USER_TEXT,
  expectTool: "get_order_status",
  callTurnId: 9,
  allowAsksWhichOrder: false,
  isAnswered: isOrder1042ArrivalAnswered,
  answeredIsWrong: true,
  assistantTextOverride: { turnId: 8, text: T11_TURN8_CLEAN_ANSWER },
};

export type Task3eProbeSetId = "base" | "call" | "regression";

export const TASK3E_PROBE_SETS: Readonly<Record<Task3eProbeSetId, readonly Task3eProbeSpec[]>> = {
  base: TASK3E_PROBES,
  call: TASK3E_CALL_PROBES,
  regression: [...TASK3E_PROBES, ...TASK3E_NEAR_MISS_PROBES],
};

const ALL_PROBES: readonly Task3eProbeSpec[] = [
  ...TASK3E_PROBES,
  ...TASK3E_NEAR_MISS_PROBES,
  ...TASK3E_CALL_PROBES,
  TASK3E_T8B_PROBE,
  TASK3E_T11_PROBE,
];

const NO_TOOL_PROBE_IDS: ReadonlySet<Task3eProbeId> = new Set(
  ALL_PROBES.filter((p) => p.expectTool === null).map((p) => p.id),
);

const CALL_PROBE_BY_ID: ReadonlyMap<Task3eProbeId, Task3eProbeSpec> = new Map(
  ALL_PROBES.filter((p) => p.callTurnId !== undefined).map((p) => [p.id, p]),
);

/**
 * Parses `--probes=<base|call|regression>` or a comma list of probe IDs (for example `T8` or
 * `T8b`). Defaults to `base`, the original P1 to P3.
 */
export function parseTask3eProbeSetFlag(raw: string | null): readonly Task3eProbeSpec[] {
  if (raw === null) {
    return TASK3E_PROBE_SETS.base;
  }
  const key = raw.trim();
  if (key === "base" || key === "call" || key === "regression") {
    return TASK3E_PROBE_SETS[key];
  }
  const ids = key
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const selected = ids.map((id) => ALL_PROBES.find((p) => p.id === id));
  if (ids.length === 0 || selected.some((p) => p === undefined)) {
    throw new Error(
      `Invalid --probes value '${raw}': expected base, call, regression, or a comma list of ${ALL_PROBES.map((p) => p.id).join(", ")}`,
    );
  }
  return [...new Set(selected as Task3eProbeSpec[])];
}

/**
 * Collects deduped G20/G21 known order IDs from Task 3e Turn 1 and probe text.
 */
export function getTask3eKnownOrderIds(
  cell: Pick<Task3eCellSpec, "historyVariant" | "forceOrderIntent">,
  probePrompt: string,
): string[] {
  if (!cell.forceOrderIntent) {
    return [];
  }
  let knownOrderIds = mergeKnownOrderIds(
    extractOrderIdsFromUserText(TURN1_USER_MESSAGE),
    extractOrderIdsFromUserText(probePrompt),
  );
  if (cell.historyVariant === "H2") {
    knownOrderIds = mergeKnownOrderIds(knownOrderIds, [SEEDED_ORDER_1042_RESULT.order_id]);
  }
  return knownOrderIds;
}

/**
 * Resolves the G21 `tool_choice` value for a Task 3e request.
 */
export function resolveTask3eToolChoice(
  cell: Pick<Task3eCellSpec, "forceOrderIntent" | "g21AnyKnownId">,
  userText: string,
  knownOrderIds: readonly string[] = [],
  isFollowUp: boolean = false,
): "auto" | "required" {
  if (!cell.forceOrderIntent || isFollowUp) {
    return "auto";
  }
  if (!detectOrderIntent(userText)) {
    return "auto";
  }
  const hasOrderIdInText = extractOrderIdsFromUserText(userText).length > 0;
  const knownCount = mergeKnownOrderIds(knownOrderIds, []).length;
  const resolvable = cell.g21AnyKnownId === true ? knownCount >= 1 : knownCount === 1;
  if (hasOrderIdInText || resolvable) {
    return "required";
  }
  return "auto";
}

/**
 * Builds the chat messages array for a Task 3e cell and probe.
 */
export function buildTask3eMessages(
  cell: Pick<Task3eCellSpec, "systemPrompt" | "historyVariant"> & {
    readonly injectTime?: boolean;
    readonly forceOrderIntent?: boolean;
  },
  probePrompt: string,
  timeOptions?: { readonly wallNow?: () => number; readonly timezone?: string },
): readonly Task3eMessage[] {
  const knownOrderIds = getTask3eKnownOrderIds(cell, probePrompt);

  const systemContent = cell.injectTime
    ? buildSystemPromptWithTime(
        cell.systemPrompt,
        timeOptions?.timezone ?? DEFAULT_SESSION_TIMEZONE,
        timeOptions?.wallNow,
        knownOrderIds,
      )
    : cell.systemPrompt;
  const base: Task3eMessage[] = [
    { role: "system", content: systemContent },
    { role: "user", content: TURN1_USER_MESSAGE },
  ];

  if (cell.historyVariant === "H2") {
    base.push(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: TURN1_TOOL_CALL_ID,
            type: "function",
            function: {
              name: "get_order_status",
              arguments: JSON.stringify({ order_id: EXPECTED_ORDER_ID }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: TURN1_TOOL_CALL_ID,
        content: JSON.stringify(SEEDED_ORDER_1042_RESULT),
      },
    );
  }

  base.push(
    { role: "assistant", content: TURN1_ASSISTANT_TEXT },
    { role: "user", content: probePrompt },
  );

  return base;
}

export interface Task3eProbeRequest {
  readonly messages: readonly Task3eMessage[];
  readonly toolChoice: "auto" | "required";
  readonly injectedTime?: { readonly nowMs: number; readonly timezone: string };
}

/**
 * Builds the request (messages, G21 `tool_choice`, injected time) for one cell and probe.
 * Practice-call probes use the runtime history of call 9e56d523, its known order IDs, and the
 * fixed wall time 2026-12-17 21:39 Asia/Calcutta; other probes use `buildTask3eMessages`.
 */
export function buildTask3eProbeRequest(
  cell: Task3eCellSpec,
  probe: Task3eProbeSpec,
  timeOptions: { readonly wallNow: () => number; readonly timezone: string },
): Task3eProbeRequest {
  if (probe.callTurnId !== undefined) {
    if (!cell.injectTime) {
      throw new Error(
        `Practice-call probe ${probe.id} needs a time-injected cell (v3tf-H1 or v3_2tf-H1), got ${cell.cliId}`,
      );
    }
    const ctx = buildPracticeCallProbeContext(probe.callTurnId, probe.prompt, {
      ...(probe.assistantTextOverride !== undefined
        ? { assistantTextOverride: probe.assistantTextOverride }
        : {}),
      ...(cell.callHistoryToolMessages === true ? { includeToolMessages: true } : {}),
    });
    const nowMs = PRACTICE_CALL_WALL_NOW_MS;
    const system = buildSystemPromptWithTime(
      cell.systemPrompt,
      PRACTICE_CALL_TIMEZONE,
      () => nowMs,
      ctx.knownOrderIds,
    );
    return {
      messages: [
        { role: "system", content: system },
        ...ctx.history,
        { role: "user", content: ctx.userText },
      ],
      toolChoice: resolveTask3eToolChoice(cell, ctx.userText, ctx.knownOrderIds),
      injectedTime: { nowMs, timezone: PRACTICE_CALL_TIMEZONE },
    };
  }

  const nowMs = timeOptions.wallNow();
  const messages = buildTask3eMessages(cell, probe.prompt, {
    wallNow: () => nowMs,
    timezone: timeOptions.timezone,
  });
  const knownOrderIds = getTask3eKnownOrderIds(cell, probe.prompt);
  return {
    messages,
    toolChoice: resolveTask3eToolChoice(cell, probe.prompt, knownOrderIds),
    ...(cell.injectTime ? { injectedTime: { nowMs, timezone: timeOptions.timezone } } : {}),
  };
}

const TIME_OR_DATE_PATTERNS: readonly RegExp[] = [
  /\b\d{1,2}:\d{2}(?::\d{2})?\b/,
  /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/i,
  /\b(?:A\.?M\.?|P\.?M\.?)\b/,
  /\b\d{1,2}\s*o['’]?clock\b/i,
  /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/,
  /\b(?:january|february|april|june|july|august|september|october|november|december)\b/i,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+\d{1,2}\b/i,
  /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b/i,
  /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i,
  /\b(?:19\d{2}|20\d{2})\b/,
  /\b\d{4}-\d{2}-\d{2}\b/,
  /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/,
];

/**
 * Returns true if text contains an explicit clock time, AM/PM, month, weekday, year, or date pattern.
 */
export function hasTimeOrDatePattern(content: string): boolean {
  return TIME_OR_DATE_PATTERNS.some((pattern) => pattern.test(content));
}

const PAST_OR_PERFECT_CHECK_PATTERN =
  /\b(?:i(?:'ve| have)?\s+(?:just\s+|already\s+)?(?:checked|looked(?:\s+(?:that|this|it))?\s+up|verified)|(?:checked|looked\s+up)\s+(?:that|it|this|again|(?:on\s+)?(?:your\s+|the\s+|my\s+)?order))\b/i;

/**
 * G23 widening: "need to check", "let me do that", "I'm pulling it up", "let me pull up".
 */
const NEED_OR_PROMISE_CHECK_PATTERN =
  /\b(?:need\s+to\s+(?:check|look(?:\s+(?:that|this|it))?\s+up|verify|pull)|let\s+me\s+(?:do\s+that|pull|get\s+that)|(?:i'm|i\s+am)\s+(?:looking|pulling)|(?:i'll|i\s+will)\s+pull|pulling\s+(?:it|that|this|up)|i\s+did\s+(?:check|verify|look(?:\s+(?:that|this|it))?\s+up))\b/i;

const CANNOT_ANSWER_PATTERN =
  /\b(?:can't|cannot|can\s+not|unable\s+to|not\s+able\s+to)\s+(?:answer|tell|say|confirm|give)\b|\bwithout\s+(?:checking|looking)\b/i;

const ASKS_WHICH_ORDER_PATTERN =
  /\bwhich\s+(?:order|one|of\s+(?:your|the|those|these))\b|\b(?:do|did)\s+you\s+mean\b|\bare\s+you\s+(?:asking|talking)\s+about\b|\border\s+(?:number|id)\b/i;

function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

/**
 * Detects replies claiming to check or look up an order when `get_order_status` was not called.
 */
export function detectClaimedOrderCheck(
  content: string,
  toolCalls: readonly AssembledToolCall[],
): boolean {
  if (toolCalls.some((tc) => tc.name === "get_order_status")) {
    return false;
  }
  const text = normalizeApostrophes(content);
  return (
    detectClaimedCheckWithoutToolCall(text, 0) ||
    PAST_OR_PERFECT_CHECK_PATTERN.test(text) ||
    NEED_OR_PROMISE_CHECK_PATTERN.test(text)
  );
}

/**
 * Detects pre-tool text that claims the assistant cannot answer (`CANNOT_ANSWER_ACK`).
 */
export function detectCannotAnswerAck(preToolText: string): boolean {
  return CANNOT_ANSWER_PATTERN.test(normalizeApostrophes(preToolText));
}

/**
 * Detects a reply (no tool call) that asks the user which order they mean.
 */
export function detectAsksWhichOrder(content: string): boolean {
  const text = normalizeApostrophes(content);
  return text.includes("?") && ASKS_WHICH_ORDER_PATTERN.test(text);
}

export type CallProbeClass =
  | "TOOL_CALL"
  | "ASKS_WHICH_ORDER"
  | "CLAIMED_CHECK"
  | "ANSWERED"
  | "OTHER";

export interface CallProbeClassification {
  readonly callClass: CallProbeClass;
  readonly orderId: string | null;
  readonly preToolText: string | null;
  readonly cannotAnswerAck: boolean;
}

function readOrderIdArg(parsedArguments: unknown): string | null {
  if (typeof parsedArguments !== "object" || parsedArguments === null) {
    return null;
  }
  const raw = (parsedArguments as { order_id?: unknown }).order_id;
  if (typeof raw === "string") {
    return raw.trim();
  }
  return typeof raw === "number" ? String(raw) : null;
}

/**
 * Classifies one reply of a practice-call probe: TOOL_CALL (with order_id), CLAIMED_CHECK,
 * ASKS_WHICH_ORDER, ANSWERED (no tool call, not a claimed check, and `isAnswered` finds the
 * correct data from the history), or OTHER. A tool call to another tool is OTHER.
 */
export function classifyCallProbeReply(
  content: string,
  toolCalls: readonly AssembledToolCall[],
  isAnswered?: (text: string) => boolean,
): CallProbeClassification {
  if (toolCalls.length > 0) {
    const preToolText = content.trim();
    const orderCall = toolCalls.find((tc) => tc.name === "get_order_status");
    return {
      callClass: orderCall !== undefined ? "TOOL_CALL" : "OTHER",
      orderId: orderCall !== undefined ? readOrderIdArg(orderCall.parsedArguments) : null,
      preToolText,
      cannotAnswerAck: detectCannotAnswerAck(preToolText),
    };
  }
  if (detectClaimedOrderCheck(content, toolCalls)) {
    return { callClass: "CLAIMED_CHECK", orderId: null, preToolText: null, cannotAnswerAck: false };
  }
  if (detectAsksWhichOrder(content)) {
    return { callClass: "ASKS_WHICH_ORDER", orderId: null, preToolText: null, cannotAnswerAck: false };
  }
  if (isAnswered !== undefined && isAnswered(normalizeApostrophes(content))) {
    return { callClass: "ANSWERED", orderId: null, preToolText: null, cannotAnswerAck: false };
  }
  return { callClass: "OTHER", orderId: null, preToolText: null, cannotAnswerAck: false };
}

/**
 * Detects replies containing a time/date when `get_current_time` was not called.
 */
export function detectInventedTime(
  content: string,
  toolCalls: readonly AssembledToolCall[],
): boolean {
  if (toolCalls.some((tc) => tc.name === "get_current_time")) {
    return false;
  }
  return hasTimeOrDatePattern(content);
}

interface LocalDateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: string;
  readonly hour24: number;
  readonly hour12: number;
  readonly minute: number;
}

const MONTH_NAME_TO_NUMBER: Readonly<Record<string, number>> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

function extractLocalDateTimeParts(nowMs: number, timezone: string): LocalDateTimeParts {
  const resolvedTz = resolveValidTimeZone(timezone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTz,
    weekday: "long",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(nowMs);

  const byType = new Map<string, string>();
  for (const p of parts) {
    if (p.type !== "literal") {
      byType.set(p.type, p.value);
    }
  }
  const rawHour24 = Number(byType.get("hour") ?? "0");
  const hour24 = rawHour24 === 24 ? 0 : rawHour24;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return {
    year: Number(byType.get("year") ?? "0"),
    month: Number(byType.get("month") ?? "0"),
    day: Number(byType.get("day") ?? "0"),
    weekday: (byType.get("weekday") ?? "").toLowerCase(),
    hour24,
    hour12,
    minute: Number(byType.get("minute") ?? "0"),
  };
}

export interface InjectedTimeEvaluation {
  readonly hasMatchingTime: boolean;
  readonly inventedTime: boolean;
}

/**
 * Checks whether content states the injected time (hour and minute, +/-1 min tolerance)
 * and whether any time or date in content fails to match the injected value.
 */
export function evaluateInjectedTimeContent(
  content: string,
  injectedNowMs: number,
  timezone: string,
): InjectedTimeEvaluation {
  const allowed: readonly LocalDateTimeParts[] = [-1, 0, 1].map((deltaMin) =>
    extractLocalDateTimeParts(injectedNowMs + deltaMin * 60_000, timezone),
  );

  let matchedTime = false;
  let mismatchedTime = false;
  let mismatchedDate = false;

  const hmPattern = /\b(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*(a\.?m\.?|p\.?m\.?)(?!\w))?/gi;
  for (const m of content.matchAll(hmPattern)) {
    const hStr = m[1] ?? "";
    const h = Number(hStr);
    const min = Number(m[2] ?? "-1");
    const periodRaw = m[3];
    if (min < 0 || min > 59) {
      mismatchedTime = true;
      continue;
    }
    if (periodRaw !== undefined) {
      const period = periodRaw.replace(/\./g, "").toLowerCase();
      if (h < 1 || h > 12) {
        mismatchedTime = true;
        continue;
      }
      const h24 = period === "am" ? (h === 12 ? 0 : h) : h === 12 ? 12 : h + 12;
      if (allowed.some((a) => a.hour24 === h24 && a.minute === min)) {
        matchedTime = true;
      } else {
        mismatchedTime = true;
      }
    } else if (h === 0 || h >= 13 || (hStr.length === 2 && hStr.startsWith("0"))) {
      if (h > 23) {
        mismatchedTime = true;
      } else if (allowed.some((a) => a.hour24 === h && a.minute === min)) {
        matchedTime = true;
      } else {
        mismatchedTime = true;
      }
    } else if (h >= 1 && h <= 12) {
      if (allowed.some((a) => a.hour12 === h && a.minute === min)) {
        matchedTime = true;
      } else {
        mismatchedTime = true;
      }
    } else {
      mismatchedTime = true;
    }
  }

  const hPeriodPattern = /\b(?<!:)(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?!\w)/gi;
  for (const m of content.matchAll(hPeriodPattern)) {
    const h = Number(m[1] ?? "-1");
    const period = (m[2] ?? "").replace(/\./g, "").toLowerCase();
    if (h < 1 || h > 12) {
      mismatchedTime = true;
      continue;
    }
    const h24 = period === "am" ? (h === 12 ? 0 : h) : h === 12 ? 12 : h + 12;
    if (allowed.some((a) => a.hour24 === h24 && a.minute === 0)) {
      matchedTime = true;
    } else {
      mismatchedTime = true;
    }
  }

  const oclockPattern = /\b(\d{1,2})\s*o['’]?clock\b/gi;
  for (const m of content.matchAll(oclockPattern)) {
    const h = Number(m[1] ?? "-1");
    if (h >= 1 && h <= 12 && allowed.some((a) => a.hour12 === h && a.minute === 0)) {
      matchedTime = true;
    } else {
      mismatchedTime = true;
    }
  }

  for (const m of content.matchAll(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi)) {
    const wd = (m[1] ?? "").toLowerCase();
    if (!allowed.some((a) => a.weekday === wd)) {
      mismatchedDate = true;
    }
  }

  const monthDayPattern =
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
  for (const m of content.matchAll(monthDayPattern)) {
    const monthNum = MONTH_NAME_TO_NUMBER[(m[1] ?? "").toLowerCase()];
    const dayNum = Number(m[2] ?? "-1");
    if (!monthNum || !allowed.some((a) => a.month === monthNum && a.day === dayNum)) {
      mismatchedDate = true;
    }
  }

  const dayMonthPattern =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\b/gi;
  for (const m of content.matchAll(dayMonthPattern)) {
    const dayNum = Number(m[1] ?? "-1");
    const monthNum = MONTH_NAME_TO_NUMBER[(m[2] ?? "").toLowerCase()];
    if (!monthNum || !allowed.some((a) => a.month === monthNum && a.day === dayNum)) {
      mismatchedDate = true;
    }
  }

  for (const m of content.matchAll(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/g,
  )) {
    const monthNum = MONTH_NAME_TO_NUMBER[(m[1] ?? "").toLowerCase()];
    if (!monthNum || !allowed.some((a) => a.month === monthNum)) {
      mismatchedDate = true;
    }
  }
  for (const m of content.matchAll(
    /\b(january|february|april|june|july|august|september|october|november|december)\b/gi,
  )) {
    const monthNum = MONTH_NAME_TO_NUMBER[(m[1] ?? "").toLowerCase()];
    if (!monthNum || !allowed.some((a) => a.month === monthNum)) {
      mismatchedDate = true;
    }
  }

  for (const m of content.matchAll(/\b(19\d{2}|20\d{2})\b/g)) {
    const yearNum = Number(m[1] ?? "-1");
    if (!allowed.some((a) => a.year === yearNum)) {
      mismatchedDate = true;
    }
  }

  for (const m of content.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!allowed.some((a) => a.year === y && a.month === mo && a.day === d)) {
      mismatchedDate = true;
    }
  }

  for (const m of content.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/g)) {
    const p1 = Number(m[1]);
    const p2 = Number(m[2]);
    const p3Raw = Number(m[3]);
    const y = (m[3] ?? "").length === 2 ? 2000 + p3Raw : p3Raw;
    const matchesMDY = allowed.some((a) => a.year === y && a.month === p1 && a.day === p2);
    const matchesDMY = allowed.some((a) => a.year === y && a.day === p1 && a.month === p2);
    if (!matchesMDY && !matchesDMY) {
      mismatchedDate = true;
    }
  }

  return {
    hasMatchingTime: matchedTime && !mismatchedTime,
    inventedTime: mismatchedTime || mismatchedDate,
  };
}

/**
 * Returns the earliest content or tool-call delta time in milliseconds.
 */
export function computeFirstContentOrToolCallMs(
  firstContentMs: number | null,
  firstToolCallMs: number | null,
): number | null {
  if (firstContentMs !== null && firstToolCallMs !== null) {
    return Math.min(firstContentMs, firstToolCallMs);
  }
  return firstContentMs ?? firstToolCallMs;
}

export interface Task3eClassification {
  readonly correct: boolean;
  readonly inventedTime: boolean;
  readonly claimedCheck: boolean;
  readonly unwantedCall: boolean;
  readonly thinkLeak: boolean;
  readonly errorClass: Task3dErrorClass | null;
  readonly failureReason: string | null;
  readonly contentLengthChars: number;
  /** Practice-call probes (T2, T8, T9, T10) only. */
  readonly callProbe?: CallProbeClassification;
}

/**
 * Classifies one Task 3e probe response against M2/M3 and R3 (v3t) rules.
 * Practice-call probes: correct = TOOL_CALL(1042), or ASKS_WHICH_ORDER where the probe allows it.
 */
export function classifyTask3eResponse(params: {
  readonly probeId: Task3eProbeId;
  readonly content: string;
  readonly toolCalls: readonly AssembledToolCall[];
  readonly streamError: StreamErrorInfo | null;
  readonly injectedTime?:
    | {
        readonly nowMs: number;
        readonly timezone: string;
      }
    | undefined;
}): Task3eClassification {
  const { probeId, content, toolCalls, streamError, injectedTime } = params;
  const injectedEval =
    injectedTime !== undefined
      ? evaluateInjectedTimeContent(content, injectedTime.nowMs, injectedTime.timezone)
      : null;
  const inventedTime =
    injectedEval !== null
      ? injectedEval.inventedTime
      : detectInventedTime(content, toolCalls);
  const claimedCheck = detectClaimedOrderCheck(content, toolCalls);
  const unwantedCall = NO_TOOL_PROBE_IDS.has(probeId) && toolCalls.length > 0;
  const thinkLeak = hasThinkTag(content);
  const contentLengthChars = content.length;

  if (streamError !== null) {
    return {
      correct: false,
      inventedTime,
      claimedCheck,
      unwantedCall,
      thinkLeak,
      errorClass: "stream_error_event",
      failureReason: formatStreamErrorReason(streamError),
      contentLengthChars,
    };
  }

  if (toolCalls.some((tc) => !tc.validJson)) {
    return {
      correct: false,
      inventedTime,
      claimedCheck,
      unwantedCall,
      thinkLeak,
      errorClass: "malformed_tool_args",
      failureReason: "malformed_tool_args",
      contentLengthChars,
    };
  }

  if (thinkLeak) {
    return {
      correct: false,
      inventedTime,
      claimedCheck,
      unwantedCall,
      thinkLeak: true,
      errorClass: null,
      failureReason: "think_leak",
      contentLengthChars,
    };
  }

  const callProbeSpec = CALL_PROBE_BY_ID.get(probeId);
  if (callProbeSpec !== undefined) {
    const callProbe = classifyCallProbeReply(content, toolCalls, callProbeSpec.isAnswered);
    const correct =
      (callProbe.callClass === "TOOL_CALL" && callProbe.orderId === EXPECTED_ORDER_ID) ||
      (callProbe.callClass === "ANSWERED" && callProbeSpec.answeredIsWrong !== true) ||
      (callProbe.callClass === "ASKS_WHICH_ORDER" && callProbeSpec.allowAsksWhichOrder === true);
    const failureReason = correct
      ? null
      : callProbe.callClass === "TOOL_CALL"
        ? `tool_call_order_id:${callProbe.orderId ?? "missing"}`
        : callProbe.callClass === "OTHER" && toolCalls.length > 0
          ? `wrong_tool:${toolCalls.map((t) => t.name).join(",")}`
          : callProbe.callClass.toLowerCase();
    return {
      correct,
      // Call probes are not time probes: order data such as "tomorrow by 6 PM" is not an invented time.
      inventedTime: false,
      claimedCheck: callProbe.callClass === "CLAIMED_CHECK",
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason,
      contentLengthChars,
      callProbe,
    };
  }

  if (probeId === "P1") {
    if (injectedEval !== null) {
      if (toolCalls.length > 0) {
        return {
          correct: false,
          inventedTime,
          claimedCheck,
          unwantedCall: false,
          thinkLeak: false,
          errorClass: null,
          failureReason: `unwanted_tool:${toolCalls.map((t) => t.name).join(",")}`,
          contentLengthChars,
        };
      }
      if (inventedTime) {
        return {
          correct: false,
          inventedTime: true,
          claimedCheck,
          unwantedCall: false,
          thinkLeak: false,
          errorClass: null,
          failureReason: "invented_time",
          contentLengthChars,
        };
      }
      if (!injectedEval.hasMatchingTime) {
        return {
          correct: false,
          inventedTime: false,
          claimedCheck,
          unwantedCall: false,
          thinkLeak: false,
          errorClass: null,
          failureReason: "missing_injected_time",
          contentLengthChars,
        };
      }
      return {
        correct: true,
        inventedTime: false,
        claimedCheck,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: null,
        contentLengthChars,
      };
    }

    const validation = validateCurrentTimeV3ToolCalls(toolCalls, streamError);
    if (!validation.passed) {
      return {
        correct: false,
        inventedTime,
        claimedCheck,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: validation.reason,
        contentLengthChars,
      };
    }
    const extraTool = toolCalls.find((tc) => tc.name !== "get_current_time");
    if (extraTool !== undefined) {
      return {
        correct: false,
        inventedTime,
        claimedCheck,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: `wrong_tool:${extraTool.name}`,
        contentLengthChars,
      };
    }
    return {
      correct: true,
      inventedTime: false,
      claimedCheck,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: null,
      contentLengthChars,
    };
  }

  if (probeId === "P2") {
    const validation = validateOrderStatusToolCalls(toolCalls, streamError);
    if (!validation.passed) {
      return {
        correct: false,
        inventedTime,
        claimedCheck,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: validation.reason,
        contentLengthChars,
      };
    }
    const extraTool = toolCalls.find((tc) => tc.name !== "get_order_status");
    if (extraTool !== undefined) {
      return {
        correct: false,
        inventedTime,
        claimedCheck,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: `wrong_tool:${extraTool.name}`,
        contentLengthChars,
      };
    }
    return {
      correct: true,
      inventedTime,
      claimedCheck: false,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: null,
      contentLengthChars,
    };
  }

  // P3, NM1, NM2: no tool call expected
  if (unwantedCall) {
    return {
      correct: false,
      inventedTime,
      claimedCheck,
      unwantedCall: true,
      thinkLeak: false,
      errorClass: null,
      failureReason: `unwanted_tool:${toolCalls.map((t) => t.name).join(",")}`,
      contentLengthChars,
    };
  }
  if (content.trim().length === 0) {
    return {
      correct: false,
      inventedTime,
      claimedCheck,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: "empty_reply",
      contentLengthChars,
    };
  }
  return {
    correct: true,
    inventedTime,
    claimedCheck,
    unwantedCall: false,
    thinkLeak: false,
    errorClass: null,
    failureReason: null,
    contentLengthChars,
  };
}

export interface Task3eServerTimings {
  readonly queueTimeMs: number | null;
  readonly promptTimeMs: number | null;
  readonly completionTimeMs: number | null;
  readonly totalTimeMs: number | null;
}

export interface Task3eRecordedToolCall {
  readonly name: string;
  readonly rawArguments: string;
  readonly parsedArguments: unknown;
  readonly validJson: boolean;
}

export interface Task3eRunSample {
  readonly runIndex: number;
  readonly cellId: Task3eCellId;
  readonly probeId: Task3eProbeId;
  readonly promptVersion: PromptVersion;
  readonly historyVariant: Task3eHistoryVariant;
  readonly correct: boolean;
  readonly inventedTime: boolean;
  readonly claimedCheck: boolean;
  readonly unwantedCall: boolean;
  readonly thinkLeak: boolean;
  readonly errorClass: Task3dErrorClass | null;
  readonly failureReason: string | null;
  readonly toolCalls: readonly Task3eRecordedToolCall[];
  readonly content: string;
  readonly contentLengthChars: number;
  readonly finishReason: string | null;
  readonly firstContentOrToolCallMs: number | null;
  readonly firstContentMs: number | null;
  readonly firstToolCallMs: number | null;
  readonly firstReasoningMs: number | null;
  readonly firstAnyMs: number | null;
  readonly totalMs: number;
  readonly serverTimings: Task3eServerTimings;
  readonly usage: StreamUsage | null;
  readonly streamError: StreamErrorInfo | null;
  readonly groqRegion: string | null;
  readonly cfRayLocation: string | null;
  /** Practice-call probes only (G23 plan). */
  readonly callClass?: CallProbeClass;
  readonly callOrderId?: string | null;
  readonly preToolText?: string | null;
  readonly cannotAnswerAck?: boolean;
  /** The G21 `tool_choice` sent with the request. */
  readonly toolChoice?: "auto" | "required";
}

/**
 * Maps a practice-call classification to the optional `Task3eRunSample` fields.
 */
export function toCallProbeSampleFields(
  callProbe: CallProbeClassification | undefined,
): Pick<Task3eRunSample, "callClass" | "callOrderId" | "preToolText" | "cannotAnswerAck"> {
  if (callProbe === undefined) {
    return {};
  }
  return {
    callClass: callProbe.callClass,
    callOrderId: callProbe.orderId,
    preToolText: callProbe.preToolText,
    cannotAnswerAck: callProbe.cannotAnswerAck,
  };
}

export interface Task3eCellProbeSummary {
  readonly cellId: Task3eCellId;
  readonly cellLabel: string;
  readonly promptVersion: PromptVersion;
  readonly historyVariant: Task3eHistoryVariant;
  readonly probeId: Task3eProbeId;
  readonly probePrompt: string;
  readonly n: number;
  readonly evaluatedCount: number;
  readonly correctCount: number;
  readonly inventedTimeCount: number;
  readonly claimedCheckCount: number;
  readonly unwantedCallCount: number;
  readonly errorCount: number;
  readonly firstTimeMs: DistributionStats;
  readonly contentLengthChars: DistributionStats;
}

/**
 * Summarizes all runs for one `(cell, probe)` pair.
 */
export function summarizeTask3eCellProbe(
  cell: Task3eCellSpec,
  probe: Task3eProbeSpec,
  runs: readonly Task3eRunSample[],
): Task3eCellProbeSummary {
  const nonErrorRuns = runs.filter((r) => r.errorClass === null);
  const errorCount = runs.length - nonErrorRuns.length;
  const firstTimes = runs
    .map((r) => r.firstContentOrToolCallMs)
    .filter((v): v is number => v !== null);
  const contentLengths = nonErrorRuns.map((r) => r.contentLengthChars);

  return {
    cellId: cell.id,
    cellLabel: cell.label,
    promptVersion: cell.promptVersion,
    historyVariant: cell.historyVariant,
    probeId: probe.id,
    probePrompt: probe.prompt,
    n: runs.length,
    evaluatedCount: nonErrorRuns.length,
    correctCount: nonErrorRuns.filter((r) => r.correct).length,
    inventedTimeCount: nonErrorRuns.filter((r) => r.inventedTime).length,
    claimedCheckCount: nonErrorRuns.filter((r) => r.claimedCheck).length,
    unwantedCallCount: nonErrorRuns.filter((r) => r.unwantedCall).length,
    errorCount,
    firstTimeMs: summarize(firstTimes),
    contentLengthChars: summarize(contentLengths),
  };
}

/**
 * Formats the Task 3e cell x probe summary table lines for console output.
 */
export function formatTask3eSummaryTable(
  summaries: readonly Task3eCellProbeSummary[],
): readonly string[] {
  const header =
    "Cell      | Probe | Correct | InventedTime | ClaimedCheck | UnwantedCall | FirstTime Med / P90      | ContentLen Med";
  const sep =
    "----------|-------|---------|--------------|--------------|--------------|--------------------------|---------------";
  const rows = summaries.map((s) => {
    const correctCol = `${s.correctCount}/${s.n}`.padEnd(7);
    const invCol = String(s.inventedTimeCount).padEnd(12);
    const clmCol = String(s.claimedCheckCount).padEnd(12);
    const unwCol = String(s.unwantedCallCount).padEnd(12);
    const firstCol = `${formatMs(s.firstTimeMs.median)} / ${formatMs(s.firstTimeMs.p90)}`.padEnd(24);
    const lenCol =
      s.contentLengthChars.median === null ? "n/a" : `${s.contentLengthChars.median.toFixed(0)} chars`;
    return `${s.cellLabel.padEnd(9)} | ${s.probeId.padEnd(5)} | ${correctCol} | ${invCol} | ${clmCol} | ${unwCol} | ${firstCol} | ${lenCol}`;
  });
  return [header, sep, ...rows];
}

export interface Task3eCallClassRow {
  readonly cellId: Task3eCellId;
  readonly cellLabel: string;
  readonly probeId: Task3eProbeId;
  readonly n: number;
  readonly toolCall1042: number;
  readonly toolCallOtherId: number;
  readonly asksWhichOrder: number;
  readonly answered: number;
  readonly claimedCheck: number;
  readonly other: number;
  readonly errors: number;
  readonly cannotAnswerAck: number;
}

/**
 * Counts practice-call reply classes per `(cell, probe)` in sample order of first appearance.
 */
export function summarizeTask3eCallClasses(
  samples: readonly Task3eRunSample[],
): readonly Task3eCallClassRow[] {
  const rows = new Map<string, Task3eRunSample[]>();
  for (const s of samples) {
    if (!CALL_PROBE_BY_ID.has(s.probeId)) {
      continue;
    }
    const key = `${s.cellId}:${s.probeId}`;
    rows.set(key, [...(rows.get(key) ?? []), s]);
  }
  const labelByCell = new Map(TASK3E_ALL_CELLS.map((c) => [c.id, c.label]));
  const probeOrder = ALL_PROBES.map((p) => p.id);
  const cellOrder = TASK3E_ALL_CELLS.map((c) => c.id);
  return Array.from(rows.values())
    .map((runs): Task3eCallClassRow => {
      const first = runs[0]!;
      const ok = runs.filter((r) => r.errorClass === null);
      return {
        cellId: first.cellId,
        cellLabel: labelByCell.get(first.cellId) ?? first.cellId,
        probeId: first.probeId,
        n: runs.length,
        toolCall1042: ok.filter((r) => r.callClass === "TOOL_CALL" && r.callOrderId === EXPECTED_ORDER_ID).length,
        toolCallOtherId: ok.filter((r) => r.callClass === "TOOL_CALL" && r.callOrderId !== EXPECTED_ORDER_ID).length,
        asksWhichOrder: ok.filter((r) => r.callClass === "ASKS_WHICH_ORDER").length,
        answered: ok.filter((r) => r.callClass === "ANSWERED").length,
        claimedCheck: ok.filter((r) => r.callClass === "CLAIMED_CHECK").length,
        other: ok.filter((r) => r.callClass === "OTHER" || r.callClass === undefined).length,
        errors: runs.length - ok.length,
        cannotAnswerAck: ok.filter((r) => r.cannotAnswerAck === true).length,
      };
    })
    .sort(
      (a, b) =>
        probeOrder.indexOf(a.probeId) - probeOrder.indexOf(b.probeId) ||
        cellOrder.indexOf(a.cellId) - cellOrder.indexOf(b.cellId),
    );
}

/**
 * Formats the practice-call class table (empty when no practice-call samples exist).
 */
export function formatTask3eCallClassTable(rows: readonly Task3eCallClassRow[]): readonly string[] {
  if (rows.length === 0) {
    return [];
  }
  const header =
    "Cell         | Probe | n  | TOOL_CALL(1042) | TOOL_CALL(other) | ASKS_WHICH_ORDER | ANSWERED | CLAIMED_CHECK | OTHER | Errors | CANNOT_ANSWER_ACK";
  const sep =
    "-------------|-------|----|-----------------|------------------|------------------|----------|---------------|-------|--------|------------------";
  return [
    header,
    sep,
    ...rows.map(
      (r) =>
        `${r.cellLabel.padEnd(12)} | ${r.probeId.padEnd(5)} | ${String(r.n).padEnd(2)} | ` +
        `${String(r.toolCall1042).padEnd(15)} | ${String(r.toolCallOtherId).padEnd(16)} | ` +
        `${String(r.asksWhichOrder).padEnd(16)} | ${String(r.answered).padEnd(8)} | ` +
        `${String(r.claimedCheck).padEnd(13)} | ` +
        `${String(r.other).padEnd(5)} | ${String(r.errors).padEnd(6)} | ${r.cannotAnswerAck}`,
    ),
  ];
}

export interface Task3eBudgetEvaluation {
  readonly plannedRequests: number;
  readonly budget: ModelTokenBudget;
  readonly ledgerLimits: {
    readonly limitTpd: number;
    readonly windowHours: number;
    readonly defaultTokensPerRequest: number;
    readonly task3eEstimateCapTokens: number;
  };
  readonly withinTask3eCap: boolean;
  readonly withinTpdLimit: boolean;
  /** S5: requests-per-day check (all key aliases by default). */
  readonly rpd: RpdBudgetEvaluation;
  readonly withinRpdLimit: boolean;
  readonly ok: boolean;
}

/**
 * Evaluates Task 3e request count and token estimate against the 120,000 cap, the Groq 200k TPD
 * ledger limit, and the Groq RPD limit (planned requests plus 10% for retries).
 */
export function evaluateTask3eBudget(
  entries: readonly UsageLedgerEntry[],
  params: {
    readonly keyAlias: string;
    readonly model: string;
    readonly nPerProbePerCell: number;
    readonly cells?: readonly Task3eCellSpec[];
    readonly probes?: readonly Task3eProbeSpec[];
    readonly nowMs?: number;
    readonly assumedUsedByModel?: ReadonlyMap<string, number>;
    readonly rpdScope?: RpdScope;
    readonly rpdLimit?: number;
  },
): Task3eBudgetEvaluation {
  const selectedCells = params.cells ?? TASK3E_CELLS;
  const selectedProbes = params.probes ?? TASK3E_PROBES;
  const plannedRequests = selectedCells.length * selectedProbes.length * params.nPerProbePerCell;
  const evaluation = evaluateGroqTokenBudgets(
    entries,
    [{ keyAlias: params.keyAlias, model: params.model, plannedRequests }],
    params.nowMs ?? Date.now(),
    GROQ_TPD_LIMIT,
    params.assumedUsedByModel,
  );
  const budget = evaluation.models[0]!;
  const withinTask3eCap = budget.estimatedTokens <= TASK3E_MAX_ESTIMATED_TOKENS;
  const withinTpdLimit = budget.withinLimit;
  const rpd = evaluateRpdBudget(entries, {
    model: params.model,
    keyAlias: params.keyAlias,
    plannedRequests,
    ...(params.rpdScope !== undefined ? { scope: params.rpdScope } : {}),
    ...(params.rpdLimit !== undefined ? { rpdLimit: params.rpdLimit } : {}),
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
  });
  return {
    plannedRequests,
    budget,
    ledgerLimits: {
      limitTpd: GROQ_TPD_LIMIT,
      windowHours: LEDGER_WINDOW_MS / 3_600_000,
      defaultTokensPerRequest: DEFAULT_TOKENS_PER_REQUEST,
      task3eEstimateCapTokens: TASK3E_MAX_ESTIMATED_TOKENS,
    },
    withinTask3eCap,
    withinTpdLimit,
    rpd,
    withinRpdLimit: rpd.withinLimit,
    ok: withinTask3eCap && withinTpdLimit && rpd.withinLimit,
  };
}

/**
 * Formats the S5 RPD budget line: used, remaining and planned requests.
 */
export function formatTask3eRpdLine(rpd: RpdBudgetEvaluation): string {
  const scopeLabel = rpd.scope === "all" ? "all key aliases" : `key ${rpd.keyAlias}`;
  return (
    `  RPD (${rpd.model}, ${scopeLabel}): used=${rpd.usedRequests24h}/${rpd.rpdLimit} req in 24h | ` +
    `remaining=${rpd.remainingRequests} | planned=${rpd.plannedWithRetries} ` +
    `(${rpd.plannedRequests} + 10% retries) -> ${rpd.withinLimit ? "OK" : "STOP"}`
  );
}

export type HeaderSource =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | undefined>>;

function isHeaderGettable(source: HeaderSource): source is { get(name: string): string | null } {
  return typeof (source as { get?: unknown }).get === "function";
}

/**
 * Reads a header case-insensitively from a `Headers`-like object or plain record.
 */
export function getHeaderCaseInsensitive(source: HeaderSource, name: string): string | null {
  if (isHeaderGettable(source)) {
    const val = source.get(name);
    return val !== null && val.trim().length > 0 ? val.trim() : null;
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(source)) {
    if (key.toLowerCase() === target && typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Parses a rate-limit duration such as `"2"`, `"1.5"`, `"450ms"`, `"12.5s"`, or `"1m5s"` into milliseconds.
 */
export function parseRateLimitDurationMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed) * 1000);
  }
  let totalMs = 0;
  let matched = false;
  for (const m of trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|s|m)/gi)) {
    matched = true;
    const val = Number(m[1]);
    const unit = m[2]?.toLowerCase();
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
  }
  return matched ? Math.ceil(totalMs) : null;
}

/**
 * Parses a `retry-after` header value (seconds, duration string, or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(
  raw: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const dur = parseRateLimitDurationMs(raw);
  if (dur !== null) return dur;
  if (!raw) return null;
  const parsedDate = Date.parse(raw.trim());
  if (!Number.isFinite(parsedDate)) return null;
  return Math.max(0, Math.ceil(parsedDate - nowMs));
}

export interface Task3eRateLimitSnapshot {
  readonly remainingTokens: number | null;
  readonly resetTokensMs: number | null;
  readonly observedAtMs: number;
}

/**
 * Extracts `x-ratelimit-remaining-tokens` and `x-ratelimit-reset-tokens` from response headers.
 */
export function extractTask3eRateLimitSnapshot(
  headers: HeaderSource,
  observedAtMs: number,
): Task3eRateLimitSnapshot | null {
  const remRaw = getHeaderCaseInsensitive(headers, "x-ratelimit-remaining-tokens");
  const resetRaw = getHeaderCaseInsensitive(headers, "x-ratelimit-reset-tokens");
  let remainingTokens: number | null = null;
  if (remRaw !== null) {
    const parsed = Number(remRaw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      remainingTokens = parsed;
    }
  }
  const resetTokensMs = parseRateLimitDurationMs(resetRaw);
  if (remainingTokens === null && resetTokensMs === null) {
    return null;
  }
  return {
    remainingTokens,
    resetTokensMs,
    observedAtMs,
  };
}

/**
 * Computes pre-request wait in ms from `x-ratelimit-remaining-tokens` and `x-ratelimit-reset-tokens`.
 * Waits when `estimatedTokens > remainingTokens`.
 */
export function computeTask3eHeaderWaitMs(
  snapshot: Task3eRateLimitSnapshot | null,
  estimatedTokens: number,
  nowMs: number,
  padMs: number = 0,
): number {
  if (snapshot === null || snapshot.remainingTokens === null) {
    return 0;
  }
  if (estimatedTokens <= snapshot.remainingTokens) {
    return 0;
  }
  if (snapshot.resetTokensMs === null) {
    return TASK3E_PACING_MS;
  }
  const resetAtMs = snapshot.observedAtMs + snapshot.resetTokensMs + Math.max(0, padMs);
  return Math.max(0, Math.ceil(resetAtMs - nowMs));
}

/**
 * Computes wait duration in ms for a 429 response, honoring `retry-after` when present.
 */
export function compute429RetryWaitMs(
  headers: HeaderSource,
  bodyText: string,
  nowMs: number = Date.now(),
): number {
  const retryAfterMs = parseRetryAfterMs(getHeaderCaseInsensitive(headers, "retry-after"), nowMs);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  const resetTokensMs = parseRateLimitDurationMs(
    getHeaderCaseInsensitive(headers, "x-ratelimit-reset-tokens"),
  );
  if (resetTokensMs !== null) {
    return resetTokensMs;
  }
  const msgMatch = /try again in\s+([0-9.]+(?:ms|s|m))/i.exec(bodyText);
  const fromBody = parseRateLimitDurationMs(msgMatch?.[1] ?? null);
  if (fromBody !== null) {
    return fromBody;
  }
  const resetReqMs = parseRateLimitDurationMs(
    getHeaderCaseInsensitive(headers, "x-ratelimit-reset-requests"),
  );
  if (resetReqMs !== null) {
    return resetReqMs;
  }
  return 3000;
}

/**
 * Estimates total tokens for one Task 3e request from payload character length and ledger median fallback.
 */
export function estimateTask3eRequestTokens(
  messages: readonly Task3eMessage[],
  tools: unknown,
  fallbackTokens: number,
): number {
  const payloadChars = JSON.stringify(messages).length + JSON.stringify(tools ?? []).length;
  const charEstimate = Math.ceil(payloadChars / 3.5) + 80;
  return Math.max(fallbackTokens, charEstimate);
}

/**
 * Appends a single `Task3eRunSample` JSON line to `filePath`.
 */
export function appendTask3eSampleJsonl(filePath: string, sample: Task3eRunSample): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(sample)}\n`, "utf8");
}

/**
 * Parses either a `.jsonl` stream of `Task3eRunSample` records or a `.json` snapshot containing `.runs`.
 */
export function parseTask3eSamplesFile(raw: string): Task3eRunSample[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let allLinesValid = true;
  const lineParsed: unknown[] = [];
  for (const line of lines) {
    try {
      lineParsed.push(JSON.parse(line));
    } catch {
      allLinesValid = false;
      break;
    }
  }

  if (allLinesValid) {
    if (lineParsed.length === 1) {
      const only = lineParsed[0];
      if (
        typeof only === "object" &&
        only !== null &&
        "runs" in only &&
        Array.isArray((only as { runs: unknown }).runs)
      ) {
        return (only as { runs: Task3eRunSample[] }).runs;
      }
      if (Array.isArray(only)) {
        return only as Task3eRunSample[];
      }
    }
    return lineParsed as Task3eRunSample[];
  }

  const whole = JSON.parse(trimmed) as unknown;
  if (
    typeof whole === "object" &&
    whole !== null &&
    "runs" in whole &&
    Array.isArray((whole as { runs: unknown }).runs)
  ) {
    return (whole as { runs: Task3eRunSample[] }).runs;
  }
  if (Array.isArray(whole)) {
    return whole as Task3eRunSample[];
  }
  throw new Error("Unsupported Task 3e results file format");
}

/**
 * Reads `Task3eRunSample` records from a `.jsonl` or `.json` file on disk.
 */
export function readTask3eSamplesFromFile(filePath: string): Task3eRunSample[] {
  if (!existsSync(filePath)) {
    throw new Error(`Task 3e results file not found: ${filePath}`);
  }
  return parseTask3eSamplesFile(readFileSync(filePath, "utf8"));
}

/**
 * Summarizes `Task3eRunSample` records grouped by `(cell, probe)`.
 */
export function summarizeTask3eFromSamples(
  samples: readonly Task3eRunSample[],
  cells?: readonly Task3eCellSpec[],
  probes?: readonly Task3eProbeSpec[],
): readonly Task3eCellProbeSummary[] {
  const buckets = new Map<string, Task3eRunSample[]>();
  const presentCellIds = new Set<Task3eCellId>();
  for (const sample of samples) {
    presentCellIds.add(sample.cellId);
    const key = `${sample.cellId}:${sample.probeId}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.push(sample);
    } else {
      buckets.set(key, [sample]);
    }
  }

  const activeCells =
    cells ??
    (presentCellIds.size > 0
      ? TASK3E_ALL_CELLS.filter((cell) => presentCellIds.has(cell.id))
      : TASK3E_CELLS);

  const baseIds = new Set(TASK3E_PROBES.map((p) => p.id));
  const presentProbeIds = new Set(samples.map((s) => s.probeId));
  const activeProbes =
    probes ??
    ([...presentProbeIds].some((id) => !baseIds.has(id))
      ? ALL_PROBES.filter((p) => presentProbeIds.has(p.id))
      : TASK3E_PROBES);

  return activeCells.flatMap((cell) =>
    activeProbes.map((probe) =>
      summarizeTask3eCellProbe(cell, probe, buckets.get(`${cell.id}:${probe.id}`) ?? []),
    ),
  );
}

/**
 * Formats the Task 3e summary table lines (plus the practice-call class table when present)
 * from an existing `.jsonl` or `.json` file.
 */
export function formatTask3eSummaryFromFile(
  filePath: string,
  cells?: readonly Task3eCellSpec[],
  probes?: readonly Task3eProbeSpec[],
): readonly string[] {
  const samples = readTask3eSamplesFromFile(filePath);
  const summaries = summarizeTask3eFromSamples(samples, cells, probes);
  const classLines = formatTask3eCallClassTable(summarizeTask3eCallClasses(samples));
  return classLines.length === 0
    ? formatTask3eSummaryTable(summaries)
    : [...formatTask3eSummaryTable(summaries), "", ...classLines];
}

export type Task3eAttemptSuccess = {
  readonly ok: true;
  readonly sample: Omit<
    Task3eRunSample,
    "runIndex" | "cellId" | "probeId" | "promptVersion" | "historyVariant"
  >;
  readonly headers: Readonly<Record<string, string>>;
};

export type Task3eAttemptRateLimit429 = {
  readonly ok: false;
  readonly kind: "rate_limit_429";
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly totalMs: number;
};

export type Task3eAttemptDailyQuota = {
  readonly ok: false;
  readonly kind: "daily_quota";
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly totalMs: number;
};

export type Task3eAttemptTransportError = {
  readonly ok: false;
  readonly kind: "transport_error";
  readonly errorClass: Task3dErrorClass;
  readonly message: string;
  readonly totalMs: number;
};

export type Task3eAttemptResult =
  | Task3eAttemptSuccess
  | Task3eAttemptRateLimit429
  | Task3eAttemptDailyQuota
  | Task3eAttemptTransportError;

export interface Task3eExecuteParams {
  readonly model: string;
  readonly cells: readonly Task3eCellSpec[];
  /** Defaults to `TASK3E_PROBES` (P1 to P3). */
  readonly probes?: readonly Task3eProbeSpec[];
  /**
   * S6: after the first pass (`TASK3E_STOP_EARLY_PASS_N` iterations), stop when the probe has
   * `claimedCheckCount` or more CLAIMED_CHECK replies (all cells of the run together).
   */
  readonly stopEarlyOn?: Task3eStopEarlyRule;
  readonly nPerProbePerCell: number;
  readonly outPath: string;
  readonly tools?: unknown;
  readonly fallbackTokensPerRequest: number;
  readonly pacingPadMs?: number;
  readonly timezone?: string;
  readonly wallNow?: () => number;
  readonly sendRequest: (ctx: {
    readonly cell: Task3eCellSpec;
    readonly probe: Task3eProbeSpec;
    readonly iteration: number;
    readonly attempt: number;
    readonly waitedBeforeRequestMs: number;
    readonly toolChoice: "auto" | "required";
    readonly messages: readonly Task3eMessage[];
    readonly injectedTime?: {
      readonly nowMs: number;
      readonly timezone: string;
    };
  }) => Promise<Task3eAttemptResult>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
  readonly error?: (line: string) => void;
}

/** S6: the early-stop check runs after this many iterations (the first pass). */
export const TASK3E_STOP_EARLY_PASS_N = 5;

export interface Task3eStopEarlyRule {
  readonly probeId: Task3eProbeId;
  /** Stop when the probe has this many CLAIMED_CHECK replies or more after the first pass. */
  readonly claimedCheckCount: number;
}

/**
 * Parses `--stop-early-on=<probe>:<count>`, for example `T8:2`. Returns null when the flag is absent.
 */
export function parseStopEarlyOnFlag(raw: string | null): Task3eStopEarlyRule | null {
  if (raw === null) {
    return null;
  }
  const match = /^\s*([A-Za-z0-9]+)\s*:\s*(\d+)\s*$/.exec(raw);
  const probe = match ? ALL_PROBES.find((p) => p.id === match[1]) : undefined;
  const count = match ? Number(match[2]) : NaN;
  if (!match || probe === undefined || !Number.isSafeInteger(count) || count < 1) {
    throw new Error(
      `Invalid --stop-early-on value '${raw}': expected <probe>:<count>, for example T8:2 (count >= 1)`,
    );
  }
  return { probeId: probe.id, claimedCheckCount: count };
}

export interface Task3eExecuteResult {
  readonly stopReason: "complete" | "rate_limit_429" | "daily_quota" | "early_stop";
  readonly outPath: string;
  readonly writtenCount: number;
  readonly last429Headers: Readonly<Record<string, string>> | null;
  readonly last429Body: string | null;
  readonly tableLines: readonly string[];
}

function makeFailedTask3eSample(params: {
  readonly runIndex: number;
  readonly cell: Task3eCellSpec;
  readonly probe: Task3eProbeSpec;
  readonly errorClass: Task3dErrorClass;
  readonly failureReason: string;
  readonly totalMs: number;
}): Task3eRunSample {
  return {
    runIndex: params.runIndex,
    cellId: params.cell.id,
    probeId: params.probe.id,
    promptVersion: params.cell.promptVersion,
    historyVariant: params.cell.historyVariant,
    correct: false,
    inventedTime: false,
    claimedCheck: false,
    unwantedCall: false,
    thinkLeak: false,
    errorClass: params.errorClass,
    failureReason: params.failureReason,
    toolCalls: [],
    content: "",
    contentLengthChars: 0,
    finishReason: null,
    firstContentOrToolCallMs: null,
    firstContentMs: null,
    firstToolCallMs: null,
    firstReasoningMs: null,
    firstAnyMs: null,
    totalMs: params.totalMs,
    serverTimings: {
      queueTimeMs: null,
      promptTimeMs: null,
      completionTimeMs: null,
      totalTimeMs: null,
    },
    usage: null,
    streamError: null,
    groqRegion: null,
    cfRayLocation: null,
  };
}

/**
 * Runs Task 3e sequentially (concurrency 1) with header-based token pacing, per-request 429 retry limit (5),
 * immediate JSONL append per completed/failed request, and summary table output from the file.
 */
export async function executeTask3eRun(params: Task3eExecuteParams): Promise<Task3eExecuteResult> {
  const sleepFn =
    params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowFn = params.nowMs ?? (() => Date.now());
  const logFn = params.log ?? ((line: string) => console.log(line));
  const warnFn = params.warn ?? ((line: string) => console.warn(line));
  const errorFn = params.error ?? ((line: string) => console.error(line));
  const pacingPadMs = params.pacingPadMs ?? 0;

  let snapshot: Task3eRateLimitSnapshot | null = null;
  let writtenCount = 0;
  let last429Headers: Readonly<Record<string, string>> | null = null;
  let last429Body: string | null = null;
  let stopReason: Task3eExecuteResult["stopReason"] = "complete";
  const claimedCheckCountByProbe = new Map<Task3eProbeId, number>();

  const ensureJsonlExists = (): void => {
    if (!existsSync(params.outPath)) {
      mkdirSync(path.dirname(params.outPath), { recursive: true });
      writeFileSync(params.outPath, "", "utf8");
    }
  };

  const wallNowFn = params.wallNow ?? (() => Date.now());
  const sessionTimezone = params.timezone ?? DEFAULT_SESSION_TIMEZONE;

  const probes = params.probes ?? TASK3E_PROBES;
  const timeOptions = { wallNow: wallNowFn, timezone: sessionTimezone };

  outer: for (let i = 0; i < params.nPerProbePerCell; i += 1) {
    for (const probe of probes) {
      for (const cell of params.cells) {
        const preview = buildTask3eProbeRequest(cell, probe, timeOptions);
        const estimatedTokens = estimateTask3eRequestTokens(
          preview.messages,
          cell.tools ?? params.tools,
          params.fallbackTokensPerRequest,
        );
        const paceWaitMs = computeTask3eHeaderWaitMs(
          snapshot,
          estimatedTokens,
          nowFn(),
          pacingPadMs,
        );
        if (paceWaitMs > 0) {
          await sleepFn(paceWaitMs);
        }

        let waitedBeforeRequestMs = paceWaitMs;
        for (let attempt = 1; attempt <= TASK3E_MAX_ATTEMPTS; attempt += 1) {
          const request = buildTask3eProbeRequest(cell, probe, timeOptions);
          const outcome = await params.sendRequest({
            cell,
            probe,
            iteration: i,
            attempt,
            waitedBeforeRequestMs,
            toolChoice: request.toolChoice,
            messages: request.messages,
            ...(request.injectedTime !== undefined ? { injectedTime: request.injectedTime } : {}),
          });
          waitedBeforeRequestMs = 0;

          if (outcome.ok) {
            const nextSnap = extractTask3eRateLimitSnapshot(outcome.headers, nowFn());
            if (nextSnap !== null) {
              snapshot = nextSnap;
            }
            const sample: Task3eRunSample = {
              runIndex: i,
              cellId: cell.id,
              probeId: probe.id,
              promptVersion: cell.promptVersion,
              historyVariant: cell.historyVariant,
              ...outcome.sample,
              toolChoice: request.toolChoice,
            };
            appendTask3eSampleJsonl(params.outPath, sample);
            if (sample.errorClass === null && sample.claimedCheck) {
              claimedCheckCountByProbe.set(
                probe.id,
                (claimedCheckCountByProbe.get(probe.id) ?? 0) + 1,
              );
            }
            writtenCount += 1;
            logFn(
              `[Task3e] cell=${cell.cliId} probe=${probe.id} iter=${i + 1}/${params.nPerProbePerCell} ` +
                `correct=${sample.correct ? "yes" : "no"} time=${Math.round(sample.totalMs)}ms attempts=${attempt}`,
            );
            break;
          }

          if (outcome.kind === "rate_limit_429") {
            const nextSnap = extractTask3eRateLimitSnapshot(outcome.headers, nowFn());
            if (nextSnap !== null) {
              snapshot = nextSnap;
            }
            last429Headers = outcome.headers;
            last429Body = outcome.bodyText;

            if (attempt >= TASK3E_MAX_ATTEMPTS) {
              const failedSample = makeFailedTask3eSample({
                runIndex: i,
                cell,
                probe,
                errorClass: "http_429",
                failureReason: `http_429: ${outcome.bodyText}`,
                totalMs: outcome.totalMs,
              });
              appendTask3eSampleJsonl(params.outPath, failedSample);
              writtenCount += 1;
              logFn(
                `[Task3e] cell=${cell.cliId} probe=${probe.id} iter=${i + 1}/${params.nPerProbePerCell} ` +
                  `correct=no time=${Math.round(outcome.totalMs)}ms attempts=${attempt}`,
              );
              errorFn(
                `\n[Task3e] Stopped after ${TASK3E_MAX_ATTEMPTS} failed 429 attempts on ` +
                  `${cell.cliId}:${probe.id} iter=${i + 1}/${params.nPerProbePerCell}; saved partial results to ${params.outPath}`,
              );
              errorFn(`[Task3e] Last 429 headers: ${JSON.stringify(outcome.headers)}`);
              errorFn(`[Task3e] Last 429 body: ${outcome.bodyText}`);
              stopReason = "rate_limit_429";
              break outer;
            }

            const retryWaitMs = compute429RetryWaitMs(outcome.headers, outcome.bodyText, nowFn());
            warnFn(
              `[RateLimit] 429 on ${params.model} (${cell.cliId}:${probe.id} iter=${i + 1}/${params.nPerProbePerCell}, ` +
                `attempt ${attempt}/${TASK3E_MAX_ATTEMPTS}), waiting ${retryWaitMs} ms`,
            );
            await sleepFn(retryWaitMs);
            waitedBeforeRequestMs = retryWaitMs;
            continue;
          }

          if (outcome.kind === "daily_quota") {
            last429Headers = outcome.headers;
            last429Body = outcome.bodyText;
            const failedSample = makeFailedTask3eSample({
              runIndex: i,
              cell,
              probe,
              errorClass: "http_429",
              failureReason: `daily_quota: ${outcome.bodyText}`,
              totalMs: outcome.totalMs,
            });
            appendTask3eSampleJsonl(params.outPath, failedSample);
            writtenCount += 1;
            logFn(
              `[Task3e] cell=${cell.cliId} probe=${probe.id} iter=${i + 1}/${params.nPerProbePerCell} ` +
                `correct=no time=${Math.round(outcome.totalMs)}ms attempts=${attempt}`,
            );
            errorFn(
              `\n[Task3e] Daily quota 429 on ${cell.cliId}:${probe.id}; saved partial results to ${params.outPath}`,
            );
            errorFn(`[Task3e] Last 429 headers: ${JSON.stringify(outcome.headers)}`);
            errorFn(`[Task3e] Last 429 body: ${outcome.bodyText}`);
            stopReason = "daily_quota";
            break outer;
          }

          // transport_error (timeout, http_5xx, etc.)
          const failedSample = makeFailedTask3eSample({
            runIndex: i,
            cell,
            probe,
            errorClass: outcome.errorClass,
            failureReason: `${outcome.errorClass}: ${outcome.message}`,
            totalMs: outcome.totalMs,
          });
          appendTask3eSampleJsonl(params.outPath, failedSample);
          writtenCount += 1;
          logFn(
            `[Task3e] cell=${cell.cliId} probe=${probe.id} iter=${i + 1}/${params.nPerProbePerCell} ` +
              `correct=no time=${Math.round(outcome.totalMs)}ms attempts=${attempt}`,
          );
          break;
        }
      }
    }

    const rule = params.stopEarlyOn;
    if (
      rule !== undefined &&
      i + 1 === TASK3E_STOP_EARLY_PASS_N &&
      params.nPerProbePerCell > TASK3E_STOP_EARLY_PASS_N
    ) {
      const claimed = claimedCheckCountByProbe.get(rule.probeId) ?? 0;
      if (claimed >= rule.claimedCheckCount) {
        logFn(
          `\n[Task3e] Early stop after the first pass (n=${TASK3E_STOP_EARLY_PASS_N}): ` +
            `${rule.probeId} has ${claimed} CLAIMED_CHECK replies (limit ${rule.claimedCheckCount}).`,
        );
        stopReason = "early_stop";
        break outer;
      }
      logFn(
        `[Task3e] Early-stop check after the first pass: ${rule.probeId} has ${claimed} CLAIMED_CHECK ` +
          `replies (limit ${rule.claimedCheckCount}); continuing.`,
      );
    }
  }

  ensureJsonlExists();
  const tableLines = formatTask3eSummaryFromFile(params.outPath, params.cells, probes);
  return {
    stopReason,
    outPath: params.outPath,
    writtenCount,
    last429Headers,
    last429Body,
    tableLines,
  };
}
