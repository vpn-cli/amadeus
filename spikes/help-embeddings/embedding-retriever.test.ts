// Tests of the embeddings retriever with a fake embed function. No model file and no network.
import { describe, expect, it } from "vitest";
import type { HelpArticle } from "../../apps/server/src/tools/help/corpus.js";
import { createEmbeddingHelpRetriever, rankArticles, type EmbedText } from "./embedding-retriever.js";
import { l2Normalize } from "./pooling.js";

const ARTICLES: HelpArticle[] = [
  { id: "b-refund", title: "Refund time", body: "x" },
  { id: "a-return", title: "Return window", body: "y" },
  { id: "c-cod", title: "Cash on delivery", body: "z" },
];
const unit = (...values: number[]): Float32Array => l2Normalize(new Float32Array(values));
const VECTORS = [unit(1, 0), unit(1, 0), unit(0, 1)];

/** A fake embed function: the vector of each query text is in a table. It records each text. */
function fakeEmbed(table: Record<string, Float32Array>): { readonly embed: EmbedText; readonly texts: string[] } {
  const texts: string[] = [];
  const embed: EmbedText = async (text) => {
    texts.push(text);
    const v = table[text];
    if (v === undefined) throw new Error(`no vector for ${text}`);
    return v;
  };
  return { embed, texts };
}

describe("rankArticles", () => {
  it("sorts by the cosine score, then by the article id", () => {
    const hits = rankArticles(unit(1, 0), ARTICLES, VECTORS);
    expect(hits.map((h) => h.article.id)).toEqual(["a-return", "b-refund", "c-cod"]);
    expect(hits[0]?.score).toBeCloseTo(1, 6);
    expect(hits[2]?.score).toBeCloseTo(0, 6);
  });

  it("throws when the counts do not agree", () => {
    expect(() => rankArticles(unit(1, 0), ARTICLES, VECTORS.slice(1))).toThrow(RangeError);
  });
});

describe("createEmbeddingHelpRetriever", () => {
  it("gives the hits with a score of minScore or more, with a limit", async () => {
    const fake = fakeEmbed({ "q: cash": unit(0.2, 1) });
    const retriever = createEmbeddingHelpRetriever({
      name: "fake",
      articles: ARTICLES,
      articleVectors: VECTORS,
      queryText: (q) => `q: ${q}`,
      embed: fake.embed,
      minScore: 0.5,
    });
    const signal = new AbortController().signal;
    const hits = await retriever.search("cash", { limit: 3, signal });
    expect(hits.map((h) => h.article.id)).toEqual(["c-cod"]);
    expect(fake.texts).toEqual(["q: cash"]);
    const one = await createEmbeddingHelpRetriever({
      name: "fake",
      articles: ARTICLES,
      articleVectors: VECTORS,
      queryText: (q) => `q: ${q}`,
      embed: fake.embed,
      minScore: -1,
    }).search("cash", { limit: 2, signal });
    expect(one.map((h) => h.article.id)).toEqual(["c-cod", "a-return"]);
  });

  it("gives [] when no score reaches minScore", async () => {
    const fake = fakeEmbed({ far: unit(-1, -1) });
    const retriever = createEmbeddingHelpRetriever({
      name: "fake",
      articles: ARTICLES,
      articleVectors: VECTORS,
      queryText: (q) => q,
      embed: fake.embed,
      minScore: 0,
    });
    expect(await retriever.search("far", { limit: 3, signal: new AbortController().signal })).toEqual([]);
  });

  it("rejects an aborted signal and does not call embed", async () => {
    const fake = fakeEmbed({});
    const retriever = createEmbeddingHelpRetriever({
      name: "fake",
      articles: ARTICLES,
      articleVectors: VECTORS,
      queryText: (q) => q,
      embed: fake.embed,
      minScore: 0,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(retriever.search("cash", { limit: 3, signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(fake.texts).toEqual([]);
  });

  it("rejects when the signal is aborted during the embed call", async () => {
    const controller = new AbortController();
    const embed: EmbedText = async () => {
      controller.abort();
      return unit(1, 0);
    };
    const retriever = createEmbeddingHelpRetriever({ name: "fake", articles: ARTICLES, articleVectors: VECTORS, queryText: (q) => q, embed, minScore: 0 });
    await expect(retriever.search("cash", { limit: 3, signal: controller.signal })).rejects.toThrow(/aborted/);
  });

  it("checks the options", async () => {
    const fake = fakeEmbed({ cash: unit(1, 0) });
    const base = { name: "fake", articles: ARTICLES, articleVectors: VECTORS, queryText: (q: string) => q, embed: fake.embed };
    expect(() => createEmbeddingHelpRetriever({ ...base, minScore: 2 })).toThrow(RangeError);
    expect(() => createEmbeddingHelpRetriever({ ...base, articleVectors: [], minScore: 0 })).toThrow(RangeError);
    const retriever = createEmbeddingHelpRetriever({ ...base, minScore: 0 });
    await expect(retriever.search("cash", { limit: 0, signal: new AbortController().signal })).rejects.toThrow(RangeError);
  });
});
