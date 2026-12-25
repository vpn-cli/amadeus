import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadHelpCorpus } from "../src/tools/help/corpus.js";
import { createLexicalHelpRetriever, DEFAULT_LEXICAL_PARAMS } from "../src/tools/help/lexical-retriever.js";
import { loadHelpQuerySet } from "../src/tools/help/query-set.js";
import {
  DEFAULT_HELP_SEARCH_REPEATS,
  DEFAULT_HELP_SEARCH_REPORT_FILE,
  HELP_SEARCH_REPORT_EXIT_OK,
  HELP_SEARCH_REPORT_EXIT_USAGE,
  runHelpSearchReportCli,
  type HelpSearchReportIo,
} from "./help-search-report.js";
import { formatHitRate } from "./help-search/report.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S3). Do not change it.

const COMMITTED_REPORT = fileURLToPath(new URL("../../../docs/help-search-report.md", import.meta.url));
const HEADINGS = [
  "# Help search report",
  "## Data",
  "## Hit rate",
  "## Misses at 1",
  "## Retrieval time",
  "## Limits",
];
const LIMITS = [
  "- The roadmap gives no target value for these numbers, so this report gives none.",
  "- One agent wrote the articles, the queries and the retriever, so the query set is not an independent test.",
  "- The minimum score of the retriever was selected with this query set.",
  "- The time is the time of the retriever only.",
  "- A turn that calls `search_help` also makes a second LLM request, and this report does not measure it.",
];
const RESULT_LINE =
  /^(Help search: |Hit rate at 1: |Hit rate at 3: |Queries that expect an article: |Queries that expect none: |Retrieval time: )/;

const corpus = loadHelpCorpus();
const queries = loadHelpQuerySet(corpus).queries;
const Q = queries.length;
const QN = queries.filter((q) => q.expected === "none").length;
const QA = Q - QN;

/** A second computation of the hit rule with the real retriever and the default params. */
async function expectedCounts() {
  const retriever = createLexicalHelpRetriever(corpus.articles);
  const misses: { id: string; expected: string; got: string[] }[] = [];
  let at1 = 0;
  let at3 = 0;
  let articleAt1 = 0;
  let articleAt3 = 0;
  let none = 0;
  for (const q of queries) {
    const got = (await retriever.search(q.query, { limit: 3, signal: new AbortController().signal })).map(
      (h) => h.article.id,
    );
    const h1 = q.expected === "none" ? got.length === 0 : got[0] === q.expected;
    const h3 = q.expected === "none" ? got.length === 0 : got.slice(0, 3).includes(q.expected);
    if (h1) at1 += 1;
    if (h3) at3 += 1;
    if (q.expected === "none") {
      if (h1) none += 1;
    } else {
      if (h1) articleAt1 += 1;
      if (h3) articleAt3 += 1;
    }
    if (!h1) misses.push({ id: q.id, expected: q.expected, got });
  }
  return { at1, at3, articleAt1, articleAt3, none, misses };
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "help-report-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeIo(rootDir: string) {
  let t = 0;
  const out: string[] = [];
  const err: string[] = [];
  const io: HelpSearchReportIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    now: () => {
      t += 0.25;
      return t;
    },
    rootDir,
    machine: "test machine",
    date: "2026-12-25",
  };
  const lines = (): string[] => out.join("").split("\n").filter((line) => line !== "");
  return { io, out, err, lines };
}

const linesOf = (text: string): string[] => text.split("\n");
function stablePart(text: string): string {
  const lines = linesOf(text);
  const start = lines.indexOf("## Retrieval time");
  const end = lines.indexOf("## Limits");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").trimEnd();
}

describe("verify S3: the constants", () => {
  it("have the plan values", () => {
    expect(HELP_SEARCH_REPORT_EXIT_OK).toBe(0);
    expect(HELP_SEARCH_REPORT_EXIT_USAGE).toBe(2);
    expect(DEFAULT_HELP_SEARCH_REPORT_FILE).toBe("docs/help-search-report.md");
    expect(DEFAULT_HELP_SEARCH_REPEATS).toBe(50);
  });
});

