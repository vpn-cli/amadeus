// Locked test of subtask S3 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The optional download of the embeddings model in the image. The default build makes no request
// to huggingface.co. The test reads files only. It does not call docker.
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

describe("the Docker image and the embeddings model", () => {
  it("(a) has exactly 1 line ARG HELP_EMBEDDINGS=off, in the stage server-deps", () => {
    const argLines = dockerfileLines.map((line, i) => ({ line, i })).filter(({ line }) => line === "ARG HELP_EMBEDDINGS=off");
    expect(argLines).toHaveLength(1);
    const { start, end } = serverDepsRange();
    const at = argLines[0]?.i ?? -1;
    expect(at).toBeGreaterThan(start);
    expect(at).toBeLessThan(end);
  });

  it("(b) has exactly 1 line with model:embeddings: the RUN case line in server-deps, after the ARG line and the install", () => {
    const downloadLines = dockerfileLines.map((line, i) => ({ line, i })).filter(({ line }) => line.includes("model:embeddings"));
    expect(downloadLines).toHaveLength(1);
    const download = downloadLines[0];
    expect(
      download?.line.startsWith('RUN case "$HELP_EMBEDDINGS" in off) ;; minilm) pnpm -C apps/server model:embeddings ;;'),
    ).toBe(true);
    const { start, end } = serverDepsRange();
    const at = download?.i ?? -1;
    expect(at).toBeGreaterThan(start);
    expect(at).toBeLessThan(end);
    expect(at).toBeGreaterThan(dockerfileLines.indexOf("ARG HELP_EMBEDDINGS=off"));
    const install = dockerfileLines.indexOf('RUN pnpm install --frozen-lockfile --filter "@amadeus/server..."');
    expect(install).toBeGreaterThan(start);
    expect(at).toBeGreaterThan(install);
  });

  it("(c) .dockerignore excludes the model folder, but not the download script and the pinned facts", () => {
    // Controls: the matcher finds the patterns of files that the image must not have.
    expect(excludingPatterns("apps/server/node_modules/tsx/package.json")).not.toEqual([]);
    expect(excludingPatterns("apps/server/.env")).not.toEqual([]);

    expect(excludingPatterns("apps/server/models/minilm-l6-v2-int8/model_quint8_avx2.onnx")).not.toEqual([]);
    expect(excludingPatterns("apps/server/models/minilm-l6-v2-int8/tokenizer.json")).not.toEqual([]);
    expect(excludingPatterns("apps/server/scripts/download-embeddings-model.ts")).toEqual([]);
    expect(excludingPatterns("apps/server/src/adapters/embeddings/minilm-files.ts")).toEqual([]);
    expect(excludingPatterns("apps/server/package.json")).toEqual([]);
  });

  it("(d) .gitignore has the line apps/server/models/", () => {
    expect(lines(".gitignore")).toContain("apps/server/models/");
  });

  it("(e) the CI workflow gives no build argument and does not name HELP_EMBEDDINGS", () => {
    const ci = lines(".github/workflows/ci.yml");
    expect(ci.filter((line) => line.includes("--build-arg") || line.includes("HELP_EMBEDDINGS"))).toEqual([]);
  });

  it("(f) the runtime stage copies apps/server from the stage server-deps", () => {
    expect(runtimeStageLines()).toContain("COPY --from=server-deps /app/apps/server ./apps/server");
  });
});
