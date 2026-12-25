import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadHelpCorpus, normalizeHelpText, parseHelpCorpus } from "./corpus.js";
import {
  HELP_EXPECTED_NONE,
  HELP_QUERIES_PATH,
  loadHelpQuerySet,
  parseHelpQuerySet,
} from "./query-set.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S1). Do not change it.

const FILLER = "The shop sends each item with care and a clear note. ";
const body = (length: number): string =>
  FILLER.repeat(Math.ceil(length / FILLER.length) + 1).slice(0, length);

const CORPUS = parseHelpCorpus({
  version: 1,
  demoData: true,
  note: "Demo data for a test.",
  articles: [
    { id: "return-window", title: "Return window for an item", body: body(200) },
    { id: "delivery-time", title: "How long delivery takes", body: body(200) },
    { id: "cod", title: "Cash on delivery", body: body(200) },
  ],
});

function validSet(): {
  version: unknown;
  demoData: unknown;
  queries: Record<string, unknown>[];
  [key: string]: unknown;
} {
  return {
    version: 1,
    demoData: true,
    queries: [
      { id: "q01", query: "How many days do I have to send a thing back", expected: "return-window" },
      { id: "q02", query: "When will my parcel arrive", expected: "delivery-time" },
      { id: "q03", query: "Can I pay when the parcel comes", expected: "cod" },
      { id: "q100", query: "What is the weather today", expected: "none" },
    ],
  };
}

function withQuery(index: number, patch: Record<string, unknown>): ReturnType<typeof validSet> {
  const set = validSet();
  set.queries[index] = { ...set.queries[index], ...patch };
  return set;
}

