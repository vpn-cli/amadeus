// Locked test of subtask S1 (run 20261224-1855-smturn). The verifier wrote it before the code existed.
// Each ensureModel call gets a fake fetch function and a path in a temp folder: no server, no network,
// no model file.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureModel, ModelDownloadError, sha256Hex } from "./download-model.js";
import {
  DEFAULT_MODEL_PATH,
  SMART_TURN_INPUT_NAME,
  SMART_TURN_INPUT_SHAPE,
  SMART_TURN_LICENCE,
  SMART_TURN_MODEL_BYTES,
  SMART_TURN_MODEL_FILE,
  SMART_TURN_MODEL_NAME,
  SMART_TURN_MODEL_REPO,
  SMART_TURN_MODEL_REVISION,
  SMART_TURN_MODEL_SHA256,
  SMART_TURN_MODEL_URL,
  SMART_TURN_OUTPUT_NAME,
} from "./model.js";

const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BODY = new TextEncoder().encode("fake model bytes for the test");
const BODY_SHA256 = createHash("sha256").update(BODY).digest("hex");
const quiet = (): void => {};

interface FetchCall {
  readonly url: string;
  readonly headers: readonly string[];
  readonly redirect: string | undefined;
}

/** A fake fetch function. It records each call and gives the response of `answer`. */
function fakeFetch(answer: () => Response): { readonly fetch: typeof globalThis.fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const names = new Set<string>();
    if (typeof input === "object" && !(input instanceof URL)) {
      for (const [name] of input.headers) names.add(name.toLowerCase());
    }
    for (const [name] of new Headers(init?.headers)) names.add(name.toLowerCase());
    calls.push({ url, headers: [...names].sort(), redirect: init?.redirect });
    return answer();
  };
  return { fetch, calls };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("The promise did not reject.");
}

describe("ensureModel", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-download-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the file when the SHA-256 is correct", async () => {
    const modelPath = path.join(dir, "new-folder", "model.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));

    expect(await ensureModel(modelPath, { fetch: fake.fetch, expectedSha256: BODY_SHA256, log: quiet })).toBe(modelPath);
    expect(fake.calls).toHaveLength(1);
    expect(new Uint8Array(await readFile(modelPath))).toEqual(BODY);

    // A file with a different SHA-256 is replaced.
    const stalePath = path.join(dir, "stale.onnx");
    await writeFile(stalePath, "old bytes");
    const again = fakeFetch(() => new Response(BODY, { status: 200 }));
    expect(await ensureModel(stalePath, { fetch: again.fetch, expectedSha256: BODY_SHA256, log: quiet })).toBe(stalePath);
    expect(again.calls).toHaveLength(1);
    expect(new Uint8Array(await readFile(stalePath))).toEqual(BODY);
  });

  it("does not call fetch when the file has the expected SHA-256", async () => {
    const modelPath = path.join(dir, "model.onnx");
    await writeFile(modelPath, BODY);
    const fake = fakeFetch(() => {
      throw new Error("fetch must not be called");
    });

    expect(await ensureModel(modelPath, { fetch: fake.fetch, expectedSha256: BODY_SHA256, log: quiet })).toBe(modelPath);
    expect(fake.calls).toHaveLength(0);
    expect(new Uint8Array(await readFile(modelPath))).toEqual(BODY);
  });

  it("throws refused for HTTP 401, 403 and 404 and writes no file", async () => {
    for (const status of [401, 403, 404]) {
      const modelPath = path.join(dir, `refused-${status}`, "model.onnx");
      const fake = fakeFetch(() => new Response("no access", { status }));

      const error = await failureOf(ensureModel(modelPath, { fetch: fake.fetch, expectedSha256: BODY_SHA256, log: quiet }));

      expect(error).toBeInstanceOf(ModelDownloadError);
      expect(error).toMatchObject({ kind: "refused" });
      expect((error as Error).message).toContain(`Download refused: HTTP ${status}`);
      expect(fake.calls).toHaveLength(1);
      expect(existsSync(modelPath)).toBe(false);
    }
  });

  it("throws sha256_mismatch and writes no file", async () => {
    const modelPath = path.join(dir, "mismatch", "model.onnx");
    const expected = createHash("sha256").update("different bytes").digest("hex");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));

    const error = await failureOf(ensureModel(modelPath, { fetch: fake.fetch, expectedSha256: expected, log: quiet }));

    expect(error).toBeInstanceOf(ModelDownloadError);
    expect(error).toMatchObject({ kind: "sha256_mismatch" });
    expect((error as Error).message).toContain("SHA-256 mismatch");
    expect((error as Error).message).toContain(expected);
    expect((error as Error).message).toContain(BODY_SHA256);
    expect(existsSync(modelPath)).toBe(false);

    // With no expectedSha256, the pinned SHA-256 is the expected value.
    const pinnedPath = path.join(dir, "pinned", "model.onnx");
    const wrong = fakeFetch(() => new Response(new Uint8Array(16).fill(7), { status: 200 }));
    const pinnedError = await failureOf(ensureModel(pinnedPath, { fetch: wrong.fetch, log: quiet }));

    expect(pinnedError).toMatchObject({ kind: "sha256_mismatch" });
    expect((pinnedError as Error).message).toContain(SMART_TURN_MODEL_SHA256);
    expect(existsSync(pinnedPath)).toBe(false);
  });

  it("calls fetch with the pinned URL and no Authorization header", async () => {
    const modelPath = path.join(dir, "model.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));

    await ensureModel(modelPath, { fetch: fake.fetch, expectedSha256: BODY_SHA256, log: quiet });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.url).toBe(SMART_TURN_MODEL_URL);
    expect(fake.calls[0]?.headers.filter((name) => /authorization|cookie|token|key|secret/i.test(name))).toEqual([]);
    expect(fake.calls[0]?.redirect ?? "follow").toBe("follow");
    expect(fake.calls[0]?.url).not.toMatch(/token|key=/i);
  });

  it("has the pinned constants", () => {
    expect(SMART_TURN_MODEL_NAME).toBe("Smart Turn v3.2");
    expect(SMART_TURN_MODEL_FILE).toBe("smart-turn-v3.2-cpu.onnx");
    expect(SMART_TURN_MODEL_REPO).toBe("pipecat-ai/smart-turn-v3");
    expect(SMART_TURN_MODEL_REVISION).toBe("f766f81d3cfdf7737ac64aad813d91bbfd56bf93");
    expect(SMART_TURN_MODEL_URL).toBe(
      "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx",
    );
    expect(SMART_TURN_MODEL_URL).toBe(
      `https://huggingface.co/${SMART_TURN_MODEL_REPO}/resolve/${SMART_TURN_MODEL_REVISION}/${SMART_TURN_MODEL_FILE}`,
    );
    expect(SMART_TURN_MODEL_SHA256).toBe("2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f");
    expect(SMART_TURN_MODEL_BYTES).toBe(8679182);
    expect(SMART_TURN_LICENCE).toBe("BSD-2-Clause");
    expect(SMART_TURN_INPUT_NAME).toBe("input_features");
    expect([...SMART_TURN_INPUT_SHAPE]).toEqual([1, 80, 800]);
    expect(SMART_TURN_OUTPUT_NAME).toBe("logits");
    expect(path.resolve(DEFAULT_MODEL_PATH)).toBe(path.resolve(SPIKE_DIR, "out", "smart-turn-v3.2-cpu.onnx"));
    expect(sha256Hex(BODY)).toBe(BODY_SHA256);
    expect(sha256Hex(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});
