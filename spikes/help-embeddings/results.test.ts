// Tests of the hit section and the text of out/results.md. No model file and no network.
import { describe, expect, it } from "vitest";
import { hitSection, mcnemarExactP, mib, pairedAt1, renderResults, type VariantResult } from "./results.js";
import type { RankedQuery } from "./threshold.js";

const QUERIES: RankedQuery[] = [
  { id: "q1", expected: "a", ranked: [{ id: "a", score: 0.8 }, { id: "b", score: 0.4 }] },
  { id: "q2", expected: "b", ranked: [{ id: "a", score: 0.6 }, { id: "b", score: 0.5 }] },
  { id: "q3", expected: "none", ranked: [{ id: "c", score: 0.3 }] },
];

function fakeRun(): VariantResult {
  const section = hitSection(QUERIES, [0, 0.31, 0.55], -1);
  const time = { medianMs: 4.5, p90Ms: 6.25, n: 6 };
  return {
    version: 1,
    variant: "fake-model",
    modelName: "Fake model",
    licence: "MIT",
    onnxFile: "x/y/model.onnx",
    onnxBytes: 1234,
    onnxSha256: "aa",
    pooling: "mean",
    queryPrefix: "",
    date: "2026-12-25",
    machine: "test machine",
    repeats: 2,
    queryCount: 3,
    articleCount: 3,
    parity: { compared: 6, longestTokens: 9 },
    lexical: {
      name: "bm25-lexical",
      serverParams: { minScore: 2.75, titleWeight: 3, hits: section.selected.hits },
      section,
      time: { medianMs: 0.01, p90Ms: 0.02, n: 6 },
    },
    section,
    searchTime: time,
    inferenceTime: { medianMs: 4, p90Ms: 6, n: 6 },
    sessionCreateMs: 812.25,
    indexMs: 100,
    memory: {
      rssBeforeRuntimeMiB: 100,
      rssAfterRuntimeMiB: 104.2,
      rssAfterSessionMiB: 150,
      rssAfterIndexMiB: 160.3,
      rssAfterQueriesMiB: 161,
      peakRssMiB: 170.5,
    },
  };
}

describe("hitSection", () => {
  it("gives the hits with no minimum, with the selected minimum and with leave-one-out", () => {
    const section = hitSection(QUERIES, [0, 0.31, 0.55], -1);
    expect(section.noMinimum.allAt1).toEqual({ hits: 1, n: 3 });
    expect(section.noMinimum.none).toEqual({ hits: 0, n: 1 });
    expect(section.selected.minScore).toBe(0.31);
    expect(section.selected.hits.allAt1).toEqual({ hits: 2, n: 3 });
    expect(section.selected.hits.allAt3).toEqual({ hits: 3, n: 3 });
    expect(section.leaveOneOut.hits.allAt1).toEqual({ hits: 1, n: 3 });
    expect([section.leaveOneOut.minScoreLow, section.leaveOneOut.minScoreHigh]).toEqual([0, 0.31]);
  });
});

describe("renderResults", () => {
  it("writes the hit rates, the times with n, the memory and the tokenizer check", () => {
    const text = renderResults([fakeRun()]);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain("| fake-model | none | 33.3 % (1 of 3) | 66.7 % (2 of 3) | 50.0 % (1 of 2) | 100.0 % (2 of 2) | 0.0 % (0 of 1) |");
    expect(text).toContain("| fake-model | 0.31 (selected with all queries) | 66.7 % (2 of 3) | 100.0 % (3 of 3) |");
    expect(text).toContain("| fake-model | leave-one-out (0.00 to 0.31) |");
    expect(text).toContain("| bm25-lexical | 2.75 (server value) |");
    expect(text).toContain("| fake-model | 4.500 | 6.250 | 6 | 4.000 | 6.000 | 4.490 |");
    expect(text).toContain("| bm25-lexical (run of fake-model) | 0.010 | 0.020 | 6 | n/a | n/a | 0 |");
    expect(text).toContain("| fake-model | 1234 | 812.3 | 100.0 | 4.2 | 56.1 | 170.5 |");
    expect(text).toContain("- fake-model: 6 texts have the same ids as reference/tokens-reference.json. The longest text has 9 tokens.");
  });

  it("writes the paired comparison at 1 when the query ids are given", () => {
    expect(renderResults([fakeRun()])).not.toContain("## Paired comparison at 1");
    const text = renderResults([fakeRun()], ["q1", "q2", "q3"]);
    expect(text).toContain("## Paired comparison at 1");
    // The fake run uses the same section for both retrievers, so each query is in Both or Neither.
    expect(text).toContain("| fake-model | 0 | 0 | 1 | 2 | 1.0000 | 3 |");
  });

  it("writes a short text when there is no run", () => {
    expect(renderResults([])).toBe("# Help embeddings spike: results\n\nNo run.\n");
  });
});

describe("mib", () => {
  it("changes bytes to MiB with 1 decimal place", () => {
    expect(mib(1024 * 1024)).toBe(1);
    expect(mib(1.25 * 1024 * 1024)).toBe(1.3);
  });
});

describe("pairedAt1 and mcnemarExactP", () => {
  it("counts the hits at 1 of each retriever from the misses", () => {
    const ids = ["q1", "q2", "q3", "q4"];
    // q1: both hit. q2: first only. q3: second only. q4: neither.
    const count = pairedAt1(ids, [{ id: "q3" }, { id: "q4" }], [{ id: "q2" }, { id: "q4" }]);
    expect(count).toMatchObject({ onlyFirst: 1, onlySecond: 1, both: 1, neither: 1 });
    expect(count.p).toBe(1);
  });

  it("gives the exact two-sided binomial p-value", () => {
    expect(mcnemarExactP(0, 0)).toBe(1);
    expect(mcnemarExactP(0, 10)).toBeCloseTo(2 / 1024, 12);
    expect(mcnemarExactP(10, 0)).toBeCloseTo(2 / 1024, 12);
    // b = 1, c = 9: 2 * (1 + 10) / 1024.
    expect(mcnemarExactP(1, 9)).toBeCloseTo(22 / 1024, 12);
    expect(mcnemarExactP(5, 5)).toBe(1);
  });
});
