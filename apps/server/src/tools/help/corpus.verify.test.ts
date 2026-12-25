import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HELP_ARTICLES_PATH,
  loadHelpCorpus,
  normalizeHelpText,
  parseHelpCorpus,
} from "./corpus.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S1). Do not change it.

const FILLER = "The shop sends each item with care and a clear note. ";

/** A body text of exactly `length` characters, with only permitted characters. */
function body(length: number): string {
  return FILLER.repeat(Math.ceil(length / FILLER.length) + 1).slice(0, length);
}

function validCorpus(): {
  version: unknown;
  demoData: unknown;
  note: unknown;
  articles: Record<string, unknown>[];
  [key: string]: unknown;
} {
  return {
    version: 1,
    demoData: true,
    note: "These articles are Demo Data for a test.",
    articles: [
      { id: "return-window", title: "Return window for an item", body: body(200) },
      { id: "delivery-time", title: "How long delivery takes", body: body(150) },
      { id: "cod", title: "Cash on delivery", body: body(500) },
      {
        id: "address-change-2",
        title: "Change the delivery address of an open order",
        body: `${body(180)} It costs 499 rupees, and the code is 123456.`,
      },
    ],
  };
}

function withArticle(index: number, patch: Record<string, unknown>): ReturnType<typeof validCorpus> {
  const corpus = validCorpus();
  corpus.articles[index] = { ...corpus.articles[index], ...patch };
  return corpus;
}

/** The rule of the format: each byte is 0x0A or from 0x20 to 0x7E, and the file ends with exactly one 0x0A. */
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

describe("verify S1: normalizeHelpText", () => {
  it("gives the 2 results of the plan", () => {
    expect(normalizeHelpText("  How long does DELIVERY take?  ")).toBe("how long does delivery take");
    expect(normalizeHelpText("USB-C charger: 2-year warranty!")).toBe("usb c charger 2 year warranty");
  });

  it("changes each run of other characters into 1 space and removes spaces at the ends", () => {
    expect(normalizeHelpText("")).toBe("");
    expect(normalizeHelpText("  ...  ")).toBe("");
    expect(normalizeHelpText("A--B__C  d\te")).toBe("a b c d e");
  });
});

describe("verify S1: parseHelpCorpus", () => {
  it("accepts a valid corpus and gives the same data", () => {
    const input = validCorpus();
    const corpus = parseHelpCorpus(input);
    expect(corpus.version).toBe(1);
    expect(corpus.demoData).toBe(true);
    expect(corpus.note).toBe(input.note);
    expect(corpus.articles).toEqual(input.articles);
  });

  it("accepts the limits: a body of 150 and of 500 characters, a title of 3 and of 8 words", () => {
    expect(() => parseHelpCorpus(withArticle(1, { body: body(150) }))).not.toThrow();
    expect(() => parseHelpCorpus(withArticle(1, { body: body(500) }))).not.toThrow();
    expect(() => parseHelpCorpus(withArticle(0, { title: "Return an item" }))).not.toThrow();
    expect(() =>
      parseHelpCorpus(withArticle(0, { title: "Return an item in ten days after delivery" })),
    ).not.toThrow();
  });

  it("throws for a second equal id, and the message contains the id", () => {
    const corpus = withArticle(1, { id: "return-window" });
    expect(() => parseHelpCorpus(corpus)).toThrow(Error);
    expect(() => parseHelpCorpus(corpus)).toThrow(/return-window/);
  });

  it.each(["Bad_Id", "none", "ab", "a".repeat(41), "-start", "end-", "two--hyphens", "Upper"])(
    "throws for the article id %j",
    (id) => {
      expect(() => parseHelpCorpus(withArticle(0, { id }))).toThrow(Error);
    },
  );

  it.each([
    ["a title of 2 words", "Return window"],
    ["a title of 9 words", "Return an item in ten days after the delivery"],
    ["a title with 2 spaces between 2 words", "Return  window for an item"],
    ["a title with a space at the start", " Return window for an item"],
    ["a title that is equal to a different title after normalization", "HOW LONG delivery takes?"],
    ["a title with a character that is not permitted", "Return window <for> an item"],
  ])("throws for %s", (_label, title) => {
    expect(() => parseHelpCorpus(withArticle(0, { title }))).toThrow(Error);
  });

  it.each([
    ["a body of 149 characters", body(149)],
    ["a body of 501 characters", body(501)],
    ["a body with the text http", `${body(180)} See http now.`],
    ["a body with the character @", `${body(180)} Mail help@shop now.`],
    ["a body with a run of 7 digits", `${body(180)} Call 1234567 now.`],
    ["a body with a non-ASCII character", `${body(180)} Caf\u00e9.`],
    ["a body with a tab character", `${body(180)}\tTab.`],
    ["a body with a line feed", `${body(180)}\nNew line.`],
  ])("throws for %s", (_label, text) => {
    expect(() => parseHelpCorpus(withArticle(1, { body: text }))).toThrow(Error);
  });

  it.each(["*", "#", "`", "|", "[", "]", "<", ">"])("throws for a body with the character %j", (ch) => {
    expect(() => parseHelpCorpus(withArticle(1, { body: `${body(180)} A ${ch} B.` }))).toThrow(Error);
  });

  it("throws for wrong top-level data", () => {
    expect(() => parseHelpCorpus({ ...validCorpus(), version: 2 })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...validCorpus(), demoData: false })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...validCorpus(), note: "Articles for a test." })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...validCorpus(), extra: 1 })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...validCorpus(), articles: [] })).toThrow(Error);
    const noArticles: Record<string, unknown> = { ...validCorpus() };
    delete noArticles.articles;
    expect(() => parseHelpCorpus(noArticles)).toThrow(Error);
    expect(() => parseHelpCorpus(null)).toThrow(Error);
    expect(() => parseHelpCorpus("articles")).toThrow(Error);
  });

  it("throws for an unknown key of an article and for an article with no body", () => {
    expect(() => parseHelpCorpus(withArticle(0, { tags: ["a"] }))).toThrow(Error);
    const corpus = validCorpus();
    corpus.articles[0] = { id: "return-window", title: "Return window for an item" };
    expect(() => parseHelpCorpus(corpus)).toThrow(Error);
  });
});

