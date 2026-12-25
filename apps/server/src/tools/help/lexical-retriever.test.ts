import { describe, expect, it } from "vitest";
import { loadHelpCorpus, type HelpArticle } from "./corpus.js";
import {
  DEFAULT_LEXICAL_PARAMS,
  LEXICAL_RETRIEVER_NAME,
  createLexicalHelpRetriever,
  tokenizeHelpText,
} from "./lexical-retriever.js";
import type { HelpSearchHit } from "./retriever.js";

const live = (): AbortSignal => new AbortController().signal;
const art = (id: string, title: string, body: string): HelpArticle => ({ id, title, body });
const idsOf = (hits: readonly HelpSearchHit[]): string[] => hits.map((h) => h.article.id);

describe("tokenizeHelpText", () => {
  it("gives lower-case tokens and removes stop words", () => {
    expect(tokenizeHelpText("How do I ZORB the quix?")).toEqual(["zorb", "quix"]);
    expect(tokenizeHelpText("the a an is are my I you do does to of and how what can")).toEqual([]);
    expect(tokenizeHelpText("")).toEqual([]);
    expect(tokenizeHelpText("  ?! -- ")).toEqual([]);
  });

  it("divides the text at each character that is not a-z or 0-9", () => {
    const tokens = tokenizeHelpText("USB-C charger: 2-year warranty! Ref #A1b2, x_y.z");
    expect(tokens).toEqual(["usb", "c", "charger", "2", "year", "warranty", "ref", "a1b2", "x", "y", "z"]);
    for (const token of tokens) expect(token).toMatch(/^[a-z0-9]+$/);
  });

  it("removes a final s, es, ing or ed", () => {
    expect(tokenizeHelpText("refunds")).toEqual(tokenizeHelpText("refund"));
    expect(tokenizeHelpText("returns")).toEqual(tokenizeHelpText("return"));
    expect(tokenizeHelpText("returned returning")).toEqual(["return", "return"]);
    expect(tokenizeHelpText("boxes switches")).toEqual(["box", "switch"]);
    expect(tokenizeHelpText("charges")).toEqual(tokenizeHelpText("charge"));
  });

  it("keeps a final ss and a short stem", () => {
    expect(tokenizeHelpText("address")).toEqual(["address"]);
    expect(tokenizeHelpText("addresses")).toEqual(["address"]);
    expect(tokenizeHelpText("sms bus red")).toEqual(["sms", "bus", "red"]);
  });

  it("does not change a word with no final s, es, ing or ed", () => {
    expect(tokenizeHelpText("zorb quix blam")).toEqual(["zorb", "quix", "blam"]);
  });
});

describe("createLexicalHelpRetriever", () => {
  it("has the name and the params", () => {
    expect(LEXICAL_RETRIEVER_NAME).toBe("bm25-lexical");
    expect(DEFAULT_LEXICAL_PARAMS.k1).toBe(1.2);
    expect(DEFAULT_LEXICAL_PARAMS.b).toBe(0.75);
    expect(DEFAULT_LEXICAL_PARAMS.titleWeight).toBeGreaterThan(1);
    expect(DEFAULT_LEXICAL_PARAMS.minScore).toBeGreaterThanOrEqual(0);
    const retriever = createLexicalHelpRetriever([]);
    expect(retriever.name).toBe("bm25-lexical");
    expect(retriever.params).toEqual(DEFAULT_LEXICAL_PARAMS);
    expect(createLexicalHelpRetriever([], { minScore: 0 }).params).toEqual({ ...DEFAULT_LEXICAL_PARAMS, minScore: 0 });
  });

  it.each([
    { k1: 0 },
    { k1: -1 },
    { b: -0.1 },
    { b: 1.1 },
    { titleWeight: 0.5 },
    { minScore: -1 },
    { k1: Number.NaN },
  ])("throws a RangeError for %o", (params) => {
    expect(() => createLexicalHelpRetriever([], params)).toThrow(RangeError);
  });

  it("accepts the limits of the ranges", () => {
    expect(() => createLexicalHelpRetriever([], { b: 0, titleWeight: 1, minScore: 0 })).not.toThrow();
    expect(() => createLexicalHelpRetriever([], { b: 1 })).not.toThrow();
  });

  it("gives [] for each search of an empty article list", async () => {
    const retriever = createLexicalHelpRetriever([], { minScore: 0 });
    expect(await retriever.search("zorb quix", { limit: 3, signal: live() })).toEqual([]);
  });
});

