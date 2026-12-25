// Tests of the comparison with the reference ids. No model file and no network.
import { describe, expect, it } from "vitest";
import { compareTokens, type TokenReference } from "./parity.js";

const REFERENCE: TokenReference = {
  version: 1,
  tokenizers: "1.0.1",
  models: [{ id: "fake", tokenizerSha256: "aa", ids: { "query:q1": [101, 7, 102], "query:q2": [101, 8, 9, 102] } }],
};
const TABLE: Record<string, readonly number[]> = { one: [101, 7, 102], two: [101, 8, 9, 102] };
const encode = (text: string): readonly number[] => TABLE[text] ?? [];

describe("compareTokens", () => {
  it("passes when each text has the reference ids", () => {
    const texts = new Map([
      ["query:q1", "one"],
      ["query:q2", "two"],
    ]);
    expect(compareTokens(REFERENCE, "aa", texts, encode)).toEqual({ compared: 2, problems: [], longest: 4 });
  });

  it("finds a text with other ids and a text that the reference does not have", () => {
    const texts = new Map([
      ["query:q1", "two"],
      ["query:q3", "one"],
    ]);
    const result = compareTokens(REFERENCE, "aa", texts, encode);
    expect(result.compared).toBe(1);
    expect(result.problems).toEqual(["query:q1: ids differ (got 4 ids, the reference has 3)", "query:q3: not in the reference"]);
  });

  it("finds a tokenizer file that the reference does not have", () => {
    const result = compareTokens(REFERENCE, "bb", new Map([["query:q1", "one"]]), encode);
    expect(result.compared).toBe(0);
    expect(result.problems).toEqual(["the reference has no tokenizer file with the SHA-256 bb"]);
  });
});