describe("verify S1: loadHelpCorpus", () => {
  it("HELP_ARTICLES_PATH is the absolute path of apps/server/config/help/articles.json", () => {
    expect(isAbsolute(HELP_ARTICLES_PATH)).toBe(true);
    expect(HELP_ARTICLES_PATH.replace(/\\/g, "/")).toMatch(/\/apps\/server\/config\/help\/articles\.json$/);
  });

  it("reads a given file", () => {
    const dir = mkdtempSync(join(tmpdir(), "help-corpus-"));
    tempDirs.push(dir);
    const file = join(dir, "articles.json");
    writeFileSync(file, `${JSON.stringify(validCorpus(), null, 2)}\n`);
    expect(loadHelpCorpus(file).articles.map((a) => a.id)).toEqual([
      "return-window",
      "delivery-time",
      "cod",
      "address-change-2",
    ]);
  });

  it("throws for a file that does not exist and for a file that is not JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "help-corpus-"));
    tempDirs.push(dir);
    expect(() => loadHelpCorpus(join(dir, "missing.json"))).toThrow();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    expect(() => loadHelpCorpus(bad)).toThrow();
  });
});

describe("verify S1: the committed corpus", () => {
  it("has 15 to 30 articles with unique ids and unique normalized titles", () => {
    const corpus = loadHelpCorpus();
    expect(corpus.articles.length).toBeGreaterThanOrEqual(15);
    expect(corpus.articles.length).toBeLessThanOrEqual(30);
    const ids = corpus.articles.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    const titles = corpus.articles.map((a) => normalizeHelpText(a.title));
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("says that the content is demo data", () => {
    const raw = JSON.parse(readFileSync(HELP_ARTICLES_PATH, "utf8")) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(["articles", "demoData", "note", "version"]);
    expect(raw.version).toBe(1);
    expect(raw.demoData).toBe(true);
    expect(String(raw.note).toLowerCase()).toContain("demo data");
  });

  it("names the products and the carriers of the seeded orders", () => {
    const text = loadHelpCorpus()
      .articles.map((a) => `${a.title} ${a.body}`)
      .join(" ")
      .toLowerCase();
    for (const word of ["bluedart", "delhivery", "headphones", "charger", "keyboard"]) {
      expect(text, word).toContain(word);
    }
  });

  it("articles.json is ASCII with LF, ends with one line feed and has an indent of 2 spaces", () => {
    expect(byteProblems(HELP_ARTICLES_PATH)).toEqual([]);
    const lines = readFileSync(HELP_ARTICLES_PATH, "utf8").split("\n");
    expect(lines[1]).toMatch(/^ {2}"/);
    for (const line of lines) {
      expect((/^ */.exec(line)?.[0].length ?? 0) % 2, line).toBe(0);
    }
  });
});
