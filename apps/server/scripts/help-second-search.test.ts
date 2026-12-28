import { describe, expect, it } from "vitest";
import { loadHelpCorpus } from "../src/tools/help/corpus.js";
import { createLexicalHelpRetriever } from "../src/tools/help/lexical-retriever.js";
import { createSearchHelpTool } from "../src/tools/search-help.js";
import { selectSecondSearchRule, type SecondSearchCounts } from "./help-search/second-search.js";
import { HELP_PAIR_HALVES, loadHelpUserTextPairs } from "./help-search/user-text-pairs.js";
import { loadHelpQuerySet } from "../src/tools/help/query-set.js";
import { SERVER_RULE, measureSecondSearch, selectRow } from "./help-second-search.js";

const corpus = loadHelpCorpus();
const row = (wrong: number, good: number): { counts: SecondSearchCounts } => ({
  counts: { wrong, wrongNone: wrong, noneN: 40, good, goodN: 42 },
});

describe("selectSecondSearchRule", () => {
  it("takes the fewest wrong results with a loss of at most 1 good pair in 20", () => {
    const rows = [row(30, 40), row(20, 39), row(15, 38), row(5, 37)];
    expect(selectSecondSearchRule(rows)).toBe(rows[2]);
  });

  it("takes the most good pairs, then the first row, for equal wrong results", () => {
    const rows = [row(30, 40), row(15, 38), row(15, 39), row(15, 39)];
    expect(selectSecondSearchRule(rows)).toBe(rows[2]);
  });

  it("keeps the present rule if no rule is better", () => {
    const rows = [row(30, 40), row(30, 40), row(0, 10)];
    expect(selectSecondSearchRule(rows)).toBe(rows[0]);
  });
});

describe("the rule of the second help search", () => {
  it("is the selected rule of the half select", async () => {
    expect(selectRow(await measureSecondSearch(corpus, "select")).rule.label).toBe(SERVER_RULE);
  });

  // The counts in docs/help-search.md, section "Rule of the second search": the tool, then the second search
  // only, then each user text alone.
  it.each([
    ["select", [32, 30, 40], [14, 12, 39], [23, 8, 31, 40], [5, 7, 10, 33]],
    ["held-out", [36, 33, 38], [15, 13, 37], [26, 12, 36, 38], [5, 11, 11, 35]],
  ] as const)("has the counts of the doc for the half %s", async (half, before, after, secondBefore, secondAfter) => {
    const rows = await measureSecondSearch(corpus, half);
    const server = rows.find((r) => r.rule.label === SERVER_RULE)!;
    const tool = ({ counts: c }: (typeof rows)[number]): number[] => [c.wrong, c.wrongNone, c.good];
    const second = ({ second: c, alone }: (typeof rows)[number]): number[] => [c.wrong, c.good, alone.wrong, alone.good];
    expect([tool(rows[0]!), tool(server)]).toEqual([before, after]);
    expect([second(rows[0]!), second(server)]).toEqual([secondBefore, secondAfter]);
  });

  it("gives the same articles for a user text with contractions", async () => {
    const contractions: readonly (readonly [RegExp, string])[] = [
      [/\b(do|did|does|was|has) not\b/g, "$1n't"],
      [/\bcannot\b/g, "can't"],
      [/\bI am\b/g, "I'm"],
      [/\bI have\b/g, "I've"],
      [/\bI (will|would)\b/g, "I'll"],
      [/\b(It|What) is\b/g, "$1's"],
    ];
    const retriever = createLexicalHelpRetriever(corpus.articles);
    const options = { limit: 3, signal: new AbortController().signal, userText: true };
    let changed = 0;
    for (const { id, userText } of loadHelpUserTextPairs(corpus)) {
      const spoken = contractions.reduce((text, [from, to]) => text.replace(from, to), userText);
      if (spoken === userText) continue;
      changed += 1;
      expect(await retriever.search(spoken, options), id).toEqual(await retriever.search(userText, options));
    }
    expect(changed).toBeGreaterThan(10);
  });

  // The count of queries.json in docs/help-search.md: each query as the text of the user, with no first search.
  it("has the counts of the doc for the 50 queries of queries.json", async () => {
    const retriever = createLexicalHelpRetriever(corpus.articles);
    const good = [0, 0];
    const wrongNone = [0, 0];
    for (const { query, expected } of loadHelpQuerySet(corpus).queries) {
      for (const [i, userText] of [false, true].entries()) {
        const hits = await retriever.search(query, { limit: 3, signal: new AbortController().signal, userText });
        if (expected !== "none") good[i]! += hits.some((hit) => hit.article.id === expected) ? 1 : 0;
        else wrongNone[i]! += hits.length > 0 ? 1 : 0;
      }
    }
    expect({ good, wrongNone }).toEqual({ good: [30, 23], wrongNone: [1, 0] });
  });

  it.each(HELP_PAIR_HALVES)("gives the results of the tool search_help for each pair of the half %s", async (half) => {
    const server = (await measureSecondSearch(corpus, half)).find((r) => r.rule.label === SERVER_RULE)!;
    const tool = createSearchHelpTool(createLexicalHelpRetriever(corpus.articles));
    const ctx = { sessionId: "s-second-search", timezone: "UTC", signal: new AbortController().signal };
    for (const { pair, got } of server.tool) {
      const result = (await tool.run({ query: pair.query }, ctx, pair.userText)) as {
        found: boolean;
        articles?: { ref: string }[];
      };
      expect((result.articles ?? []).map((a) => a.ref), pair.id).toEqual(got);
      expect(result.found, pair.id).toBe(got.length > 0);
    }
  });
});
