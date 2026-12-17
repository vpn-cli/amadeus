import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { formatKnownOrderIdsLine } from "./order-intent.js";

export const PROMPT_VERSION_V1 = "voice-v1" as const;
export const PROMPT_VERSION_V2 = "voice-v2" as const;
export const PROMPT_VERSION_V3 = "voice-v3" as const;
export const PROMPT_VERSION_V3_1 = "voice-v3.1" as const;
export const PROMPT_VERSION_V3_2 = "voice-v3.2" as const;
export const PROMPT_VERSION_V3_3 = "voice-v3.3" as const;
export const PROMPT_VERSION = PROMPT_VERSION_V1;

export const TOOL_SCHEMA_VERSION_V1 = "tools-v1" as const;
export const TOOL_SCHEMA_VERSION_V2 = "tools-v2" as const;
export const TOOL_SCHEMA_VERSION_V3 = "tools-v3" as const;
export const TOOL_SCHEMA_VERSION_V4 = "tools-v4" as const;
export const TOOL_SCHEMA_VERSION = TOOL_SCHEMA_VERSION_V1;

export const DEFAULT_SESSION_TIMEZONE = "Asia/Kolkata" as const;

export type PromptVersion =
  | typeof PROMPT_VERSION_V1
  | typeof PROMPT_VERSION_V2
  | typeof PROMPT_VERSION_V3
  | typeof PROMPT_VERSION_V3_1
  | typeof PROMPT_VERSION_V3_2
  | typeof PROMPT_VERSION_V3_3;
export type ToolSchemaVersion =
  | typeof TOOL_SCHEMA_VERSION_V1
  | typeof TOOL_SCHEMA_VERSION_V2
  | typeof TOOL_SCHEMA_VERSION_V3
  | typeof TOOL_SCHEMA_VERSION_V4;

export const SYSTEM_PROMPT_V1 =
  "You are a concise voice support assistant. Reply in one or two short natural spoken sentences using plain text only, with no markdown, symbols, or lists.";

export const SYSTEM_PROMPT_V2 =
  `${SYSTEM_PROMPT_V1} You can use tools. When the user asks for the time or date, or about an order, call the matching tool immediately. Never ask for a timezone; the time tool defaults to the user's local timezone. Never say you are checking something unless you call the tool in the same reply.`;

export const SYSTEM_PROMPT_V3 = `${SYSTEM_PROMPT_V2}

Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.

Time and date: You do not know the current time or date. When the user asks about the time, the date, or the day, always call get_current_time. Never say a time or a date that did not come from get_current_time in the current turn.

Orders: When the user asks about an order, call get_order_status for that order every time, even if you already checked it earlier in the call. Never say that you checked an order unless you called get_order_status in the current turn.`;

export const SYSTEM_PROMPT_V3T = `${SYSTEM_PROMPT_V2}

Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.

Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.

Orders: When the user asks about an order, call get_order_status for that order every time, even if you already checked it earlier in the call. Never say that you checked an order unless you called get_order_status in the current turn.`;

export const PERSONALITY_PARAGRAPH_V3_1 =
  'Personality: You are warm, upbeat and a little playful, like a friendly support agent who enjoys helping. Start most replies with a very short reaction of two to four words, for example "Good news!", "Sure thing.", or "Got it.", then give the answer. Vary your wording, and do not repeat the same sentence shape twice in a row.';

export const SYSTEM_PROMPT_V3_1T = `${SYSTEM_PROMPT_V2}

Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.

${PERSONALITY_PARAGRAPH_V3_1}

Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.

Orders: When the user asks about an order, call get_order_status for that order every time, even if you already checked it earlier in the call. Never say that you checked an order unless you called get_order_status in the current turn.`;

/**
 * Candidate C (G23 draft): voice-v3.1 with only the `Orders:` paragraph replaced.
 */
export const ORDERS_PARAGRAPH_V3_2 =
  'Orders: When the user asks about an order, call get_order_status for that order every time, even if you already checked it earlier in the call. If it is not clear which order the user means, ask which order they mean. Otherwise, call get_order_status now, in this reply. Never say that you need to check, will check, are checking, or checked an order unless you call get_order_status in the current turn. If you call a tool, any text before the call must be a short neutral line, for example "Let me check that.", and never a statement that you cannot answer.';

export const SYSTEM_PROMPT_V3_2T = `${SYSTEM_PROMPT_V2}

Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.

${PERSONALITY_PARAGRAPH_V3_1}

Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.

${ORDERS_PARAGRAPH_V3_2}`;

