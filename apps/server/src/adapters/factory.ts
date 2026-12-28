import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Clock } from "../runtime/clock.js";
import type { TurnDetectionOptions } from "../runtime/executors/context.js";
import type { TimerScheduler } from "../runtime/timers.js";
import {
  DEFAULT_LLM_MODELS,
  DEFAULT_SESSION_CONFIG,
  parseLlmModels,
} from "../session/config.js";
import type { LlmModelEntry, LlmProvider, SessionConfig } from "../session/types.js";
import type { SummaryProvider } from "../summary/config.js";
import { selectSystemPrompt, type ContextPlacement } from "../pipeline/prompt.js";
import {
  helpSearchDefaultFor,
  parsePromptVersion,
  resolvePromptProfile,
} from "../agent/prompt-profile.js";
import {
  DEFAULT_TURN_POLICY_CONFIG,
  requiredSilenceMs,
  type TurnPolicyConfig,
} from "../vad/turn-policy.js";
import { loadActionToolConfig } from "../tools/action-config.js";
import {
  loadHelpRetrieverName,
  loadHelpSearchConfig,
  type HelpRetrieverName,
} from "../tools/help/config.js";
import { loadHelpCorpus } from "../tools/help/corpus.js";
import { createEmbeddingHelpRetriever } from "../tools/help/embedding-retriever.js";
import { createLexicalHelpRetriever } from "../tools/help/lexical-retriever.js";
import type { HelpRetriever } from "../tools/help/retriever.js";
import {
  AppToolExecutor,
  toolDefinitionsFor,
  toolSchemaVersionOf,
} from "../tools/registry.js";
import {
  AGENT_ERROR_CLIP_FILENAME,
  FileClipSource,
  loadAgentErrorClip,
} from "./clips/file.js";
import { DEFAULT_EMBEDDINGS_MODEL_DIR } from "./embeddings/minilm-files.js";
import {
  loadMiniLmOnnxEmbeddingsAdapter,
  MINILM_ADAPTER_NAME,
} from "./embeddings/minilm-onnx.js";
import { ToneClipSource } from "./fakes/clip-source.js";
import { DemoLlmAdapter } from "./fakes/demo-llm.js";
import { loadDemoScript } from "./fakes/demo-script.js";
import { DemoSttAdapter } from "./fakes/demo-stt.js";
import { DemoTtsAdapter } from "./fakes/demo-tts.js";
import { FakeLlmAdapter } from "./fakes/fake-llm.js";
import { FakeSttAdapter } from "./fakes/fake-stt.js";
import { createCloudflareLlmAdapter } from "./llm/cloudflare.js";
import { createGeminiLlmAdapter, normalizeGeminiModelId } from "./llm/gemini.js";
import { createGroqHttpAgent, GroqLlmAdapter } from "./llm/groq.js";
import { createLocalLlmAdapter, parseLocalLlmBaseUrl } from "./llm/local.js";
import { isLoopbackHost } from "./llm/loopback.js";
import { LlmRateLimitRegistry } from "./llm/rate-limits.js";
import { DeepgramSttAdapter } from "./stt/deepgram.js";
import { GroqWhisperSttAdapter } from "./stt/groq-whisper.js";
import { DEFAULT_TTS_MODEL, DeepgramTtsAdapter } from "./tts/deepgram.js";
import { FakeToolExecutor } from "./fakes/fake-tools.js";
import { FakeTtsAdapter } from "./fakes/fake-tts.js";
import { FakeVadAdapter } from "./fakes/fake-vad.js";
import {
  DEFAULT_TURN_DETECTOR_TIMEOUT_MS,
  MAX_TURN_DETECTOR_TIMEOUT_MS,
  type TurnDetectorConfig,
  type TurnDetectorName,
} from "./turn-detector/config.js";
import { SmartTurnWorkerHost } from "./turn-detector/smart-turn-host.js";
import {
  resolveSmartTurnModelPath,
  SMART_TURN_DOWNLOAD_COMMAND,
} from "./turn-detector/smart-turn-files.js";
import { SmartTurnTurnDetectorAdapter } from "./turn-detector/smart-turn.js";
import { TextRuleTurnDetectorAdapter } from "./turn-detector/text-rule.js";
import {
  preloadSileroModel,
  SileroVadAdapter,
  SileroVadSegmenterAdapter,
  type SileroModelCache,
} from "./vad/silero.js";
import { loadVadWorkers } from "./vad/pool-config.js";
import {
  SileroPoolVadSegmenterAdapter,
  SileroWorkerPool,
} from "./vad/silero-pool.js";
import type {
  AdapterScheduler,
  ClipSource,
  EmbeddingsAdapter,
  LlmAdapter,
  SttAdapter,
  ToolExecutor,
  TtsAdapter,
  VadSegmenterAdapter,
} from "./types.js";

/**
 * VOICE_ADAPTERS. "demo" is the keyless demo: the real Silero VAD and the demo
 * STT, LLM and TTS adapters. It needs no API key and no network.
 */
export const VoiceAdaptersModeSchema = z.enum(["fake", "real", "demo"]);
export type VoiceAdaptersMode = z.infer<typeof VoiceAdaptersModeSchema>;

export const VadProviderSchema = z.enum(["fake", "silero"]);
export type VadProvider = z.infer<typeof VadProviderSchema>;

export const SttProviderSchema = z.enum(["fake", "deepgram", "groq-whisper"]);
export type SttProvider = z.infer<typeof SttProviderSchema>;

export const LlmProviderSettingSchema = z.enum(["fake", "groq"]);
export type LlmProviderSetting = z.infer<typeof LlmProviderSettingSchema>;

export const TtsProviderSchema = z.enum(["fake", "deepgram"]);
export type TtsProvider = z.infer<typeof TtsProviderSchema>;

export const TtsVoiceSchema = z
  .string()
  .trim()
  .min(1)
  .refine((v) => v.startsWith("aura-2-") && v.endsWith("-en"), {
    message: 'TTS_VOICE must start with "aura-2-" and end with "-en"',
  });

export interface AdapterSelection {
  readonly mode: VoiceAdaptersMode;
  readonly vad: VadProvider;
  /** "demo" only with VOICE_ADAPTERS=demo. STT_PROVIDER has no value "demo". */
  readonly stt: SttProvider | "demo";
  /** "demo" only with VOICE_ADAPTERS=demo. LLM_PROVIDER has no value "demo". */
  readonly llm: LlmProviderSetting | "demo";
  /** "demo" only with VOICE_ADAPTERS=demo. TTS_PROVIDER has no value "demo". */
  readonly tts: TtsProvider | "demo";
}

