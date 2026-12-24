import path from "node:path";
import { describe, expect, it } from "vitest";
import { DeepgramSttAdapter } from "../adapters/stt/deepgram.js";
import { GroqWhisperSttAdapter } from "../adapters/stt/groq-whisper.js";
import { DeepgramTtsAdapter } from "../adapters/tts/deepgram.js";
import { DEFAULT_LLM_MODELS } from "../session/config.js";
import { findPriceEntry } from "./cost.js";
import {
  DEFAULT_PRICE_TABLE_PATH,
  loadPriceTable,
  parsePriceTable,
  type PriceEntry,
} from "./price-table.js";

// Locked verifier test (run 20261223-2357-cost, subtask S1). Do not edit.
// Provider URLs must not be in a .ts file below apps/server/src (ESLint), so this
// file uses "https://example.test/prices" as a source URL.

const SOURCE = "https://example.test/prices";

interface Projection {
  readonly stage: string;
  readonly provider: string;
  readonly model: string;
  readonly adapter: string;
  readonly unit: string;
  readonly price?: number | null;
  readonly inputPrice?: number | null;
  readonly outputPrice?: number | null;
  readonly checkedOn: string | null;
}

function project(entry: PriceEntry): Projection {
  const base = {
    stage: entry.stage,
    provider: entry.provider,
    model: entry.model,
    adapter: entry.adapter,
    unit: entry.unit,
    checkedOn: entry.checkedOn,
  };
  if (entry.stage === "llm") {
    return {
      ...base,
      inputPrice: entry.inputPrice,
      outputPrice: entry.outputPrice,
    };
  }
  return { ...base, price: entry.price };
}

const EXPECTED_DEFAULT_ENTRIES: readonly Projection[] = [
  {
    stage: "stt",
    provider: "deepgram",
    model: "nova-3",
    adapter: "deepgram-nova-3",
    unit: "usd_per_audio_minute",
    price: 0.0077,
    checkedOn: "2026-12-24",
  },
  {
    stage: "stt",
    provider: "groq",
    model: "whisper-large-v3-turbo",
    adapter: "groq-whisper",
    unit: "usd_per_audio_hour",
    price: 0.04,
    checkedOn: "2026-12-24",
  },
  {
    stage: "llm",
    provider: "groq",
    model: "qwen/qwen3.8-27b",
    adapter: "groq",
    unit: "usd_per_million_tokens",
    inputPrice: 0.8,
    outputPrice: 4,
    checkedOn: "2026-12-24",
  },
  {
    stage: "llm",
    provider: "groq",
    model: "openai/gpt-oss-120b",
    adapter: "groq",
    unit: "usd_per_million_tokens",
    inputPrice: 0.33,
    outputPrice: 0.71,
    checkedOn: "2026-12-24",
  },
  {
    stage: "llm",
    provider: "groq",
    model: "openai/gpt-oss-20b",
    adapter: "groq",
    unit: "usd_per_million_tokens",
    inputPrice: 0.17,
    outputPrice: 0.36,
    checkedOn: "2026-12-24",
  },
  {
    stage: "tts",
    provider: "deepgram",
    model: "aura-2",
    adapter: "deepgram-aura-2",
    unit: "usd_per_thousand_characters",
    price: 0.03,
    checkedOn: "2026-12-24",
  },
];

function sttEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stage: "stt",
    provider: "test",
    model: "test-stt-model",
    adapter: "fake-stt",
    unit: "usd_per_audio_minute",
    price: 0.006,
    sourceUrl: SOURCE,
    checkedOn: "2026-12-24",
    ...overrides,
  };
}

function llmEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stage: "llm",
    provider: "test",
    model: "fake-qwen",
    adapter: "fake-llm",
    unit: "usd_per_million_tokens",
    inputPrice: 1,
    outputPrice: 2,
    sourceUrl: SOURCE,
    checkedOn: "2026-12-24",
    ...overrides,
  };
}

function ttsEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stage: "tts",
    provider: "test",
    model: "test-tts-model",
    adapter: "fake-tts",
    unit: "usd_per_thousand_characters",
    price: 0.03,
    sourceUrl: SOURCE,
    checkedOn: "2026-12-24",
    ...overrides,
  };
}

function table(
  entries: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { version: 1, currency: "USD", entries, ...overrides };
}

