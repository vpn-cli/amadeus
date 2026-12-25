import { describe, expect, it } from "vitest";
import {
  formatHelpMs,
  formatHitRate,
  renderHelpSearchReport,
  renderHelpSearchSummary,
  scoreHelpQuery,
  summarizeHelpHits,
  summarizeHelpTimes,
  type HelpSearchReportInput,
} from "./report.js";

describe("scoreHelpQuery", () => {
  it("gives a hit at 1 only for the first result, and a hit at 3 for the first 3 results", () => {
    expect(scoreHelpQuery("a", ["a", "b"])).toEqual({ hitAt1: true, hitAt3: true });
    expect(scoreHelpQuery("a", ["b", "c", "a"])).toEqual({ hitAt1: false, hitAt3: true });
    expect(scoreHelpQuery("a", ["b", "c", "d", "a"])).toEqual({ hitAt1: false, hitAt3: false });
    expect(scoreHelpQuery("a", [])).toEqual({ hitAt1: false, hitAt3: false });
  });

  it("gives a hit for a query that expects none only when there is no result", () => {
    expect(scoreHelpQuery("none", [])).toEqual({ hitAt1: true, hitAt3: true });
    expect(scoreHelpQuery("none", ["a"])).toEqual({ hitAt1: false, hitAt3: false });
  });
});

describe("formatHitRate", () => {
  it("gives 1 decimal place and the counts", () => {
    expect(formatHitRate({ hits: 34, n: 40 })).toBe("85.0 % (34 of 40)");
    expect(formatHitRate({ hits: 1, n: 3 })).toBe("33.3 % (1 of 3)");
    expect(formatHitRate({ hits: 3, n: 3 })).toBe("100.0 % (3 of 3)");
    expect(formatHitRate({ hits: 0, n: 0 })).toBe("n/a (0 of 0)");
  });
});

describe("summarizeHelpTimes", () => {
  it("uses the nearest-rank method", () => {
    expect(summarizeHelpTimes([4, 1, 3, 2])).toEqual({ medianMs: 2, p90Ms: 4, n: 4 });
    expect(summarizeHelpTimes([10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual({ medianMs: 5, p90Ms: 9, n: 10 });
    expect(summarizeHelpTimes([])).toEqual({ medianMs: null, p90Ms: null, n: 0 });
  });

  it("does not change the input array", () => {
    const samples = [3, 1, 2];
    summarizeHelpTimes(samples);
    expect(samples).toEqual([3, 1, 2]);
  });
});

describe("formatHelpMs", () => {
  it("gives 3 decimal places, or n/a", () => {
    expect(formatHelpMs(0.0123456)).toBe("0.012");
    expect(formatHelpMs(0.25)).toBe("0.250");
    expect(formatHelpMs(null)).toBe("n/a");
  });
});

describe("summarizeHelpHits", () => {
  it("counts all queries, the queries that expect an article and the queries that expect none", () => {
    const summary = summarizeHelpHits([
      { id: "q01", expected: "a", got: ["a", "b"] },
      { id: "q02", expected: "a", got: ["b", "a"] },
      { id: "q03", expected: "b", got: [] },
      { id: "q04", expected: "none", got: [] },
      { id: "q05", expected: "none", got: ["c"] },
    ]);
    expect(summary.allAt1).toEqual({ hits: 2, n: 5 });
    expect(summary.allAt3).toEqual({ hits: 3, n: 5 });
    expect(summary.articleAt1).toEqual({ hits: 1, n: 3 });
    expect(summary.articleAt3).toEqual({ hits: 2, n: 3 });
    expect(summary.none).toEqual({ hits: 1, n: 2 });
    expect(summary.misses.map((m) => m.id)).toEqual(["q02", "q03", "q05"]);
  });
});

function sampleInput(misses: boolean): HelpSearchReportInput {
  const results = misses
    ? [
        { id: "q01", expected: "a", got: ["b", "a", "c"] },
        { id: "q02", expected: "none", got: [] },
        { id: "q03", expected: "b", got: [] },
      ]
    : [
        { id: "q01", expected: "a", got: ["a"] },
        { id: "q02", expected: "none", got: [] },
      ];
  return {
    corpusFile: "apps/server/config/help/articles.json",
    queryFile: "apps/server/config/help/queries.json",
    articleCount: 2,
    queryCount: results.length,
    retriever: { name: "bm25-lexical", k1: 1.2, b: 0.75, titleWeight: 3, minScore: 2.75 },
    hits: summarizeHelpHits(results),
    time: summarizeHelpTimes([0.5, 0.25]),
    repeats: 1,
    date: "2026-12-25",
    machine: "test machine",
  };
}

describe("renderHelpSearchSummary", () => {
  it("gives the 6 result lines, each with a line feed", () => {
    const text = renderHelpSearchSummary(sampleInput(true));
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").filter((l) => l !== "")).toEqual([
      "Help search: 2 articles, 3 queries (2 expect an article, 1 expect none), retriever bm25-lexical",
      "Hit rate at 1: 33.3 % (1 of 3), n = 3 queries",
      "Hit rate at 3: 66.7 % (2 of 3), n = 3 queries",
      "Queries that expect an article: hit rate at 1 0.0 % (0 of 2), hit rate at 3 50.0 % (1 of 2), n = 2 queries",
      "Queries that expect none: hit rate 100.0 % (1 of 1), n = 1 queries",
      "Retrieval time: median 0.250 ms, p90 0.500 ms, n = 2 searches",
    ]);
  });
});

describe("renderHelpSearchReport", () => {
  it("gives the 6 headings, the tables and a row for each miss at 1", () => {
    const text = renderHelpSearchReport(sampleInput(true));
    const lines = text.split("\n");
    expect(lines.filter((l) => /^#{1,2} /.test(l))).toEqual([
      "# Help search report",
      "## Data",
      "## Hit rate",
      "## Misses at 1",
      "## Retrieval time",
      "## Limits",
    ]);
    expect(lines).toContain("| All | 33.3 % (1 of 3) | 66.7 % (2 of 3) | 3 |");
    expect(lines).toContain("| Expect an article | 0.0 % (0 of 2) | 50.0 % (1 of 2) | 2 |");
    expect(lines).toContain("| Expect `none` | 100.0 % (1 of 1) | 100.0 % (1 of 1) | 1 |");
    expect(lines).toContain("| Query id | Expected | First 3 results |");
    expect(lines).toContain("| q01 | a | b, a, c |");
    expect(lines).toContain("| q03 | b | no result |");
    expect(lines).toContain("| 0.250 | 0.500 | 2 |");
    expect(lines).toContain("- Run date: 2026-12-25.");
    expect(lines).toContain("- Machine: test machine.");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  it("gives the line 'No query is a miss at 1.' when each query is a hit at 1", () => {
    const lines = renderHelpSearchReport(sampleInput(false)).split("\n");
    expect(lines).toContain("No query is a miss at 1.");
    expect(lines).not.toContain("| Query id | Expected | First 3 results |");
  });

  it("is ASCII text with LF only", () => {
    const bytes = Buffer.from(renderHelpSearchReport(sampleInput(true)), "utf8");
    expect(bytes.every((b) => b === 0x0a || (b >= 0x20 && b <= 0x7e))).toBe(true);
  });
});
