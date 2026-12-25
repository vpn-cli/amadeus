import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scoreTurnText } from "../../pipeline/turn-text-rule.js";
import { AdapterError, STAGE_ERROR_CODES, type TurnDetectorAdapter } from "../types.js";
import { TextRuleTurnDetectorAdapter } from "./text-rule.js";

const SOURCE_PATH = fileURLToPath(new URL("./text-rule.ts", import.meta.url));

const signal = (): AbortSignal => new AbortController().signal;

describe("TextRuleTurnDetectorAdapter", () => {
  it("implements the TurnDetectorAdapter contract and reads no audio", async () => {
    const adapter: TurnDetectorAdapter = new TextRuleTurnDetectorAdapter();
    expect(adapter.name).toBe("text-rule");
    expect(adapter.capabilities).toEqual({ audio: false });
    const session = await adapter.open();
    expect(session.push).toBeUndefined();
    expect(typeof session.startTurn).toBe("function");
    expect(typeof session.score).toBe("function");
    expect(typeof session.close).toBe("function");
  });

  it.each([
    { transcript: "", expected: null, rule: "empty" },
    { transcript: "   ", expected: null, rule: "empty" },
    { transcript: "I want to check my order,", expected: 0, rule: "open_punctuation" },
    { transcript: "What time is it right now?", expected: 1, rule: "terminal_punctuation" },
    { transcript: "I want to um", expected: 0, rule: "filler" },
    { transcript: "My order number is", expected: 0, rule: "dangling_word" },
    { transcript: "My order number is 1042", expected: 0.5, rule: "no_rule" },
  ])("gives the score $expected of scoreTurnText for '$transcript' (rule $rule)", async ({ transcript, expected, rule }) => {
    const session = await new TextRuleTurnDetectorAdapter().open();
    session.startTurn(1);
    const score = await session.score({ turnId: 1, transcript, silenceMs: 200 }, signal());
    expect(score).toBe(expected);
    expect(scoreTurnText(transcript)).toEqual({ score: expected, rule });
  });

  it("gives the same score for each silence time and each turn id", async () => {
    const session = await new TextRuleTurnDetectorAdapter().open();
    const scores = await Promise.all(
      [0, 32, 550, 5_000].map((silenceMs, turnId) =>
        session.score({ turnId, transcript: "My order number is", silenceMs }, signal()),
      ),
    );
    expect(scores).toEqual([0, 0, 0, 0]);
  });

  it("opens a new session for each open call", async () => {
    const adapter = new TextRuleTurnDetectorAdapter();
    const first = await adapter.open();
    const second = await adapter.open();
    expect(first).not.toBe(second);
    await first.close();
    await expect(second.score({ turnId: 1, transcript: "Thanks.", silenceMs: 0 }, signal())).resolves.toBe(1);
  });

  it("rejects a score call when the signal is already aborted", async () => {
    const session = await new TextRuleTurnDetectorAdapter().open();
    const controller = new AbortController();
    controller.abort();
    const err = await session
      .score({ turnId: 1, transcript: "Thanks.", silenceMs: 600 }, controller.signal)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect(err).toMatchObject({ stage: "vad", code: "aborted", retryable: false });
  });

  it("fails a score call after close with an AdapterError of the stage vad and the code turn_detector_error", async () => {
    const session = await new TextRuleTurnDetectorAdapter().open();
    await session.close();
    const err = await session
      .score({ turnId: 1, transcript: "Thanks.", silenceMs: 600 }, signal())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect(err).toMatchObject({ stage: "vad", code: STAGE_ERROR_CODES.TURN_DETECTOR_ERROR, retryable: false });
  });

  it("changes a failure of the text rule into an AdapterError of the stage vad and the code turn_detector_error", async () => {
    const session = await new TextRuleTurnDetectorAdapter().open();
    const badInput = { turnId: 1, transcript: 42, silenceMs: 600 } as unknown as Parameters<typeof session.score>[0];
    const err = await session.score(badInput, signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect(err).toMatchObject({ stage: "vad", code: "turn_detector_error", retryable: false });
    expect((err as AdapterError).cause).toBeInstanceOf(TypeError);
  });

  it("imports only the text rule, the contract and the error helpers: no model, no network", () => {
    const source = readFileSync(SOURCE_PATH, "utf8");
    const specifiers = [...source.matchAll(/^import[^;]*?from\s+"([^"]+)";/gms)].map((m) => m[1]);
    expect(specifiers.sort()).toEqual(["../../pipeline/turn-text-rule.js", "../types.js", "./errors.js"]);
    expect(source).not.toMatch(/\bfetch\(|onnxruntime|https?:\/\//);
  });
});

describe("STAGE_ERROR_CODES", () => {
  it("has the code turn_detector_error of contract proposal 2", () => {
    expect(STAGE_ERROR_CODES.TURN_DETECTOR_ERROR).toBe("turn_detector_error");
  });
});