describe("price table", () => {
  it("the default price table has the 6 entries of the plan", () => {
    expect(path.isAbsolute(DEFAULT_PRICE_TABLE_PATH)).toBe(true);
    expect(
      DEFAULT_PRICE_TABLE_PATH.split(path.sep).join("/").endsWith(
        "apps/server/config/price-table.json",
      ),
    ).toBe(true);

    const loaded = loadPriceTable();
    expect(loaded.version).toBe(1);
    expect(loaded.currency).toBe("USD");
    expect(loaded.entries).toHaveLength(6);

    const projected = loaded.entries.map(project);
    expect(projected).toHaveLength(EXPECTED_DEFAULT_ENTRIES.length);
    for (const expected of EXPECTED_DEFAULT_ENTRIES) {
      expect(projected).toContainEqual(expected);
    }
    for (const entry of loaded.entries) {
      expect(entry.sourceUrl.startsWith("https://")).toBe(true);
    }
  });

  it("each Groq model of DEFAULT_LLM_MODELS and each real STT and TTS adapter name has a price entry", () => {
    const loaded = loadPriceTable();
    const deepgramStt = new DeepgramSttAdapter({ apiKey: "test-key" });
    const groqWhisper = new GroqWhisperSttAdapter({ apiKey: "test-key" });
    const deepgramTts = new DeepgramTtsAdapter({ apiKey: "test-key" });

    for (const adapterName of [deepgramStt.name, groqWhisper.name]) {
      const entry = findPriceEntry(loaded, {
        stage: "stt",
        adapter: adapterName,
        model: "",
      });
      expect(entry, adapterName).not.toBeNull();
      expect(entry?.stage).toBe("stt");
      expect(entry?.adapter).toBe(adapterName);
    }

    const ttsEntryFound = findPriceEntry(loaded, {
      stage: "tts",
      adapter: deepgramTts.name,
      model: "",
    });
    expect(ttsEntryFound).not.toBeNull();
    expect(ttsEntryFound?.stage).toBe("tts");
    expect(ttsEntryFound?.adapter).toBe(deepgramTts.name);

    const groqModels = DEFAULT_LLM_MODELS.filter((m) => m.provider === "groq");
    expect(groqModels.length).toBeGreaterThan(0);
    for (const { model } of groqModels) {
      const entry = findPriceEntry(loaded, { stage: "llm", adapter: "groq", model });
      expect(entry, model).not.toBeNull();
      expect(entry?.stage).toBe("llm");
      expect(entry?.model).toBe(model);
    }
  });

  it("parsePriceTable rejects a table that is not valid", () => {
    const valid = table([sttEntry(), llmEntry(), ttsEntry()]);
    expect(parsePriceTable(valid).entries).toHaveLength(3);

    // A number price with checkedOn null.
    expect(() => parsePriceTable(table([sttEntry({ checkedOn: null })]))).toThrow();
    // A unit that the stage does not permit.
    expect(() =>
      parsePriceTable(table([sttEntry({ unit: "usd_per_thousand_characters" })])),
    ).toThrow();
    expect(() =>
      parsePriceTable(table([ttsEntry({ unit: "usd_per_audio_minute" })])),
    ).toThrow();
    expect(() =>
      parsePriceTable(table([llmEntry({ unit: "usd_per_audio_hour" })])),
    ).toThrow();
    // A sourceUrl that does not start with https://.
    expect(() =>
      parsePriceTable(table([sttEntry({ sourceUrl: "http://example.test/prices" })])),
    ).toThrow();
    // 2 entries with the same match key (stage + adapter for stt).
    expect(() =>
      parsePriceTable(table([sttEntry(), sttEntry({ model: "other-model" })])),
    ).toThrow();
    // 2 entries with the same match key (stage + adapter + model for llm).
    expect(() => parsePriceTable(table([llmEntry(), llmEntry()]))).toThrow();

    // Other rules of the plan.
    expect(() => parsePriceTable(table([sttEntry()], { version: 2 }))).toThrow();
    expect(() => parsePriceTable(table([sttEntry()], { currency: "EUR" }))).toThrow();
    expect(() => parsePriceTable(table([sttEntry({ stage: "vad" })]))).toThrow();
    expect(() => parsePriceTable(table([sttEntry({ provider: "" })]))).toThrow();
    expect(() => parsePriceTable(table([sttEntry({ model: "" })]))).toThrow();
    expect(() => parsePriceTable(table([sttEntry({ adapter: "" })]))).toThrow();
    expect(() => parsePriceTable(table([sttEntry({ price: -1 })]))).toThrow();
    expect(() =>
      parsePriceTable(table([sttEntry({ price: Number.POSITIVE_INFINITY })])),
    ).toThrow();
    expect(() => parsePriceTable(table([sttEntry({ checkedOn: "24-12-2026" })]))).toThrow();
    expect(() => parsePriceTable("not a table")).toThrow();

    // An entry with price null and checkedOn null is valid.
    const unconfirmed = parsePriceTable(
      table([sttEntry({ price: null, checkedOn: null })]),
    );
    expect(unconfirmed.entries).toHaveLength(1);
    const first = unconfirmed.entries[0];
    expect(first?.stage).toBe("stt");
    expect(first?.checkedOn).toBeNull();
    if (first?.stage === "stt") {
      expect(first.price).toBeNull();
    }

    // 2 llm entries with the same adapter and a different model are valid.
    expect(
      parsePriceTable(table([llmEntry(), llmEntry({ model: "fake-other" })])).entries,
    ).toHaveLength(2);
    // A key that the parser does not know is ignored.
    expect(
      parsePriceTable(table([sttEntry({ comment: "extra key" })], { comment: "x" }))
        .entries,
    ).toHaveLength(1);
  });

  it("loadPriceTable throws for a file that does not exist", () => {
    expect(() =>
      loadPriceTable(path.join(path.dirname(DEFAULT_PRICE_TABLE_PATH), "no-such-file.json")),
    ).toThrow();
  });
});
