// Locked test of subtask S2 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The MiniLM embeddings adapter with a fake runner, a small fake tokenizer.json and an empty model file.
// No real model file, no network, and no import of the runtime package in this test file.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadMiniLmOnnxEmbeddingsAdapter,
  MINILM_ADAPTER_NAME,
  MINILM_INPUT_NAMES,
  MINILM_OUTPUT_NAME,
  MINILM_PREFIXES,
  minilmModelPaths,
  MissingEmbeddingsModelError,
  type MiniLmInferenceRunner,
} from "./minilm-onnx.js";
import { parseBertTokenizer } from "./tokenizer.js";

const DIM = 384;
const DOWNLOAD_COMMAND = "pnpm -C apps/server model:embeddings";

type Feeds = Parameters<MiniLmInferenceRunner["run"]>[0];
type Outputs = Awaited<ReturnType<MiniLmInferenceRunner["run"]>>;
type OutputTensor = Outputs[string];

const VOCAB: Record<string, number> = {
  "[PAD]": 0,
  "[UNK]": 1,
  "[CLS]": 2,
  "[SEP]": 3,
  un: 4,
  "##aff": 5,
  "##able": 6,
  refund: 7,
  "##s": 8,
  ".": 9,
  "'": 10,
  t: 11,
  cafe: 12,
  "499": 13,
  "-": 14,
  c: 15,
  usb: 16,
  "##b": 17,
  query: 18,
  ":": 19,
  passage: 20,
};

/** A tokenizer.json with the settings of the pinned file and a small vocabulary. */
const TOKENIZER_JSON = {
  version: "1.0",
  normalizer: { type: "BertNormalizer", clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: true },
  pre_tokenizer: { type: "BertPreTokenizer" },
  post_processor: {
    type: "TemplateProcessing",
    single: [{ SpecialToken: { id: "[CLS]", type_id: 0 } }, { Sequence: { id: "A", type_id: 0 } }, { SpecialToken: { id: "[SEP]", type_id: 0 } }],
  },
  model: { type: "WordPiece", unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100, vocab: VOCAB },
};
const tokenizer = parseBertTokenizer(TOKENIZER_JSON);
const TEXT = "Unaffable refunds.";

/** The value j of token row i of the fake output. */
const cell = (i: number, j: number): number => ((i + 1) * 0.5 + ((j * 7) % 11) - 5) / 3;

function fakeOutput(tokens: number, options: { dims?: readonly number[]; type?: string } = {}): OutputTensor {
  const data = new Float32Array(tokens * DIM);
  for (let i = 0; i < tokens; i += 1) {
    for (let j = 0; j < DIM; j += 1) data[i * DIM + j] = cell(i, j);
  }
  const type = options.type ?? "float32";
  return {
    type,
    dims: options.dims ?? [1, tokens, DIM],
    data: type === "float32" ? data : Int32Array.from(data, (v) => Math.round(v)),
  } as unknown as OutputTensor;
}

/** The L2-normalized mean of the rows of the fake output, computed in float64. */
function expectedVector(tokens: number): number[] {
  const mean: number[] = [];
  for (let j = 0; j < DIM; j += 1) {
    let sum = 0;
    for (let i = 0; i < tokens; i += 1) sum += Math.fround(cell(i, j));
    mean.push(sum / tokens);
  }
  const norm = Math.sqrt(mean.reduce((acc, v) => acc + v * v, 0));
  return mean.map((v) => v / norm);
}

interface FakeRunner extends MiniLmInferenceRunner {
  readonly feeds: Feeds[];
  readonly runCalls: () => number;
  readonly releaseCalls: () => number;
}

function fakeRunner(
  options: {
    inputNames?: readonly string[];
    outputNames?: readonly string[];
    answer?: (feeds: Feeds) => Promise<Outputs>;
  } = {},
): FakeRunner {
  const feeds: Feeds[] = [];
  let runs = 0;
  let releases = 0;
  return {
    inputNames: options.inputNames ?? [...MINILM_INPUT_NAMES],
    outputNames: options.outputNames ?? [MINILM_OUTPUT_NAME],
    feeds,
    runCalls: () => runs,
    releaseCalls: () => releases,
    async run(f: Feeds): Promise<Outputs> {
      runs += 1;
      feeds.push(f);
      if (options.answer !== undefined) return await options.answer(f);
      const n = f.input_ids?.dims[1] ?? 0;
      return { [MINILM_OUTPUT_NAME]: fakeOutput(n) };
    },
    async release(): Promise<void> {
      releases += 1;
    },
  };
}

const idsOf = (f: Feeds | undefined, name: string): number[] => Array.from(f?.[name]?.data as BigInt64Array, (v) => Number(v));