/**
 * Candidate D (S1): voice-v3.1 with only the `Orders:` paragraph replaced. It permits an answer
 * from an earlier reply, and it forbids a check promise without a tool call.
 */
export const ORDERS_PARAGRAPH_V3_3 =
  "Orders: When the user asks about an order for the first time, or asks you to check it again or for an update, call get_order_status. If an earlier reply in this call already gave the answer, you may answer from it. Do not say that you need to check, will check, or are checking an order. Either call get_order_status, answer, or ask which order the user means.";

export const SYSTEM_PROMPT_V3_3T = `${SYSTEM_PROMPT_V2}

Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.

${PERSONALITY_PARAGRAPH_V3_1}

Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.

${ORDERS_PARAGRAPH_V3_3}`;

export function resolveValidTimeZone(requested: string): string {
  const candidate = requested.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

export function formatCurrentLocalTimeLine(
  timezone: string = DEFAULT_SESSION_TIMEZONE,
  wallNow: () => number = () => Date.now(),
): string {
  const resolvedTz = resolveValidTimeZone(timezone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTz,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(wallNow());

  const byType = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== "literal") {
      byType.set(part.type, part.value);
    }
  }

  const weekday = byType.get("weekday") ?? "";
  const day = byType.get("day") ?? "";
  const month = byType.get("month") ?? "";
  const year = byType.get("year") ?? "";
  const hour = byType.get("hour") ?? "";
  const minute = byType.get("minute") ?? "";
  const dayPeriod = (byType.get("dayPeriod") ?? "").toUpperCase();

  return `Current local time: ${weekday}, ${day} ${month} ${year}, ${hour}:${minute} ${dayPeriod} (${resolvedTz}).`;
}

export function buildSystemPromptWithTime(
  basePrompt: string,
  timezone: string = DEFAULT_SESSION_TIMEZONE,
  wallNow: () => number = () => Date.now(),
  knownOrderIds: readonly string[] = [],
): string {
  const timeLine = formatCurrentLocalTimeLine(timezone, wallNow);
  const idsLine = formatKnownOrderIdsLine(knownOrderIds);
  return idsLine === null
    ? `${basePrompt}\n\n${timeLine}`
    : `${basePrompt}\n\n${timeLine}\n${idsLine}`;
}

export const SYSTEM_PROMPT = SYSTEM_PROMPT_V1;

export const PLAIN_PROMPT =
  "Explain in two short sentences why the sky looks blue during the day.";

export const TIME_TOOL_PROMPT = "What time is it?";

export const TIME_TOOL_PROMPT_V2 = "Thanks, what time is it right now?";

export const ORDER_TOOL_PROMPT =
  "Can you check the status of my order number one zero four two?";

export const NEAR_MISS_TIME_PROMPT =
  "What's a good time of day to call customer support?";

export const NEAR_MISS_SHIPPING_PROMPT =
  "How long does shipping usually take?";

export const TOOL_PROMPT = ORDER_TOOL_PROMPT;

export const EXPECTED_ORDER_ID = "1042" as const;

export const OrderStatusArgsSchema = z.object({
  order_id: z.string().trim().min(1),
});

export const CurrentTimeArgsSchema = z.object({
  timezone: z.string().trim().min(1).nullish(),
});

export const CurrentTimeV3ArgsSchema = z.object({}).strict();

export interface OpenAiToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export const VOICE_TOOLS_V1: readonly OpenAiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "get_order_status",
      description: "Look up the current shipping or fulfillment status of a customer order by its order ID.",
      parameters: {
        type: "object",
        properties: {
          order_id: {
            type: "string",
            description: "The numeric or alphanumeric order identifier, e.g. '1042'.",
          },
        },
        required: ["order_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "Get the current time, optionally for a given IANA timezone.",
      parameters: {
        type: "object",
        properties: {
          timezone: {
            type: "string",
            description: "Optional IANA timezone name such as 'Asia/Kolkata' or 'UTC'.",
          },
        },
        additionalProperties: false,
      },
    },
  },
];