/**
 * The selection of VOICE_ADAPTERS=demo. The demo selection wins over each
 * *_PROVIDER variable.
 */
export const DEMO_ADAPTER_SELECTION: AdapterSelection = Object.freeze({
  mode: "demo",
  vad: "silero",
  stt: "demo",
  llm: "demo",
  tts: "demo",
});

const DEMO_PROVIDER_VARS = [
  "VAD_PROVIDER",
  "STT_PROVIDER",
  "LLM_PROVIDER",
  "TTS_PROVIDER",
] as const;

/**
 * Gives the names of the *_PROVIDER variables that VOICE_ADAPTERS=demo ignores,
 * in the sequence VAD_PROVIDER, STT_PROVIDER, LLM_PROVIDER, TTS_PROVIDER. A
 * variable counts if its value has 1 or more characters after trim.
 * VAD_PROVIDER=silero agrees with the demo, so it does not count.
 */
export function demoIgnoredProviderVars(
  env: Record<string, string | undefined>,
): string[] {
  return DEMO_PROVIDER_VARS.filter((name) => {
    const value = emptyToUndefined(env[name]);
    if (value === undefined) {
      return false;
    }
    return !(name === "VAD_PROVIDER" && value === "silero");
  });
}

export interface AgentAdaptersBundle {
  readonly vadAdapter: VadSegmenterAdapter;
  readonly sttAdapter: SttAdapter;
  readonly llmAdapters: readonly LlmAdapter[];
  readonly ttsAdapter: TtsAdapter;
  readonly toolExecutor: ToolExecutor;
  readonly clipSource?: ClipSource;
  /**
   * The base system prompt of the call. Not given: the runtime uses its default
   * prompt, as on main.
   */
  readonly systemPrompt?: string;
  /** The version label of systemPrompt, for the session record. Not given: the default version. */
  readonly promptVersion?: string;
  /**
   * The audio of the agent error clip (24 kHz mono PCM16LE). It is set only
   * when the TTS provider is Deepgram and the clip file is in the repo.
   */
  readonly agentErrorClip?: Uint8Array;
  /**
   * The end-of-turn policy with a turn detector. It is set only when the detector
   * selection is "text-rule" and the VAD is Silero. Not set: the fixed wait of the VAD.
   */
  readonly turnDetection?: TurnDetectionOptions;
  /**
   * Where the time line and the known order IDs line go in each LLM request (G31).
   * It is set only with a real LLM, from the prompt version. Not set: "system_end".
   */
  readonly contextPlacement?: ContextPlacement;
  /**
   * The history cap of each LLM request, in estimated tokens. It is set only with a
   * real LLM, from the prompt version. Not set: the default cap of the runtime (1500).
   */
  readonly historyTokenCap?: number;
}

export interface AdapterFactoryContext {
  readonly sessionId: string;
  readonly clock: Clock;
  readonly scheduler: TimerScheduler;
  readonly config: SessionConfig;
  readonly onTtsFlushWarning?: (at: number) => void;
}

