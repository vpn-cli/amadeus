import path from "node:path";
import type { GetSessionResponse } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { makeArtifact, makeSession } from "../src/metrics/__test__/bench-artifact.js";
import { type BenchRunArtifact, buildPooledBenchReport } from "../src/metrics/bench-report.js";
import {
  DEFAULT_LATENCY_CHECKS,
  type LatencyBaseline,
  type LatencyCheck,
  type LatencyStats,
  latencyStatsFromPooled,
  parseLatencyBaseline,
  parseLatencyStats,
  serializeLatencyJson,
} from "../src/metrics/latency-gate.js";
import {
  LATENCY_GATE_USAGE,
  type LatencyGateIo,
  benchFixtureId,
  runLatencyGateCli,
} from "./latency-gate.js";

const REPO = path.resolve("/repo");
const CWD = path.resolve("/work");
const OUT_DIR = path.join(REPO, "handoff", "out");
const BASELINE = path.join(REPO, "docs", "latency-baseline.json");
const SNAPSHOT = path.join(REPO, "docs", "latency-snapshot.json");

interface MemoryIo extends LatencyGateIo {
  readonly files: Map<string, string>;
  readonly out: string[];
  readonly err: string[];
  readonly writes: string[];
  readonly reads: string[];
}

function notFound(file: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), {
    code: "ENOENT",
    path: file,
  });
}

/** No disk and no network: files live in a map, keyed by the resolved path. */
function memoryIo(initial: Readonly<Record<string, string>> = {}, dirs: readonly string[] = []): MemoryIo {
  const files = new Map<string, string>();
  for (const [file, text] of Object.entries(initial)) {
    files.set(path.resolve(file), text);
  }
  const knownDirs = new Set(dirs.map((dir) => path.resolve(dir)));
  const out: string[] = [];
  const err: string[] = [];
  const writes: string[] = [];
  const reads: string[] = [];
  return {
    files,
    out,
    err,
    writes,
    reads,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: CWD,
    repoRoot: REPO,
    readText: async (file) => {
      reads.push(path.resolve(file));
      const text = files.get(path.resolve(file));
      if (text === undefined) {
        throw notFound(file);
      }
      return text;
    },
    writeText: async (file, text) => {
      files.set(path.resolve(file), text);
      writes.push(path.resolve(file));
    },
    listDir: async (dir) => {
      const resolved = path.resolve(dir);
      const names = [...files.keys()]
        .filter((file) => path.dirname(file) === resolved)
        .map((file) => path.basename(file));
      if (names.length === 0 && !knownDirs.has(resolved)) {
        throw notFound(dir);
      }
      return names;
    },
  };
}

function withPromptVersion(session: GetSessionResponse, version: string | null): GetSessionResponse {
  if (version === null) {
    return session;
  }
  return { ...session, session: { ...session.session, config: { ...session.session.config, prompt_version: version } } };
}

function slower(session: GetSessionResponse, addMs: number): GetSessionResponse {
  return {
    ...session,
    metrics: session.metrics.map((m) => ({ ...m, total_ms: m.total_ms === null ? null : m.total_ms + addMs })),
  };
}

function artifact(
  runId: string,
  options: {
    readonly session?: GetSessionResponse;
    readonly promptVersion?: string | null;
    readonly voice?: string;
  } = {},
): BenchRunArtifact {
  const session = withPromptVersion(
    options.session ?? makeSession(),
    options.promptVersion === undefined ? "voice-v3.1" : options.promptVersion,
  );
  const base = makeArtifact(runId, session);
  return options.voice === undefined ? base : { ...base, manifest: { ...base.manifest, voice: options.voice } };
}

function statsOnly(baseline: LatencyBaseline): LatencyStats {
  return { version: baseline.version, source: baseline.source, slices: baseline.slices };
}

function text(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function baselineFor(
  artifacts: readonly BenchRunArtifact[],
  checks: readonly LatencyCheck[] = DEFAULT_LATENCY_CHECKS,
): LatencyBaseline {
  const stats = latencyStatsFromPooled(buildPooledBenchReport(artifacts), {
    fixtureId: benchFixtureId(JSON.parse(text(artifacts[0]!.manifest))),
    promptVersions: ["voice-v3.1"],
  });
  return { ...stats, checks: [...checks] };
}

const RUN_A = artifact("2026-12-01T10-00-00-000Z");
const RUN_B = artifact("2026-12-02T10-00-00-000Z");
const RUN_C = artifact("2026-12-03T10-00-00-000Z");
const NORMAL_RUNS = [RUN_A, RUN_B, RUN_C];

/** The 3 normal runs in handoff/out, and a baseline built from them. */
function standardFiles(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    [path.join(OUT_DIR, "latency-bench-2026-12-01T10-00-00-000Z.json")]: text(RUN_A),
    [path.join(OUT_DIR, "latency-bench-2026-12-02T10-00-00-000Z.json")]: text(RUN_B),
    [path.join(OUT_DIR, "latency-bench-2026-12-03T10-00-00-000Z.json")]: text(RUN_C),
    [BASELINE]: serializeLatencyJson(baselineFor(NORMAL_RUNS)),
    ...extra,
  };
}

