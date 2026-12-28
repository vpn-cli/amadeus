// The download command of the Smart Turn model file. Each test uses a fake fetch function and a temp
// folder below os.tmpdir(). No test makes a network request or writes to the default model path.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SMART_TURN_MODEL_PATH,
  SMART_TURN_MODEL_SHA256,
  SMART_TURN_MODEL_URL,
} from "../src/adapters/turn-detector/smart-turn-files.js";
import { DOWNLOAD_EXIT_FAILED, DOWNLOAD_EXIT_OK, DOWNLOAD_EXIT_USAGE } from "./download-embeddings-model.js";
import { ensureSmartTurnModel, ModelDownloadError, runDownloadSmartTurnCli } from "./download-smart-turn-model.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../..");

const BODY = new TextEncoder().encode("bytes of a fake Smart Turn model file");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const EXPECTED = Object.freeze({ bytes: BODY.byteLength, sha256: sha256(BODY) });

interface FakeFetch {
  readonly fetch: typeof globalThis.fetch;
  readonly urls: string[];
}

/** A fetch function that records each URL and gives the answer of the test. It makes no request. */
function fakeFetch(answer: () => Response): FakeFetch {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return answer();
  };
  return { fetch, urls };
}

const failingFetch = (): FakeFetch =>
  fakeFetch(() => {
    throw new Error("the test does not permit a fetch call");
  });

interface CliResult {
  readonly code: number;
  readonly out: string[];
  readonly err: string;
}

async function runCli(argv: readonly string[], fake: FakeFetch, expected = EXPECTED): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runDownloadSmartTurnCli(argv, {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch: fake.fetch,
    expected,
  });
  const lines = out
    .join("")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  return { code, out: lines, err: err.join("") };
}