export interface PreparedAgentAdapters {
  readonly selection: AdapterSelection;
  readonly ttsVoice: string;
  readonly sessionConfig: SessionConfig;
  readonly createAdapters: (ctx: AdapterFactoryContext) => AgentAdaptersBundle;
  /**
   * Loads the models that each call needs, before the first call. For Silero VAD,
   * it loads the ONNX model. It gives the names of the loaded models.
   */
  readonly preloadModels: () => Promise<readonly string[]>;
  /**
   * true only when the LLM is a real provider and the help search is on: HELP_SEARCH
   * is "on", or HELP_SEARCH has no value and the prompt version is voice-v4. Then each
   * call gets the tool search_help and the help paragraph of the system prompt.
   */
  readonly helpSearch: boolean;
  /**
   * The help retriever of search_help: "lexical" (the default) or "minilm".
   * "off" when helpSearch is false.
   */
  readonly helpRetrieverName: "off" | HelpRetrieverName;
  /**
   * true only when ACTION_TOOL is "on" and the LLM is a real provider. Then each
   * call gets the tool cancel_order and the action paragraph of the system prompt.
   */
  readonly actionTool: boolean;
  /** The base system prompt of each call (selectSystemPrompt). */
  readonly systemPrompt: string;
  /** The version label of systemPrompt. */
  readonly promptVersion: string;
  /**
   * The number of Silero worker threads (VAD_WORKERS). It is 0 when the inference
   * runs on the main thread: VAD_WORKERS is 0 or has no value, or the VAD is not Silero.
   */
  readonly vadWorkers: number;
  /**
   * The active turn detector of each call: "text-rule" or "smart-turn" only when the
   * detector selection has that value and the VAD is Silero. Else "off" (the fixed wait of the VAD).
   */
  readonly turnDetector: TurnDetectorName;
  /**
   * Stops the workers of the Silero pool and the Smart Turn worker, if they are in use.
   * A second call gives the same result.
   */
  readonly close: () => Promise<void>;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

const AdapterEnvSchema = z.object({
  VOICE_ADAPTERS: VoiceAdaptersModeSchema.default("fake"),
  VAD_PROVIDER: VadProviderSchema.optional(),
  STT_PROVIDER: SttProviderSchema.optional(),
  LLM_PROVIDER: LlmProviderSettingSchema.optional(),
  TTS_PROVIDER: TtsProviderSchema.optional(),
  TTS_VOICE: TtsVoiceSchema.optional(),
});

/**
 * Resolves global VOICE_ADAPTERS and per-stage *_PROVIDER overrides.
 */
export function resolveAdapterSelection(
  env: Record<string, string | undefined> = process.env,
): AdapterSelection {
  const parsed = AdapterEnvSchema.parse({
    VOICE_ADAPTERS: emptyToUndefined(env.VOICE_ADAPTERS),
    VAD_PROVIDER: emptyToUndefined(env.VAD_PROVIDER),
    STT_PROVIDER: emptyToUndefined(env.STT_PROVIDER),
    LLM_PROVIDER: emptyToUndefined(env.LLM_PROVIDER),
    TTS_PROVIDER: emptyToUndefined(env.TTS_PROVIDER),
    TTS_VOICE: emptyToUndefined(env.TTS_VOICE),
  });

  // The demo selection wins over each valid *_PROVIDER value. A value that is
  // not valid threw in the parse above, as for "fake" and "real".
  if (parsed.VOICE_ADAPTERS === "demo") {
    return { ...DEMO_ADAPTER_SELECTION };
  }

  const isReal = parsed.VOICE_ADAPTERS === "real";
  return {
    mode: parsed.VOICE_ADAPTERS,
    vad: parsed.VAD_PROVIDER ?? (isReal ? "silero" : "fake"),
    stt: parsed.STT_PROVIDER ?? (isReal ? "deepgram" : "fake"),
    llm: parsed.LLM_PROVIDER ?? (isReal ? "groq" : "fake"),
    tts: parsed.TTS_PROVIDER ?? (isReal ? "deepgram" : "fake"),
  };
}

/**
 * Resolves the Deepgram TTS voice model from TTS_VOICE or the adapter default.
 */
export function resolveTtsVoice(
  env: Record<string, string | undefined> = process.env,
): string {
  const voice = emptyToUndefined(env.TTS_VOICE);
  if (voice === undefined) {
    return DEFAULT_TTS_MODEL;
  }
  return TtsVoiceSchema.parse(voice);
}

const TURN_DETECTOR_NAMES: readonly TurnDetectorName[] = ["off", "text-rule", "smart-turn"];

/** A time in ms from min to max, written with digits only. No value: the default. */
function parseTurnMs(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = emptyToUndefined(raw);
  if (value === undefined) {
    return fallback;
  }
  const ms = Number(value);
  if (!/^\d+$/.test(value) || ms < min || ms > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max} in ms, written with digits only, or no value. Got ${JSON.stringify(value)}.`);
  }
  return ms;
}

/** A threshold from 0 to 1: digits, or digits, "." and digits. No value: the default. */
function parseTurnThreshold(name: string, raw: string | undefined, fallback: number): number {
  const value = emptyToUndefined(raw);
  if (value === undefined) {
    return fallback;
  }
  const threshold = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || threshold > 1) {
    throw new Error(`${name} must be a decimal number from 0 to 1 (for example 0.7), or no value. Got ${JSON.stringify(value)}.`);
  }
  return threshold;
}

/**
 * Reads the turn detector config (docs/turn-policy.md). Only this file reads the
 * selection of the detector.
 *
 * TURN_DETECTOR: "off", "text-rule" or "smart-turn". Default "off". The 4 policy variables and
 * TURN_DETECTOR_TIMEOUT_MS have the defaults of DEFAULT_TURN_POLICY_CONFIG and
 * DEFAULT_TURN_DETECTOR_TIMEOUT_MS. No variable changes endSilenceMs. No value, an
 * empty value or spaces only give the default. The loader examines each variable,
 * also when the detector is off. A wrong value throws an Error that names the
 * variable. An invalid policy throws an Error that starts with "Invalid turn policy config:".
 * No production value is selected: each default wait is the fixed wait of 550 ms.
 */
export function loadTurnDetectorConfig(
  env: Record<string, string | undefined> = process.env,
): TurnDetectorConfig {
  const detectorValue = emptyToUndefined(env.TURN_DETECTOR) ?? "off";
  const detector = TURN_DETECTOR_NAMES.find((name) => name === detectorValue);
  if (detector === undefined) {
    throw new Error(`TURN_DETECTOR must be "off", "text-rule" or "smart-turn", or no value. Got ${JSON.stringify(detectorValue)}.`);
  }
  const defaults = DEFAULT_TURN_POLICY_CONFIG;
  const policy: TurnPolicyConfig = {
    endSilenceMs: defaults.endSilenceMs,
    completeThreshold: parseTurnThreshold("TURN_COMPLETE_THRESHOLD", env.TURN_COMPLETE_THRESHOLD, defaults.completeThreshold),
    completeSilenceMs: parseTurnMs("TURN_COMPLETE_SILENCE_MS", env.TURN_COMPLETE_SILENCE_MS, defaults.completeSilenceMs, 0, Number.MAX_SAFE_INTEGER),
    incompleteThreshold: parseTurnThreshold("TURN_INCOMPLETE_THRESHOLD", env.TURN_INCOMPLETE_THRESHOLD, defaults.incompleteThreshold),
    incompleteSilenceMs: parseTurnMs("TURN_INCOMPLETE_SILENCE_MS", env.TURN_INCOMPLETE_SILENCE_MS, defaults.incompleteSilenceMs, 0, Number.MAX_SAFE_INTEGER),
  };
  const scoreTimeoutMs = parseTurnMs(
    "TURN_DETECTOR_TIMEOUT_MS",
    env.TURN_DETECTOR_TIMEOUT_MS,
    DEFAULT_TURN_DETECTOR_TIMEOUT_MS,
    1,
    MAX_TURN_DETECTOR_TIMEOUT_MS,
  );
  try {
    requiredSilenceMs(null, policy);
  } catch (err) {
    throw new Error(
      // requiredSilenceMs throws only a RangeError.
      `Invalid turn policy config: ${(err as Error).message}. ` +
        `The rules: TURN_COMPLETE_SILENCE_MS <= ${policy.endSilenceMs} <= TURN_INCOMPLETE_SILENCE_MS, ` +
        "and TURN_INCOMPLETE_THRESHOLD < TURN_COMPLETE_THRESHOLD.",
      { cause: err },
    );
  }
  return { detector, policy, scoreTimeoutMs };
}

/**
 * Reads SMART_TURN_MODEL_PATH: the path of the Smart Turn model file. Only this file
 * reads the variable. No value, an empty value or spaces only give
 * apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx. A relative value resolves
 * from the repo root. The loader does no I/O: it does not examine the file.
 */
export function loadSmartTurnModelPath(env: Record<string, string | undefined> = process.env): string {
  return resolveSmartTurnModelPath(env.SMART_TURN_MODEL_PATH);
}

/**
 * The variables that each LLM provider needs. An LLM_MODELS entry is removed when
 * one of the variables of its provider is not set (no value after trim).
 */
export const LLM_PROVIDER_ENV_VARS: Readonly<Record<LlmProvider, readonly string[]>> =
  Object.freeze({
    groq: Object.freeze(["GROQ_API_KEY"]),
    gemini: Object.freeze(["GEMINI_API_KEY"]),
    cloudflare: Object.freeze(["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]),
    local: Object.freeze(["LOCAL_LLM_BASE_URL"]),
  });

/**
 * Reads the LLM failover chain from LLM_MODELS: a JSON array of entries
 * { provider, model, reasoningEffort, reasoningFormat?, temperature?, maxTokens? }
 * (docs/llm-failover.md).
 * Gives undefined when LLM_MODELS is absent or empty after trim. A value that is
 * not valid JSON or not a valid chain throws an Error that starts with
 * "Invalid LLM_MODELS". The message never holds the text of the value.
 */
export function loadLlmModels(
  env: Record<string, string | undefined>,
): readonly LlmModelEntry[] | undefined {
  const raw = emptyToUndefined(env.LLM_MODELS);
  if (raw === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid LLM_MODELS: the value is not valid JSON. Give a JSON array of chain entries.");
  }
  try {
    return parseLlmModels(parsed);
  } catch (err) {
    const detail =
      err instanceof z.ZodError
        ? err.issues
            .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
            .join("; ")
        : "the value is not a valid chain";
    throw new Error(`Invalid LLM_MODELS: ${detail}`, { cause: err });
  }
}

/** The variable of the main Groq key, and the key alias of the first key of each groq entry. */
export const GROQ_PRIMARY_KEY_VAR = "GROQ_API_KEY";

/** The variable with the names of the fallback Groq keys (docs/llm-failover.md). */
export const GROQ_KEY_FALLBACKS_VAR = "GROQ_API_KEY_FALLBACKS";

/** A variable name of the list: upper-case letters, digits and "_". A Groq key value has lower-case letters. */
const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Reads GROQ_API_KEY_FALLBACKS: a comma-separated list of names of environment
 * variables, for example GROQ_API_KEY_2,GROQ_API_KEY_3. The list holds names,
 * never key values. No value, an empty value or spaces only give an empty list:
 * the fallback is off. Spaces around a name and empty items are ignored.
 *
 * An item that is not a variable name (upper-case letters, digits and "_"), the
 * name GROQ_API_KEY, or a name that is 2 times in the list throws an Error that
 * starts with "Invalid GROQ_API_KEY_FALLBACKS". The message gives the position
 * of the item, never its text, because a wrong item can be a key value.
 */
export function loadGroqKeyFallbacks(
  env: Record<string, string | undefined>,
): readonly string[] {
  const raw = emptyToUndefined(env[GROQ_KEY_FALLBACKS_VAR]);
  if (raw === undefined) {
    return [];
  }
  const names: string[] = [];
  raw.split(",").forEach((item, index) => {
    const name = item.trim();
    if (name.length === 0) {
      return;
    }
    const position = index + 1;
    if (!ENV_VAR_NAME.test(name)) {
      throw new Error(
        `Invalid ${GROQ_KEY_FALLBACKS_VAR}: item ${position} is not a variable name. ` +
          "Give names of variables (upper-case letters, digits and _), for example GROQ_API_KEY_2, never a key value.",
      );
    }
    if (name === GROQ_PRIMARY_KEY_VAR) {
      throw new Error(
        `Invalid ${GROQ_KEY_FALLBACKS_VAR}: item ${position} is ${GROQ_PRIMARY_KEY_VAR}. The list holds only the fallback keys.`,
      );
    }
    if (names.includes(name)) {
      throw new Error(
        `Invalid ${GROQ_KEY_FALLBACKS_VAR}: item ${position} is a name that is already in the list.`,
      );
    }
    names.push(name);
  });
  return names;
}

/**
 * Gives the API key of each usable Groq key alias, in chain order: GROQ_API_KEY
 * first, then each name of GROQ_API_KEY_FALLBACKS in list order. A name whose
 * variable is empty or missing is skipped with the warn log
 * groq_key_fallback_missing. A name whose value is the same as the value of an
 * earlier key is skipped with the warn log groq_key_fallback_same_value. Each log
 * gives only the name, never a value.
 */
function resolveGroqKeys(
  env: Record<string, string | undefined>,
  primaryKey: string,
  logger: FastifyBaseLogger | undefined,
): ReadonlyMap<string, string> {
  const keys = new Map<string, string>([[GROQ_PRIMARY_KEY_VAR, primaryKey]]);
  for (const name of loadGroqKeyFallbacks(env)) {
    const value = emptyToUndefined(env[name]);
    if (value === undefined) {
      logger?.warn({ keyAlias: name }, "groq_key_fallback_missing");
      continue;
    }
    if ([...keys.values()].includes(value)) {
      logger?.warn({ keyAlias: name }, "groq_key_fallback_same_value");
      continue;
    }
    keys.set(name, value);
  }
  return keys;
}

/**
 * Expands each groq entry of the chain into one entry for each key alias, in this
 * order: the model on the first alias, then the same model on each next alias,
 * then the next entry. Other entries do not change. With 1 alias or less, or with
 * no groq entry, the function gives the same chain object.
 */
export function expandGroqKeyAliases(
  chain: readonly LlmModelEntry[],
  keyAliases: readonly string[],
): readonly LlmModelEntry[] {
  if (keyAliases.length <= 1 || !chain.some((entry) => entry.provider === "groq")) {
    return chain;
  }
  return chain.flatMap((entry) =>
    entry.provider === "groq"
      ? keyAliases.map((keyAlias) => ({ ...entry, keyAlias }))
      : [entry],
  );
}

interface SkippedLlmModel {
  readonly provider: LlmProvider;
  readonly model: string;
  readonly missingEnv: readonly string[];
}

function requireEnvKey(
  env: Record<string, string | undefined>,
  envVarName: string,
): string {
  const value = emptyToUndefined(env[envVarName]);
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${envVarName}`);
  }
  return value;
}