describe("bench:gate usage", () => {
  it("prints the usage with --help and exits 0, and ignores a -- argument", async () => {
    const io = memoryIo();
    expect(await runLatencyGateCli(["--", "--help"], io)).toBe(0);
    expect(io.out).toEqual([LATENCY_GATE_USAGE]);
    expect(io.reads).toEqual([]);
  });

  it.each([
    [["--fast"], 'Unknown option "--fast".'],
    [["now"], 'Unexpected argument "now".'],
    [["--baseline="], "The --baseline option needs a value."],
    [["--runs=a.json", "--snapshot=s.json"], "Use --runs or --snapshot, not both."],
    [["--write-snapshot", "--snapshot=s.json"], "--write-snapshot and --write-baseline need bench runs, not --snapshot."],
    [["--write-baseline", "--snapshot=s.json"], "--write-snapshot and --write-baseline need bench runs, not --snapshot."],
    [["--write-baseline", "--write-snapshot"], "Use --write-snapshot or --write-baseline, not both."],
  ])("exits 2 for %j", async (argv, message) => {
    const io = memoryIo(standardFiles());
    expect(await runLatencyGateCli(argv, io)).toBe(2);
    expect(io.err.join("\n")).toContain(message);
    expect(io.err.join("\n")).toContain("Usage: pnpm bench:gate");
    expect(io.reads).toEqual([]);
    expect(io.writes).toEqual([]);
  });
});

describe("bench:gate run selection", () => {
  it("exits 2 with a hint when handoff/out does not exist", async () => {
    const io = memoryIo({ [BASELINE]: standardFiles()[BASELINE]! });
    expect(await runLatencyGateCli([], io)).toBe(2);
    expect(io.err.join("\n")).toContain(`No latency-bench-*.json file in ${OUT_DIR}. Run pnpm bench first`);
  });

  it("exits 2 with a hint when handoff/out has no latency-bench-*.json file", async () => {
    const io = memoryIo({
      [BASELINE]: standardFiles()[BASELINE]!,
      [path.join(OUT_DIR, "latency-bench-2026-12-01T10-00-00-000Z.md")]: "# report",
      [path.join(OUT_DIR, "e5-stability.txt")]: "x",
    });
    expect(await runLatencyGateCli([], io)).toBe(2);
    expect(io.err.join("\n")).toContain("No latency-bench-*.json file in");
  });

  it("takes the last 3 latency-bench-*.json names in sort order and ignores .md files and other names", async () => {
    const io = memoryIo(
      standardFiles({
        // Not read: the first name in sort order, and names of other forms.
        [path.join(OUT_DIR, "latency-bench-2026-11-30T10-00-00-000Z.json")]: "not json",
        [path.join(OUT_DIR, "latency-bench-2026-12-09T10-00-00-000Z.md")]: "not json",
        [path.join(OUT_DIR, "other-latency-bench-2026-12-09.json")]: "not json",
        [path.join(OUT_DIR, "latency-pool.json")]: "not json",
      }),
    );
    expect(await runLatencyGateCli([], io)).toBe(0);
    expect(io.out[0]).toBe(
      "Runs: latency-bench-2026-12-01T10-00-00-000Z.json, latency-bench-2026-12-02T10-00-00-000Z.json, latency-bench-2026-12-03T10-00-00-000Z.json",
    );
    expect(io.reads.filter((file) => file.startsWith(OUT_DIR))).toHaveLength(3);
  });

  it("resolves --runs and --baseline paths from io.cwd", async () => {
    const io = memoryIo({
      [path.join(CWD, "runs", "a.json")]: text(RUN_A),
      [path.join(CWD, "runs", "b.json")]: text(RUN_B),
      [path.join(CWD, "runs", "c.json")]: text(RUN_C),
      [path.join(CWD, "base.json")]: serializeLatencyJson(baselineFor(NORMAL_RUNS)),
    });
    expect(await runLatencyGateCli(["--runs=runs/a.json,runs/b.json,runs/c.json", "--baseline=base.json"], io)).toBe(0);
    expect(io.out[0]).toBe("Runs: a.json, b.json, c.json");
    expect(io.reads).toEqual([
      path.join(CWD, "runs", "a.json"),
      path.join(CWD, "runs", "b.json"),
      path.join(CWD, "runs", "c.json"),
      path.join(CWD, "base.json"),
    ]);
  });
});