describe("MiniLmOnnxEmbeddingsAdapter", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-minilm-adapter-"));
    await writeFile(path.join(dir, "tokenizer.json"), JSON.stringify(TOKENIZER_JSON));
    await writeFile(path.join(dir, "model_quint8_avx2.onnx"), new Uint8Array(0));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("(i) has the name minilm-l6-v2-int8 and the dimension 384, and calls createRunner with the ONNX path", async () => {
    const runner = fakeRunner();
    const createRunner = vi.fn<(onnxPath: string) => Promise<MiniLmInferenceRunner>>(async () => runner);
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner });
    expect(MINILM_ADAPTER_NAME).toBe("minilm-l6-v2-int8");
    expect(adapter.name).toBe("minilm-l6-v2-int8");
    expect(adapter.dimension).toBe(384);
    expect(createRunner).toHaveBeenCalledTimes(1);
    expect(createRunner.mock.calls[0]?.[0]).toBe(path.join(dir, "model_quint8_avx2.onnx"));
    expect(minilmModelPaths(dir)).toEqual({
      onnxPath: path.join(dir, "model_quint8_avx2.onnx"),
      tokenizerPath: path.join(dir, "tokenizer.json"),
    });
    await adapter.close();
    expect(runner.releaseCalls()).toBe(1);
  });

  it("(a) gives no prefix by default, and adds the prefix of the kind when prefixes are given", async () => {
    expect(MINILM_PREFIXES).toEqual({ query: "", passage: "" });
    expect(Object.isFrozen(MINILM_PREFIXES)).toBe(true);
    const signal = new AbortController().signal;

    const plain = fakeRunner();
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => plain });
    await adapter.embed(TEXT, "query", signal);
    await adapter.embed(TEXT, "passage", signal);
    const ids = tokenizer.encode(TEXT, 256).ids;
    expect(idsOf(plain.feeds[0], "input_ids")).toEqual(ids);
    expect(idsOf(plain.feeds[1], "input_ids")).toEqual(ids);

    const prefixed = fakeRunner();
    const withPrefix = await loadMiniLmOnnxEmbeddingsAdapter({
      modelDir: dir,
      createRunner: async () => prefixed,
      prefixes: { query: "query: ", passage: "passage: " },
    });
    await withPrefix.embed(TEXT, "query", signal);
    await withPrefix.embed(TEXT, "passage", signal);
    expect(idsOf(prefixed.feeds[0], "input_ids")).toEqual(tokenizer.encode(`query: ${TEXT}`, 256).ids);
    expect(idsOf(prefixed.feeds[1], "input_ids")).toEqual(tokenizer.encode(`passage: ${TEXT}`, 256).ids);
    expect(idsOf(prefixed.feeds[0], "input_ids")).not.toEqual(ids);
  });

  it("(a) cuts a long text at 256 tokens", async () => {
    const runner = fakeRunner();
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner });
    const long = Array.from({ length: 300 }, () => "refunds").join(" ");
    await adapter.embed(long, "passage", new AbortController().signal);
    expect(idsOf(runner.feeds[0], "input_ids")).toEqual(tokenizer.encode(long, 256).ids);
    expect(runner.feeds[0]?.input_ids?.dims).toEqual([1, 256]);
  });

  it("(b) gives attention_mask 1 and token_type_ids 0 as int64 tensors with dims [1, n]", async () => {
    const runner = fakeRunner();
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner });
    await adapter.embed(TEXT, "query", new AbortController().signal);
    const f = runner.feeds[0];
    const n = tokenizer.encode(TEXT, 256).ids.length;
    expect(Object.keys(f ?? {}).sort()).toEqual(["attention_mask", "input_ids", "token_type_ids"]);
    for (const name of MINILM_INPUT_NAMES) {
      expect(f?.[name]?.type, name).toBe("int64");
      expect(f?.[name]?.dims, name).toEqual([1, n]);
    }
    expect(idsOf(f, "attention_mask")).toEqual(new Array<number>(n).fill(1));
    expect(idsOf(f, "token_type_ids")).toEqual(new Array<number>(n).fill(0));
  });

  it("(c) gives the L2-normalized mean of the output rows, with an L2 length of 1", async () => {
    const runner = fakeRunner();
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner });
    const vector = await adapter.embed(TEXT, "passage", new AbortController().signal);
    const n = tokenizer.encode(TEXT, 256).ids.length;
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector.length).toBe(384);
    const length = Math.sqrt(vector.reduce((acc, v) => acc + v * v, 0));
    expect(Math.abs(length - 1)).toBeLessThanOrEqual(1e-6);
    const expected = expectedVector(n);
    for (let j = 0; j < DIM; j += 1) expect(Math.abs((vector[j] ?? Number.NaN) - (expected[j] ?? 0))).toBeLessThanOrEqual(1e-6);
  });

  it("(d) rejects an aborted signal with 'aborted' and does not call run", async () => {
    const runner = fakeRunner();
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner });
    const controller = new AbortController();
    controller.abort();
    await expect(adapter.embed(TEXT, "query", controller.signal)).rejects.toThrow(/aborted/);
    expect(runner.runCalls()).toBe(0);
  });

  it("(e) rejects at once with 'aborted' when the signal aborts while run waits, and drops the late result", async () => {
    let finish: (() => void) | undefined;
    const runner = fakeRunner({
      answer: (f) =>
        new Promise<Outputs>((resolve) => {
          finish = () => resolve({ [MINILM_OUTPUT_NAME]: fakeOutput(f.input_ids?.dims[1] ?? 0) });
        }),
    });
    const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner });
    const controller = new AbortController();
    let settled = false;
    const pending = adapter.embed(TEXT, "query", controller.signal);
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => {
      expect(runner.runCalls()).toBe(1);
    });
    expect(settled).toBe(false);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(finish).toBeDefined();
    finish?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runner.runCalls()).toBe(1);
  });

  it("(f) rejects wrong output dims, a non-float32 output and an absent output", async () => {
    const signal = new AbortController().signal;
    const n = tokenizer.encode(TEXT, 256).ids.length;
    const cases: Outputs[] = [
      { [MINILM_OUTPUT_NAME]: fakeOutput(n, { dims: [1, n, 383] }) },
      { [MINILM_OUTPUT_NAME]: fakeOutput(n, { dims: [1, n + 1, DIM] }) },
      { [MINILM_OUTPUT_NAME]: fakeOutput(n, { dims: [2, n, DIM] }) },
      { [MINILM_OUTPUT_NAME]: fakeOutput(n, { type: "int32" }) },
      {},
    ];
    for (const out of cases) {
      const runner = fakeRunner({ answer: async () => out });
      const adapter = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner });
      await expect(adapter.embed(TEXT, "query", signal)).rejects.toThrow(Error);
    }
  });

  it("(g) gives MissingEmbeddingsModelError with the download command and the absent path, and does not call createRunner", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "amadeus-minilm-empty-"));
    const onlyTokenizer = await mkdtemp(path.join(tmpdir(), "amadeus-minilm-tok-"));
    try {
      await writeFile(path.join(onlyTokenizer, "tokenizer.json"), JSON.stringify(TOKENIZER_JSON));
      const createRunner = vi.fn(async () => fakeRunner());

      const both = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: empty, createRunner }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(both).toBeInstanceOf(MissingEmbeddingsModelError);
      const bothError = both as MissingEmbeddingsModelError;
      expect(bothError.name).toBe("MissingEmbeddingsModelError");
      expect(bothError.message.startsWith("The embeddings model files are absent: ")).toBe(true);
      expect(bothError.message).toContain(DOWNLOAD_COMMAND);
      expect(bothError.message).toContain(path.join(empty, "model_quint8_avx2.onnx"));
      expect(bothError.message).toContain(path.join(empty, "tokenizer.json"));
      expect([...bothError.missing].sort()).toEqual(
        [path.join(empty, "model_quint8_avx2.onnx"), path.join(empty, "tokenizer.json")].sort(),
      );

      const one = await loadMiniLmOnnxEmbeddingsAdapter({ modelDir: onlyTokenizer, createRunner }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(one).toBeInstanceOf(MissingEmbeddingsModelError);
      expect((one as MissingEmbeddingsModelError).missing).toEqual([path.join(onlyTokenizer, "model_quint8_avx2.onnx")]);
      expect((one as Error).message).toContain(DOWNLOAD_COMMAND);

      const absentDir = path.join(empty, "no-such-folder");
      expect(() => minilmModelPaths(absentDir)).toThrow(MissingEmbeddingsModelError);
      expect(() => minilmModelPaths(absentDir)).toThrow(DOWNLOAD_COMMAND);
      expect(createRunner).not.toHaveBeenCalled();
    } finally {
      await rm(empty, { recursive: true, force: true });
      await rm(onlyTokenizer, { recursive: true, force: true });
    }
  });

  it("(h) rejects the load and calls release 1 time when the input or output names are wrong", async () => {
    const wrongInputs: readonly (readonly string[])[] = [
      ["input_ids", "attention_mask"],
      ["attention_mask", "input_ids", "token_type_ids"],
      ["input_ids", "attention_mask", "token_type_ids", "extra"],
    ];
    for (const inputNames of wrongInputs) {
      const runner = fakeRunner({ inputNames });
      await expect(loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => runner })).rejects.toThrow(Error);
      expect(runner.releaseCalls(), JSON.stringify(inputNames)).toBe(1);
    }
    const noOutput = fakeRunner({ outputNames: ["sentence_embedding"] });
    await expect(loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir, createRunner: async () => noOutput })).rejects.toThrow(Error);
    expect(noOutput.releaseCalls()).toBe(1);
  });
});
