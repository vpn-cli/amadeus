// Locked test of subtask S3 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// It starts the smoke script in a child process with node --import tsx, as the CMD of the Dockerfile does.
// The script has no call of process.exit, so a worker that stays alive makes it hang: the time limit finds that.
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

function runSmoke(args: readonly string[]): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/vad-pool-smoke.ts", ...args], {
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

describe("scripts/vad-pool-smoke.ts", () => {
  it("runs under node --import tsx with 2 workers, prints the ok line and exits with code 0", async () => {
    const result = await runSmoke(["--workers=2"]);
    const context = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
    expect(result.timedOut, context).toBe(false);
    expect(result.code, context).toBe(0);
    const lines = linesOf(result.stdout);
    expect(lines, context).toContain("vad-pool-smoke: ok workers=2");
    expect(lines.filter((line) => line.startsWith("vad-pool-smoke:")), context).toEqual(["vad-pool-smoke: ok workers=2"]);
    expect(linesOf(result.stderr).some((line) => line.startsWith("vad-pool-smoke: fail")), context).toBe(false);
  }, 90_000);

  it("exits with code 2 for --workers=0", async () => {
    const result = await runSmoke(["--workers=0"]);
    const context = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
    expect(result.timedOut, context).toBe(false);
    expect(result.code, context).toBe(2);
    expect(result.stderr.trim().length, context).toBeGreaterThan(0);
    expect(linesOf(result.stdout).some((line) => line.startsWith("vad-pool-smoke: ok")), context).toBe(false);
  }, 90_000);
});
