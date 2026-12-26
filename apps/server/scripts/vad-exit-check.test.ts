// Locked test of subtask F1.1 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// It starts the exit check script in a child process with node --import tsx, as vad-pool-smoke.test.ts does.
// The script starts its own child with no ORT_DISABLE_TELEMETRY variable, and it requires the OS exit of that child.
// The test has 1 try and a time limit of 60 s. On an OS with no such telemetry, the test also passes.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIME_LIMIT_MS = 60_000;

interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function runExitCheck(args: readonly string[]): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/vad-exit-check.ts", ...args], {
      cwd: SERVER_DIR,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // Read both pipes at all times: a full pipe stops the child.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIME_LIMIT_MS);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
}

describe("scripts/vad-exit-check.ts", () => {
  it("ends a process with 1 VAD worker after the model load with exit code 0, and prints the ok line", async () => {
    const result = await runExitCheck(["--workers=1"]);
    const context = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
    expect(result.timedOut, context).toBe(false);
    expect(result.code, context).toBe(0);
    const lines = linesOf(result.stdout);
    expect(lines.length, context).toBeGreaterThan(0);
    expect((lines[lines.length - 1] ?? "").startsWith("vad-exit-check: ok"), context).toBe(true);
    const all = [...lines, ...linesOf(result.stderr)];
    expect(all.filter((line) => line.startsWith("vad-exit-check: FAIL")), context).toEqual([]);
  }, 90_000);
});
