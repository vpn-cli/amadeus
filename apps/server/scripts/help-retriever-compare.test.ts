// Locked test of subtask S5 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The command help-retriever-compare with a fake EmbeddingsAdapter and a fake clock:
// no model file, no runtime package in this file, no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EmbeddingsAdapter } from "../src/adapters/types.js";
import {
  COMPARE_EXIT_MODEL_ABSENT,
  COMPARE_EXIT_OK,
  COMPARE_EXIT_USAGE,
  runHelpRetrieverCompareCli,
  type HelpRetrieverCompareIo,
} from "./help-retriever-compare.js";

const DOWNLOAD_COMMAND = "pnpm -C apps/server model:embeddings";

/**
 * The form of the 2 summary lines (1 for each retriever). It is the form that the eval E7 of the run reads:
 * `<name>: hit at 1 <x.x> % (<k> of 50), hit at 3 <y.y> % (<k> of 50), median <ms> ms, p90 <ms> ms (n = <N> searches)`.
 */
const SUMMARY =
  /^(?<name>[A-Za-z0-9._-]+): hit at 1 (?<p1>\d{1,3}\.\d) % \((?<k1>\d+) of 50\), hit at 3 (?<p3>\d{1,3}\.\d) % \((?<k3>\d+) of 50\), median (?<med>\d+(?:\.\d+)?) ms, p90 (?<p90>\d+(?:\.\d+)?) ms \(n = (?<n>\d+) searches\)$/;

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "help-retriever-compare-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake adapter with the name of the MiniLM adapter. Each text gets the same unit vector. */
function fakeAdapter(): EmbeddingsAdapter {
  return {
    name: "minilm-l6-v2-int8",
    dimension: 3,
    embed: (_text, _kind, signal) => {
      if (signal.aborted) return Promise.reject(new Error("embed aborted"));
      return Promise.resolve(Float32Array.from([1, 0, 0]));
    },
  };
}

/** An io object with a clock that adds 1 ms for each call. */
function testIo(options: { loader?: boolean } = {}) {
  let t = 0;
  const out: string[] = [];
  const err: string[] = [];
  const dirsLoaded: string[] = [];
  const base = {
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => {
      t += 1;
      return t;
    },
    machine: "test machine",
    date: "2026-12-26",
  };
  const io: HelpRetrieverCompareIo =
    options.loader === false
      ? base
      : {
          ...base,
          loadEmbeddingsAdapter: async (modelDir: string) => {
            dirsLoaded.push(modelDir);
            return fakeAdapter();
          },
        };
  const text = (): string => out.join("");
  const lines = (): string[] => text().split("\n").filter((line) => line !== "");
  return { io, out, err, lines, text, dirsLoaded };
}