describe("bench:gate input errors", () => {
  const RUN_FILE = path.join(CWD, "run.json");
  const badSession = (): unknown => {
    const raw = JSON.parse(text(RUN_A)) as { session: { session: Record<string, unknown> } };
    delete raw.session.session.timezone;
    return raw;
  };

  it.each([
    ["bad JSON", "{ not json", "not valid JSON"],
    ["a session that fails GetSessionResponseSchema", text(badSession()), "session.session.timezone:"],
    ["artifact version 2", text({ ...RUN_A, version: 2 }), "version:"],
  ])("exits 2 for %s", async (_name, content, message) => {
    const io = memoryIo(standardFiles({ [RUN_FILE]: content }));
    expect(await runLatencyGateCli(["--runs=run.json"], io)).toBe(2);
    const stderr = io.err.join("\n");
    expect(stderr).toContain(RUN_FILE);
    expect(stderr).toContain(message);
    expect(io.out).toEqual([]);
  });

  it("exits 2 for a run file that does not exist", async () => {
    const io = memoryIo(standardFiles());
    expect(await runLatencyGateCli(["--runs=missing.json"], io)).toBe(2);
    expect(io.err.join("\n")).toContain("File not found:");
  });

  it("exits 2 for a baseline file that is not valid", async () => {
    const io = memoryIo(standardFiles({ [BASELINE]: text({ ...baselineFor(NORMAL_RUNS), checks: [] }) }));
    expect(await runLatencyGateCli([], io)).toBe(2);
    expect(io.err.join("\n")).toContain(`${BASELINE}: Not a valid latency baseline file.`);
    expect(io.err.join("\n")).toContain("checks:");
  });
});