describe("runDownloadSmartTurnCli", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-cli-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("downloads the file with the right bytes: exit 0 and the line Smart Turn model ready: <path>", async () => {
    const file = path.join(dir, "nested", "smart-turn-v3.2-cpu.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const result = await runCli([`--path=${file}`], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.urls).toEqual([SMART_TURN_MODEL_URL]);
    expect(new Uint8Array(await readFile(file))).toEqual(BODY);
    expect(existsSync(`${file}.part`)).toBe(false);
    expect(result.out.some((line) => line.startsWith("Download "))).toBe(true);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${file}`);
    expect(result.err).toBe("");
  });

  it("accepts --path <file> with a space and ignores --", async () => {
    const file = path.join(dir, "space.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const result = await runCli(["--", "--path", file], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.urls).toHaveLength(1);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${file}`);
  });

  it("downloads nothing for a present file with the right pins: exit 0 and 0 fetch calls", async () => {
    const file = path.join(dir, "present.onnx");
    await writeFile(file, BODY);
    const fake = failingFetch();
    const result = await runCli([`--path=${file}`], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.urls).toHaveLength(0);
    expect(result.out[0]).toBe(`Present: ${file} (SHA-256 ${EXPECTED.sha256})`);
    expect(result.out.some((line) => line.startsWith("Download "))).toBe(false);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${file}`);
  });

  it("gives exit 1 for a wrong size, names the expected and the actual size, and leaves no file", async () => {
    const file = path.join(dir, "short.onnx");
    const fake = fakeFetch(() => new Response(new Uint8Array(10).fill(1), { status: 200 }));
    const result = await runCli([`--path=${file}`], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(result.err).toContain(`expected ${EXPECTED.bytes} bytes, got 10 bytes`);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
    expect(result.out.some((line) => line.startsWith("Smart Turn model ready:"))).toBe(false);
  });

  it("gives exit 1 for a wrong SHA-256, names the expected and the actual SHA-256, and leaves no file", async () => {
    const file = path.join(dir, "wrong.onnx");
    const wrong = new Uint8Array(BODY.byteLength).fill(2);
    const fake = fakeFetch(() => new Response(wrong, { status: 200 }));
    const result = await runCli([`--path=${file}`], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(result.err).toContain(`expected ${EXPECTED.sha256}, got ${sha256(wrong)}`);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("deletes a wrong file at the path when the new download has a wrong SHA-256", async () => {
    const file = path.join(dir, "stale.onnx");
    await writeFile(file, new Uint8Array(BODY.byteLength).fill(3));
    const fake = fakeFetch(() => new Response(new Uint8Array(BODY.byteLength).fill(4), { status: 200 }));
    const result = await runCli([`--path=${file}`], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(fake.urls).toHaveLength(1);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("gives exit 1 for HTTP 404 with Download refused: HTTP 404 on stderr", async () => {
    const file = path.join(dir, "refused.onnx");
    const fake = fakeFetch(() => new Response("not found", { status: 404 }));
    const result = await runCli([`--path=${file}`], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(result.err).toContain("Download refused: HTTP 404");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.part`)).toBe(false);
  });

  it("resolves a relative --path from the repo root", async () => {
    // A committed file with its own size and SHA-256 as the expected values: it is present, so
    // the command writes nothing and calls fetch 0 times.
    const relative = "spikes/smart-turn/model.ts";
    const bytes = new Uint8Array(readFileSync(path.join(repoRoot, relative)));
    const fake = failingFetch();
    const result = await runCli([`--path=${relative}`], fake, { bytes: bytes.byteLength, sha256: sha256(bytes) });
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(fake.urls).toHaveLength(0);
    expect(result.out.at(-1)).toBe(`Smart Turn model ready: ${path.resolve(repoRoot, relative)}`);
  });

  it("gives exit 2 for an unknown argument", async () => {
    const fake = failingFetch();
    const result = await runCli(["--nope"], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_USAGE);
    expect(result.err).toContain("Unknown argument: --nope");
    expect(result.err).toContain("Usage: pnpm -C apps/server model:smart-turn");
    expect(fake.urls).toHaveLength(0);
  });

  it("gives exit 2 for --path with no value, an empty value or spaces", async () => {
    const fake = failingFetch();
    for (const argv of [["--path"], ["--path="], ["--path=  "]]) {
      const result = await runCli(argv, fake);
      expect(result.code).toBe(DOWNLOAD_EXIT_USAGE);
      expect(result.err).toContain("The option --path needs a file path.");
    }
    expect(fake.urls).toHaveLength(0);
  });

  it("prints the usage for --help with exit 0 and no fetch call", async () => {
    const fake = failingFetch();
    const result = await runCli(["--help"], fake);
    expect(result.code).toBe(DOWNLOAD_EXIT_OK);
    expect(result.out[0]).toBe("Usage: pnpm -C apps/server model:smart-turn [--path=<file>] [--help]");
    expect(result.out.join("\n")).toContain("BSD-2-Clause");
    expect(fake.urls).toHaveLength(0);
  });

  it("uses the pinned size and SHA-256 when the io gives no expected values", async () => {
    const file = path.join(dir, "pinned.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runDownloadSmartTurnCli([`--path=${file}`], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      fetch: fake.fetch,
    });
    expect(code).toBe(DOWNLOAD_EXIT_FAILED);
    expect(err.join("")).toContain(`expected 8679182 bytes, got ${BODY.byteLength} bytes`);
    expect(existsSync(file)).toBe(false);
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

  it("gives downloaded, then present, and throws ModelDownloadError for a refused request", async () => {
    const file = path.join(dir, "model.onnx");
    const ok = fakeFetch(() => new Response(BODY, { status: 200 }));
    const options = { modelPath: file, fetch: ok.fetch, log: () => {}, expected: EXPECTED };
    expect(await ensureSmartTurnModel(options)).toBe("downloaded");
    expect(await ensureSmartTurnModel(options)).toBe("present");
    expect(ok.urls).toEqual([SMART_TURN_MODEL_URL]);

    const other = path.join(dir, "other.onnx");
    const refused = fakeFetch(() => new Response("", { status: 403 }));
    const error = await ensureSmartTurnModel({ modelPath: other, fetch: refused.fetch, log: () => {}, expected: EXPECTED }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ModelDownloadError);
    expect((error as ModelDownloadError).kind).toBe("refused");
  });

  it("uses the url option in place of the pinned URL", async () => {
    const file = path.join(dir, "url.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    await ensureSmartTurnModel({ modelPath: file, fetch: fake.fetch, log: () => {}, expected: EXPECTED, url: "https://example.invalid/m.onnx" });
    expect(fake.urls).toEqual(["https://example.invalid/m.onnx"]);
  });

  it("has the default path and the pinned SHA-256 of smart-turn-files.ts", () => {
    expect(DEFAULT_SMART_TURN_MODEL_PATH).toBe(path.join(repoRoot, "apps", "server", "models", "smart-turn", "smart-turn-v3.2-cpu.onnx"));
    expect(SMART_TURN_MODEL_SHA256).toHaveLength(64);
  });
});
