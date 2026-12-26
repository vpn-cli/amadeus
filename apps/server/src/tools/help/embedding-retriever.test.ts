// Locked test of subtask S4 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The embeddings help retriever with a fake EmbeddingsAdapter: no model, no runtime package, no network.
import { describe, expect, it } from "vitest";
import type { EmbeddingsAdapter } from "../../adapters/types.js";
import type { HelpArticle } from "./corpus.js";
import {
  createEmbeddingHelpRetriever,
  DEFAULT_EMBEDDING_MIN_SCORE,
  helpPassageText,
  rankHelpArticles,
} from "./embedding-retriever.js";
import type { HelpSearchHit } from "./retriever.js";

const live = (): AbortSignal => new AbortController().signal;
const art = (id: string, title: string, body: string): HelpArticle => ({ id, title, body });
const idsOf = (hits: readonly HelpSearchHit[]): string[] => hits.map((h) => h.article.id);

const ARTICLES: readonly HelpArticle[] = [
  art("a-ship", "Shipping", "Orders ship in 2 days."),
  art("b-refund", "Refunds", "A refund takes 5 days."),
  art("c-pay", "Payment", "We take cards."),
  art("d-pass", "Password", "Reset it on the login page."),
];

/** A unit vector of dimension 4 with the values a, b, c and d (normalized). */
function unit(values: readonly number[]): Float32Array {
  const norm = Math.sqrt(values.reduce((acc, v) => acc + v * v, 0));
  return Float32Array.from(values, (v) => v / norm);
}

interface EmbedCall {
  readonly text: string;
  readonly kind: "query" | "passage";
  readonly signal: AbortSignal;
}

interface FakeAdapter extends EmbeddingsAdapter {
  readonly calls: EmbedCall[];
}

/**
 * A fake adapter. Each passage of ARTICLES gets its own axis. A query gets the vector of `queries`,
 * or the zero-score vector [0, 0, 0, 0] normalized to a fifth axis when the query is unknown.
 */