describe("bench:gate comparison", () => {
  it("exits 0 for 3 normal artifacts against a baseline built from them", async () => {
    const io = memoryIo(standardFiles());
    expect(await runLatencyGateCli([], io)).toBe(0);
    const stdout = io.out.join("\n");
    expect(stdout).toContain("Latency gate: PASS (13 checks: 13 pass, 0 improved, 0 regression, 0 missing, 0 skipped)");
    expect(stdout).toContain(`Current:  3 runs, 60 turns, prompts voice-v3.1, fixture ${benchFixtureId(JSON.parse(text(RUN_A.manifest)))}`);
    expect(io.writes).toEqual([]);
  });

  it("reads stored artifacts with no key summary as before, and gives the same output for summary null", async () => {
    // The stored artifacts of pnpm bench have no key summary: the field is optional.
    for (const run of NORMAL_RUNS) {
      expect("summary" in run.session).toBe(false);
    }
    const before = memoryIo(standardFiles());
    expect(await runLatencyGateCli([], before)).toBe(0);
    expect(before.out.join("\n")).toContain("Latency gate: PASS (13 checks: 13 pass");

    const withNull = (run: BenchRunArtifact): string =>
      text({ ...run, session: { ...run.session, summary: null } });
    const after = memoryIo(
      standardFiles({
        [path.join(OUT_DIR, "latency-bench-2026-12-01T10-00-00-000Z.json")]: withNull(RUN_A),
        [path.join(OUT_DIR, "latency-bench-2026-12-02T10-00-00-000Z.json")]: withNull(RUN_B),
        [path.join(OUT_DIR, "latency-bench-2026-12-03T10-00-00-000Z.json")]: withNull(RUN_C),
      }),
    );
    expect(await runLatencyGateCli([], after)).toBe(0);
    expect(after.out).toEqual(before.out);
    expect(after.err).toEqual(before.err);
  });

  it("exits 1 for 3 artifacts with every total_ms + 300 ms", async () => {
    const slow = (runId: string) => text(artifact(runId, { session: slower(makeSession(), 300) }));
    const io = memoryIo(
      standardFiles({
        [path.join(OUT_DIR, "latency-bench-2026-12-04T10-00-00-000Z.json")]: slow("slow-1"),
        [path.join(OUT_DIR, "latency-bench-2026-12-05T10-00-00-000Z.json")]: slow("slow-2"),
        [path.join(OUT_DIR, "latency-bench-2026-12-06T10-00-00-000Z.json")]: slow("slow-3"),
      }),
    );
    expect(await runLatencyGateCli([], io)).toBe(1);
    const stdout = io.out.join("\n");
    expect(stdout).toContain("Latency gate: FAIL");
    expect(stdout).toMatch(/^all\s+total_ms\s+median\s.*\sregression$/m);
    expect(stdout).toMatch(/^plain\s+total_ms\s+median\s.*\sregression$/m);
    // The tool slice has a tolerance of 30 % (about 362 ms here), so + 300 ms passes.
    expect(stdout).toMatch(/^tool\s+total_ms\s+median\s.*\spass$/m);
  });

  it("exits 1 for a run with 19 turns and names the run", async () => {
    const io = memoryIo(
      standardFiles({
        [path.join(OUT_DIR, "latency-bench-2026-12-02T10-00-00-000Z.json")]: text(
          artifact("short-run", { session: makeSession({ turnCount: 19 }) }),
        ),
      }),
    );
    expect(await runLatencyGateCli([], io)).toBe(1);
    expect(io.out.join("\n")).toContain("Problem: short-run: Expected 20 turns, got 19");
  });

  it("exits 1 for runs with 2 different manifests", async () => {
    const other = artifact("other-fixture", { voice: "aura-2-orion-en" });
    const io = memoryIo(
      standardFiles({ [path.join(OUT_DIR, "latency-bench-2026-12-03T10-00-00-000Z.json")]: text(other) }),
    );
    expect(await runLatencyGateCli([], io)).toBe(1);
    expect(io.out.join("\n")).toContain("Problem: The runs use 2 different fixtures:");
    expect(io.out.join("\n")).toContain(`other-fixture=${benchFixtureId(JSON.parse(text(other.manifest)))}`);
  });

  it("compares a --snapshot file: exit 0 for equal stats, exit 1 for slower stats", async () => {
    const baseline = baselineFor(NORMAL_RUNS);
    const equalStats = statsOnly(baseline);
    const slowStats = latencyStatsFromPooled(
      buildPooledBenchReport(NORMAL_RUNS.map((run) => ({ ...run, session: slower(run.session, 300) }))),
      { fixtureId: baseline.source.fixtureId, promptVersions: ["voice-v3.1"] },
    );
    const io = memoryIo({
      [BASELINE]: serializeLatencyJson(baseline),
      [path.join(CWD, "equal.json")]: serializeLatencyJson(equalStats),
      [path.join(CWD, "slow.json")]: serializeLatencyJson(slowStats),
    });
    expect(await runLatencyGateCli(["--snapshot=equal.json"], io)).toBe(0);
    expect(io.out[0]).toBe(`Snapshot: ${path.join(CWD, "equal.json")}`);
    expect(await runLatencyGateCli(["--snapshot=slow.json"], io)).toBe(1);
    expect(io.writes).toEqual([]);
  });

  it("exits 1 for a --snapshot file with source.failedRuns 1, also when each check passes", async () => {
    const baseline = baselineFor(NORMAL_RUNS);
    const stats = statsOnly(baseline);
    const failedStats: LatencyStats = { ...stats, source: { ...stats.source, passedRuns: 2, failedRuns: 1 } };
    const io = memoryIo({
      [BASELINE]: serializeLatencyJson(baseline),
      [path.join(CWD, "failed.json")]: serializeLatencyJson(failedStats),
    });
    expect(await runLatencyGateCli(["--snapshot=failed.json"], io)).toBe(1);
    const stdout = io.out.join("\n");
    expect(stdout).toContain("Latency gate: FAIL (13 checks: 13 pass, 0 improved, 0 regression, 0 missing, 0 skipped)");
    expect(stdout).toContain("Problem: The current stats include 1 FAILED run(s) (source.failedRuns = 1).");
    expect(io.writes).toEqual([]);
  });

  it("exits 2 for a --snapshot file that is a baseline file", async () => {
    const io = memoryIo(standardFiles());
    expect(await runLatencyGateCli([`--snapshot=${BASELINE}`], io)).toBe(2);
    expect(io.err.join("\n")).toContain("Not a valid latency stats file.");
  });
});

