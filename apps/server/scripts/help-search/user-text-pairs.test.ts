import { describe, expect, it } from "vitest";
import { loadHelpCorpus, normalizeHelpText } from "../../src/tools/help/corpus.js";
import { HELP_EXPECTED_NONE, loadHelpQuerySet } from "../../src/tools/help/query-set.js";
import { HELP_PAIR_HALVES, loadHelpUserTextPairs, parseHelpUserTextPairs } from "./user-text-pairs.js";

const corpus = loadHelpCorpus();
const pairs = loadHelpUserTextPairs(corpus);

const GOOD = { id: "p001", half: "select", query: "points", userText: "Do I get points?", expected: HELP_EXPECTED_NONE };
const setOf = (...items: unknown[]) => ({ version: 1, demoData: true, note: "never training data", pairs: items });

describe("the committed pairs of a model query and a user text", () => {
  it.each(HELP_PAIR_HALVES)("the half %s has 2 pairs for each article and 40 pairs with no article", (half) => {
    const expected = pairs.filter((p) => p.half === half).map((p) => p.expected);
    for (const { id } of corpus.articles) {
      expect(expected.filter((e) => e === id), id).toHaveLength(2);
    }
    expect(expected.filter((e) => e === HELP_EXPECTED_NONE)).toHaveLength(40);
  });

  it("copies no query of queries.json and no title of an article", () => {
    const queries = new Set(loadHelpQuerySet(corpus).queries.map((q) => normalizeHelpText(q.query)));
    const titles = corpus.articles.map((a) => normalizeHelpText(a.title));
    for (const { id, userText } of pairs) {
      const text = normalizeHelpText(userText);
      expect(queries.has(text), id).toBe(false);
      expect(titles.some((title) => text.includes(title)), id).toBe(false);
    }
  });
});

describe("parseHelpUserTextPairs", () => {
  it("accepts a valid pair", () => {
    expect(parseHelpUserTextPairs(setOf(GOOD), corpus)).toEqual([GOOD]);
  });

  it.each([
    ["an unknown article", setOf({ ...GOOD, expected: "loyalty-points" })],
    ["an unknown half", setOf({ ...GOOD, half: "train" })],
    ["a second equal id", setOf(GOOD, { ...GOOD, userText: "Is there a loyalty program?" })],
    ["a second equal user text", setOf(GOOD, { ...GOOD, id: "p002", userText: "do I get points" })],
    ["no pairs", setOf()],
    ["a note that permits training", { ...setOf(GOOD), note: "demo data" }],
  ])("throws for %s", (_label, value) => {
    expect(() => parseHelpUserTextPairs(value, corpus)).toThrow(/help user text pairs are not valid/);
  });
});
