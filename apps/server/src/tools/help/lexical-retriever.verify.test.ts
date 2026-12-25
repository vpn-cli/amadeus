import { describe, expect, it } from "vitest";
import { loadHelpCorpus, type HelpArticle } from "./corpus.js";
import {
  createLexicalHelpRetriever,
  DEFAULT_LEXICAL_PARAMS,
  LEXICAL_RETRIEVER_NAME,
  tokenizeHelpText,
} from "./lexical-retriever.js";
import { loadHelpQuerySet } from "./query-set.js";
import type { HelpRetriever, HelpSearchHit } from "./retriever.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S2). Do not change it.

const signal = (): AbortSignal => new AbortController().signal;
const article = (id: string, title: string, body: string): HelpArticle => ({ id, title, body });
const ids = (hits: readonly HelpSearchHit[]): string[] => hits.map((h) => h.article.id);

function expectWellFormed(hits: readonly HelpSearchHit[], limit: number): void {
  expect(hits.length).toBeLessThanOrEqual(limit);
  expect(new Set(ids(hits)).size).toBe(hits.length);
  for (let i = 0; i < hits.length; i += 1) {
    expect(hits[i]!.score).toBeGreaterThan(0);
    if (i > 0) {
      const prev = hits[i - 1]!;
      const cur = hits[i]!;
      expect(prev.score > cur.score || (prev.score === cur.score && prev.article.id < cur.article.id)).toBe(
        true,
      );
    }
  }
}

describe("verify S2: tokenizeHelpText", () => {
  it("gives lower-case tokens without stop words", () => {
    expect(tokenizeHelpText("How do I ZORB the quix?")).toEqual(["zorb", "quix"]);
    expect(tokenizeHelpText("the a an is are my I you do does to of and how what can")).toEqual([]);
    expect(tokenizeHelpText("")).toEqual([]);
  });

  it("each token matches ^[a-z0-9]+$", () => {
    for (const token of tokenizeHelpText("USB-C charger: 2-year warranty! Ref #A1b2, x_y.z")) {
      expect(token).toMatch(/^[a-z0-9]+$/);
    }
  });

  it("gives the same tokens for a word with and without a final s", () => {
    expect(tokenizeHelpText("refunds")).toEqual(tokenizeHelpText("refund"));
    expect(tokenizeHelpText("returns")).toEqual(tokenizeHelpText("return"));
    expect(tokenizeHelpText("refunds")).toHaveLength(1);
  });

  it("does not change a token of 3 or more characters with no final s, es, ing or ed", () => {
    expect(tokenizeHelpText("zorb quix blam")).toEqual(["zorb", "quix", "blam"]);
  });
});

describe("verify S2: createLexicalHelpRetriever", () => {
  it("has the name and the default params of the plan", () => {
    expect(LEXICAL_RETRIEVER_NAME).toBe("bm25-lexical");
    expect(createLexicalHelpRetriever([]).name).toBe("bm25-lexical");
    expect(DEFAULT_LEXICAL_PARAMS.k1).toBe(1.2);
    expect(DEFAULT_LEXICAL_PARAMS.b).toBe(0.75);
    expect(DEFAULT_LEXICAL_PARAMS.titleWeight).toBeGreaterThan(1);
    expect(DEFAULT_LEXICAL_PARAMS.minScore).toBeGreaterThanOrEqual(0);
    expect(createLexicalHelpRetriever([]).params).toEqual(DEFAULT_LEXICAL_PARAMS);
    expect(createLexicalHelpRetriever([], { minScore: 0 }).params).toEqual({
      ...DEFAULT_LEXICAL_PARAMS,
      minScore: 0,
    });
    expect(createLexicalHelpRetriever([], { k1: 2, titleWeight: 3 }).params).toEqual({
      ...DEFAULT_LEXICAL_PARAMS,
      k1: 2,
      titleWeight: 3,
    });
  });

  it.each([
    ["k1 0", { k1: 0 }],
    ["b -0.1", { b: -0.1 }],
    ["b 1.1", { b: 1.1 }],
    ["titleWeight 0.5", { titleWeight: 0.5 }],
    ["minScore -1", { minScore: -1 }],
  ])("throws a RangeError for %s", (_label, params) => {
    expect(() => createLexicalHelpRetriever([], params)).toThrow(RangeError);
  });

  it("an empty article list gives [] for each search", async () => {
    expect(await createLexicalHelpRetriever([]).search("zorb", { limit: 3, signal: signal() })).toEqual([]);
  });
});

