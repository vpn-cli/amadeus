import { describe, expect, it } from "vitest";
import { loadHelpCorpus } from "../src/tools/help/corpus.js";
import { createLexicalHelpRetriever } from "../src/tools/help/lexical-retriever.js";
import { createSearchHelpTool } from "../src/tools/search-help.js";
import { selectSecondSearchRule, type SecondSearchCounts } from "./help-search/second-search.js";
import { HELP_PAIR_HALVES } from "./help-search/user-text-pairs.js";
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

  // The counts of the 2 tables in docs/help-search.md, section "Rule of the second search".
  it.each([
    ["select", [32, 30, 40], [14, 12, 39], [23, 8], [5, 7]],
    ["held-out", [36, 33, 38], [15, 13, 37], [26, 12], [5, 11]],
  ] as const)("has the counts of the doc for the half %s", async (half, before, after, secondBefore, secondAfter) => {
    const rows = await measureSecondSearch(corpus, half);
    const server = rows.find((r) => r.rule.label === SERVER_RULE)!;
    const tool = ({ counts: c }: (typeof rows)[number]): number[] => [c.wrong, c.wrongNone, c.good];
    const second = ({ second: c }: (typeof rows)[number]): number[] => [c.wrong, c.good];
    expect([tool(rows[0]!), tool(server)]).toEqual([before, after]);
    expect([second(rows[0]!), second(server)]).toEqual([secondBefore, secondAfter]);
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
