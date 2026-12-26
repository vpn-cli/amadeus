import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../vitest.config.js";

/**
 * A guard for the coverage gate of apps/server. Each source file below src must be in the
 * coverage measurement (an entry of `coverage.include`) and under a threshold (a key of
 * `coverage.thresholds`). A new folder of src with no threshold key makes this test fail.
 * The test reads the config only. It does not honour `coverage.exclude`: each source file,
 * also an excluded one, must match an include entry and a threshold key.
 */

const METRICS = ["statements", "branches", "functions", "lines"] as const;

interface CoverageConfig {
  readonly include?: readonly string[];
  readonly thresholds?: Readonly<Record<string, unknown>>;
}

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const coverage = (config.test?.coverage ?? {}) as CoverageConfig;
const include = coverage.include ?? [];
const thresholds = coverage.thresholds ?? {};
const thresholdKeys = Object.keys(thresholds);

/** `<dir>/*.ts` (the files directly in <dir>) or `<dir>/**\/*.ts` (the files at any depth below <dir>). */
const PATTERN = /^(?<dir>[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\/(?<deep>\*\*\/)?\*\.ts$/;

/** True if the path (relative to apps/server, with "/") matches the pattern. False for a pattern of a different form. */
function matches(pattern: string, file: string): boolean {
  const match = PATTERN.exec(pattern);
  if (match?.groups === undefined) return false;
  const dir = `${match.groups.dir}/`;
  if (!file.startsWith(dir) || !file.endsWith(".ts")) return false;
  const rest = file.slice(dir.length);
  return match.groups.deep !== undefined ? rest.length > ".ts".length : !rest.includes("/");
}

/** Each `.ts` file below apps/server/src whose name does not end with `.test.ts`, relative to apps/server. */
function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(path.join(SERVER_DIR, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(relative);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(relative);
    }
  };
  walk("src");
  return files.sort();
}

describe("coverage gate of apps/server", () => {
  const files = sourceFiles();

  it("(1) each source file below src matches an entry of coverage.include", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => !include.some((entry) => matches(entry, file)))).toEqual([]);
  });

  it("(2) each source file below src matches a key of coverage.thresholds", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => !thresholdKeys.some((key) => matches(key, file)))).toEqual([]);
  });

  it("(3) each include entry and each threshold key has the form <dir>/*.ts or <dir>/**/*.ts", () => {
    expect(include.length).toBeGreaterThan(0);
    expect(thresholdKeys.length).toBeGreaterThan(0);
    expect([...include, ...thresholdKeys].filter((pattern) => !PATTERN.test(pattern))).toEqual([]);
    // The meaning of the 2 forms.
    expect(matches("src/abuse/*.ts", "src/abuse/config.ts")).toBe(true);
    expect(matches("src/abuse/*.ts", "src/abuse/deep/config.ts")).toBe(false);
    expect(matches("src/abuse/**/*.ts", "src/abuse/config.ts")).toBe(true);
    expect(matches("src/abuse/**/*.ts", "src/abuse/deep/config.ts")).toBe(true);
    expect(matches("src/abuse/**/*.ts", "src/abuser/config.ts")).toBe(false);
  });

  it("(4) each threshold value has the 4 metrics, each an integer from 0 to 100", () => {
    expect(thresholdKeys.length).toBeGreaterThan(0);
    for (const key of thresholdKeys) {
      const value = thresholds[key] as Record<string, unknown>;
      expect(Object.keys(value).sort(), key).toEqual([...METRICS].sort());
      for (const metric of METRICS) {
        const n = value[metric];
        expect(Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 100, `${key} ${metric}: ${String(n)}`).toBe(true);
      }
    }
  });

  it("(5) control: a file of a folder with no key matches no threshold key, and src/*.ts matches only the files directly in src", () => {
    expect(thresholdKeys.filter((key) => matches(key, "src/zz-no-folder/a.ts"))).toEqual([]);
    expect(matches("src/*.ts", "src/abuse/config.ts")).toBe(false);
    expect(matches("src/*.ts", "src/app.ts")).toBe(true);
  });
});