function byteProblems(filePath: string): string[] {
  const bytes = readFileSync(filePath);
  const problems: string[] = [];
  bytes.forEach((byte, index) => {
    if (byte !== 0x0a && (byte < 0x20 || byte > 0x7e)) {
      problems.push(`byte ${index}: 0x${byte.toString(16)}`);
    }
  });
  if (bytes.length < 2 || bytes[bytes.length - 1] !== 0x0a || bytes[bytes.length - 2] === 0x0a) {
    problems.push("the file does not end with exactly one 0x0A");
  }
  return problems;
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("verify S1: parseHelpQuerySet", () => {
  it("HELP_EXPECTED_NONE is none", () => {
    expect(HELP_EXPECTED_NONE).toBe("none");
  });

  it("accepts a valid query set and gives the same data", () => {
    const input = validSet();
    const set = parseHelpQuerySet(input, CORPUS);
    expect(set.version).toBe(1);
    expect(set.demoData).toBe(true);
    expect(set.queries).toEqual(input.queries);
  });

  it("accepts a query of 3 words and a query of 25 words", () => {
    expect(() => parseHelpQuerySet(withQuery(1, { query: "parcel arrival day" }), CORPUS)).not.toThrow();
    const words25 = Array.from({ length: 25 }, (_, i) => `word${i}`).join(" ");
    expect(() => parseHelpQuerySet(withQuery(1, { query: words25 }), CORPUS)).not.toThrow();
  });

  it("throws for an expected value that is no article id, and the message contains the query id", () => {
    const set = withQuery(1, { expected: "refund-time" });
    expect(() => parseHelpQuerySet(set, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(set, CORPUS)).toThrow(/q02/);
  });

  it("throws for a query equal to a title in a different case, and the message contains the query id", () => {
    const set = withQuery(2, { query: "CASH ON DELIVERY" });
    expect(() => parseHelpQuerySet(set, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(set, CORPUS)).toThrow(/q03/);
  });

  it("throws for a query that contains a full title, and the message contains the query id", () => {
    const set = withQuery(2, { query: "Can I pay cash on delivery for this order?" });
    expect(() => parseHelpQuerySet(set, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(set, CORPUS)).toThrow(/q03/);
  });

  it("throws for a second equal query id", () => {
    expect(() => parseHelpQuerySet(withQuery(1, { id: "q01" }), CORPUS)).toThrow(Error);
  });

  it.each(["x1", "q1", "q1000", "Q01", "q0a"])("throws for the query id %j", (id) => {
    expect(() => parseHelpQuerySet(withQuery(1, { id }), CORPUS)).toThrow(Error);
  });

  it.each([
    ["a query of 2 words", "parcel arrival"],
    ["a query of 26 words", Array.from({ length: 26 }, (_, i) => `word${i}`).join(" ")],
    ["a query with a non-ASCII character", "When will my parcel arrive \u00e9"],
    ["a query equal to a different query after normalization", "how many days do I have to SEND a thing back?"],
  ])("throws for %s", (_label, query) => {
    expect(() => parseHelpQuerySet(withQuery(1, { query }), CORPUS)).toThrow(Error);
  });

  it("throws for wrong top-level data and for an unknown key", () => {
    expect(() => parseHelpQuerySet({ ...validSet(), version: 2 }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet({ ...validSet(), demoData: false }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet({ ...validSet(), queries: [] }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet({ ...validSet(), extra: true }, CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(withQuery(0, { note: "x" }), CORPUS)).toThrow(Error);
    expect(() => parseHelpQuerySet(null, CORPUS)).toThrow(Error);
  });
});

describe("verify S1: loadHelpQuerySet", () => {
  it("HELP_QUERIES_PATH is the absolute path of apps/server/config/help/queries.json", () => {
    expect(isAbsolute(HELP_QUERIES_PATH)).toBe(true);
    expect(HELP_QUERIES_PATH.replace(/\\/g, "/")).toMatch(/\/apps\/server\/config\/help\/queries\.json$/);
  });

  it("reads a given file, and throws for a file that does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "help-queries-"));
    tempDirs.push(dir);
    const file = join(dir, "queries.json");
    writeFileSync(file, `${JSON.stringify(validSet(), null, 2)}\n`);
    expect(loadHelpQuerySet(CORPUS, file).queries).toHaveLength(4);
    expect(() => loadHelpQuerySet(CORPUS, join(dir, "missing.json"))).toThrow();
  });
});

describe("verify S1: the committed query set", () => {
  it("has 40 or more queries, 5 or more expect none, and each expected value is none or an article id", () => {
    const corpus = loadHelpCorpus();
    const set = loadHelpQuerySet(corpus);
    expect(set.queries.length).toBeGreaterThanOrEqual(40);
    expect(set.queries.filter((q) => q.expected === "none").length).toBeGreaterThanOrEqual(5);
    const ids = new Set(corpus.articles.map((a) => a.id));
    for (const q of set.queries) {
      expect(q.expected === "none" || ids.has(q.expected), q.id).toBe(true);
    }
  });

  it("each article id is the expected value of 1 or more queries", () => {
    const corpus = loadHelpCorpus();
    const expected = new Set(loadHelpQuerySet(corpus).queries.map((q) => q.expected));
    for (const article of corpus.articles) {
      expect(expected.has(article.id), article.id).toBe(true);
    }
  });

  it("no query is equal to a title or contains a full title, after normalization", () => {
    const corpus = loadHelpCorpus();
    const titles = corpus.articles.map((a) => normalizeHelpText(a.title));
    for (const q of loadHelpQuerySet(corpus).queries) {
      const nq = normalizeHelpText(q.query);
      for (const nt of titles) {
        expect(nq === nt || nq.includes(nt), `${q.id}: ${q.query}`).toBe(false);
      }
    }
  });

  it("the query ids and the normalized query texts are unique", () => {
    const queries = loadHelpQuerySet(loadHelpCorpus()).queries;
    expect(new Set(queries.map((q) => q.id)).size).toBe(queries.length);
    expect(new Set(queries.map((q) => normalizeHelpText(q.query))).size).toBe(queries.length);
  });

  it("queries.json has only the permitted keys and demoData true", () => {
    const raw = JSON.parse(readFileSync(HELP_QUERIES_PATH, "utf8")) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(["demoData", "queries", "version"]);
    expect(raw.version).toBe(1);
    expect(raw.demoData).toBe(true);
  });

  it("queries.json is ASCII with LF, ends with one line feed and has an indent of 2 spaces", () => {
    expect(byteProblems(HELP_QUERIES_PATH)).toEqual([]);
    const lines = readFileSync(HELP_QUERIES_PATH, "utf8").split("\n");
    expect(lines[1]).toMatch(/^ {2}"/);
    for (const line of lines) {
      expect((/^ */.exec(line)?.[0].length ?? 0) % 2, line).toBe(0);
    }
  });
});