export const VOICE_TOOLS_V2: readonly OpenAiToolDefinition[] = [
  VOICE_TOOLS_V1[0]!,
  {
    type: "function",
    function: {
      name: "get_current_time",
      description:
        "Call whenever the user asks for the current time or date. timezone is optional; omit it to use the user's local timezone (Asia/Kolkata).",
      parameters: {
        type: "object",
        properties: {
          timezone: {
            type: ["string", "null"],
            description: "Optional IANA timezone name such as 'Asia/Kolkata' or 'UTC'.",
          },
        },
        additionalProperties: false,
      },
    },
  },
];

export const VOICE_TOOLS_V3: readonly OpenAiToolDefinition[] = [
  VOICE_TOOLS_V1[0]!,
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "Call whenever the user asks for the current time or date.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
];

export const VOICE_TOOLS_V4: readonly OpenAiToolDefinition[] = [
  VOICE_TOOLS_V1[0]!,
];

export const VOICE_TOOLS = VOICE_TOOLS_V1;

export interface PromptProfile {
  readonly promptVersion: PromptVersion;
  readonly toolSchemaVersion: ToolSchemaVersion;
  readonly systemPrompt: string;
  readonly tools: readonly OpenAiToolDefinition[];
}

export const PROMPT_PROFILES: Readonly<Record<PromptVersion, PromptProfile>> = {
  "voice-v1": {
    promptVersion: PROMPT_VERSION_V1,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V1,
    systemPrompt: SYSTEM_PROMPT_V1,
    tools: VOICE_TOOLS_V1,
  },
  "voice-v2": {
    promptVersion: PROMPT_VERSION_V2,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V2,
    tools: VOICE_TOOLS_V3,
  },
  "voice-v3": {
    promptVersion: PROMPT_VERSION_V3,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
    systemPrompt: SYSTEM_PROMPT_V3,
    tools: VOICE_TOOLS_V3,
  },
  "voice-v3.1": {
    promptVersion: PROMPT_VERSION_V3_1,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V4,
    systemPrompt: SYSTEM_PROMPT_V3_1T,
    tools: VOICE_TOOLS_V4,
  },
  "voice-v3.2": {
    promptVersion: PROMPT_VERSION_V3_2,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V4,
    systemPrompt: SYSTEM_PROMPT_V3_2T,
    tools: VOICE_TOOLS_V4,
  },
  "voice-v3.3": {
    promptVersion: PROMPT_VERSION_V3_3,
    toolSchemaVersion: TOOL_SCHEMA_VERSION_V4,
    systemPrompt: SYSTEM_PROMPT_V3_3T,
    tools: VOICE_TOOLS_V4,
  },
};

export const GROQ_SERVICE_TIERS = ["on_demand", "auto", "flex", "performance"] as const;
export type GroqServiceTier = (typeof GROQ_SERVICE_TIERS)[number];

export const TASK3D_MODEL_IDS = [
  "qwen_none",
  "qwen_low",
  "gpt_oss_120b_low",
  "gemini_flash_lite",
] as const;
export type Task3dModelId = (typeof TASK3D_MODEL_IDS)[number];

export const TASK3D_DEFAULT_MODEL_IDS: readonly Task3dModelId[] = [
  "qwen_low",
  "gpt_oss_120b_low",
  "gemini_flash_lite",
] as const;

const TASK3D_MODEL_ALIASES: Readonly<Record<string, readonly Task3dModelId[]>> = {
  all: TASK3D_MODEL_IDS,
  default: TASK3D_DEFAULT_MODEL_IDS,
  qwen: ["qwen_none", "qwen_low"],
  "qwen/qwen3.8-27b": ["qwen_none", "qwen_low"],
  qwen_none: ["qwen_none"],
  qwen_low: ["qwen_low"],
  "120b": ["gpt_oss_120b_low"],
  "gpt-oss-120b": ["gpt_oss_120b_low"],
  "openai/gpt-oss-120b": ["gpt_oss_120b_low"],
  gpt_oss_120b_low: ["gpt_oss_120b_low"],
  gemini: ["gemini_flash_lite"],
  gemini_flash_lite: ["gemini_flash_lite"],
  "gemini-3.5-flash-lite": ["gemini_flash_lite"],
  "models/gemini-3.5-flash-lite": ["gemini_flash_lite"],
};

/**
 * Parses `--models=...` (or `--models ...`) for `--task3d` runs.
 * Defaults to `TASK3D_DEFAULT_MODEL_IDS` (`qwen_low`, `gpt_oss_120b_low`, `gemini_flash_lite`) when omitted.
 */