describe("verify S3: runHelpSearchReportCli", () => {
  it("prints the 6 result lines with the counts of a second computation, and writes no file", async () => {
    const root = tempDir();
    const { io, out, lines } = makeIo(root);
    expect(await runHelpSearchReportCli(["--repeats=2"], io)).toBe(0);
    for (const chunk of out) {
      expect(chunk.endsWith("\n")).toBe(true);
    }
    const c = await expectedCounts();
    const pct = (hits: number, n: number): string => formatHitRate({ hits, n });
    expect(lines()).toEqual([
      `Help search: ${corpus.articles.length} articles, ${Q} queries (${QA} expect an article, ${QN} expect none), retriever bm25-lexical`,
      `Hit rate at 1: ${pct(c.at1, Q)}, n = ${Q} queries`,
      `Hit rate at 3: ${pct(c.at3, Q)}, n = ${Q} queries`,
      `Queries that expect an article: hit rate at 1 ${pct(c.articleAt1, QA)}, hit rate at 3 ${pct(c.articleAt3, QA)}, n = ${QA} queries`,
      `Queries that expect none: hit rate ${pct(c.none, QN)}, n = ${QN} queries`,
      `Retrieval time: median 0.250 ms, p90 0.250 ms, n = ${2 * Q} searches`,
    ]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("does 50 rounds with measurement by default, and 1 round with --repeats=1", async () => {
    const one = makeIo(tempDir());
    expect(await runHelpSearchReportCli([], one.io)).toBe(0);
    expect(one.lines()).toContain(`Retrieval time: median 0.250 ms, p90 0.250 ms, n = ${50 * Q} searches`);
    expect(one.lines().some((line) => line.startsWith("Report written:"))).toBe(false);
    const two = makeIo(tempDir());
    expect(await runHelpSearchReportCli(["--repeats=1"], two.io)).toBe(0);
    expect(two.lines()).toContain(`Retrieval time: median 0.250 ms, p90 0.250 ms, n = ${Q} searches`);
  });

  it("with --write, writes docs/help-search-report.md below the root folder with the form of the plan", async () => {
    const root = tempDir();
    const { io, lines } = makeIo(root);
    expect(await runHelpSearchReportCli(["--write", "--repeats=2"], io)).toBe(0);
    expect(lines().at(-1)).toBe("Report written: docs/help-search-report.md");
    const file = join(root, "docs", "help-search-report.md");
    expect(existsSync(file)).toBe(true);
    const bytes = readFileSync(file);
    expect(bytes.every((b) => b === 0x0a || (b >= 0x20 && b <= 0x7e))).toBe(true);
    const text = bytes.toString("utf8");
    const all = linesOf(text);
    expect(all.filter((line) => /^#{1,2} /.test(line))).toEqual(HEADINGS);

    const beforeData = all.slice(0, all.indexOf("## Data")).join("\n");
    expect(beforeData).toContain("This file is generated. Do not edit it by hand.");
    expect(beforeData).toContain(
      "To make it again, run `pnpm -C apps/server help-search-report` with the option `--write`.",
    );
    expect(beforeData).toContain(
      "The help articles and the queries are demo data. They are not the policy of a real shop.",
    );

    const p = DEFAULT_LEXICAL_PARAMS;
    expect(all).toContain(`- Corpus: \`apps/server/config/help/articles.json\`, ${corpus.articles.length} articles.`);
    expect(all).toContain(
      `- Query set: \`apps/server/config/help/queries.json\`, ${Q} queries. ${QA} queries expect an article, and ${QN} queries expect \`none\`.`,
    );
    expect(all).toContain(
      `- Retriever: \`bm25-lexical\`, k1 = ${p.k1}, b = ${p.b}, title weight = ${p.titleWeight}, minimum score = ${p.minScore}. It uses no model and no network.`,
    );

    const c = await expectedCounts();
    expect(all).toContain("| Queries | Hit rate at 1 | Hit rate at 3 | n |");
    expect(all).toContain("| --- | ---: | ---: | ---: |");
    expect(all).toContain(`| All | ${formatHitRate({ hits: c.at1, n: Q })} | ${formatHitRate({ hits: c.at3, n: Q })} | ${Q} |`);
    expect(all).toContain(
      `| Expect an article | ${formatHitRate({ hits: c.articleAt1, n: QA })} | ${formatHitRate({ hits: c.articleAt3, n: QA })} | ${QA} |`,
    );
    expect(all).toContain(
      `| Expect \`none\` | ${formatHitRate({ hits: c.none, n: QN })} | ${formatHitRate({ hits: c.none, n: QN })} | ${QN} |`,
    );

    const misses = all.slice(all.indexOf("## Misses at 1") + 1, all.indexOf("## Retrieval time"));
    if (c.misses.length === 0) {
      expect(misses).toContain("No query is a miss at 1.");
    } else {
      const header = misses.find((line) => line.startsWith("|"));
      expect(header).toMatch(/^\| Query id \| Expected \| First 3 results \|$/);
      for (const miss of c.misses) {
        const row = misses.filter((line) => line.startsWith(`| ${miss.id} | `));
        expect(row, miss.id).toHaveLength(1);
        expect(row[0]).toContain(miss.expected);
        expect(row[0]).toContain(miss.got.length > 0 ? miss.got.join(", ") : "no result");
      }
      const dataRows = misses.filter((line) => /^\| q[0-9]/.test(line));
      expect(dataRows).toHaveLength(c.misses.length);
    }

    expect(all).toContain("| Median (ms) | p90 (ms) | n (searches) |");
    expect(all).toContain("| ---: | ---: | ---: |");
    expect(all).toContain(`| 0.250 | 0.250 | ${2 * Q} |`);
    expect(all).toContain("- Run date: 2026-12-25.");
    expect(all).toContain("- Machine: test machine.");
    const limits = all.slice(all.indexOf("## Limits") + 1);
    for (const item of LIMITS) {
      expect(limits).toContain(item);
    }
  });

  it("the report of --write agrees with the committed report outside the time part", async () => {
    const root = tempDir();
    const { io } = makeIo(root);
    expect(await runHelpSearchReportCli(["--write", "--repeats=1"], io)).toBe(0);
    const fresh = readFileSync(join(root, "docs", "help-search-report.md"), "utf8");
    const committed = readFileSync(COMMITTED_REPORT, "utf8");
    expect(stablePart(fresh)).toBe(stablePart(committed));
  });

  it("with --out=<absolute path>, makes the parent folder, writes the file and prints the path", async () => {
    const root = tempDir();
    const target = join(tempDir(), "sub", "report.md");
    const { io, lines } = makeIo(root);
    expect(await runHelpSearchReportCli([`--out=${target}`, "--repeats=2"], io)).toBe(0);
    expect(lines().at(-1)).toBe(`Report written: ${target}`);
    expect(existsSync(target)).toBe(true);
    expect(linesOf(readFileSync(target, "utf8")).filter((line) => /^#{1,2} /.test(line))).toEqual(HEADINGS);
    expect(readdirSync(root)).toEqual([]);
  });

  it("with --out=<relative path>, writes the file below the root folder", async () => {
    const root = tempDir();
    const { io, lines } = makeIo(root);
    expect(await runHelpSearchReportCli(["--out=out/r.md", "--repeats=1"], io)).toBe(0);
    expect(lines().at(-1)).toBe("Report written: out/r.md");
    expect(existsSync(join(root, "out", "r.md"))).toBe(true);
  });

  it.each([
    [["--bogus"]],
    [["--repeats=0"]],
    [["--repeats=1001"]],
    [["--repeats=1.5"]],
    [["--repeats=abc"]],
    [["--write", "--out=x.md"]],
  ])("gives exit code 2, a text on stderr, no result line and no file for %j", async (argv) => {
    const root = tempDir();
    const { io, err, lines } = makeIo(root);
    expect(await runHelpSearchReportCli(argv, io)).toBe(2);
    expect(err.join("").trim().length).toBeGreaterThan(0);
    expect(lines().filter((line) => RESULT_LINE.test(line))).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("--help gives exit code 0, names --write and --out, and does no measurement", async () => {
    const root = tempDir();
    const { io, out, lines } = makeIo(root);
    expect(await runHelpSearchReportCli(["--help"], io)).toBe(0);
    expect(out.join("")).toContain("--write");
    expect(out.join("")).toContain("--out");
    expect(lines().filter((line) => RESULT_LINE.test(line))).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });
});
