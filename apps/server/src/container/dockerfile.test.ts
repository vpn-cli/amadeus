// Checks of the container image files. No local Docker build can find a difference between the
// Dockerfile and .nvmrc or the pnpm version of CI, so this test compares the texts.
// The test reads files only. It does not call docker.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../../..");

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trimEnd());
}

const dockerfileLines = lines(readRepoFile("Dockerfile"));
const dockerignoreLines = lines(readRepoFile(".dockerignore"));

/** The lines after the last line that starts with "FROM ". */
function runtimeStageLines(): string[] {
  let lastFrom = -1;
  dockerfileLines.forEach((line, index) => {
    if (line.startsWith("FROM ")) lastFrom = index;
  });
  expect(lastFrom).toBeGreaterThanOrEqual(0);
  return dockerfileLines.slice(lastFrom + 1);
}

/** The value of the line `ARG <name>=<value>`. Exactly one such line must exist. */
function argValue(name: string): string {
  const prefix = `ARG ${name}=`;
  const matches = dockerfileLines.filter((line) => line.startsWith(prefix));
  expect(matches).toHaveLength(1);
  const value = matches[0]!.slice(prefix.length).trim();
  expect(value).not.toBe("");
  return value;
}

/** Each `version:` value of a `pnpm/action-setup` step in the CI workflow. */
function ciPnpmVersions(): string[] {
  const ciLines = lines(readRepoFile(".github/workflows/ci.yml"));
  const versions: string[] = [];
  ciLines.forEach((line, index) => {
    if (!/^\s*(-\s+)?uses:\s*pnpm\/action-setup@/.test(line)) return;
    let version: string | undefined;
    for (let next = index + 1; next < ciLines.length; next += 1) {
      const nextLine = ciLines[next]!;
      // The next step (or the next job) starts the end of this step.
      if (/^\s*-\s/.test(nextLine) || /^\S/.test(nextLine)) break;
      const match = /^\s*version:\s*["']?([^"'\s#]+)["']?/.exec(nextLine);
      if (match) {
        version = match[1];
        break;
      }
    }
    expect(version, `pnpm/action-setup at line ${index + 1} has no version`).toBeDefined();
    versions.push(version!);
  });
  return versions;
}

function hasToken(line: string, token: string): boolean {
  return line.split(/\s+/).includes(token);
}

describe("container image files", () => {
  it("uses the Node version of .nvmrc for each node image", () => {
    const nvmrc = readRepoFile(".nvmrc").trim();
    expect(nvmrc).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(argValue("NODE_VERSION")).toBe(nvmrc.replace(/^v/, ""));

    const nodeFroms = dockerfileLines.filter((line) => line.startsWith("FROM node:"));
    expect(nodeFroms).toHaveLength(2);
    for (const line of nodeFroms) {
      expect(line.startsWith("FROM node:${NODE_VERSION}-bookworm-slim AS ")).toBe(true);
    }
  });

  it("uses the pnpm version of the CI workflow", () => {
    const pnpmVersion = argValue("PNPM_VERSION");
    const versions = ciPnpmVersions();
    expect(versions.length).toBeGreaterThanOrEqual(1);
    for (const version of versions) {
      expect(version).toBe(pnpmVersion);
    }
  });

  it("installs with the frozen lockfile and builds apps/web", () => {
    const installs = dockerfileLines.filter((line) => line.startsWith("RUN pnpm install"));
    expect(installs.length).toBeGreaterThanOrEqual(1);
    for (const line of installs) {
      expect(line).toContain("--frozen-lockfile");
    }
    expect(dockerfileLines).toContain("RUN pnpm --filter @amadeus/web build");
  });

  it("has runtime as the last stage and copies no file from the build context into it", () => {
    const froms = dockerfileLines.filter((line) => line.startsWith("FROM "));
    expect(froms.length).toBeGreaterThanOrEqual(1);
    expect(froms[froms.length - 1]!.endsWith(" AS runtime")).toBe(true);

    const runtime = runtimeStageLines();
    const copies = runtime.filter((line) => line.startsWith("COPY "));
    expect(copies.length).toBeGreaterThanOrEqual(1);
    for (const line of copies) {
      expect(line.startsWith("COPY --from=")).toBe(true);
    }
    expect(runtime.filter((line) => line.startsWith("ADD "))).toEqual([]);
    expect(runtime.filter((line) => line.startsWith("RUN ") && line.includes("pnpm"))).toEqual([]);
  });

  it("copies the server, its workspace packages and the built web client into the runtime stage", () => {
    const copies = runtimeStageLines().filter((line) => line.startsWith("COPY "));
    const hasCopyOf = (source: string): boolean => copies.some((line) => hasToken(line, source));

    expect(hasCopyOf("/app/node_modules")).toBe(true);
    expect(hasCopyOf("/app/apps/server")).toBe(true);
    expect(hasCopyOf("/app/apps/web/dist")).toBe(true);

    const serverPackage = JSON.parse(readRepoFile("apps/server/package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDependencies = {
      ...serverPackage.dependencies,
      ...serverPackage.devDependencies,
    };
    const workspacePackages = Object.entries(allDependencies)
      .filter(([name, version]) => name.startsWith("@amadeus/") && version === "workspace:*")
      .map(([name]) => name.slice("@amadeus/".length));
    expect(workspacePackages.length).toBeGreaterThanOrEqual(1);
    for (const name of workspacePackages) {
      expect(hasCopyOf(`/app/packages/${name}`), `no COPY of /app/packages/${name}`).toBe(true);
    }
  });

  it("does not run as root in the runtime stage", () => {
    const users = runtimeStageLines().filter((line) => line.startsWith("USER "));
    expect(users.length).toBeGreaterThanOrEqual(1);
    expect(users[users.length - 1]).toBe("USER node");
  });

  it("has no VOLUME instruction, because Railway does not build a Dockerfile with one", () => {
    const volumes = dockerfileLines.filter((line) => /^\s*VOLUME\b/i.test(line));
    expect(volumes).toEqual([]);
  });

  it("starts the server in exec form from /app/apps/server", () => {
    const workdirs = dockerfileLines.filter((line) => line.startsWith("WORKDIR "));
    expect(workdirs.length).toBeGreaterThanOrEqual(1);
    expect(workdirs[workdirs.length - 1]).toBe("WORKDIR /app/apps/server");

    const runtime = runtimeStageLines();
    expect(runtime).toContain('CMD ["node", "--import", "tsx", "src/main.ts"]');
    expect(runtime.filter((line) => line.startsWith("ENTRYPOINT"))).toEqual([]);
  });

  it(".dockerignore excludes .env files, node_modules, handoff and local databases", () => {
    const patterns = dockerignoreLines.filter((line) => line !== "" && !line.startsWith("#"));
    const necessary = [
      "**/.env",
      "**/.env.*",
      "**/node_modules",
      "handoff",
      "**/*.db",
      "**/*.db-wal",
      "**/*.db-shm",
      "**/*.sqlite",
      "**/*.sqlite3",
      "apps/server/data",
      ".git",
    ];
    for (const pattern of necessary) {
      expect(patterns, `missing pattern ${pattern}`).toContain(pattern);
    }
    expect(patterns.filter((line) => line.startsWith("!"))).toEqual([]);
  });
});