describe("runHelpRetrieverCompareCli", () => {
  it("has the exit codes 0, 2 and 3", () => {
    expect([COMPARE_EXIT_OK, COMPARE_EXIT_USAGE, COMPARE_EXIT_MODEL_ABSENT]).toEqual([0, 2, 3]);
  });

  it("prints the 15 lines with --repeats=1", async () => {
    const run = testIo();
    expect(await runHelpRetrieverCompareCli(["--repeats=1"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.text().endsWith("\n")).toBe(true);
    expect(run.text().split("\n")).toHaveLength(16);
    const got = run.lines();
    expect(got).toHaveLength(15);
    expect(got[0]).toBe("Help retriever comparison: 21 articles, 50 queries (42 expect an article, 8 expect none)");
    expect(got.slice(1, 5)).toEqual([
      "bm25-lexical: minimum score 2.75",
      "bm25-lexical: hit rate at 1 68.0 % (34 of 50), hit rate at 3 74.0 % (37 of 50), n = 50 queries",
      "bm25-lexical: queries that expect an article: hit rate at 1 64.3 % (27 of 42), hit rate at 3 71.4 % (30 of 42), n = 42 queries",
      "bm25-lexical: queries that expect none: hit rate 87.5 % (7 of 8), n = 8 queries",
    ]);
    expect(got[5]).toMatch(/^bm25-lexical: query time median \d+\.\d{3} ms, p90 \d+\.\d{3} ms, n = 50 searches$/);
    expect(got[6]).toBe("minilm-l6-v2-int8: minimum score 0.36");
    expect(got[7]).toMatch(/^minilm-l6-v2-int8: hit rate at 1 \d+\.\d % \(\d+ of 50\), hit rate at 3 \d+\.\d % \(\d+ of 50\), n = 50 queries$/);
    expect(got[8]).toMatch(
      /^minilm-l6-v2-int8: queries that expect an article: hit rate at 1 \d+\.\d % \(\d+ of 42\), hit rate at 3 \d+\.\d % \(\d+ of 42\), n = 42 queries$/,
    );
    expect(got[9]).toMatch(/^minilm-l6-v2-int8: queries that expect none: hit rate \d+\.\d % \(\d+ of 8\), n = 8 queries$/);
    expect(got[10]).toMatch(/^minilm-l6-v2-int8: query time median \d+\.\d{3} ms, p90 \d+\.\d{3} ms, n = 50 searches$/);
    expect(got[13]).toBe("Machine: test machine");
    expect(got[14]).toBe("Date: 2026-12-26");
  });

  it("prints 1 summary line for each retriever in the form of eval E7, with the counts of the hit-rate lines", async () => {
    const run = testIo();
    expect(await runHelpRetrieverCompareCli(["--repeats=1"], run.io)).toBe(0);
    const got = run.lines();
    const summaries = got.map((line) => SUMMARY.exec(line)?.groups).filter((g) => g !== undefined);
    expect(summaries).toHaveLength(2);
    expect(got[11]).toMatch(SUMMARY);
    expect(got[12]).toMatch(SUMMARY);
    const [lexical, minilm] = summaries;
    expect(lexical?.name).toBe("bm25-lexical");
    expect(got[11]).toMatch(/^bm25-lexical: hit at 1 68\.0 % \(34 of 50\), hit at 3 74\.0 % \(37 of 50\), median \d+\.\d{3} ms, p90 \d+\.\d{3} ms \(n = 50 searches\)$/);
    expect(minilm?.name).toBe("minilm-l6-v2-int8");
    const rate = /hit rate at 1 (\d+\.\d) % \((\d+) of 50\), hit rate at 3 (\d+\.\d) % \((\d+) of 50\)/.exec(got[7] ?? "");
    expect(rate).not.toBeNull();
    expect([minilm?.p1, minilm?.k1, minilm?.p3, minilm?.k3]).toEqual([rate?.[1], rate?.[2], rate?.[3], rate?.[4]]);
    for (const g of summaries) {
      expect(Number(g?.n)).toBe(50);
      expect(Number(g?.p90)).toBeGreaterThanOrEqual(Number(g?.med));
    }
  });

  it("gives n = 100 searches for each retriever with --repeats=2, and loads the adapter from the default folder", async () => {
    const run = testIo();
    expect(await runHelpRetrieverCompareCli(["--", "--repeats=2"], run.io)).toBe(0);
    const got = run.lines();
    expect(got).toHaveLength(15);
    for (const index of [5, 10]) expect(got[index]).toMatch(/, n = 100 searches$/);
    for (const index of [11, 12]) expect(got[index]).toMatch(/\(n = 100 searches\)$/);
    expect(run.dirsLoaded).toHaveLength(1);
    expect(run.dirsLoaded[0]?.split("\\").join("/").endsWith("apps/server/models/minilm-l6-v2-int8")).toBe(true);
  });

  it("gives the --model-dir folder to the loader", async () => {
    const dir = tempDir();
    const run = testIo();
    expect(await runHelpRetrieverCompareCli(["--repeats=1", `--model-dir=${dir}`], run.io)).toBe(0);
    expect(run.dirsLoaded).toEqual([dir]);
  });

  it("returns 2 for --repeats=0, --repeats=1001 and an unknown option, and 0 for --help", async () => {
    for (const argv of [["--repeats=0"], ["--repeats=1001"], ["--repeats=x"], ["--nope"]]) {
      const run = testIo();
      expect(await runHelpRetrieverCompareCli(argv, run.io), JSON.stringify(argv)).toBe(2);
      expect(run.err.join("")).not.toBe("");
      expect(run.dirsLoaded).toEqual([]);
    }
    const help = testIo();
    expect(await runHelpRetrieverCompareCli(["--help"], help.io)).toBe(0);
    expect(help.text().startsWith("Usage: pnpm -C apps/server help-retriever-compare [options]")).toBe(true);
    expect(help.dirsLoaded).toEqual([]);
  });

  it("returns 3 with the download command when the model files are absent, and prints no result line", async () => {
    const dir = tempDir();
    const run = testIo({ loader: false });
    expect(await runHelpRetrieverCompareCli([`--model-dir=${dir}`, "--repeats=1"], run.io)).toBe(3);
    expect(run.err.join("")).toContain(DOWNLOAD_COMMAND);
    expect(run.lines().filter((line) => /hit rate|hit at|query time|minimum score/.test(line))).toEqual([]);
  });
});