/**
 * Validates required provider keys, builds the LLM failover chain once (from
 * baseConfig.llmModels, LLM_MODELS or DEFAULT_LLM_MODELS), expands each groq
 * entry for each fallback key of GROQ_API_KEY_FALLBACKS, and returns a
 * per-session adapter factory.
 */
export function prepareAgentAdapters(options: {
  readonly env?: Record<string, string | undefined>;
  readonly baseConfig?: Partial<SessionConfig>;
  readonly logger?: FastifyBaseLogger;
  /** The Silero model cache. Default: the cache of the process. */
  readonly sileroModelCache?: SileroModelCache;
  /**
   * Makes the Silero worker pool when VAD_WORKERS is 1 or more. It must start no
   * thread. Default: (size) => new SileroWorkerPool({ size }).
   */
  readonly createSileroPool?: (size: number) => SileroWorkerPool;
  /**
   * Makes the shared host of the Smart Turn worker thread. The factory calls it 1 time,
   * only for TURN_DETECTOR=smart-turn with the Silero VAD. It must start no thread: the
   * worker starts at the first open. Default: (modelPath) => new SmartTurnWorkerHost({ modelPath }).
   */
  readonly createSmartTurnHost?: (modelPath: string) => SmartTurnWorkerHost;
  /** The demo script file of VOICE_ADAPTERS=demo. Default: DEMO_SCRIPT_PATH. */
  readonly demoScriptPath?: string;
  /**
   * Loads the audio of the agent error clip. It is called only with the
   * Deepgram TTS. Default: loadAgentErrorClip of adapters/clips/file.ts.
   */
  readonly loadAgentErrorClip?: () => Uint8Array | undefined;
  /**
   * Loads the embeddings adapter of the minilm help retriever in preloadModels().
   * Default: the MiniLM ONNX adapter with the model files of helpEmbeddingsDir.
   */
  readonly loadEmbeddingsAdapter?: () => Promise<EmbeddingsAdapter>;
  /** The folder of the MiniLM model files. Default: DEFAULT_EMBEDDINGS_MODEL_DIR. */
  readonly helpEmbeddingsDir?: string;
  /**
   * The rate-limit memory of the LLM models. Each LLM adapter of each call gets
   * this object, so a model at its limit is skipped in all calls of the process.
   * Default: one new LlmRateLimitRegistry for this prepareAgentAdapters call.
   */
  readonly llmRateLimits?: LlmRateLimitRegistry;
  /**
   * The endpoint of each groq entry of the LLM chain. Default: the Groq endpoint
   * of groq.ts. Tests give the URL of a local mock server.
   */
  readonly groqBaseUrl?: string;
} = {}): PreparedAgentAdapters {
  const env = options.env ?? process.env;
  const selection = resolveAdapterSelection(env);
  // A wrong value or an invalid policy throws here, so the server does not start.
  const turnDetectorConfig = loadTurnDetectorConfig(env);

  // The keyless demo: read the script one time, before the first call. A bad
  // script file stops the start with the error of loadDemoScript.
  let demoLines: readonly string[] = [];
  if (selection.mode === "demo") {
    demoLines = loadDemoScript(options.demoScriptPath).lines;
    options.logger?.info({ lines: demoLines.length }, "keyless_demo_on");
    const ignored = demoIgnoredProviderVars(env);
    if (ignored.length > 0) {
      // Names only, never a value.
      options.logger?.warn({ ignored }, "demo_ignores_provider_vars");
    }
  }
  const requestedVadWorkers = loadVadWorkers(env);
  const ttsVoice = resolveTtsVoice(env);
  // A wrong PROMPT_VERSION throws here, also with the fake or demo LLM.
  const promptVersionName = parsePromptVersion(env);
  // The help search needs a real LLM. With the fake LLM, the fake tools and the default prompt stay.
  // The demo LLM is not a real LLM either: the demo keeps only get_order_status.
  const realLlm = selection.llm !== "fake" && selection.llm !== "demo";
  // With a real LLM, the default of HELP_SEARCH comes from the prompt version (on for voice-v4).
  // With the fake or demo LLM, the default stays off, as on main.
  const helpSearchConfig = realLlm
    ? loadHelpSearchConfig(env, helpSearchDefaultFor(promptVersionName))
    : loadHelpSearchConfig(env);
  // A wrong value throws here, also when the help search is off.
  const requestedHelpRetriever = loadHelpRetrieverName(env);
  const actionToolConfig = loadActionToolConfig(env);
  const defaultSttFinalMs =
    selection.stt === "groq-whisper" ? 2500 : DEFAULT_SESSION_CONFIG.sttFinalMs;
  const rawConfig: SessionConfig = {
    ...DEFAULT_SESSION_CONFIG,
    sttFinalMs: defaultSttFinalMs,
    ...options.baseConfig,
  };

  let deepgramApiKey: string | undefined;
  let groqApiKey: string | undefined;

  if (selection.stt === "deepgram" || selection.tts === "deepgram") {
    deepgramApiKey = requireEnvKey(env, "DEEPGRAM_API_KEY");
  }
  if (selection.llm === "groq" || selection.stt === "groq-whisper") {
    groqApiKey = requireEnvKey(env, "GROQ_API_KEY");
  }

  let effectiveModels = rawConfig.llmModels;
  let geminiApiKey: string | undefined;
  let cloudflareAccountId: string | undefined;
  let cloudflareApiToken: string | undefined;
  let localLlmBaseUrl: string | undefined;
  // The API key of each Groq key alias of the chain. Empty when the LLM is not groq.
  let groqKeys: ReadonlyMap<string, string> = new Map();
  if (selection.llm === "groq") {
    // LLM_MODELS is read only for a real LLM. A wrong value throws here, so the server does not start.
    const chain =
      options.baseConfig?.llmModels ?? loadLlmModels(env) ?? DEFAULT_LLM_MODELS;
    const kept: LlmModelEntry[] = [];
    const skipped: SkippedLlmModel[] = [];
    for (const entry of chain) {
      const model =
        entry.provider === "gemini" ? normalizeGeminiModelId(entry.model) : entry.model;
      const missingEnv = LLM_PROVIDER_ENV_VARS[entry.provider].filter(
        (name) => emptyToUndefined(env[name]) === undefined,
      );
      if (missingEnv.length > 0) {
        skipped.push({ provider: entry.provider, model, missingEnv });
      } else {
        kept.push(model === entry.model ? entry : { ...entry, model });
      }
    }
    if (skipped.length > 0) {
      // Variable names only, never a value.
      options.logger?.warn({ skippedModels: skipped }, "skipped_llm_models_missing_env");
    }
    if (kept.length === 0) {
      throw new Error("No usable entries in SessionConfig.llmModels");
    }
    // Each value is read one time, here. The loop above removed each entry with an unset variable.
    if (kept.some((m) => m.provider === "gemini")) {
      geminiApiKey = requireEnvKey(env, "GEMINI_API_KEY");
    }
    if (kept.some((m) => m.provider === "cloudflare")) {
      cloudflareAccountId = requireEnvKey(env, "CLOUDFLARE_ACCOUNT_ID");
      cloudflareApiToken = requireEnvKey(env, "CLOUDFLARE_API_TOKEN");
    }
    if (kept.some((m) => m.provider === "local")) {
      // A wrong LOCAL_LLM_BASE_URL throws here, so the server does not start.
      localLlmBaseUrl = parseLocalLlmBaseUrl(requireEnvKey(env, "LOCAL_LLM_BASE_URL"));
    }
    // The Groq key fallback (GROQ_API_KEY_FALLBACKS). With no usable fallback key, the
    // chain and the logs are as before. A wrong list throws here, so the server does not start.
    groqKeys = resolveGroqKeys(env, groqApiKey!, options.logger);
    const expanded = expandGroqKeyAliases(kept, [...groqKeys.keys()]);
    for (const entry of expanded) {
      if (entry.provider === "groq" && entry.keyAlias !== undefined && !groqKeys.has(entry.keyAlias)) {
        throw new Error(
          `A groq entry of SessionConfig.llmModels has the key alias ${entry.keyAlias}, but no usable key has that alias.`,
        );
      }
    }
    if (expanded !== kept) {
      // Variable names only, never a value.
      options.logger?.info(
        {
          keyAliases: [...groqKeys.keys()],
          chain: expanded.map((entry) => ({
            provider: entry.provider,
            model: entry.model,
            ...(entry.keyAlias !== undefined ? { keyAlias: entry.keyAlias } : {}),
          })),
        },
        "groq_key_fallback_on",
      );
    }
    effectiveModels = expanded;
  }
  const llmRateLimits = options.llmRateLimits ?? new LlmRateLimitRegistry();

  const sessionConfig: SessionConfig = {
    ...rawConfig,
    llmModels: effectiveModels,
  };

  const groqDispatcher =
    selection.llm === "groq" || selection.stt === "groq-whisper"
      ? createGroqHttpAgent()
      : undefined;
  const fileClipSource =
    selection.tts === "deepgram" ? new FileClipSource() : undefined;
  const agentErrorClip =
    selection.tts === "deepgram"
      ? (options.loadAgentErrorClip ?? loadAgentErrorClip)()
      : undefined;
  if (selection.tts === "deepgram" && agentErrorClip === undefined) {
    // Without this audio, an LLM, tool or TTS failure plays the not-heard clip.
    options.logger?.warn({ file: AGENT_ERROR_CLIP_FILENAME }, "agent_error_clip_missing");
  }
  const sileroOptions =
    options.sileroModelCache !== undefined
      ? { modelCache: options.sileroModelCache }
      : {};

  // The Silero worker pool: only with the Silero VAD and VAD_WORKERS of 1 or more.
  // The pool starts its threads in preloadModels(), not here.
  const vadWorkers = selection.vad === "silero" ? requestedVadWorkers : 0;
  if (requestedVadWorkers > 0 && vadWorkers === 0) {
    options.logger?.warn(
      { vad: selection.vad, workers: requestedVadWorkers },
      "vad_workers_need_silero",
    );
  }
  const createSileroPool =
    options.createSileroPool ??
    ((size: number) => new SileroWorkerPool({ size }));
  const sileroPool = vadWorkers > 0 ? createSileroPool(vadWorkers) : null;
  if (sileroPool !== null) {
    options.logger?.info({ workers: vadWorkers }, "vad_worker_pool_on");
  }
  let poolClose: Promise<void> | null = null;
  let smartTurnClose: Promise<void> | null = null;

  // The turn detector applies the policy at each Silero window, so it is active
  // only with the Silero VAD. With the fake VAD, the fixed wait stays.
  const turnDetectorOn =
    turnDetectorConfig.detector !== "off" && selection.vad === "silero";
  if (turnDetectorConfig.detector !== "off" && !turnDetectorOn) {
    options.logger?.warn(
      { detector: turnDetectorConfig.detector, vad: selection.vad },
      "turn_detector_needs_silero",
    );
  }
  // Smart Turn: 1 host for the process. The calls share its worker thread, which starts at
  // the first open, not here. With TURN_DETECTOR off or text-rule, no Smart Turn file is read.
  const smartTurnModelPath =
    turnDetectorOn && turnDetectorConfig.detector === "smart-turn"
      ? loadSmartTurnModelPath(env)
      : null;
  const smartTurnHost =
    smartTurnModelPath !== null
      ? (options.createSmartTurnHost ??
          ((modelPath: string) => new SmartTurnWorkerHost({ modelPath })))(smartTurnModelPath)
      : null;
  if (turnDetectorOn) {
    const policy = turnDetectorConfig.policy;
    options.logger?.info(
      {
        detector: turnDetectorConfig.detector,
        end_silence_ms: policy.endSilenceMs,
        complete_silence_ms: policy.completeSilenceMs,
        incomplete_silence_ms: policy.incompleteSilenceMs,
        complete_threshold: policy.completeThreshold,
        incomplete_threshold: policy.incompleteThreshold,
        score_timeout_ms: turnDetectorConfig.scoreTimeoutMs,
        ...(smartTurnModelPath !== null ? { model_path: smartTurnModelPath } : {}),
      },
      "turn_detector_on",
    );
  }
  if (smartTurnHost !== null && !smartTurnHost.modelFileExists()) {
    // The server still starts: each call gets 1 turn_detector_error and uses the fixed wait.
    options.logger?.warn(
      { model_path: smartTurnHost.modelPath, download_command: SMART_TURN_DOWNLOAD_COMMAND },
      "smart_turn_model_missing",
    );
  }

  const helpSearch = helpSearchConfig.enabled && realLlm;
  if (helpSearchConfig.enabled && !helpSearch) {
    options.logger?.warn({ llm: selection.llm }, "help_search_needs_real_llm");
  }
  // The action tool also needs a real LLM. With the fake LLM, the fake tools and the default prompt stay.
  const actionTool = actionToolConfig.enabled && realLlm;
  if (actionToolConfig.enabled && !actionTool) {
    options.logger?.warn({ llm: selection.llm }, "action_tool_needs_real_llm");
  }
  // With a real LLM, the prompt version gives the prompt, the tools and the request layout.
  // With the fake or demo LLM, the prompt and the tools stay as on main.
  const promptProfile = realLlm
    ? resolvePromptProfile(promptVersionName, { helpSearch, actionTool })
    : undefined;
  const { systemPrompt, promptVersion } =
    promptProfile ?? selectSystemPrompt({ helpSearch, actionTool });
  const toolSchemaVersion =
    promptProfile?.toolSchemaVersion ??
    toolSchemaVersionOf(toolDefinitionsFor({ helpSearch, actionTool }));
  const helpRetrieverName: "off" | HelpRetrieverName = helpSearch ? requestedHelpRetriever : "off";
  if (!helpSearch && requestedHelpRetriever !== "lexical") {
    options.logger?.warn({ retriever: requestedHelpRetriever }, "help_retriever_needs_help_search");
  }
  let helpRetriever: HelpRetriever | undefined;
  // The minilm retriever: preloadModels() loads the model and makes the article vectors.
  let loadEmbeddingRetriever: (() => Promise<void>) | undefined;
  if (helpSearch) {
    const corpus = loadHelpCorpus();
    if (helpRetrieverName === "minilm") {
      const loadAdapter =
        options.loadEmbeddingsAdapter ??
        (() =>
          loadMiniLmOnnxEmbeddingsAdapter({
            modelDir: options.helpEmbeddingsDir ?? DEFAULT_EMBEDDINGS_MODEL_DIR,
          }));
      let loaded: HelpRetriever | undefined;
      let loading: Promise<void> | undefined;
      loadEmbeddingRetriever = () => {
        loading ??= (async () => {
          const adapter = await loadAdapter();
          // The article vectors are made 1 time, before the first call: no turn signal applies.
          loaded = await createEmbeddingHelpRetriever(corpus.articles, adapter, {
            signal: new AbortController().signal,
          });
        })().catch((err: unknown) => {
          // A later call can try again, for example after the download of the model files.
          loading = undefined;
          throw err;
        });
        return loading;
      };
      helpRetriever = {
        name: MINILM_ADAPTER_NAME,
        search: (query, searchOptions) =>
          loaded === undefined
            ? Promise.reject(
                new Error("The embeddings help retriever is not loaded. Call preloadModels() first."),
              )
            : loaded.search(query, searchOptions),
      };
    } else {
      helpRetriever = createLexicalHelpRetriever(corpus.articles);
    }
    options.logger?.info(
      {
        articles: corpus.articles.length,
        retriever: helpRetriever.name,
        prompt_version: promptVersion,
        tool_schema_version: toolSchemaVersion,
      },
      "help_search_on",
    );
  }
  if (actionTool) {
    options.logger?.info(
      {
        tool: "cancel_order",
        prompt_version: promptVersion,
        tool_schema_version: toolSchemaVersion,
      },
      "action_tool_on",
    );
  }

  // One adapter for each chain entry, by its provider. Each adapter gets the shared
  // dispatcher, the logger and the rate-limit memory of the process.
  const createChainLlmAdapter = (entry: LlmModelEntry): LlmAdapter => {
    const shared = {
      promptVersion,
      dispatcher: groqDispatcher!,
      rateLimits: llmRateLimits,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      // Only an entry with its own value sends it. Else the adapter default stays.
      ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
      ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
    };
    switch (entry.provider) {
      case "groq":
        // A key alias is set only with the key fallback. Its key was read at the start.
        return new GroqLlmAdapter({
          apiKey:
            entry.keyAlias !== undefined ? groqKeys.get(entry.keyAlias)! : groqApiKey!,
          ...(entry.keyAlias !== undefined ? { keyAlias: entry.keyAlias } : {}),
          model: entry.model,
          reasoningEffort: entry.reasoningEffort,
          ...(entry.reasoningFormat !== undefined
            ? { reasoningFormat: entry.reasoningFormat }
            : {}),
          ...(options.groqBaseUrl !== undefined ? { baseUrl: options.groqBaseUrl } : {}),
          ...shared,
        });
      case "gemini":
        return createGeminiLlmAdapter({
          apiKey: geminiApiKey!,
          model: entry.model,
          reasoningEffort: entry.reasoningEffort,
          ...shared,
        });
      case "cloudflare":
        return createCloudflareLlmAdapter({
          accountId: cloudflareAccountId!,
          apiToken: cloudflareApiToken!,
          model: entry.model,
          ...shared,
        });
      case "local":
        return createLocalLlmAdapter({
          baseUrl: localLlmBaseUrl!,
          model: entry.model,
          ...shared,
        });
    }
  };

  return {
    selection,
    ttsVoice,
    sessionConfig,
    helpSearch,
    helpRetrieverName,
    actionTool,
    systemPrompt,
    promptVersion,
    vadWorkers,
    turnDetector: turnDetectorOn ? turnDetectorConfig.detector : "off",
    createAdapters: (ctx: AdapterFactoryContext): AgentAdaptersBundle => {
      const vadAdapter: VadSegmenterAdapter =
        selection.vad === "fake"
          ? new FakeVadAdapter({ labels: [] })
          : sileroPool !== null
            ? new SileroPoolVadSegmenterAdapter(sileroPool)
            : new SileroVadSegmenterAdapter(sileroOptions);

      // The demo adapters are new for each call, so each call has its own script position.
      const sttAdapter: SttAdapter =
        selection.stt === "demo"
          ? new DemoSttAdapter({ scheduler: ctx.scheduler, lines: demoLines })
          : selection.stt === "fake"
          ? new FakeSttAdapter({
              scheduler: ctx.scheduler,
              defaultText: "Hello.",
            })
          : selection.stt === "groq-whisper"
            ? new GroqWhisperSttAdapter({
                apiKey: groqApiKey!,
                dispatcher: groqDispatcher!,
                prewarm: true,
              })
            : new DeepgramSttAdapter({ apiKey: deepgramApiKey! });

      const llmAdapters: readonly LlmAdapter[] =
        selection.llm === "demo"
          ? [new DemoLlmAdapter({ scheduler: ctx.scheduler })]
          : selection.llm === "fake"
          ? [new FakeLlmAdapter({ scheduler: ctx.scheduler })]
          : sessionConfig.llmModels.map((entry) => createChainLlmAdapter(entry));

      const ttsAdapter: TtsAdapter =
        selection.tts === "demo"
          ? new DemoTtsAdapter({
              scheduler: ctx.scheduler,
              msPerChar: ctx.config.msPerChar,
            })
          : selection.tts === "fake"
          ? new FakeTtsAdapter({ scheduler: ctx.scheduler })
          : new DeepgramTtsAdapter({
              apiKey: deepgramApiKey!,
              model: ttsVoice,
              now: () => ctx.clock.now(),
              ...(ctx.onTtsFlushWarning !== undefined
                ? { onFlushWarning: (at) => ctx.onTtsFlushWarning!(at) }
                : {}),
              ...(options.logger !== undefined
                ? { logger: options.logger }
                : {}),
            });

      return {
        vadAdapter,
        sttAdapter,
        llmAdapters,
        ttsAdapter,
        toolExecutor:
          selection.llm === "demo"
            ? new AppToolExecutor()
            : selection.llm === "fake"
            ? new FakeToolExecutor({ scheduler: ctx.scheduler })
            : new AppToolExecutor({
                ...(helpRetriever !== undefined ? { helpRetriever } : {}),
                ...(actionTool ? { actionTool: true } : {}),
                toolsVersion: promptProfile!.toolsVersion,
              }),
        clipSource: fileClipSource ?? new ToneClipSource(ctx.config.clips),
        systemPrompt,
        promptVersion,
        // The request layout of the prompt version: only with a real LLM.
        ...(promptProfile !== undefined
          ? {
              contextPlacement: promptProfile.contextPlacement,
              historyTokenCap: promptProfile.historyTokenCap,
            }
          : {}),
        ...(agentErrorClip !== undefined ? { agentErrorClip } : {}),
        ...(turnDetectorOn
          ? {
              turnDetection: {
                // The same model as the VAD of the call: the pool, or the model of preloadModels.
                vadAdapter: sileroPool ?? new SileroVadAdapter(sileroOptions),
                detector:
                  smartTurnHost !== null
                    ? new SmartTurnTurnDetectorAdapter({ host: smartTurnHost })
                    : new TextRuleTurnDetectorAdapter(),
                policy: turnDetectorConfig.policy,
                scoreTimeoutMs: turnDetectorConfig.scoreTimeoutMs,
              },
            }
          : {}),
      };
    },
    preloadModels: async (): Promise<readonly string[]> => {
      const loadedModels: string[] = [];
      if (selection.vad === "silero") {
        if (sileroPool !== null) {
          // Each worker loads the model in its own thread. The main thread loads no model.
          await sileroPool.ready();
        } else {
          await preloadSileroModel(sileroOptions);
        }
        loadedModels.push("silero-vad");
      }
      if (loadEmbeddingRetriever !== undefined) {
        // Absent model files reject with MissingEmbeddingsModelError, so the server start stops.
        await loadEmbeddingRetriever();
        loadedModels.push(MINILM_ADAPTER_NAME);
      }
      return loadedModels;
    },
    close: (): Promise<void> => {
      // Idempotent: each stop starts 1 time, and a second call waits for the same stops.
      if (sileroPool !== null) {
        poolClose ??= sileroPool.close().then(() => {
          options.logger?.info({ workers: vadWorkers }, "vad_worker_pool_closed");
        });
      }
      smartTurnClose ??= smartTurnHost !== null ? smartTurnHost.close() : null;
      return Promise.all([poolClose, smartTurnClose]).then(() => undefined);
    },
  };
}