describe("bench:gate --write-baseline and --write-snapshot", () => {
  it("exits 2 with no baseline file, and --write-baseline then writes one with DEFAULT_LATENCY_CHECKS", async () => {
    const files = standardFiles();
    delete files[BASELINE];
    const io = memoryIo(files);
    expect(await runLatencyGateCli([], io)).toBe(2);
    expect(io.err.join("\n")).toContain(`No baseline file at ${BASELINE}. Run pnpm bench:gate --write-baseline first`);

    expect(await runLatencyGateCli(["--write-baseline"], io)).toBe(0);
    expect(io.writes).toEqual([BASELINE]);
    const written = parseLatencyBaseline(JSON.parse(io.files.get(BASELINE)!));
    expect(written.checks).toEqual(DEFAULT_LATENCY_CHECKS);
    expect(io.files.get(BASELINE)).toBe(serializeLatencyJson(baselineFor(NORMAL_RUNS)));
    expect(io.out.join("\n")).toContain(`Wrote ${BASELINE} with 13 checks (default checks).`);

    expect(await runLatencyGateCli([], io)).toBe(0);
  });

  it("keeps the checks of the old baseline and replaces the stats and the source", async () => {
    const oldRuns = [artifact("old-1"), artifact("old-2"), artifact("old-3")].map((run) => ({
      ...run,
      session: slower(run.session, 100),
    }));
    const customChecks: LatencyCheck[] = [
      { slice: "all", stage: "total_ms", stat: "median", absMs: 10, relPct: 1, minN: 3, maxMs: 2000 },
    ];
    const io = memoryIo(standardFiles({ [BASELINE]: serializeLatencyJson(baselineFor(oldRuns, customChecks)) }));
    expect(await runLatencyGateCli(["--write-baseline"], io)).toBe(0);
    expect(io.out.join("\n")).toContain(`Wrote ${BASELINE} with 1 checks (checks of the old file).`);

    const written = parseLatencyBaseline(JSON.parse(io.files.get(BASELINE)!));
    const expected = baselineFor(NORMAL_RUNS, customChecks);
    expect(written.checks).toEqual(customChecks);
    expect(written.source).toEqual(expected.source);
    expect(written.source.runIds).toEqual(NORMAL_RUNS.map((run) => run.runId));
    expect(written.slices).toEqual(expected.slices);
  });

  it("writes nothing and exits 1 for --write-baseline with a FAILED run", async () => {
    const files = standardFiles({
      [path.join(OUT_DIR, "latency-bench-2026-12-03T10-00-00-000Z.json")]: text(
        artifact("barge-run", { session: makeSession({ overrideTurns: { 7: { outcome: "interrupted", interrupted: true } } }) }),
      ),
    });
    const io = memoryIo(files);
    expect(await runLatencyGateCli(["--write-baseline"], io)).toBe(1);
    expect(io.writes).toEqual([]);
    expect(io.files.get(BASELINE)).toBe(files[BASELINE]);
    expect(io.err.join("\n")).toContain("Problem: barge-run: Detected 1 barge-in event(s)");
  });

  it("writes docs/latency-snapshot.json with the same bytes on 2 runs of the command", async () => {
    const io = memoryIo(standardFiles());
    expect(await runLatencyGateCli(["--write-snapshot"], io)).toBe(0);
    const first = io.files.get(SNAPSHOT);
    expect(await runLatencyGateCli(["--write-snapshot"], io)).toBe(0);
    expect(io.writes).toEqual([SNAPSHOT, SNAPSHOT]);
    expect(io.files.get(SNAPSHOT)).toBe(first);
    expect(parseLatencyStats(JSON.parse(first!))).toEqual(statsOnly(baselineFor(NORMAL_RUNS)));
  });

  it("does not write the snapshot for a FAILED run", async () => {
    const io = memoryIo(
      standardFiles({
        [path.join(OUT_DIR, "latency-bench-2026-12-03T10-00-00-000Z.json")]: text(
          artifact("fallback-run", { session: makeSession({ overrideTurns: { 10: { outcome: "fallback" } } }) }),
        ),
      }),
    );
    expect(await runLatencyGateCli(["--write-snapshot"], io)).toBe(1);
    expect(io.writes).toEqual([]);
    expect(io.err.join("\n")).toContain("The snapshot was not written");
  });

  it("records a run with no prompt_version as unknown", async () => {
    const io = memoryIo(
      standardFiles({
        [path.join(OUT_DIR, "latency-bench-2026-12-03T10-00-00-000Z.json")]: text(
          artifact("no-prompt", { promptVersion: null }),
        ),
      }),
    );
    expect(await runLatencyGateCli(["--write-snapshot"], io)).toBe(0);
    expect(parseLatencyStats(JSON.parse(io.files.get(SNAPSHOT)!)).source.promptVersions).toEqual([
      "unknown",
      "voice-v3.1",
    ]);
  });
});

describe("benchFixtureId", () => {
  it("gives 16 hex characters that change with the manifest", () => {
    const id = benchFixtureId(JSON.parse(text(RUN_A.manifest)));
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(benchFixtureId(JSON.parse(text(RUN_B.manifest)))).toBe(id);
    expect(benchFixtureId({ ...RUN_A.manifest, leadSilenceMs: 1_999 })).not.toBe(id);
  });
});
