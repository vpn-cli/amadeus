// Locked test of subtask S3 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// The image must contain the worker file of the Silero worker pool. The test reads files only. It does not call docker.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../../..");

const WORKER_POOL_FILES = [
  "apps/server/src/adapters/vad/silero-worker.ts",
  "apps/server/src/adapters/vad/silero-pool.ts",
  "apps/server/scripts/vad-pool-smoke.ts",
] as const;
const MODEL_FILE = "apps/server/src/assets/models/silero_vad.onnx";

function lines(relativePath: string): string[] {
  return readFileSync(path.join(repoRoot, relativePath), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
}

const dockerfileLines = lines("Dockerfile");

/** The lines after the last line that starts with "FROM ". */
function runtimeStageLines(): string[] {
  let lastFrom = -1;
  dockerfileLines.forEach((line, index) => {
    if (line.startsWith("FROM ")) lastFrom = index;
  });
  expect(lastFrom).toBeGreaterThanOrEqual(0);
  return dockerfileLines.slice(lastFrom + 1);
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

/** The patterns that exclude the path or one of its parent folders. */
function excludingPatterns(relativePath: string): string[] {
  const parts = relativePath.split("/");
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  return ignorePatterns.filter((pattern) => {
    const regExp = patternRegExp(pattern);
    return prefixes.some((prefix) => regExp.test(prefix));
  });
}

describe("the Docker image and the Silero worker pool", () => {
  it("the runtime stage copies apps/server with the worker file", () => {
    expect(dockerfileLines).toContain("COPY . .");
    expect(runtimeStageLines()).toContain("COPY --from=server-deps /app/apps/server ./apps/server");
    for (const file of WORKER_POOL_FILES) {
      expect(existsSync(path.join(repoRoot, file)), file).toBe(true);
    }
    expect(existsSync(path.join(repoRoot, MODEL_FILE)), MODEL_FILE).toBe(true);
  });

  it(".dockerignore excludes no file of the worker pool", () => {
    // Controls: the matcher finds the patterns of files that the image must not have.
    expect(excludingPatterns("apps/server/node_modules/tsx/package.json")).not.toEqual([]);
    expect(excludingPatterns("apps/server/.env")).not.toEqual([]);
    expect(excludingPatterns("docs/container.md")).not.toEqual([]);
    expect(excludingPatterns("fixtures/audio/speech-normal.wav")).not.toEqual([]);

    for (const file of [...WORKER_POOL_FILES, MODEL_FILE]) {
      expect(excludingPatterns(file), file).toEqual([]);
    }
  });
});
