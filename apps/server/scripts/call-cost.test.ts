import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client.js";
import { TurnRepository } from "../src/db/repo.js";
import { ZERO_USAGE_COUNTERS } from "../src/usage/types.js";
import {
  CALL_COST_EXIT_OK,
  CALL_COST_EXIT_USAGE,
  CALL_COST_USAGE,
  runCallCostCli,
  type CallCostIo,
} from "./call-cost.js";

const OLD_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const NEW_ID = "bbbbbbbb-0000-4000-8000-000000000002";
const OPEN_ID = "cccccccc-0000-4000-8000-000000000003";
const TWO_MODELS_ID = "dddddddd-0000-4000-8000-000000000004";
const SOURCE_URL = "https://example.test/prices";

let tmpDir = "";
let dbFile = "";
let pricesFile = "";

interface CapturedIo extends CallCostIo {
  readonly out: string[];
  readonly err: string[];
}

function createIo(env: Record<string, string | undefined> = {}): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: tmpDir,
    // Never let a test reach the default database of the repo.
    env: { DATABASE_PATH: path.join(tmpDir, "default-must-not-exist.db"), ...env },
  };
}

function writePrices(file: string, entries: readonly Record<string, unknown>[]): void {
  writeFileSync(file, JSON.stringify({ version: 1, currency: "USD", entries }, null, 2));
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "amadeus-call-cost-"));
  dbFile = path.join(tmpDir, "calls.db");
  pricesFile = path.join(tmpDir, "prices.json");

  const handle = openDatabase(dbFile);
  try {
    const repo = new TurnRepository(handle.db);
    // The session with the larger started_at is made first.
    repo.createSession({
      id: NEW_ID,
      startedAt: 1_700_000_100_000,
      timezone: "UTC",
      config: { mode: "agent" },
    });
    repo.createSession({
      id: OLD_ID,
      startedAt: 1_700_000_000_000,
      timezone: "UTC",
      config: { mode: "agent" },
    });
    repo.endSession({
      sessionId: OLD_ID,
      endedAt: 1_700_000_060_000,
      endReason: "user_end_call",
      usage: [
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 1000 },
      ],
    });
    repo.endSession({
      sessionId: NEW_ID,
      endedAt: 1_700_000_130_000,
      endReason: "user_end_call",
      usage: [
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 30_000 },
        {
          turnId: 1,
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-qwen",
          ...ZERO_USAGE_COUNTERS,
          llmPromptTokens: 1000,
          llmCompletionTokens: 500,
          llmRequests: 2,
        },
        { turnId: 1, stage: "tts", adapter: "fake-tts", model: "", ...ZERO_USAGE_COUNTERS, ttsChars: 100 },
      ],
    });
  } finally {
    handle.close();
  }

  writePrices(pricesFile, [
    { stage: "stt", provider: "test", model: "test-stt", adapter: "fake-stt", unit: "usd_per_audio_minute", price: 0.006, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
    { stage: "llm", provider: "test", model: "fake-qwen", adapter: "fake-llm", unit: "usd_per_million_tokens", inputPrice: 1, outputPrice: 2, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
    { stage: "tts", provider: "test", model: "test-tts", adapter: "fake-tts", unit: "usd_per_thousand_characters", price: 0.03, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
  ]);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Stores call R: 2 turns, 60 s, and 2 LLM models (fake-gpt and fake-qwen).
 */
function storeTwoModelsCall(): void {
  const handle = openDatabase(dbFile);
  try {
    const repo = new TurnRepository(handle.db);
    repo.createSession({
      id: TWO_MODELS_ID,
      startedAt: 1_700_000_300_000,
      timezone: "UTC",
      config: { mode: "agent" },
    });
    repo.endSession({
      sessionId: TWO_MODELS_ID,
      endedAt: 1_700_000_360_000,
      endReason: "user_end_call",
      usage: [
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 1100 },
        {
          turnId: 1,
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-gpt",
          ...ZERO_USAGE_COUNTERS,
          llmPromptTokens: 20,
          llmCompletionTokens: 10,
          llmRequests: 1,
        },
        {
          turnId: 1,
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-qwen",
          ...ZERO_USAGE_COUNTERS,
          llmRequests: 1,
          llmRequestsWithoutUsage: 1,
        },
        { turnId: 1, stage: "tts", adapter: "fake-tts", model: "", ...ZERO_USAGE_COUNTERS, ttsChars: 37 },
        { turnId: 2, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 1400 },
        {
          turnId: 2,
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-qwen",
          ...ZERO_USAGE_COUNTERS,
          llmPromptTokens: 45,
          llmCompletionTokens: 22,
          llmRequests: 2,
        },
        { turnId: 2, stage: "tts", adapter: "fake-tts", model: "", ...ZERO_USAGE_COUNTERS, ttsChars: 31 },
      ],
    });
  } finally {
    handle.close();
  }
}

/**
 * Price table P: the 3 entries of beforeEach and one entry for fake-gpt.
 */
function writeTwoModelsPrices(file: string): void {
  writePrices(file, [
    { stage: "stt", provider: "test", model: "test-stt", adapter: "fake-stt", unit: "usd_per_audio_minute", price: 0.006, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
    { stage: "llm", provider: "test", model: "fake-qwen", adapter: "fake-llm", unit: "usd_per_million_tokens", inputPrice: 1, outputPrice: 2, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
    { stage: "tts", provider: "test", model: "test-tts", adapter: "fake-tts", unit: "usd_per_thousand_characters", price: 0.03, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
    { stage: "llm", provider: "test", model: "fake-gpt", adapter: "fake-llm", unit: "usd_per_million_tokens", inputPrice: 3, outputPrice: 4, sourceUrl: SOURCE_URL, checkedOn: "2026-12-24" },
  ]);
}

describe("pnpm -C apps/server cost", () => {
  it("prints the report of the latest call with --last", () => {
    const io = createIo();
    const code = runCallCostCli(["--last", `--db=${dbFile}`, `--prices=${pricesFile}`], io);

    expect(io.err).toEqual([]);
    expect(code).toBe(CALL_COST_EXIT_OK);
    // Hand calculation for NEW_ID (a 30 s call):
    // STT 30000 / 60000 * 0.006 = 0.003 USD.
    // LLM 1000 / 1e6 * 1 + 500 / 1e6 * 2 = 0.002 USD.
    // TTS 100 / 1000 * 0.03 = 0.003 USD.
    // Total 0.008 USD. For each minute: 0.008 / (30000 / 60000) = 0.016 USD.
    expect(io.out.join("\n")).toBe(
      [
        `Session: ${NEW_ID}`,
        "Call duration: 30.000 s",
        "STT fake-stt: 30.000 s of audio (source: pipeline), cost 0.003000 USD",
        "LLM fake-llm fake-qwen: 1000 prompt tokens, 500 completion tokens, 2 requests, 0 requests with no usage, cost 0.002000 USD",
        "TTS fake-tts: 100 characters (source: pipeline), cost 0.003000 USD",
        "Total usage: 30.000 s of STT audio, 1000 LLM prompt tokens, 500 LLM completion tokens, 100 TTS characters",
        "Total cost: 0.008000 USD",
        "Cost for each minute: 0.016000 USD",
      ].join("\n"),
    );
  });

  it("prints the report of a session ID, with relative paths from the cwd and DATABASE_PATH", () => {
    const io = createIo({ DATABASE_PATH: dbFile });
    const code = runCallCostCli(["--", OLD_ID, "--prices=prices.json"], io);
    expect(code).toBe(CALL_COST_EXIT_OK);
    // Hand calculation for OLD_ID: STT 1000 / 60000 * 0.006 = 0.0001 USD in 60 s.
    expect(io.out.join("\n").split("\n")).toEqual([
      `Session: ${OLD_ID}`,
      "Call duration: 60.000 s",
      "STT fake-stt: 1.000 s of audio (source: pipeline), cost 0.000100 USD",
      "Total usage: 1.000 s of STT audio, 0 LLM prompt tokens, 0 LLM completion tokens, 0 TTS characters",
      "Total cost: 0.000100 USD",
      "Cost for each minute: 0.000100 USD",
    ]);

    const relIo = createIo();
    expect(runCallCostCli([NEW_ID, "--db=calls.db", "--prices=prices.json"], relIo)).toBe(
      CALL_COST_EXIT_OK,
    );
    expect(relIo.out.join("\n")).toContain("Total cost: 0.008000 USD");
  });

  it("prints the report as JSON with --json", () => {
    const io = createIo();
    const code = runCallCostCli(
      ["--last", `--db=${dbFile}`, `--prices=${pricesFile}`, "--json"],
      io,
    );
    expect(code).toBe(CALL_COST_EXIT_OK);
    const parsed = JSON.parse(io.out.join("\n")) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      ["cost", "endedAt", "sessionId", "startedAt", "usage", "usageTotals"].sort(),
    );
    expect(parsed.sessionId).toBe(NEW_ID);
    expect(parsed.startedAt).toBe(1_700_000_100_000);
    expect(parsed.endedAt).toBe(1_700_000_130_000);
    expect(parsed.usage).toHaveLength(3);
    expect(parsed.usageTotals).toEqual({
      sttAudioMs: 30_000,
      llmPromptTokens: 1000,
      llmCompletionTokens: 500,
      llmRequests: 2,
      llmRequestsWithoutUsage: 0,
      ttsChars: 100,
    });
    const cost = parsed.cost as { totalUsd: number; usdPerMinute: number };
    expect(cost.totalUsd).toBeCloseTo(0.008, 12);
    expect(cost.usdPerMinute).toBeCloseTo(0.016, 12);
  });

  it("prints unknown costs for the default price table, an unconfirmed price, and a call with no end and no usage", () => {
    const defaultIo = createIo();
    expect(runCallCostCli(["--last", `--db=${dbFile}`], defaultIo)).toBe(CALL_COST_EXIT_OK);
    const defaultLines = defaultIo.out.join("\n").split("\n");
    expect(defaultLines).toContain("STT fake-stt: 30.000 s of audio (source: pipeline), cost unknown (no price entry)");
    expect(defaultLines).toContain("Total cost: unknown");
    expect(defaultLines).toContain("Cost for each minute: unknown");

    const unconfirmed = path.join(tmpDir, "unconfirmed.json");
    writePrices(unconfirmed, [
      { stage: "stt", provider: "test", model: "test-stt", adapter: "fake-stt", unit: "usd_per_audio_minute", price: null, sourceUrl: SOURCE_URL, checkedOn: null },
    ]);
    const unconfirmedIo = createIo();
    expect(runCallCostCli([OLD_ID, `--db=${dbFile}`, `--prices=${unconfirmed}`], unconfirmedIo)).toBe(
      CALL_COST_EXIT_OK,
    );
    expect(unconfirmedIo.out.join("\n").split("\n")).toContain(
      "STT fake-stt: 1.000 s of audio (source: pipeline), cost unknown (price not confirmed)",
    );

    const handle = openDatabase(dbFile);
    try {
      new TurnRepository(handle.db).createSession({
        id: OPEN_ID,
        startedAt: 1_700_000_200_000,
        timezone: "UTC",
        config: { mode: "agent" },
      });
    } finally {
      handle.close();
    }
    const openIo = createIo();
    expect(runCallCostCli(["--last", `--db=${dbFile}`, `--prices=${pricesFile}`], openIo)).toBe(
      CALL_COST_EXIT_OK,
    );
    expect(openIo.out.join("\n").split("\n")).toEqual([
      `Session: ${OPEN_ID}`,
      "Call duration: unknown (the call has no end time)",
      "No usage is stored for this call.",
      "Total cost: 0.000000 USD",
      "Cost for each minute: unknown",
    ]);
  });

  it("returns 2 for a usage error or an input error", () => {
    // No argument.
    const noArg = createIo();
    expect(runCallCostCli([], noArg)).toBe(CALL_COST_EXIT_USAGE);
    expect(noArg.err.join("\n")).toContain(CALL_COST_USAGE.split("\n")[0]);
    expect(noArg.out).toEqual([]);

    // An option that is not known.
    const unknown = createIo();
    expect(runCallCostCli(["--bogus", `--db=${dbFile}`], unknown)).toBe(CALL_COST_EXIT_USAGE);
    expect(unknown.err.join("\n")).toContain("Unknown option: --bogus");

    // A session ID together with --last, and 2 session IDs.
    expect(runCallCostCli([NEW_ID, "--last", `--db=${dbFile}`], createIo())).toBe(
      CALL_COST_EXIT_USAGE,
    );
    expect(runCallCostCli([NEW_ID, OLD_ID, `--db=${dbFile}`], createIo())).toBe(
      CALL_COST_EXIT_USAGE,
    );
    // An option with no value.
    expect(runCallCostCli(["--last", "--db="], createIo())).toBe(CALL_COST_EXIT_USAGE);

    // A database file that does not exist: the command makes no file.
    const missing = path.join(tmpDir, "missing.db");
    const missingIo = createIo();
    expect(runCallCostCli(["--last", `--db=${missing}`], missingIo)).toBe(CALL_COST_EXIT_USAGE);
    expect(missingIo.err.join("\n")).toContain(`Database file not found: ${missing}`);
    expect(existsSync(missing)).toBe(false);

    // DATABASE_PATH names a file that does not exist.
    const envMissing = path.join(tmpDir, "env-missing.db");
    const envIo = createIo({ DATABASE_PATH: envMissing });
    expect(runCallCostCli(["--last"], envIo)).toBe(CALL_COST_EXIT_USAGE);
    expect(envIo.err.join("\n")).toContain("Database file not found");
    expect(existsSync(envMissing)).toBe(false);

    // A session that is not in the database.
    const notFound = createIo();
    expect(runCallCostCli(["no-such-session", `--db=${dbFile}`], notFound)).toBe(
      CALL_COST_EXIT_USAGE,
    );
    expect(notFound.err.join("\n")).toContain("Session not found: no-such-session");

    // --last on a database with no session.
    const emptyDb = path.join(tmpDir, "empty.db");
    openDatabase(emptyDb).close();
    const empty = createIo();
    expect(runCallCostCli(["--last", `--db=${emptyDb}`], empty)).toBe(CALL_COST_EXIT_USAGE);
    expect(empty.err.join("\n")).toContain("The database has no session.");

    // A price table file that is absent or not valid.
    const absentPrices = createIo();
    expect(
      runCallCostCli(["--last", `--db=${dbFile}`, `--prices=${path.join(tmpDir, "none.json")}`], absentPrices),
    ).toBe(CALL_COST_EXIT_USAGE);
    expect(absentPrices.err.join("\n")).toMatch(/^Price table error:/);
    const badPrices = path.join(tmpDir, "bad.json");
    writeFileSync(badPrices, JSON.stringify({ version: 2, currency: "USD", entries: [] }));
    const bad = createIo();
    expect(runCallCostCli(["--last", `--db=${dbFile}`, `--prices=${badPrices}`], bad)).toBe(
      CALL_COST_EXIT_USAGE,
    );
    expect(bad.err.join("\n")).toMatch(/^Price table error:/);
  });

  it("prints the usage text for --help", () => {
    const io = createIo();
    expect(runCallCostCli(["--help"], io)).toBe(CALL_COST_EXIT_OK);
    expect(io.out).toEqual([CALL_COST_USAGE]);
    expect(io.err).toEqual([]);
    expect(CALL_COST_USAGE.split("\n")[0]).toBe(
      "Usage: pnpm -C apps/server cost <session-id> [options]",
    );
  });

  it("prints the usage totals of a call that used 2 LLM models", () => {
    storeTwoModelsCall();
    const twoModelsPrices = path.join(tmpDir, "two-models-prices.json");
    writeTwoModelsPrices(twoModelsPrices);

    const io = createIo();
    const code = runCallCostCli(
      [TWO_MODELS_ID, `--db=${dbFile}`, `--prices=${twoModelsPrices}`],
      io,
    );
    expect(io.err).toEqual([]);
    expect(code).toBe(CALL_COST_EXIT_OK);
    // Hand calculation for call R (a 60 s call):
    // STT (1100 + 1400) / 60000 * 0.006 = 0.00025 USD.
    // LLM fake-gpt (20 * 3 + 10 * 4) / 1e6 = 0.0001 USD.
    // LLM fake-qwen (45 * 1 + 22 * 2) / 1e6 = 0.000089 USD.
    // TTS (37 + 31) / 1000 * 0.03 = 0.00204 USD.
    // Total 0.002479 USD. For each minute: 0.002479 / (60000 / 60000) = 0.002479 USD.
    // Usage totals: 2500 ms of STT audio, 20 + 45 = 65 prompt tokens,
    // 10 + 22 = 32 completion tokens, 37 + 31 = 68 TTS characters.
    expect(io.out.join("\n")).toBe(
      [
        "Session: dddddddd-0000-4000-8000-000000000004",
        "Call duration: 60.000 s",
        "STT fake-stt: 2.500 s of audio (source: pipeline), cost 0.000250 USD",
        "LLM fake-llm fake-gpt: 20 prompt tokens, 10 completion tokens, 1 requests, 0 requests with no usage, cost 0.000100 USD",
        "LLM fake-llm fake-qwen: 45 prompt tokens, 22 completion tokens, 3 requests, 1 requests with no usage, cost 0.000089 USD",
        "TTS fake-tts: 68 characters (source: pipeline), cost 0.002040 USD",
        "Total usage: 2.500 s of STT audio, 65 LLM prompt tokens, 32 LLM completion tokens, 68 TTS characters",
        "Total cost: 0.002479 USD",
        "Cost for each minute: 0.002479 USD",
      ].join("\n"),
    );
  });

  it("prints the usage totals of a call that used 2 LLM models with the default price table", () => {
    storeTwoModelsCall();
    const io = createIo();
    const code = runCallCostCli([TWO_MODELS_ID, `--db=${dbFile}`], io);
    expect(code).toBe(CALL_COST_EXIT_OK);
    const text = io.out.join("\n");
    const lines = text.split("\n");
    const totalUsage = lines.indexOf(
      "Total usage: 2.500 s of STT audio, 65 LLM prompt tokens, 32 LLM completion tokens, 68 TTS characters",
    );
    expect(totalUsage).toBeGreaterThan(-1);
    expect(lines[totalUsage + 1]).toBe("Total cost: unknown");
    expect(lines).toContain("Cost for each minute: unknown");
    expect(text).not.toContain("USD");
    expect(text).not.toMatch(/\d\.\d{4,}/);
  });

  it("prints the usage totals of a call that used 2 LLM models as JSON with --json", () => {
    storeTwoModelsCall();
    const twoModelsPrices = path.join(tmpDir, "two-models-prices.json");
    writeTwoModelsPrices(twoModelsPrices);

    const io = createIo();
    const code = runCallCostCli(
      [TWO_MODELS_ID, `--db=${dbFile}`, `--prices=${twoModelsPrices}`, "--json"],
      io,
    );
    expect(code).toBe(CALL_COST_EXIT_OK);
    const parsed = JSON.parse(io.out.join("\n")) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      ["cost", "endedAt", "sessionId", "startedAt", "usage", "usageTotals"].sort(),
    );
    expect(parsed.usage).toHaveLength(7);
    expect(parsed.usageTotals).toEqual({
      sttAudioMs: 2500,
      llmPromptTokens: 65,
      llmCompletionTokens: 32,
      llmRequests: 4,
      llmRequestsWithoutUsage: 1,
      ttsChars: 68,
    });
  });

  it("prints no usage totals for a call with no usage", () => {
    const handle = openDatabase(dbFile);
    try {
      new TurnRepository(handle.db).createSession({
        id: OPEN_ID,
        startedAt: 1_700_000_200_000,
        timezone: "UTC",
        config: { mode: "agent" },
      });
    } finally {
      handle.close();
    }

    const io = createIo();
    expect(runCallCostCli([OPEN_ID, `--db=${dbFile}`, `--prices=${pricesFile}`], io)).toBe(
      CALL_COST_EXIT_OK,
    );
    const lines = io.out.join("\n").split("\n");
    expect(lines).toContain("No usage is stored for this call.");
    expect(lines.filter((line) => line.startsWith("Total usage:"))).toEqual([]);

    const jsonIo = createIo();
    expect(
      runCallCostCli([OPEN_ID, `--db=${dbFile}`, `--prices=${pricesFile}`, "--json"], jsonIo),
    ).toBe(CALL_COST_EXIT_OK);
    const parsed = JSON.parse(jsonIo.out.join("\n")) as Record<string, unknown>;
    expect(parsed.usage).toEqual([]);
    expect(parsed.usageTotals).toEqual({
      sttAudioMs: 0,
      llmPromptTokens: 0,
      llmCompletionTokens: 0,
      llmRequests: 0,
      llmRequestsWithoutUsage: 0,
      ttsChars: 0,
    });
  });

  it("prints the usage source on each STT line and TTS line, also with --json", () => {
    const SOURCE_ID = "eeeeeeee-0000-4000-8000-000000000005";
    const handle = openDatabase(dbFile);
    try {
      const repo = new TurnRepository(handle.db);
      repo.createSession({
        id: SOURCE_ID,
        startedAt: 1_700_000_400_000,
        timezone: "UTC",
        config: { mode: "agent" },
      });
      repo.endSession({
        sessionId: SOURCE_ID,
        endedAt: 1_700_000_460_000,
        endReason: "user_end_call",
        usage: [
          { turnId: 1, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 10_000, sttSource: "adapter" },
          {
            turnId: 1,
            stage: "llm",
            adapter: "fake-llm",
            model: "fake-qwen",
            ...ZERO_USAGE_COUNTERS,
            llmPromptTokens: 20,
            llmCompletionTokens: 10,
            llmRequests: 1,
          },
          { turnId: 1, stage: "tts", adapter: "fake-tts", model: "", ...ZERO_USAGE_COUNTERS, ttsChars: 33, ttsSource: "adapter" },
          { turnId: 2, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 1300 },
          { turnId: 2, stage: "tts", adapter: "fake-tts", model: "", ...ZERO_USAGE_COUNTERS, ttsChars: 31 },
        ],
      });
    } finally {
      handle.close();
    }

    const io = createIo();
    expect(runCallCostCli(["--last", `--db=${dbFile}`, `--prices=${pricesFile}`], io)).toBe(
      CALL_COST_EXIT_OK,
    );
    expect(io.err).toEqual([]);
    // Hand calculation for the 60 s call:
    // STT adapter 10000 / 60000 * 0.006 = 0.001 USD. STT pipeline 1300 / 60000 * 0.006 = 0.00013 USD.
    // LLM 20 / 1e6 * 1 + 10 / 1e6 * 2 = 0.00004 USD.
    // TTS adapter 33 / 1000 * 0.03 = 0.00099 USD. TTS pipeline 31 / 1000 * 0.03 = 0.00093 USD.
    // Total 0.00309 USD. For each minute: 0.00309 USD.
    expect(io.out.join("\n").split("\n")).toEqual([
      `Session: ${SOURCE_ID}`,
      "Call duration: 60.000 s",
      "STT fake-stt: 10.000 s of audio (source: adapter), cost 0.001000 USD",
      "STT fake-stt: 1.300 s of audio (source: pipeline), cost 0.000130 USD",
      "LLM fake-llm fake-qwen: 20 prompt tokens, 10 completion tokens, 1 requests, 0 requests with no usage, cost 0.000040 USD",
      "TTS fake-tts: 33 characters (source: adapter), cost 0.000990 USD",
      "TTS fake-tts: 31 characters (source: pipeline), cost 0.000930 USD",
      "Total usage: 11.300 s of STT audio, 20 LLM prompt tokens, 10 LLM completion tokens, 64 TTS characters",
      "Total cost: 0.003090 USD",
      "Cost for each minute: 0.003090 USD",
    ]);

    const jsonIo = createIo();
    expect(
      runCallCostCli(["--last", `--db=${dbFile}`, `--prices=${pricesFile}`, "--json"], jsonIo),
    ).toBe(CALL_COST_EXIT_OK);
    const parsed = JSON.parse(jsonIo.out.join("\n")) as {
      sessionId: string;
      cost: { lines: { stage: string; adapter: string; source: string | null; sttAudioMs: number; ttsChars: number }[] };
    };
    expect(parsed.sessionId).toBe(SOURCE_ID);
    expect(parsed.cost.lines.map((l) => [l.stage, l.adapter, l.source])).toEqual([
      ["stt", "fake-stt", "adapter"],
      ["stt", "fake-stt", "pipeline"],
      ["llm", "fake-llm", null],
      ["tts", "fake-tts", "adapter"],
      ["tts", "fake-tts", "pipeline"],
    ]);
    expect(
      parsed.cost.lines.filter((l) => l.stage !== "llm").map((l) => [l.stage, l.source, l.sttAudioMs, l.ttsChars]),
    ).toEqual([
      ["stt", "adapter", 10_000, 0],
      ["stt", "pipeline", 1300, 0],
      ["tts", "adapter", 0, 33],
      ["tts", "pipeline", 0, 31],
    ]);
  });
});
