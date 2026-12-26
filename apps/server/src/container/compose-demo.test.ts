// Locked test of run 20261226-0636-keyless, subtask S5: compose.yaml starts the keyless demo.
// It reads compose.yaml as text (apps/server has no YAML parser) and builds the app with its environment.
// It does not call docker.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { demoIgnoredProviderVars, prepareAgentAdapters, resolveAdapterSelection } from "../adapters/factory.js";
import { buildApp } from "../app.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../../..");
const composeLines = readFileSync(path.join(repoRoot, "compose.yaml"), "utf8").split(/\r?\n/);

/** The `KEY: value` pairs of the environment block of the service (indent 4). Comment lines are skipped. */
function composeEnvironment(): Record<string, string> {
  const start = composeLines.findIndex((line) => line.trimEnd() === "    environment:");
  expect(start).toBeGreaterThanOrEqual(0);
  const env: Record<string, string> = {};
  for (const line of composeLines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (line.length - line.trimStart().length <= 4) break;
    const match = /^\s+([A-Z0-9_]+):\s*(\S.*?)\s*$/.exec(line);
    expect(match, `environment line "${line}"`).not.toBeNull();
    const raw = match![2]!;
    const quoted = /^"(.*)"$/.exec(raw) ?? /^'(.*)'$/.exec(raw);
    env[match![1]!] = quoted ? quoted[1]! : raw;
  }
  return env;
}

describe("compose file: the keyless demo", () => {
  it("selects the demo with no ignored provider variable, and prepares the adapters with no key", async () => {
    const env = composeEnvironment();
    expect(env.VOICE_ADAPTERS).toBe("demo");
    expect(resolveAdapterSelection(env).mode).toBe("demo");
    expect(demoIgnoredProviderVars(env)).toEqual([]);
    let close: (() => Promise<void>) | undefined;
    expect(() => {
      close = prepareAgentAdapters({ env }).close;
    }).not.toThrow();
    await close?.();
  });

  it(
    "starts the app with the environment of compose.yaml: GET /readyz and GET /healthz give 200",
    async () => {
      const app = await buildApp({
        logger: false,
        databasePath: ":memory:",
        voiceMode: "agent",
        agentOptions: { env: composeEnvironment() },
      });
      try {
        const ready = await app.inject({ method: "GET", url: "/readyz" });
        expect(ready.statusCode).toBe(200);
        const health = await app.inject({ method: "GET", url: "/healthz" });
        expect(health.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    },
    30_000,
  );

  it("keeps the demo script data file in the build context of the image", () => {
    expect(existsSync(path.join(repoRoot, "apps/server/config/demo-script.json"))).toBe(true);
    const rules = readFileSync(path.join(repoRoot, ".dockerignore"), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter((line) => line.includes("config") || line.includes("json"))).toEqual([]);
  });
});
