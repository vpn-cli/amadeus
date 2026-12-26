// Checks of compose.yaml against the config loaders of the server.
// apps/server has no YAML parser, so the test reads the file as text with regular expressions.
// The test reads files only. It does not call docker.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveAdapterSelection } from "../adapters/factory.js";
import { loadVoiceMode } from "../config.js";
import { DEFAULT_CLOSE_TIMEOUT_MS, loadShutdownDrainMs } from "../lifecycle/shutdown.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../../..");
const composeText = readFileSync(path.join(repoRoot, "compose.yaml"), "utf8");
const composeLines = composeText.split(/\r?\n/);

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** The lines below `<indent><key>:` that have a larger indent. Comment and empty lines are removed. */
function blockLines(key: string, indent: number): string[] {
  const header = `${" ".repeat(indent)}${key}:`;
  const start = composeLines.findIndex((line) => line.trimEnd() === header);
  expect(start, `block "${key}:" at indent ${indent}`).toBeGreaterThanOrEqual(0);
  const body: string[] = [];
  for (const line of composeLines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (indentOf(line) <= indent) break;
    body.push(line);
  }
  return body;
}

function unquote(value: string): string {
  const match = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
  return match ? match[1]! : value;
}

/** The record of the `KEY: value` pairs of the environment block of the service. */
function composeEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of blockLines("environment", 4)) {
    const match = /^\s+([A-Z0-9_]+):\s*(\S.*?)\s*$/.exec(line);
    expect(match, `environment line "${line}"`).not.toBeNull();
    env[match![1]!] = unquote(match![2]!);
  }
  return env;
}

/** The value of the line `<key>: <value>` in the service. Exactly one such line must exist. */
function serviceValue(key: string): string {
  const pattern = new RegExp(`^ {4}${key}:\\s*(\\S.*?)\\s*$`);
  const values = composeLines.flatMap((line) => {
    const match = pattern.exec(line);
    return match ? [match[1]!] : [];
  });
  expect(values, `service key "${key}"`).toHaveLength(1);
  return values[0]!;
}

/** Converts a compose duration such as "30s", "1m30s" or "500ms" to ms. */
function durationMs(text: string): number {
  const units: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1, us: 0.001 };
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(h|ms|us|m|s)/g)];
  expect(parts.map((part) => part[0]).join(""), `duration "${text}"`).toBe(text);
  return parts.reduce((total, part) => total + Number(part[1]) * units[part[2]!]!, 0);
}

describe("compose file", () => {
  it("starts the image amadeus:local with the keyless demo adapters and no key", () => {
    expect(composeText).toMatch(/^ {4}image: amadeus:local$/m);
    expect(composeText).toMatch(/^ {6}VOICE_MODE: agent$/m);
    expect(composeText).toMatch(/^ {6}VOICE_ADAPTERS: demo$/m);
    expect(composeText).toMatch(/^ {6}VAD_PROVIDER: silero$/m);
    expect(composeText).not.toContain("$");
    expect(composeText).not.toMatch(/^\s*env_file\s*:/m);
    expect(composeText).not.toContain("API_KEY");
  });

  it("gives values that the config loaders of the server accept", () => {
    const env = composeEnvironment();
    expect(Object.keys(env).sort()).toEqual([
      "SHUTDOWN_DRAIN_MS",
      "VAD_PROVIDER",
      "VOICE_ADAPTERS",
      "VOICE_MODE",
    ]);
    expect(loadVoiceMode(env)).toBe("agent");
    expect(resolveAdapterSelection(env)).toEqual({
      mode: "demo",
      vad: "silero",
      stt: "demo",
      llm: "demo",
      tts: "demo",
    });
    expect(loadShutdownDrainMs(env)).toBe(15_000);
  });

  it("keeps the SQLite database in the volume amadeus-data at /data", () => {
    const serviceVolumes = blockLines("volumes", 4).map((line) => line.trim());
    expect(serviceVolumes).toEqual(["- amadeus-data:/data"]);
    const topLevelVolumes = blockLines("volumes", 0).map((line) => line.trim());
    expect(topLevelVolumes).toContain("amadeus-data:");
  });

  it("has a health check on GET /readyz", () => {
    const healthcheck = blockLines("healthcheck", 4);
    const testLines = healthcheck.filter((line) => /^ {6}test:/.test(line));
    expect(testLines).toHaveLength(1);
    const testValue = testLines[0]!.replace(/^ {6}test:\s*/, "").trim();
    const items: unknown = JSON.parse(testValue);
    expect(Array.isArray(items)).toBe(true);
    const command = items as string[];
    expect(command.slice(0, 3)).toEqual(["CMD", "node", "-e"]);
    expect(command[3]).toContain("http://127.0.0.1:8787/readyz");
  });

  it("has a stop period that is longer than SHUTDOWN_DRAIN_MS plus the close limit", () => {
    const env = composeEnvironment();
    const stopPeriodMs = durationMs(serviceValue("stop_grace_period"));
    expect(DEFAULT_CLOSE_TIMEOUT_MS).toBe(5_000);
    expect(stopPeriodMs).toBeGreaterThan(loadShutdownDrainMs(env) + DEFAULT_CLOSE_TIMEOUT_MS);
  });
});
