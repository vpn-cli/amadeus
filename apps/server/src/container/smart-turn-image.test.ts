// The optional download of the Smart Turn model in the image (build argument TURN_DETECTOR_MODEL).
// The default build makes no request to huggingface.co. The test reads files only. It does not call docker.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../../..");

function lines(relativePath: string): string[] {
  return readFileSync(path.join(repoRoot, relativePath), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
}

const dockerfileLines = lines("Dockerfile");

const ARG_LINE = "ARG TURN_DETECTOR_MODEL=off";
const RUN_PREFIX = 'RUN case "$TURN_DETECTOR_MODEL" in ';

/** The index range of the stage that starts with the line `FROM base AS server-deps`, up to the next FROM. */
function serverDepsRange(): { readonly start: number; readonly end: number } {
  const start = dockerfileLines.indexOf("FROM base AS server-deps");
  expect(start).toBeGreaterThanOrEqual(0);
  let end = dockerfileLines.length;
  for (let i = start + 1; i < dockerfileLines.length; i += 1) {
    if (dockerfileLines[i]?.startsWith("FROM ")) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** The lines after the last line that starts with "FROM ". */
function runtimeStageLines(): string[] {
  let lastFrom = -1;
  dockerfileLines.forEach((line, index) => {
    if (line.startsWith("FROM ")) lastFrom = index;
  });
  expect(lastFrom).toBeGreaterThanOrEqual(0);
  return dockerfileLines.slice(lastFrom + 1);
}

/** The cases of a `RUN case "$X" in a) ... ;; b) ... ;; esac` line, as pattern -> command. */
function caseArms(runLine: string, prefix: string): Map<string, string> {
  expect(runLine.startsWith(prefix)).toBe(true);
  expect(runLine.endsWith(" esac")).toBe(true);
  const body = runLine.slice(prefix.length, -" esac".length);
  const arms = new Map<string, string>();
  for (const arm of body.split(";;")) {
    const text = arm.trim();
    if (text === "") continue;
    const close = text.indexOf(")");
    expect(close).toBeGreaterThan(0);
    arms.set(text.slice(0, close).trim(), text.slice(close + 1).trim());
  }
  return arms;
}

/** A .dockerignore pattern as a regular expression: * and ? stay in one path part, ** goes over parts. */
function patternRegExp(pattern: string): RegExp {
  const text = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  let source = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (char === "*" && text[i + 1] === "*") {
      if (text[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

const ignorePatterns = lines(".dockerignore")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("!"));

/** The patterns that exclude the path or one of its parent folders. The path need not exist. */
function excludingPatterns(relativePath: string): string[] {
  const parts = relativePath.split("/");
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  return ignorePatterns.filter((pattern) => {
    const regExp = patternRegExp(pattern);
    return prefixes.some((prefix) => regExp.test(prefix));
  });
}

describe("the Docker image and the Smart Turn model", () => {
  it("(a) has exactly 1 line ARG TURN_DETECTOR_MODEL=off, in the stage server-deps, after the HELP_EMBEDDINGS RUN line", () => {
    const argLines = dockerfileLines.map((line, i) => ({ line, i })).filter(({ line }) => line === ARG_LINE);
    expect(argLines).toHaveLength(1);
    expect(dockerfileLines.filter((line) => line.startsWith("ARG TURN_DETECTOR_MODEL"))).toEqual([ARG_LINE]);
    const { start, end } = serverDepsRange();
    const at = argLines[0]?.i ?? -1;
    expect(at).toBeGreaterThan(start);
    expect(at).toBeLessThan(end);
    const helpRun = dockerfileLines.findIndex((line) => line.startsWith('RUN case "$HELP_EMBEDDINGS" in '));
    expect(helpRun).toBeGreaterThan(start);
    expect(at).toBeGreaterThan(helpRun);
    // Only comment lines are between the HELP_EMBEDDINGS RUN line and the ARG line.
    expect(dockerfileLines.slice(helpRun + 1, at).every((line) => line.startsWith("#"))).toBe(true);
  });

  it("(b) has exactly 1 line with model:smart-turn: the RUN case line directly after the ARG line", () => {
    const downloadLines = dockerfileLines.map((line, i) => ({ line, i })).filter(({ line }) => line.includes("model:smart-turn"));
    expect(downloadLines).toHaveLength(1);
    const download = downloadLines[0];
    expect(download?.line.startsWith(RUN_PREFIX)).toBe(true);
    expect(download?.i).toBe(dockerfileLines.indexOf(ARG_LINE) + 1);
  });

  it("(c) the default is off, and the case off does nothing", () => {
    const arms = caseArms(dockerfileLines.find((line) => line.startsWith(RUN_PREFIX)) ?? "", RUN_PREFIX);
    expect(ARG_LINE.endsWith("=off")).toBe(true);
    expect(arms.get("off")).toBe("");
  });

  it("(d) the case smart-turn runs pnpm -C apps/server model:smart-turn", () => {
    const arms = caseArms(dockerfileLines.find((line) => line.startsWith(RUN_PREFIX)) ?? "", RUN_PREFIX);
    expect(arms.get("smart-turn")).toBe("pnpm -C apps/server model:smart-turn");
  });

  it("(e) a wrong value echoes the message to stderr and exits 1", () => {
    const arms = caseArms(dockerfileLines.find((line) => line.startsWith(RUN_PREFIX)) ?? "", RUN_PREFIX);
    expect(arms.get("*")).toBe('echo "TURN_DETECTOR_MODEL must be off or smart-turn" >&2; exit 1');
    expect([...arms.keys()]).toEqual(["off", "smart-turn", "*"]);
  });

  it("(f) .gitignore has the line apps/server/models/ and .dockerignore excludes the model file", () => {
    expect(lines(".gitignore")).toContain("apps/server/models/");
    expect(ignorePatterns).toContain("apps/server/models");
    expect(excludingPatterns("apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx")).not.toEqual([]);
  });

  it("(g) the runtime stage copies apps/server from the stage server-deps", () => {
    expect(runtimeStageLines()).toContain("COPY --from=server-deps /app/apps/server ./apps/server");
  });

  it("(h) .dockerignore excludes no file of the adapter, the download script and apps/server/package.json", () => {
    // Controls: the matcher finds the patterns of files that the image must not have.
    expect(excludingPatterns("apps/server/node_modules/tsx/package.json")).not.toEqual([]);
    expect(excludingPatterns("apps/server/.env")).not.toEqual([]);

    for (const file of [
      "apps/server/src/adapters/turn-detector/smart-turn-worker.ts",
      "apps/server/src/adapters/turn-detector/smart-turn-host.ts",
      "apps/server/src/adapters/turn-detector/smart-turn-features.ts",
      "apps/server/src/adapters/turn-detector/smart-turn-files.ts",
      "apps/server/scripts/download-smart-turn-model.ts",
      "apps/server/package.json",
    ]) {
      expect(excludingPatterns(file), file).toEqual([]);
    }
  });
});