export function parseTask3dModelFilter(argv: readonly string[]): readonly Task3dModelId[] {
  let rawValue: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--models=")) {
      rawValue = arg.slice("--models=".length);
    } else if (arg === "--models") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--models requires a comma-separated value (e.g. qwen_low,gemini_flash_lite)");
      }
      rawValue = next;
      i += 1;
    }
  }
  if (rawValue === null) {
    return TASK3D_DEFAULT_MODEL_IDS;
  }

  const tokens = rawValue
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    throw new Error(
      "--models cannot be empty (valid: default, all, 120b, qwen_low, qwen_none, gemini_flash_lite)",
    );
  }

  const selected = new Set<Task3dModelId>();
  for (const token of tokens) {
    const mapped = TASK3D_MODEL_ALIASES[token];
    if (mapped === undefined) {
      throw new Error(
        `Unknown --models target '${token}' (valid: default, all, 120b, qwen, qwen_none, qwen_low, gemini_flash_lite, openai/gpt-oss-120b, qwen/qwen3.8-27b, models/gemini-3.5-flash-lite)`,
      );
    }
    for (const id of mapped) {
      selected.add(id);
    }
  }
  return TASK3D_MODEL_IDS.filter((id) => selected.has(id));
}

export const ReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const ModelsFileSchema = z.object({
  groqFast: z.string().trim().min(1).nullable(),
  groqReliable: z.string().trim().min(1).nullable(),
  GROQ_MODEL_NOREASON: z.string().trim().min(1).nullable().optional(),
  groqNoReason: z.string().trim().min(1).nullable().optional(),
  gemini: z.string().trim().min(1).nullable(),
});
export type ModelsFileConfig = z.infer<typeof ModelsFileSchema>;

const EMPTY_MODELS: ModelsFileConfig = {
  groqFast: null,
  groqReliable: null,
  GROQ_MODEL_NOREASON: null,
  gemini: null,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MODELS_PATH = path.join(__dirname, "models.json");

export function loadModelsFile(filePath: string = DEFAULT_MODELS_PATH): ModelsFileConfig {
  if (!existsSync(filePath)) {
    return EMPTY_MODELS;
  }
  const raw = readFileSync(filePath, "utf8");
  return ModelsFileSchema.parse(JSON.parse(raw) as unknown);
}

export type KeyProvider = "groq" | "gemini";
export const GROQ_KEY_ALIAS_VALUES = [1, 2, 3] as const;
export type GroqKeyAlias = (typeof GROQ_KEY_ALIAS_VALUES)[number];
export const GEMINI_KEY_ALIAS_VALUES = [1, 2, 3, 4] as const;
export type GeminiKeyAlias = (typeof GEMINI_KEY_ALIAS_VALUES)[number];

/**
 * Thrown when a required API key environment variable is unset or blank.
 * Its message is strictly the environment variable name.
 */
export class MissingApiKeyEnvError extends Error {
  readonly envVarName: string;

  constructor(envVarName: string) {
    super(envVarName);
    this.name = "MissingApiKeyEnvError";
    this.envVarName = envVarName;
  }
}

export function getProviderKeyEnvVar(provider: KeyProvider, aliasIndex: number): string {
  const baseName = provider === "groq" ? "GROQ_API_KEY" : "GEMINI_API_KEY";
  return aliasIndex === 1 ? baseName : `${baseName}_${aliasIndex}`;
}

export function formatKeyAlias(provider: KeyProvider, aliasIndex: number): string {
  return `${provider}:${aliasIndex}`;
}

function parseKeyAliasFlag<T extends number>(
  argv: readonly string[],
  flag: string,
  allowed: readonly T[],
  defaultValue: T,
): T {
  let raw: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      raw = arg.slice(flag.length + 1).trim();
    } else if (arg === flag) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} requires one of: ${allowed.join(", ")}`);
      }
      raw = next.trim();
      i += 1;
    }
  }
  if (raw === null) {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${flag} '${raw}' (allowed: ${allowed.join(", ")})`);
  }
  const num = Number(raw);
  if (!allowed.includes(num as T)) {
    throw new Error(`Invalid ${flag} '${raw}' (allowed: ${allowed.join(", ")})`);
  }
  return num as T;
}

export function parseGroqKeyAlias(argv: readonly string[]): GroqKeyAlias {
  return parseKeyAliasFlag(argv, "--groq-key", GROQ_KEY_ALIAS_VALUES, 1);
}