describe("verify S2: search", () => {
  const corpus = [
    article("b-two", "Kort vint gamp", "plim trod wenk yuzo zorb"),
    article("a-one", "Kort vint gamp", "plim trod wenk yuzo zorb"),
    article("c-three", "Fendo garp holt", "jilk mopo narv zorb quix"),
  ];

  it("gives [] for an empty query, a query of stop words and a query with no word of the corpus", async () => {
    const retriever = createLexicalHelpRetriever(corpus, { minScore: 0 });
    for (const query of ["", "   ", "the a an is are my I you do does to of and how what can", "zzqx vblorp kjwq"]) {
      expect(await retriever.search(query, { limit: 3, signal: signal() }), query).toEqual([]);
    }
  });

  it("gives equal scores to equal articles, and the lower id is first", async () => {
    const retriever = createLexicalHelpRetriever(corpus.slice(0, 2), { minScore: 0 });
    const hits = await retriever.search("trod", { limit: 3, signal: signal() });
    expect(ids(hits)).toEqual(["a-one", "b-two"]);
    expect(hits[0]!.score).toBe(hits[1]!.score);
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  it("gives scores in descending order, each above 0, and limit 1 gives 1 hit at most", async () => {
    const retriever = createLexicalHelpRetriever(corpus, { minScore: 0 });
    const hits = await retriever.search("zorb quix plim", { limit: 3, signal: signal() });
    expect(hits.length).toBeGreaterThan(0);
    expectWellFormed(hits, 3);
    expect(await retriever.search("zorb quix plim", { limit: 1, signal: signal() })).toHaveLength(1);
  });

  it("puts an article with the word in the title before an article with the word in the body", async () => {
    const retriever = createLexicalHelpRetriever(
      [
        article("body-blam", "Plim kort vint", "blam trod wenk yuzo"),
        article("title-blam", "Blam kort vint", "plim trod wenk yuzo"),
      ],
      { minScore: 0 },
    );
    const hits = await retriever.search("blam", { limit: 3, signal: signal() });
    expect(ids(hits)).toEqual(["title-blam", "body-blam"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it("puts the article with the rare word first", async () => {
    const retriever = createLexicalHelpRetriever(
      [
        article("a-zorb", "Kort vint gamp", "zorb plim trod wenk"),
        article("b-zorb", "Kort vint gamp", "zorb plim trod yuzo"),
        article("c-quix", "Kort vint gamp", "zorb quix trod wenk"),
      ],
      { minScore: 0 },
    );
    const hits = await retriever.search("zorb quix", { limit: 3, signal: signal() });
    expect(hits[0]!.article.id).toBe("c-quix");
    expect(hits).toHaveLength(3);
  });

  it("gives the BM25 score of the plan, and a repeated query token counts 1 time", async () => {
    const params = { k1: 1.2, b: 0.75, titleWeight: 2, minScore: 0 };
    const docs = [
      article("d-one", "Kort vint", "zorb zorb plim"),
      article("d-two", "Zorb gamp", "quix trod wenk yuzo"),
      article("d-three", "Fendo garp", "holt jilk mopo"),
    ];
    const tokenized = docs.map((d) => ({ title: tokenizeHelpText(d.title), body: tokenizeHelpText(d.body) }));
    const len = tokenized.map((t) => t.body.length + params.titleWeight * t.title.length);
    const avgLen = len.reduce((a, b) => a + b, 0) / len.length;
    const tf = (t: string, i: number): number =>
      tokenized[i]!.body.filter((x) => x === t).length +
      params.titleWeight * tokenized[i]!.title.filter((x) => x === t).length;
    const score = (queryTokens: string[], i: number): number => {
      let sum = 0;
      for (const t of new Set(queryTokens)) {
        const df = docs.filter((_, j) => tf(t, j) > 0).length;
        const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
        const f = tf(t, i);
        sum += (idf * f * (params.k1 + 1)) / (f + params.k1 * (1 - params.b + (params.b * len[i]!) / avgLen));
      }
      return sum;
    };
    const retriever = createLexicalHelpRetriever(docs, params);
    const hits = await retriever.search("zorb zorb quix", { limit: 3, signal: signal() });
    const qt = tokenizeHelpText("zorb quix");
    const expected = docs
      .map((d, i) => ({ id: d.id, score: score(qt, i) }))
      .filter((e) => e.score > 0)
      .sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1));
    expect(ids(hits)).toEqual(expected.map((e) => e.id));
    hits.forEach((hit, i) => expect(hit.score).toBeCloseTo(expected[i]!.score, 9));
  });

  it("minScore 1000 gives [] for each search", async () => {
    const retriever = createLexicalHelpRetriever(corpus, { minScore: 1000 });
    for (const query of ["zorb", "zorb quix", "plim trod wenk yuzo zorb kort vint gamp"]) {
      expect(await retriever.search(query, { limit: 3, signal: signal() })).toEqual([]);
    }
  });

  it("rejects with an Error that contains aborted for an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const retriever = createLexicalHelpRetriever(corpus, { minScore: 0 });
    await expect(retriever.search("zorb", { limit: 3, signal: controller.signal })).rejects.toThrow(/aborted/);
    await expect(retriever.search("zorb", { limit: 3, signal: controller.signal })).rejects.toBeInstanceOf(Error);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects with a RangeError for the limit %d", async (limit) => {
    const retriever = createLexicalHelpRetriever(corpus, { minScore: 0 });
    await expect(retriever.search("zorb", { limit, signal: signal() })).rejects.toBeInstanceOf(RangeError);
  });

  it("gives equal results for equal input and does not change the articles", async () => {
    const before = structuredClone(corpus);
    const retriever = createLexicalHelpRetriever(corpus, { minScore: 0 });
    const first = await retriever.search("zorb quix", { limit: 3, signal: signal() });
    const second = await retriever.search("zorb quix", { limit: 3, signal: signal() });
    expect(second).toEqual(first);
    expect(corpus).toEqual(before);
  });
});

describe("verify S2: the committed corpus and query set", () => {
  const corpus = loadHelpCorpus();

  it("finds each article as the first result for its full text, with the default params", async () => {
    const retriever = createLexicalHelpRetriever(corpus.articles);
    for (const a of corpus.articles) {
      const hits = await retriever.search(`${a.title} ${a.body}`, { limit: 3, signal: signal() });
      expect(ids(hits), a.id).toContain(a.id);
      expect(hits[0]?.article.id, a.id).toBe(a.id);
    }
  });

  it("gives well-formed and equal lists from 2 retriever objects for each committed query", async () => {
    const one: HelpRetriever = createLexicalHelpRetriever(corpus.articles);
    const two: HelpRetriever = createLexicalHelpRetriever(corpus.articles);
    for (const q of loadHelpQuerySet(corpus).queries) {
      for (const limit of [1, 3]) {
        const a = await one.search(q.query, { limit, signal: signal() });
        const b = await two.search(q.query, { limit, signal: signal() });
        expectWellFormed(a, limit);
        expect(ids(b), q.id).toEqual(ids(a));
        for (const hit of a) {
          expect(hit.score).toBeGreaterThanOrEqual(DEFAULT_LEXICAL_PARAMS.minScore);
        }
      }
    }
  });

  it("gives [] for a query with no word of the corpus", async () => {
    const retriever = createLexicalHelpRetriever(corpus.articles);
    expect(await retriever.search("zzqx vblorp kjwq", { limit: 3, signal: signal() })).toEqual([]);
  });
});