/**
 * The reply of the fake summary adapter. It is a valid summary reply, so that a
 * call with fake adapters stores a summary and needs no key.
 */
export const FAKE_SUMMARY_REPLY =
  '{"intent":"Fake summary: the caller spoke with the agent.","orders":[],"result":"Fake summary: no real model wrote this text.","follow_up":null}';

/** The max_tokens and the temperature of each summary request, for each provider. */
const SUMMARY_MAX_TOKENS = 1024;
const SUMMARY_TEMPERATURE = 0;

export interface SummaryLlmAdapterOptions {
  /** The model of the summary request (CALL_SUMMARY_MODEL). */
  readonly model: string;
  /**
   * The provider of a real summary LLM (CALL_SUMMARY_PROVIDER). Default: "groq".
   * The fake and demo LLM selections ignore it.
   */
  readonly provider?: SummaryProvider;
  readonly scheduler: AdapterScheduler;
  /** Default: process.env. */
  readonly env?: Record<string, string | undefined>;
  readonly promptVersion?: string;
  readonly logger?: FastifyBaseLogger;
}

/**
 * Gives the LlmAdapter of the call summary, with the summary model. The fake and
 * demo LLM selections (LLM_PROVIDER or VOICE_ADAPTERS) reply FAKE_SUMMARY_REPLY and
 * read no key. Else options.provider selects the adapter:
 * - "groq" (default): reads GROQ_API_KEY and throws if it is absent.
 * - "local": reads LOCAL_LLM_BASE_URL and throws an Error that names it if it is
 *   absent or not valid. It sends no authorization header and needs no key. If the
 *   host is not a loopback address, it logs 1 warning and does not throw.
 * Both get maxTokens 1024 and temperature 0. The function makes no network call.
 */