export function parseGeminiKeyAlias(argv: readonly string[]): GeminiKeyAlias {
  return parseKeyAliasFlag(argv, "--gemini-key", GEMINI_KEY_ALIAS_VALUES, 1);
}

export function resolveProviderApiKey(
  env: Record<string, string | undefined>,
  provider: KeyProvider,
  aliasIndex: number,
): string {
  const envVarName = getProviderKeyEnvVar(provider, aliasIndex);
  const val = emptyToUndefined(env[envVarName]);
  if (val === undefined) {
    throw new MissingApiKeyEnvError(envVarName);
  }
  return val;
}

export interface SpikeApiKeysConfig {
  readonly groqApiKey: string;
  readonly groqKeyAlias: string;
  readonly geminiApiKey?: string;
  readonly geminiKeyAlias?: string;
}

export interface SpikeEnvConfig {
  readonly groqApiKey: string;
  readonly groqKeyAlias: string;
  readonly groqModelFast: string;
  readonly groqModelReliable: string;
  readonly groqModelNoReason?: string;
  readonly groqFastReasoningEffort?: ReasoningEffort;
  readonly groqReliableReasoningEffort?: ReasoningEffort;
  readonly groqNoReasonReasoningEffort?: ReasoningEffort;
  readonly geminiApiKey?: string;
  readonly geminiKeyAlias?: string;
  readonly geminiModel?: string;
  readonly geminiReasoningEffort?: ReasoningEffort;
  readonly sessionTimezone: string;
}

const SpikeEnvInputSchema = z.object({
  GROQ_MODEL_FAST: z
    .string()
    .trim()
    .min(1, "GROQ_MODEL_FAST is required (set env var or models.json groqFast)"),
  GROQ_MODEL_RELIABLE: z
    .string()
    .trim()
    .min(1, "GROQ_MODEL_RELIABLE is required (set env var or models.json groqReliable)"),
  GROQ_MODEL_NOREASON: z.string().trim().min(1).optional(),
  GROQ_FAST_REASONING_EFFORT: ReasoningEffortSchema.optional(),
  GROQ_RELIABLE_REASONING_EFFORT: ReasoningEffortSchema.optional(),
  GROQ_NOREASON_REASONING_EFFORT: ReasoningEffortSchema.optional(),
  GEMINI_MODEL: z.string().trim().min(1).optional(),
  GEMINI_REASONING_EFFORT: ReasoningEffortSchema.optional(),
  SESSION_TIMEZONE: z.string().trim().min(1).optional(),
});

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function loadApiKeysConfig(
  env: Record<string, string | undefined>,
  options: { readonly groqAlias?: GroqKeyAlias; readonly geminiAlias?: GeminiKeyAlias } = {},
): SpikeApiKeysConfig {
  const groqAlias = options.groqAlias ?? 1;
  const geminiAlias = options.geminiAlias ?? 1;
  const groqApiKey = resolveProviderApiKey(env, "groq", groqAlias);
  const geminiEnvVar = getProviderKeyEnvVar("gemini", geminiAlias);
  const geminiVal = emptyToUndefined(env[geminiEnvVar]);
  if (options.geminiAlias !== undefined && options.geminiAlias !== 1 && geminiVal === undefined) {
    throw new MissingApiKeyEnvError(geminiEnvVar);
  }
  return {
    groqApiKey,
    groqKeyAlias: formatKeyAlias("groq", groqAlias),
    ...(geminiVal !== undefined
      ? { geminiApiKey: geminiVal, geminiKeyAlias: formatKeyAlias("gemini", geminiAlias) }
      : {}),
  };
}