describe("lexical search", () => {
  const small = [
    art("b-two", "Kort vint gamp", "plim trod wenk yuzo zorb"),
    art("a-one", "Kort vint gamp", "plim trod wenk yuzo zorb"),
    art("c-three", "Fendo garp holt", "jilk mopo narv zorb quix"),
  ];

  it("gives [] for an empty query, stop words only, and words that are not in the corpus", async () => {
    const retriever = createLexicalHelpRetriever(small, { minScore: 0 });
    for (const query of ["", "how do I do it", "zzqx vblorp kjwq"]) {
      expect(await retriever.search(query, { limit: 3, signal: live() }), query).toEqual([]);
    }
  });

  it("puts the lower id first when 2 articles have equal scores", async () => {
    const retriever = createLexicalHelpRetriever(small.slice(0, 2), { minScore: 0 });
    const hits = await retriever.search("wenk", { limit: 3, signal: live() });
    expect(idsOf(hits)).toEqual(["a-one", "b-two"]);
    expect(hits[0]!.score).toBe(hits[1]!.score);
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  it("gives scores in descending order, each more than 0, and obeys the limit", async () => {
    const retriever = createLexicalHelpRetriever(small, { minScore: 0 });
    const hits = await retriever.search("zorb quix plim", { limit: 3, signal: live() });
    expect(hits).toHaveLength(3);
    for (let i = 0; i < hits.length; i += 1) {
      expect(hits[i]!.score).toBeGreaterThan(0);
      if (i > 0) expect(hits[i - 1]!.score).toBeGreaterThanOrEqual(hits[i]!.score);
    }
    expect(await retriever.search("zorb quix plim", { limit: 1, signal: live() })).toHaveLength(1);
    expect(await retriever.search("zorb quix plim", { limit: 2, signal: live() })).toHaveLength(2);
  });

  it("puts a word in the title before the same word in the body", async () => {
    const retriever = createLexicalHelpRetriever(
      [art("in-body", "Plim kort vint", "blam trod wenk yuzo"), art("in-title", "Blam kort vint", "plim trod wenk yuzo")],
      { minScore: 0 },
    );
    const hits = await retriever.search("blam", { limit: 3, signal: live() });
    expect(idsOf(hits)).toEqual(["in-title", "in-body"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it("gives a rare word more weight than a word of each article", async () => {
    const retriever = createLexicalHelpRetriever(
      [
        art("a-zorb", "Kort vint gamp", "zorb plim trod wenk"),
        art("b-zorb", "Kort vint gamp", "zorb plim trod yuzo"),
        art("c-quix", "Kort vint gamp", "zorb quix trod wenk"),
      ],
      { minScore: 0 },
    );
    const hits = await retriever.search("zorb quix", { limit: 3, signal: live() });
    expect(idsOf(hits)[0]).toBe("c-quix");
  });

  it("gives the BM25 score with the title weight", async () => {
    const params = { k1: 1.2, b: 0.75, titleWeight: 2, minScore: 0 };
    const retriever = createLexicalHelpRetriever(
      [art("x-one", "Zorb kort", "plim trod"), art("x-two", "Gamp vint", "wenk yuzo jilk mopo")],
      params,
    );
    // x-one: tf(zorb) = 2 (title), len = 2 + 2 * 2 = 6. x-two: len = 4 + 2 * 2 = 8. avgLen = 7. N = 2, df = 1.
    const idf = Math.log(1 + (2 - 1 + 0.5) / (1 + 0.5));
    const expected = (idf * 2 * (1.2 + 1)) / (2 + 1.2 * (1 - 0.75 + (0.75 * 6) / 7));
    const hits = await retriever.search("zorb zorb", { limit: 3, signal: live() });
    expect(idsOf(hits)).toEqual(["x-one"]);
    expect(hits[0]!.score).toBeCloseTo(expected, 12);
  });

  it("gives [] with a minimum score of 1000", async () => {
    const retriever = createLexicalHelpRetriever(small, { minScore: 1000 });
    for (const query of ["zorb", "zorb quix", "kort vint gamp plim trod wenk yuzo zorb"]) {
      expect(await retriever.search(query, { limit: 3, signal: live() })).toEqual([]);
    }
  });

  it("removes the hits below the minimum score", async () => {
    const all = await createLexicalHelpRetriever(small, { minScore: 0 }).search("zorb quix", {
      limit: 3,
      signal: live(),
    });
    expect(all.length).toBeGreaterThan(1);
    const cut = (all[0]!.score + all[1]!.score) / 2;
    const kept = await createLexicalHelpRetriever(small, { minScore: cut }).search("zorb quix", {
      limit: 3,
      signal: live(),
    });
    expect(idsOf(kept)).toEqual([all[0]!.article.id]);
  });

  it("rejects with an Error that contains aborted when the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const retriever = createLexicalHelpRetriever(small, { minScore: 0 });
    const promise = retriever.search("zorb", { limit: 3, signal: controller.signal });
    await expect(promise).rejects.toBeInstanceOf(Error);
    await expect(retriever.search("zorb", { limit: 3, signal: controller.signal })).rejects.toThrow(/aborted/);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects with a RangeError for the limit %d", async (limit) => {
    const retriever = createLexicalHelpRetriever(small, { minScore: 0 });
    await expect(retriever.search("zorb", { limit, signal: live() })).rejects.toBeInstanceOf(RangeError);
  });

  it("gives equal results for equal input and does not change the articles", async () => {
    const before = structuredClone(small);
    const retriever = createLexicalHelpRetriever(small, { minScore: 0 });
    const first = await retriever.search("zorb quix plim", { limit: 3, signal: live() });
    const second = await retriever.search("zorb quix plim", { limit: 3, signal: live() });
    expect(second).toEqual(first);
    expect(small).toEqual(before);
  });
});

describe("lexical search of the committed corpus", () => {
  const corpus = loadHelpCorpus();

  it("finds each article of the committed corpus by its full text", async () => {
    const retriever = createLexicalHelpRetriever(corpus.articles);
    for (const a of corpus.articles) {
      const hits = await retriever.search(`${a.title} ${a.body}`, { limit: 3, signal: live() });
      expect(idsOf(hits), a.id).toContain(a.id);
      expect(hits[0]?.article.id, a.id).toBe(a.id);
    }
  });

  it("gives [] for a query with no word of the corpus, with the default params", async () => {
    const retriever = createLexicalHelpRetriever(corpus.articles);
    expect(await retriever.search("zzqx vblorp kjwq", { limit: 3, signal: live() })).toEqual([]);
  });
});
