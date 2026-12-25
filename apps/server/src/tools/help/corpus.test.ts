import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HELP_ARTICLES_PATH,
  forbiddenHelpText,
  loadHelpCorpus,
  normalizeHelpText,
  parseHelpCorpus,
} from "./corpus.js";

const SENTENCE = "The shop packs each order with care and sends it on time. ";

function bodyOf(length: number): string {
  return SENTENCE.repeat(Math.ceil(length / SENTENCE.length) + 1).slice(0, length);
}

function sample(): { [key: string]: unknown; articles: Record<string, unknown>[] } {
  return {
    version: 1,
    demoData: true,
    note: "Demo data for a unit test.",
    articles: [
      { id: "refund-time", title: "When a refund arrives", body: bodyOf(200) },
      { id: "support-hours", title: "Customer support hours", body: bodyOf(300) },
    ],
  };
}

function withFirst(patch: Record<string, unknown>): ReturnType<typeof sample> {
  const corpus = sample();
  corpus.articles[0] = { ...corpus.articles[0], ...patch };
  return corpus;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("normalizeHelpText", () => {
  it("gives lower-case words with 1 space between them", () => {
    expect(normalizeHelpText("  How long does DELIVERY take?  ")).toBe("how long does delivery take");
    expect(normalizeHelpText("USB-C charger: 2-year warranty!")).toBe("usb c charger 2 year warranty");
    expect(normalizeHelpText("!!!")).toBe("");
  });
});

describe("forbiddenHelpText", () => {
  it("gives null for plain text and a reason for each forbidden text", () => {
    expect(forbiddenHelpText("Delivery costs 49 rupees and the code is 123456.")).toBeNull();
    expect(forbiddenHelpText("See HTTP now")).not.toBeNull();
    expect(forbiddenHelpText("mail a@b")).not.toBeNull();
    expect(forbiddenHelpText("call 9876543")).not.toBeNull();
    for (const ch of ["*", "#", "`", "|", "[", "]", "<", ">"]) {
      expect(forbiddenHelpText(`a ${ch} b`), ch).not.toBeNull();
    }
  });
});

describe("parseHelpCorpus", () => {
  it("accepts a valid corpus", () => {
    const corpus = parseHelpCorpus(sample());
    expect(corpus.articles.map((a) => a.id)).toEqual(["refund-time", "support-hours"]);
    expect(corpus.note).toBe("Demo data for a unit test.");
  });

  it("throws for a second equal id, and the message contains the id", () => {
    const corpus = sample();
    corpus.articles[1] = { ...corpus.articles[1], id: "refund-time" };
    expect(() => parseHelpCorpus(corpus)).toThrow(/refund-time/);
  });

  it.each(["Bad_Id", "none", "ab", "a-", "x".repeat(41)])("throws for the id %j", (id) => {
    expect(() => parseHelpCorpus(withFirst({ id }))).toThrow(Error);
  });

  it("throws for a title of 2 words, of 9 words, and for a title equal to a different title", () => {
    expect(() => parseHelpCorpus(withFirst({ title: "Refund time" }))).toThrow(Error);
    expect(() =>
      parseHelpCorpus(withFirst({ title: "When a refund arrives at the bank of the caller" })),
    ).toThrow(Error);
    expect(() => parseHelpCorpus(withFirst({ title: "customer SUPPORT hours!" }))).toThrow(Error);
  });

  it("throws for a body of 149 or 501 characters, and for each forbidden text", () => {
    expect(() => parseHelpCorpus(withFirst({ body: bodyOf(149) }))).toThrow(Error);
    expect(() => parseHelpCorpus(withFirst({ body: bodyOf(501) }))).toThrow(Error);
    for (const extra of ["see http now", "a@b", "1234567", "a * b", "caf\u00e9", "a\nb"]) {
      expect(() => parseHelpCorpus(withFirst({ body: `${bodyOf(200)} ${extra}` })), extra).toThrow(Error);
    }
  });

  it("throws for wrong top-level data", () => {
    expect(() => parseHelpCorpus({ ...sample(), version: 2 })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...sample(), demoData: false })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...sample(), note: "Articles." })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...sample(), other: 1 })).toThrow(Error);
    expect(() => parseHelpCorpus({ ...sample(), articles: [] })).toThrow(Error);
    expect(() => parseHelpCorpus(withFirst({ tags: [] }))).toThrow(Error);
  });
});

describe("loadHelpCorpus", () => {
  it("reads a given file, and throws for a missing file and for a file that is not JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "help-corpus-test-"));
    dirs.push(dir);
    const file = join(dir, "articles.json");
    writeFileSync(file, JSON.stringify(sample()));
    expect(loadHelpCorpus(file).articles).toHaveLength(2);
    expect(() => loadHelpCorpus(join(dir, "missing.json"))).toThrow(/cannot read/);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{");
    expect(() => loadHelpCorpus(bad)).toThrow(/not valid JSON/);
  });
});

describe("the committed corpus", () => {
  it("the committed corpus has 15 to 30 articles, each with a unique id and a title", () => {
    const corpus = loadHelpCorpus();
    expect(corpus.articles.length).toBeGreaterThanOrEqual(15);
    expect(corpus.articles.length).toBeLessThanOrEqual(30);
    const ids = corpus.articles.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const article of corpus.articles) {
      expect(article.title.split(" ").length, article.id).toBeGreaterThanOrEqual(3);
    }
  });

  it("is demo data and names the products and the carriers of the seeded orders", () => {
    const corpus = loadHelpCorpus();
    expect(corpus.demoData).toBe(true);
    expect(corpus.note.toLowerCase()).toContain("demo data");
    const text = corpus.articles.map((a) => `${a.title} ${a.body}`).join(" ").toLowerCase();
    for (const word of ["bluedart", "delhivery", "headphones", "charger", "keyboard"]) {
      expect(text, word).toContain(word);
    }
  });

  it("does not state the status of a seeded order", () => {
    const text = loadHelpCorpus().articles.map((a) => a.body).join(" ");
    for (const orderId of ["1042", "1089", "451289"]) {
      expect(text, orderId).not.toContain(orderId);
    }
  });

  it("is a file of printable ASCII and LF that ends with one line feed", () => {
    const bytes = readFileSync(HELP_ARTICLES_PATH);
    expect(bytes.every((b) => b === 0x0a || (b >= 0x20 && b <= 0x7e))).toBe(true);
    expect(bytes[bytes.length - 1]).toBe(0x0a);
    expect(bytes[bytes.length - 2]).not.toBe(0x0a);
  });
});