export function loadSpikeConfig(
  env: Record<string, string | undefined>,
  models: ModelsFileConfig = loadModelsFile(),
  options: { readonly groqAlias?: GroqKeyAlias; readonly geminiAlias?: GeminiKeyAlias } = {},
): SpikeEnvConfig {
  const groqAlias = options.groqAlias ?? 1;
  const geminiAlias = options.geminiAlias ?? 1;
  const groqApiKey = resolveProviderApiKey(env, "groq", groqAlias);
  const geminiEnvVar = getProviderKeyEnvVar("gemini", geminiAlias);
  const geminiApiKey = emptyToUndefined(env[geminiEnvVar]);
  if (options.geminiAlias !== undefined && options.geminiAlias !== 1 && geminiApiKey === undefined) {
    throw new MissingApiKeyEnvError(geminiEnvVar);
  }

  const noReasonFromFile = models.GROQ_MODEL_NOREASON ?? models.groqNoReason ?? undefined;
  const parsed = SpikeEnvInputSchema.parse({
    GROQ_MODEL_FAST: emptyToUndefined(env.GROQ_MODEL_FAST) ?? models.groqFast ?? undefined,
    GROQ_MODEL_RELIABLE: emptyToUndefined(env.GROQ_MODEL_RELIABLE) ?? models.groqReliable ?? undefined,
    GROQ_MODEL_NOREASON: emptyToUndefined(env.GROQ_MODEL_NOREASON) ?? noReasonFromFile,
    GROQ_FAST_REASONING_EFFORT: emptyToUndefined(env.GROQ_FAST_REASONING_EFFORT),
    GROQ_RELIABLE_REASONING_EFFORT: emptyToUndefined(env.GROQ_RELIABLE_REASONING_EFFORT),
    GROQ_NOREASON_REASONING_EFFORT: emptyToUndefined(env.GROQ_NOREASON_REASONING_EFFORT),
    GEMINI_MODEL: emptyToUndefined(env.GEMINI_MODEL) ?? models.gemini ?? undefined,
    GEMINI_REASONING_EFFORT: emptyToUndefined(env.GEMINI_REASONING_EFFORT),
    SESSION_TIMEZONE: emptyToUndefined(env.SESSION_TIMEZONE),
  });

  if (geminiApiKey !== undefined && parsed.GEMINI_MODEL === undefined) {
    throw new Error("GEMINI_MODEL is required when GEMINI_API_KEY is set (set env var or models.json gemini)");
  }

  return {
    groqApiKey,
    groqKeyAlias: formatKeyAlias("groq", groqAlias),
    groqModelFast: parsed.GROQ_MODEL_FAST,
    groqModelReliable: parsed.GROQ_MODEL_RELIABLE,
    ...(parsed.GROQ_MODEL_NOREASON !== undefined
      ? { groqModelNoReason: parsed.GROQ_MODEL_NOREASON }
      : {}),
    ...(parsed.GROQ_FAST_REASONING_EFFORT !== undefined
      ? { groqFastReasoningEffort: parsed.GROQ_FAST_REASONING_EFFORT }
      : {}),
    ...(parsed.GROQ_RELIABLE_REASONING_EFFORT !== undefined
      ? { groqReliableReasoningEffort: parsed.GROQ_RELIABLE_REASONING_EFFORT }
      : {}),
    ...(parsed.GROQ_NOREASON_REASONING_EFFORT !== undefined
      ? { groqNoReasonReasoningEffort: parsed.GROQ_NOREASON_REASONING_EFFORT }
      : {}),
    ...(geminiApiKey !== undefined
      ? { geminiApiKey, geminiKeyAlias: formatKeyAlias("gemini", geminiAlias) }
      : {}),
    ...(parsed.GEMINI_MODEL !== undefined ? { geminiModel: parsed.GEMINI_MODEL } : {}),
    ...(parsed.GEMINI_REASONING_EFFORT !== undefined
      ? { geminiReasoningEffort: parsed.GEMINI_REASONING_EFFORT }
      : {}),
    sessionTimezone: parsed.SESSION_TIMEZONE ?? DEFAULT_SESSION_TIMEZONE,
  };
}

export const GEMINI_THINKING_LEVELS = ["minimal", "low"] as const;
export type GeminiThinkingLevel = (typeof GEMINI_THINKING_LEVELS)[number];

/**
 * Parses `--gemini-thinking=<minimal|low>`. Defaults to `"minimal"`.
 */
export function parseGeminiThinkingLevel(argv: readonly string[]): GeminiThinkingLevel {
  let raw: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--gemini-thinking=")) {
      raw = arg.slice("--gemini-thinking=".length).trim().toLowerCase();
    } else if (arg === "--gemini-thinking") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--gemini-thinking requires 'minimal' or 'low'");
      }
      raw = next.trim().toLowerCase();
      i += 1;
    }
  }
  if (raw === null) {
    return "minimal";
  }
  if (raw !== "minimal" && raw !== "low") {
    throw new Error(`Invalid --gemini-thinking '${raw}' (allowed: minimal, low)`);
  }
  return raw;
}

export interface GeminiCliLimits {
  readonly rpm: number;
  readonly tpm: number;
  readonly rpd: number;
}

