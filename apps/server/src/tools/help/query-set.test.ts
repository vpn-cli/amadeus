import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadHelpCorpus, normalizeHelpText, parseHelpCorpus } from "./corpus.js";
import {
  HELP_EXPECTED_NONE,
  HELP_QUERIES_PATH,
  loadHelpQuerySet,
  parseHelpQuerySet,
} from "./query-set.js";

const SENTENCE = "The shop packs each order with care and sends it on time. ";
const bodyOf = (length: number): string =>
  SENTENCE.repeat(Math.ceil(length / SENTENCE.length) + 1).slice(0, length);

const CORPUS = parseHelpCorpus({
  version: 1,
  demoData: true,
  note: "Demo data for a unit test.",
  articles: [
    { id: "refund-time", title: "When a refund arrives", body: bodyOf(200) },
    { id: "support-hours", title: "Customer support hours", body: bodyOf(200) },
  ],
});

function sample(): { [key: string]: unknown; queries: Record<string, unknown>[] } {
  return {
    version: 1,
    demoData: true,
    queries: [
      { id: "q01", query: "When do I get my money back", expected: "refund-time" },
      { id: "q02", query: "What time can I call you", expected: "support-hours" },
      { id: "q03", query: "Tell me a joke please", expected: "none" },
    ],
  };
}

function withQuery(index: number, patch: Record<string, unknown>): ReturnType<typeof sample> {
  const set = sample();
  set.queries[index] = { ...set.queries[index], ...patch };
  return set;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseHelpQuerySet", () => {
  it("accepts a valid query set", () => {
    const set = parseHelpQuerySet(sample(), CORPUS);
    expect(set.queries.map((q) => q.expected)).toEqual(["refund-time", "support-hours", HELP_EXPECTED_NONE]);
  });

  it("throws for an expected value that is no article id, and the message contains the query id", () => {
    expect(() => parseHelpQuerySet(withQuery(1, { expected: "order-tracking" }), CORPUS)).toThrow(/q02/);
  });

  it("throws for a query equal to a title in a different case, and the message contains the query id", () => {
    expect(() => parseHelpQuerySet(withQuery(1, { query: "CUSTOMER SUPPORT HOURS?" }), CORPUS)).toThrow(/q02/);
  });

  it("throws for a query that contains a full title, and the message contains the query id", () => {
    expect(() =>
      parseHelpQuerySet(withQuery(0, { query: "Tell me when a refund arrives in my bank" }), CORPUS),
    ).toThrow(/q01/);
  });

  it("throws for a second equal query id, a query of 2 words and the ids x1, q1 and q1000", () => {
    expect(() => parseHelpQuerySet(withQuery(1, { id: "q01" }), CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(withQuery(1, { query: "call you" }), CORPUS)).toThrow(Error);
    for (const id of ["x1", "q1", "q1000"]) {
      expect(() => parseHelpQuerySet(withQuery(1, { id }), CORPUS), id).toThrow(Error);
    }
  });

  it("throws for a query of 26 words, a non-ASCII query and a second equal query text", () => {
    const words26 = Array.from({ length: 26 }, (_, i) => `w${i}`).join(" ");
    expect(() => parseHelpQuerySet(withQuery(1, { query: words26 }), CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(withQuery(1, { query: "What time caf\u00e9 open" }), CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(withQuery(1, { query: "when do I get my MONEY back?" }), CORPUS)).toThrow(
      Error,
    );
  });

  it("throws for wrong top-level data and for an unknown key", () => {
    expect(() => parseHelpQuerySet({ ...sample(), version: 2 }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet({ ...sample(), demoData: false }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet({ ...sample(), queries: [] }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet({ ...sample(), other: 1 }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(withQuery(0, { note: "x" }), CORPUS)).toThrow(Error);
  });
});

describe("loadHelpQuerySet", () => {
  it("reads a given file, and throws for a file that does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "help-queries-test-"));
    dirs.push(dir);
    const file = join(dir, "queries.json");
    writeFileSync(file, JSON.stringify(sample()));
    expect(loadHelpQuerySet(CORPUS, file).queries).toHaveLength(3);
    expect(() => loadHelpQuerySet(CORPUS, join(dir, "missing.json"))).toThrow(/cannot read/);
  });
});

describe("the committed query set", () => {
  it("the committed query set has 40 or more queries, and 5 or more expect none", () => {
    const corpus = loadHelpCorpus();
    const set = loadHelpQuerySet(corpus);
    expect(set.demoData).toBe(true);
    expect(set.queries.length).toBeGreaterThanOrEqual(40);
    expect(set.queries.filter((q) => q.expected === HELP_EXPECTED_NONE).length).toBeGreaterThanOrEqual(5);
    const ids = new Set(corpus.articles.map((a) => a.id));
    for (const q of set.queries) {
      expect(q.expected === HELP_EXPECTED_NONE || ids.has(q.expected), q.id).toBe(true);
    }
  });

  it("gives each article 1 or more queries", () => {
    const corpus = loadHelpCorpus();
    const expected = new Set(loadHelpQuerySet(corpus).queries.map((q) => q.expected));
    for (const article of corpus.articles) {
      expect(expected.has(article.id), article.id).toBe(true);
    }
  });

  it("no query of the committed set copies an article title", () => {
    const corpus = loadHelpCorpus();
    const titles = corpus.articles.map((a) => normalizeHelpText(a.title));
    for (const q of loadHelpQuerySet(corpus).queries) {
      const nq = normalizeHelpText(q.query);
      for (const nt of titles) {
        expect(nq === nt || nq.includes(nt), `${q.id}: ${q.query}`).toBe(false);
      }
    }
  });

  it("is a file of printable ASCII and LF that ends with one line feed", () => {
    const bytes = readFileSync(HELP_QUERIES_PATH);
    expect(bytes.every((b) => b === 0x0a || (b >= 0x20 && b <= 0x7e))).toBe(true);
    expect(bytes[bytes.length - 1]).toBe(0x0a);
    expect(bytes[bytes.length - 2]).not.toBe(0x0a);
  });
});