export function createSummaryLlmAdapter(
  options: SummaryLlmAdapterOptions,
): LlmAdapter {
  const env = options.env ?? process.env;
  const provider = resolveAdapterSelection(env).llm;
  // The demo LLM also gets the fake summary adapter: the demo reads no key.
  if (provider === "fake" || provider === "demo") {
    return new FakeLlmAdapter({
      scheduler: options.scheduler,
      model: options.model,
      handler: () => ({ kind: "reply", text: FAKE_SUMMARY_REPLY }),
    });
  }

  if ((options.provider ?? "groq") === "local") {
    const rawBaseUrl = emptyToUndefined(env.LOCAL_LLM_BASE_URL);
    if (rawBaseUrl === undefined) {
      throw new Error(
        "Missing required environment variable: LOCAL_LLM_BASE_URL. CALL_SUMMARY_PROVIDER=local needs the URL of the local OpenAI-compatible server.",
      );
    }
    // A wrong value throws an Error that names LOCAL_LLM_BASE_URL.
    const baseUrl = parseLocalLlmBaseUrl(rawBaseUrl);
    const host = new URL(baseUrl).hostname;
    if (!isLoopbackHost(host)) {
      // Log only the host: the URL can hold a user name or a password.
      options.logger?.warn(
        { host, detail: "The call text of each summary goes to this host." },
        "call_summary_host_not_loopback",
      );
    }
    return createLocalLlmAdapter({
      baseUrl,
      model: options.model,
      maxTokens: SUMMARY_MAX_TOKENS,
      temperature: SUMMARY_TEMPERATURE,
      dispatcher: createGroqHttpAgent(),
      ...(options.promptVersion !== undefined
        ? { promptVersion: options.promptVersion }
        : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    });
  }

  const apiKey = requireEnvKey(env, "GROQ_API_KEY");
  const entry = DEFAULT_LLM_MODELS.find(
    (m) => m.provider === "groq" && m.model === options.model,
  );
  return new GroqLlmAdapter({
    apiKey,
    model: options.model,
    maxTokens: SUMMARY_MAX_TOKENS,
    temperature: SUMMARY_TEMPERATURE,
    dispatcher: createGroqHttpAgent(),
    ...(entry !== undefined ? { reasoningEffort: entry.reasoningEffort } : {}),
    ...(entry?.reasoningFormat !== undefined
      ? { reasoningFormat: entry.reasoningFormat }
      : {}),
    ...(options.promptVersion !== undefined
      ? { promptVersion: options.promptVersion }
      : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
}