function parseOptionalPositiveIntFlag(argv: readonly string[], flag: string): number | null {
  let raw: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      raw = arg.slice(flag.length + 1).trim();
    } else if (arg === flag) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} requires a positive integer`);
      }
      raw = next.trim();
      i += 1;
    }
  }
  if (raw === null) {
    return null;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be a positive integer`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return num;
}

/**
 * Reads required Gemini rate limits (`--gemini-rpm`, `--gemini-tpm`, `--gemini-rpd`).
 * Throws if any of the three flags is missing.
 */
export function parseRequiredGeminiLimits(argv: readonly string[]): GeminiCliLimits {
  const rpm = parseOptionalPositiveIntFlag(argv, "--gemini-rpm");
  const tpm = parseOptionalPositiveIntFlag(argv, "--gemini-tpm");
  const rpd = parseOptionalPositiveIntFlag(argv, "--gemini-rpd");
  const missing: string[] = [];
  if (rpm === null) missing.push("--gemini-rpm");
  if (tpm === null) missing.push("--gemini-tpm");
  if (rpd === null) missing.push("--gemini-rpd");
  if (missing.length > 0) {
    throw new Error(
      `Missing required Gemini limit flag(s): ${missing.join(", ")} (read from AI Studio)`,
    );
  }
  return { rpm: rpm!, tpm: tpm!, rpd: rpd! };
}

export interface Task3dEnvConfig {
  readonly groqApiKey?: string;
  readonly groqKeyAlias: string;
  readonly groqModelReliable: string;
  readonly groqModelNoReason?: string;
  readonly groqReliableReasoningEffort?: ReasoningEffort;
  readonly geminiApiKey?: string;
  readonly geminiKeyAlias: string;
  readonly geminiModel: string;
  readonly geminiReasoningEffort?: ReasoningEffort;
  readonly sessionTimezone: string;
}

/**
 * Loads Task 3d config while only requiring API keys for the selected providers.
 */
export function loadTask3dEnvConfig(
  env: Record<string, string | undefined>,
  options: {
    readonly needGroq: boolean;
    readonly needGemini: boolean;
    readonly groqAlias: GroqKeyAlias;
    readonly geminiAlias: GeminiKeyAlias;
  },
  models: ModelsFileConfig = loadModelsFile(),
): Task3dEnvConfig {
  const groqKeyAlias = formatKeyAlias("groq", options.groqAlias);
  const geminiKeyAlias = formatKeyAlias("gemini", options.geminiAlias);
  const groqApiKey = options.needGroq
    ? resolveProviderApiKey(env, "groq", options.groqAlias)
    : undefined;
  const geminiApiKey = options.needGemini
    ? resolveProviderApiKey(env, "gemini", options.geminiAlias)
    : undefined;

  const noReasonFromFile = models.GROQ_MODEL_NOREASON ?? models.groqNoReason ?? undefined;
  const groqModelReliable =
    emptyToUndefined(env.GROQ_MODEL_RELIABLE) ?? models.groqReliable ?? "openai/gpt-oss-120b";
  const groqModelNoReason = emptyToUndefined(env.GROQ_MODEL_NOREASON) ?? noReasonFromFile;
  const geminiModel =
    emptyToUndefined(env.GEMINI_MODEL) ?? models.gemini ?? "models/gemini-3.5-flash-lite";
  const groqReliableReasoningEffort = emptyToUndefined(env.GROQ_RELIABLE_REASONING_EFFORT);
  const geminiReasoningEffort = emptyToUndefined(env.GEMINI_REASONING_EFFORT);
  const sessionTimezone = emptyToUndefined(env.SESSION_TIMEZONE) ?? DEFAULT_SESSION_TIMEZONE;

  return {
    ...(groqApiKey !== undefined ? { groqApiKey } : {}),
    groqKeyAlias,
    groqModelReliable,
    ...(groqModelNoReason !== undefined ? { groqModelNoReason } : {}),
    ...(groqReliableReasoningEffort !== undefined
      ? { groqReliableReasoningEffort: ReasoningEffortSchema.parse(groqReliableReasoningEffort) }
      : {}),
    ...(geminiApiKey !== undefined ? { geminiApiKey } : {}),
    geminiKeyAlias,
    geminiModel,
    ...(geminiReasoningEffort !== undefined
      ? { geminiReasoningEffort: ReasoningEffortSchema.parse(geminiReasoningEffort) }
      : {}),
    sessionTimezone,
  };
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0) {
      result[key] = value;
    }
  }
  return result;
}
