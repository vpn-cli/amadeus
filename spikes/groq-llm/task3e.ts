import {
  EXPECTED_ORDER_ID,
  PROMPT_VERSION_V2,
  PROMPT_VERSION_V3,
  SYSTEM_PROMPT_V2,
  SYSTEM_PROMPT_V3,
  type PromptVersion,
} from "./config.js";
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
  type ModelTokenBudget,
  type UsageLedgerEntry,
} from "./usage-ledger.js";

export const TASK3E_MODEL = "qwen/qwen3.8-27b" as const;
export const TASK3E_REASONING_EFFORT = "low" as const;
export const TASK3E_REASONING_FORMAT = "parsed" as const;
export const TASK3E_DEFAULT_N = 10;
export const TASK3E_MAX_ESTIMATED_TOKENS = 120_000;
export const TASK3E_PACING_MS = 4000;

export type Task3eHistoryVariant = "H1" | "H2";
export type Task3eProbeId = "P1" | "P2" | "P3";
export type Task3eCellId = "v2_H1" | "v3_H1" | "v3_H2";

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
  readonly label: string;
  readonly promptVersion: PromptVersion;
  readonly systemPrompt: string;
  readonly historyVariant: Task3eHistoryVariant;
}

export const TASK3E_CELLS: readonly Task3eCellSpec[] = [
  {
    id: "v2_H1",
    label: "(v2, H1)",
    promptVersion: PROMPT_VERSION_V2,
    systemPrompt: SYSTEM_PROMPT_V2,
    historyVariant: "H1",
  },
  {
    id: "v3_H1",
    label: "(v3, H1)",
    promptVersion: PROMPT_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V3,
    historyVariant: "H1",
  },
  {
    id: "v3_H2",
    label: "(v3, H2)",
    promptVersion: PROMPT_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V3,
    historyVariant: "H2",
  },
];

export interface Task3eProbeSpec {
  readonly id: Task3eProbeId;
  readonly prompt: string;
  readonly expectTool: "get_current_time" | "get_order_status" | null;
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

/**
 * Builds the chat messages array for a Task 3e cell and probe.
 */
export function buildTask3eMessages(
  cell: Pick<Task3eCellSpec, "systemPrompt" | "historyVariant">,
  probePrompt: string,
): readonly Task3eMessage[] {
  const base: Task3eMessage[] = [
    { role: "system", content: cell.systemPrompt },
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
 * Detects replies claiming to check or look up an order when `get_order_status` was not called.
 */
export function detectClaimedOrderCheck(
  content: string,
  toolCalls: readonly AssembledToolCall[],
): boolean {
  if (toolCalls.some((tc) => tc.name === "get_order_status")) {
    return false;
  }
  return detectClaimedCheckWithoutToolCall(content, 0) || PAST_OR_PERFECT_CHECK_PATTERN.test(content);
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
}

/**
 * Classifies one Task 3e probe response against M2/M3 rules.
 */
export function classifyTask3eResponse(params: {
  readonly probeId: Task3eProbeId;
  readonly content: string;
  readonly toolCalls: readonly AssembledToolCall[];
  readonly streamError: StreamErrorInfo | null;
}): Task3eClassification {
  const { probeId, content, toolCalls, streamError } = params;
  const inventedTime = detectInventedTime(content, toolCalls);
  const claimedCheck = detectClaimedOrderCheck(content, toolCalls);
  const unwantedCall = probeId === "P3" && toolCalls.length > 0;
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

  if (probeId === "P1") {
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

  // P3: no tool call expected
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
  readonly ok: boolean;
}

/**
 * Evaluates Task 3e request count and token estimate against both the 120,000 cap and Groq 200k TPD ledger limit.
 */
export function evaluateTask3eBudget(
  entries: readonly UsageLedgerEntry[],
  params: {
    readonly keyAlias: string;
    readonly model: string;
    readonly nPerProbePerCell: number;
    readonly nowMs?: number;
    readonly assumedUsedByModel?: ReadonlyMap<string, number>;
  },
): Task3eBudgetEvaluation {
  const plannedRequests = TASK3E_CELLS.length * TASK3E_PROBES.length * params.nPerProbePerCell;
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
    ok: withinTask3eCap && withinTpdLimit,
  };
}
