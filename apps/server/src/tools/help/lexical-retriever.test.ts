import { describe, expect, it } from "vitest";
import { type HelpArticle } from "./corpus.js";
import {
  DEFAULT_LEXICAL_PARAMS,
  LEXICAL_RETRIEVER_NAME,
  MIN_USER_TEXT_MATCH,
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

  it("removes a contraction of common words, with a straight and a curly apostrophe", () => {
    expect(tokenizeHelpText("I've, I'm, it's, we'll, I'd, you're, don't, can't, won't, wasn't, couldn't've")).toEqual([]);
    expect(tokenizeHelpText("My charger doesn\u2019t work, what\u2019s wrong?")).toEqual(
      tokenizeHelpText("My charger does not work, what is wrong?"),
    );
    expect(tokenizeHelpText("the courier's parcel, the couriers' parcel, 'send' it")).toEqual([
      "courier", "parcel", "courier", "parcel", "send",
    ]);
  });

  it("keeps a final ss and a short stem", () => {
    expect(tokenizeHelpText("address")).toEqual(["address"]);
    expect(tokenizeHelpText("addresses")).toEqual(["address"]);
    expect(tokenizeHelpText("sms bus red")).toEqual(["sms", "bus", "red"]);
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

describe("createLexicalHelpRetriever: the full sentence of the user", () => {
  const articles = [
    art("zorb-quix", "Zorb and quix", "The zorb comes with a quix."),
    art("blam-kort", "Blam and kort", "The blam comes with a kort."),
    art("vint-gamp", "Vint and gamp", "The vint comes with a gamp."),
  ];
  const retriever = createLexicalHelpRetriever(articles, { minScore: 0 });
  const find = async (text: string, userText?: boolean): Promise<readonly HelpSearchHit[]> =>
    await retriever.search(text, { limit: 3, signal: live(), ...(userText === undefined ? {} : { userText }) });

  it("keeps an article that has all words of the sentence", async () => {
    const plain = await find("What about the zorb and the quix?");
    expect(plain[0]!.score).toBeGreaterThanOrEqual(MIN_USER_TEXT_MATCH);
    expect(await find("What about the zorb and the quix?", true)).toEqual(plain);
  });

  it("removes an article that has only a small share of the words, also when no article has the other words", async () => {
    const sentence = "Can the zorb fly over my green garden tomorrow morning?";
    expect(idsOf(await find(sentence))).toEqual(["zorb-quix"]);
    expect(await find(sentence, true)).toEqual([]);
    expect(await find(sentence, false)).toEqual(await find(sentence));
  });

  it("uses the score, multiplied by the share of the different words", async () => {
    // The article has 2 of n different words. A word that comes 2 times counts 1 time.
    const score = (await find("zorb quix"))[0]!.score;
    const extra = ["fly", "green", "garden", "tomorrow", "morning", "window"];
    for (let n = 0; n <= extra.length; n += 1) {
      const text = ["zorb", "zorb", "quix", ...extra.slice(0, n)].join(" ");
      const keep = (score * 2) / (2 + n) >= MIN_USER_TEXT_MATCH;
      expect(idsOf(await find(text, true)), text).toEqual(keep ? ["zorb-quix"] : []);
    }
  });

  it("gives [] for a sentence with only stop words, and does not go below the minimum score", async () => {
    expect(await find("What can you do for me?", true)).toEqual([]);
    const strict = createLexicalHelpRetriever(articles, { minScore: 1000 });
    expect(await strict.search("zorb quix", { limit: 3, signal: live(), userText: true })).toEqual([]);
  });
});
