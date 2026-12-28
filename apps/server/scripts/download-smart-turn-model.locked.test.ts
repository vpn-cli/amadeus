// Locked test of subtask S1 (run 20261228-1511-smartturn). The verifier wrote it before the code.
// The download command of the Smart Turn model with a fake fetch function and temp folders below
// os.tmpdir(): no network, no model file, and no write to the default model path.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SMART_TURN_MODEL_BYTES, SMART_TURN_MODEL_URL } from "../src/adapters/turn-detector/smart-turn-files.js";
import { DOWNLOAD_EXIT_FAILED, DOWNLOAD_EXIT_OK, DOWNLOAD_EXIT_USAGE } from "./download-embeddings-model.js";
import { ensureSmartTurnModel, runDownloadSmartTurnCli } from "./download-smart-turn-model.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..", "..");

const BODY = new TextEncoder().encode("fake smart turn model bytes for the locked test");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const EXPECTED = { bytes: BODY.byteLength, sha256: sha256(BODY) };

interface FetchCall {
  readonly url: string;
}

function fakeFetch(answer: () => Response): { readonly fetch: typeof globalThis.fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url });
    return answer();
  };
  return { fetch, calls };
}

function noFetch(): { readonly fetch: typeof globalThis.fetch; readonly calls: FetchCall[] } {
  return fakeFetch(() => {
    throw new Error("fetch must not be called");
  });
}

/** Runs the command line and gives the exit code and the stdout and stderr lines. */
async function run(
  argv: readonly string[],
  fetch: typeof globalThis.fetch,
  expected: { readonly bytes: number; readonly sha256: string } = EXPECTED,
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runDownloadSmartTurnCli(argv, {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch,
    expected,
  });
  const lines = out
    .join("\n")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  return { code, out: lines, err: err.join("\n") };
}

describe("runDownloadSmartTurnCli", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-download-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("downloads an absent file from the pinned URL with --path=<file>, and the last line names the absolute path", async () => {
    const file = path.join(dir, "new-folder", "smart-turn-v3.2-cpu.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const result = await run([`--path=${file}`], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.calls.map((call) => call.url)).toEqual([SMART_TURN_MODEL_URL]);
    expect(new Uint8Array(await readFile(file))).toEqual(BODY);
    expect(existsSync(`${file}.part`)).toBe(false);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${path.resolve(file)}`);
  });

  it("accepts the form --path <file> with a space", async () => {
    const file = path.join(dir, "space-form.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const result = await run(["--path", file], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.calls).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${path.resolve(file)}`);
  });

  it("downloads nothing when the file has the pinned size and SHA-256", async () => {
    const file = path.join(dir, "present.onnx");
    await writeFile(file, BODY);
    const fake = noFetch();
    const result = await run(["--", `--path=${file}`], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.calls).toHaveLength(0);
    expect(result.out.some((line) => line.startsWith("Present:"))).toBe(true);
    expect(result.out.some((line) => line.startsWith("Download "))).toBe(false);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${path.resolve(file)}`);
    expect(new Uint8Array(await readFile(file))).toEqual(BODY);
  });

  it("gives exit 1 for HTTP 404, prints the status to stderr and leaves no file", async () => {
    const file = path.join(dir, "refused.onnx");
    const fake = fakeFetch(() => new Response("not found", { status: 404 }));
    const result = await run([`--path=${file}`], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(result.err).toContain("Download refused: HTTP 404");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("gives exit 1 for a wrong size, with the expected and the actual size, and leaves no file", async () => {
    const file = path.join(dir, "short.onnx");
    const short = new Uint8Array(10).fill(3);
    const fake = fakeFetch(() => new Response(short, { status: 200 }));
    const result = await run([`--path=${file}`], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(result.err).toContain(String(EXPECTED.bytes));
    expect(result.err).toMatch(/\b10\b/);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("gives exit 1 for a wrong SHA-256, with the expected and the actual SHA-256, and leaves no file", async () => {
    const file = path.join(dir, "wrong.onnx");
    const wrong = new Uint8Array(BODY.byteLength).fill(7);
    const fake = fakeFetch(() => new Response(wrong, { status: 200 }));
    const result = await run([`--path=${file}`], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(result.err).toContain(EXPECTED.sha256);
    expect(result.err).toContain(sha256(wrong));
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("removes a wrong file at the path when the new download is refused", async () => {
    const file = path.join(dir, "stale.onnx");
    await writeFile(file, new Uint8Array(100).fill(9));
    const fake = fakeFetch(() => new Response("no", { status: 404 }));
    const result = await run([`--path=${file}`], fake.fetch);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(fake.calls).toHaveLength(1);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("resolves a relative --path from the repo root", async () => {
    // A committed file of the repo, with its own size and SHA-256 as the expected values:
    // the command finds it present, so it writes nothing and calls fetch 0 times.
    const relative = "spikes/smart-turn/model.ts";
    const bytes = new Uint8Array(readFileSync(path.join(repoRoot, relative)));
    const fake = noFetch();
    const result = await run([`--path=${relative}`], fake.fetch, { bytes: bytes.byteLength, sha256: sha256(bytes) });
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.calls).toHaveLength(0);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${path.resolve(repoRoot, relative)}`);
  });

  it("gives exit 2 for an unknown argument and exit 0 for --help, with no fetch call", async () => {
    const fake = noFetch();
    const unknown = await run(["--nope"], fake.fetch);
    expect(unknown.code).toBe(DOWNLOAD_EXIT_USAGE);
    expect(unknown.err).not.toBe("");
    const help = await run(["--help"], fake.fetch);
    expect(help.code).toBe(DOWNLOAD_EXIT_OK);
    const dashes = await run(["--", "--help"], fake.fetch);
    expect(dashes.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("ensureSmartTurnModel", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-ensure-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses the pinned URL and the pinned size by default", async () => {
    const file = path.join(dir, "pinned.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const error = await ensureSmartTurnModel({ modelPath: file, fetch: fake.fetch, log: () => {} }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(fake.calls.map((call) => call.url)).toEqual([SMART_TURN_MODEL_URL]);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(String(SMART_TURN_MODEL_BYTES));
    expect(existsSync(file)).toBe(false);
  });

  it("gives downloaded, then present, for the expected values of the caller", async () => {
    const file = path.join(dir, "own.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const options = { modelPath: file, fetch: fake.fetch, log: () => {}, expected: EXPECTED, url: "https://example.invalid/model.onnx" };
    expect(await ensureSmartTurnModel(options)).toBe("downloaded");
    expect(await ensureSmartTurnModel(options)).toBe("present");
    expect(fake.calls.map((call) => call.url)).toEqual(["https://example.invalid/model.onnx"]);
  });
});