function fakeAdapter(
  options: {
    name?: string;
    queries?: Readonly<Record<string, readonly number[]>>;
    embed?: (call: EmbedCall) => Promise<Float32Array>;
    dimension?: number;
  } = {},
): FakeAdapter {
  const calls: EmbedCall[] = [];
  const dimension = options.dimension ?? 5;
  return {
    name: options.name ?? "fake-embeddings",
    dimension,
    calls,
    async embed(text, kind, signal): Promise<Float32Array> {
      const call = { text, kind, signal };
      calls.push(call);
      if (options.embed !== undefined) return await options.embed(call);
      if (kind === "passage") {
        const index = ARTICLES.findIndex((a) => helpPassageText(a) === text);
        const v = new Array<number>(dimension).fill(0);
        v[index >= 0 ? index : dimension - 1] = 1;
        return Float32Array.from(v);
      }
      const q = options.queries?.[text];
      if (q !== undefined) return unit(q);
      const v = new Array<number>(dimension).fill(0);
      v[dimension - 1] = 1;
      return Float32Array.from(v);
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("helpPassageText and rankHelpArticles", () => {
  it("gives the title, a full stop, a space and the body", () => {
    expect(helpPassageText({ title: "Shipping", body: "Orders ship in 2 days." })).toBe("Shipping. Orders ship in 2 days.");
  });

  it("ranks by the dot product, the best first, and equal scores by ascending article id", () => {
    const vectors = [unit([1, 0, 0, 0, 0]), unit([0, 1, 0, 0, 0]), unit([1, 0, 0, 0, 0]), unit([0, 0, 0, 1, 0])];
    const hits = rankHelpArticles(unit([1, 0.5, 0, 0, 0]), [ARTICLES[2]!, ARTICLES[1]!, ARTICLES[0]!, ARTICLES[3]!], vectors);
    expect(idsOf(hits)).toEqual(["a-ship", "c-pay", "b-refund", "d-pass"]);
    expect(hits[0]?.score).toBeCloseTo(2 / Math.sqrt(5), 6);
    expect(hits[1]?.score).toBeCloseTo(2 / Math.sqrt(5), 6);
    expect(hits[2]?.score).toBeCloseTo(1 / Math.sqrt(5), 6);
    expect(hits[3]?.score).toBeCloseTo(0, 6);
  });

  it("throws a RangeError when the counts of articles and vectors differ", () => {
    expect(() => rankHelpArticles(unit([1, 0, 0, 0, 0]), ARTICLES, [unit([1, 0, 0, 0, 0])])).toThrow(RangeError);
  });
});

describe("createEmbeddingHelpRetriever", () => {
  it("(e) has the minimum score 0.36 by default, and (j) the name of the adapter", async () => {
    expect(DEFAULT_EMBEDDING_MIN_SCORE).toBe(0.36);
    const retriever = await createEmbeddingHelpRetriever(ARTICLES, fakeAdapter({ name: "minilm-l6-v2-int8" }), { signal: live() });
    expect(retriever.minScore).toBe(0.36);
    expect(retriever.name).toBe("minilm-l6-v2-int8");
    const other = await createEmbeddingHelpRetriever(ARTICLES, fakeAdapter({ name: "other-model" }), { signal: live(), minScore: 0.5 });
    expect(other.name).toBe("other-model");
    expect(other.minScore).toBe(0.5);
  });

  it("(a) embeds each passage 1 time, in corpus sequence, with kind passage and the given signal", async () => {
    const adapter = fakeAdapter();
    const signal = live();
    await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal });
    expect(adapter.calls.map((c) => c.text)).toEqual([
      "Shipping. Orders ship in 2 days.",
      "Refunds. A refund takes 5 days.",
      "Payment. We take cards.",
      "Password. Reset it on the login page.",
    ]);
    expect(adapter.calls.every((c) => c.kind === "passage")).toBe(true);
    expect(adapter.calls.every((c) => c.signal === signal)).toBe(true);
  });

  it("(b) embeds the unchanged query text with kind query and the signal object of the search", async () => {
    const adapter = fakeAdapter({ queries: { "  How long does a REFUND take?  ": [0, 1, 0, 0, 0] } });
    const retriever = await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live() });
    const signal = live();
    await retriever.search("  How long does a REFUND take?  ", { limit: 3, signal });
    const queryCalls = adapter.calls.filter((c) => c.kind === "query");
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.text).toBe("  How long does a REFUND take?  ");
    expect(queryCalls[0]?.signal).toBe(signal);
  });

  it("(c) gives the hits with score >= minScore, the best first, equal scores by article id, at most limit", async () => {
    const adapter = fakeAdapter({
      queries: {
        refund: [0.1, 1, 0, 0, 0],
        tie: [0, 1, 1, 0, 0],
        three: [1, 1, 1, 0.2, 0],
        edge: [0.36, Math.sqrt(1 - 0.36 * 0.36), 0, 0, 0],
      },
    });
    const retriever = await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live() });
    const refund = await retriever.search("refund", { limit: 3, signal: live() });
    expect(idsOf(refund)).toEqual(["b-refund"]);
    expect(refund[0]?.score).toBeCloseTo(1 / Math.sqrt(1.01), 6);
    expect(idsOf(await retriever.search("tie", { limit: 3, signal: live() }))).toEqual(["b-refund", "c-pay"]);
    const three = await retriever.search("three", { limit: 3, signal: live() });
    expect(idsOf(three)).toEqual(["a-ship", "b-refund", "c-pay"]);
    expect(idsOf(await retriever.search("three", { limit: 2, signal: live() }))).toEqual(["a-ship", "b-refund"]);
    expect(idsOf(await retriever.search("three", { limit: 1, signal: live() }))).toEqual(["a-ship"]);
    for (const hit of three) expect(hit.score).toBeGreaterThanOrEqual(0.36);
    const edge = await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live(), minScore: 0.35 });
    expect(idsOf(await edge.search("edge", { limit: 3, signal: live() }))).toEqual(["b-refund", "a-ship"]);
  });

  it("(d) gives [] when no score reaches minScore, and [] for an empty article list", async () => {
    const adapter = fakeAdapter({ queries: { weak: [0.3, 0.3, 0.3, 0.3, 1] } });
    const retriever = await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live() });
    expect(await retriever.search("weak", { limit: 3, signal: live() })).toEqual([]);
    expect(await retriever.search("unknown query", { limit: 3, signal: live() })).toEqual([]);
    const empty = await createEmbeddingHelpRetriever([], fakeAdapter(), { signal: live() });
    expect(await empty.search("refund", { limit: 3, signal: live() })).toEqual([]);
  });

  it("(f) rejects an aborted signal with 'aborted' and makes no query embed", async () => {
    const adapter = fakeAdapter();
    const retriever = await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live() });
    const controller = new AbortController();
    controller.abort();
    await expect(retriever.search("refund", { limit: 3, signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(adapter.calls.filter((c) => c.kind === "query")).toHaveLength(0);
  });

  it("(g) rejects with 'aborted' when the signal aborts during the query embed", async () => {
    const gate = deferred<Float32Array>();
    const adapter = fakeAdapter({
      embed: async (call) => {
        if (call.kind === "query") return await gate.promise;
        const index = ARTICLES.findIndex((a) => helpPassageText(a) === call.text);
        const v = new Array<number>(5).fill(0);
        v[index] = 1;
        return Float32Array.from(v);
      },
    });
    const retriever = await createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live() });
    const controller = new AbortController();
    const pending = retriever.search("refund", { limit: 3, signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    gate.resolve(unit([0, 1, 0, 0, 0]));
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it("(h) rejects with 'aborted' when the signal aborts during the article vectors", async () => {
    const controller = new AbortController();
    const adapter = fakeAdapter({
      embed: async (call) => {
        const index = ARTICLES.findIndex((a) => helpPassageText(a) === call.text);
        if (index === 1) controller.abort();
        const v = new Array<number>(5).fill(0);
        v[index] = 1;
        return Float32Array.from(v);
      },
    });
    await expect(createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: controller.signal })).rejects.toThrow(/aborted/);

    const pre = new AbortController();
    pre.abort();
    const preAdapter = fakeAdapter();
    await expect(createEmbeddingHelpRetriever(ARTICLES, preAdapter, { signal: pre.signal })).rejects.toThrow(/aborted/);
  });

  it("(i) gives a RangeError for minScore 2, a wrong vector length and limit 0", async () => {
    const adapter = fakeAdapter();
    await expect(createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live(), minScore: 2 })).rejects.toThrow(RangeError);
    await expect(createEmbeddingHelpRetriever(ARTICLES, adapter, { signal: live(), minScore: Number.NaN })).rejects.toThrow(RangeError);
    expect(adapter.calls).toHaveLength(0);

    const short = fakeAdapter({ embed: async () => Float32Array.from([1, 0, 0]) });
    await expect(createEmbeddingHelpRetriever(ARTICLES, short, { signal: live() })).rejects.toThrow(RangeError);

    const retriever = await createEmbeddingHelpRetriever(ARTICLES, fakeAdapter(), { signal: live() });
    await expect(retriever.search("refund", { limit: 0, signal: live() })).rejects.toThrow(RangeError);
    await expect(retriever.search("refund", { limit: 1.5, signal: live() })).rejects.toThrow(RangeError);
  });
});
