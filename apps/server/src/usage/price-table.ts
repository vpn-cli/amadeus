import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * The price table is data in apps/server/config/price-table.json.
 * This module only reads and validates it. It holds no price.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PRICE_TABLE_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "config",
  "price-table.json",
);

interface PriceEntryBase {
  readonly provider: string;
  readonly model: string;
  /** The adapter `name` that the usage rows store. */
  readonly adapter: string;
  readonly sourceUrl: string;
  /** "YYYY-MM-DD", or null if nobody confirmed the price. */
  readonly checkedOn: string | null;
  readonly note?: string | undefined;
}

export interface SttPriceEntry extends PriceEntryBase {
  readonly stage: "stt";
  readonly unit: "usd_per_audio_minute" | "usd_per_audio_hour";
  readonly price: number | null;
}

export interface LlmPriceEntry extends PriceEntryBase {
  readonly stage: "llm";
  readonly unit: "usd_per_million_tokens";
  readonly inputPrice: number | null;
  readonly outputPrice: number | null;
}

export interface TtsPriceEntry extends PriceEntryBase {
  readonly stage: "tts";
  readonly unit: "usd_per_thousand_characters";
  readonly price: number | null;
}

export type PriceEntry = SttPriceEntry | LlmPriceEntry | TtsPriceEntry;

export interface PriceTable {
  readonly version: 1;
  readonly currency: "USD";
  readonly entries: readonly PriceEntry[];
}

const priceSchema = z.number().finite().nonnegative().nullable();

const baseShape = {
  provider: z.string().min(1),
  model: z.string().min(1),
  adapter: z.string().min(1),
  sourceUrl: z.string().startsWith("https://"),
  checkedOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "checkedOn must be YYYY-MM-DD")
    .nullable(),
  note: z.string().optional(),
};

const sttEntrySchema = z.object({
  ...baseShape,
  stage: z.literal("stt"),
  unit: z.enum(["usd_per_audio_minute", "usd_per_audio_hour"]),
  price: priceSchema,
});

const llmEntrySchema = z.object({
  ...baseShape,
  stage: z.literal("llm"),
  unit: z.literal("usd_per_million_tokens"),
  inputPrice: priceSchema,
  outputPrice: priceSchema,
});

const ttsEntrySchema = z.object({
  ...baseShape,
  stage: z.literal("tts"),
  unit: z.literal("usd_per_thousand_characters"),
  price: priceSchema,
});

const entrySchema = z
  .discriminatedUnion("stage", [sttEntrySchema, llmEntrySchema, ttsEntrySchema])
  .superRefine((entry, ctx) => {
    const prices =
      entry.stage === "llm" ? [entry.inputPrice, entry.outputPrice] : [entry.price];
    if (entry.checkedOn === null && prices.some((p) => p !== null)) {
      ctx.addIssue({
        code: "custom",
        message: "an entry with a number price must have a checkedOn date",
        path: ["checkedOn"],
      });
    }
  });

const tableSchema = z.object({
  version: z.literal(1),
  currency: z.literal("USD"),
  entries: z.array(entrySchema),
});

/** The key that findPriceEntry matches: stage + adapter, and the model for "llm". */
function matchKey(entry: PriceEntry): string {
  return entry.stage === "llm"
    ? JSON.stringify([entry.stage, entry.adapter, entry.model])
    : JSON.stringify([entry.stage, entry.adapter]);
}

/**
 * Validates a price table. Throws an Error if the input is not valid.
 * Keys that the schema does not know are ignored.
 */
export function parsePriceTable(input: unknown): PriceTable {
  const result = tableSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`price table is not valid: ${z.prettifyError(result.error)}`);
  }
  const entries: PriceEntry[] = result.data.entries;
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = matchKey(entry);
    if (seen.has(key)) {
      throw new Error(`price table is not valid: 2 entries have the match key ${key}`);
    }
    seen.add(key);
  }
  return { version: result.data.version, currency: result.data.currency, entries };
}

/**
 * Reads and validates the price table file. Throws an Error if the file is
 * absent or not valid.
 */
export function loadPriceTable(filePath: string = DEFAULT_PRICE_TABLE_PATH): PriceTable {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`cannot read the price table ${filePath}`, { cause: err });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`the price table ${filePath} is not valid JSON`, { cause: err });
  }
  return parsePriceTable(json);
}
