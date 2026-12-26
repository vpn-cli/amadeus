# Spike: local embeddings models for the help search

This standalone spike runs small embeddings models in ONNX on `onnxruntime-node`.
It compares them with the lexical retriever of the help search, on the same corpus and the same query set.
The spike is not a member of the root workspace. `apps/server` has its own copy of the MiniLM code, see the section Work that is not done.
ESLint ignores `spikes/**`, and no CI job runs this spike. Thus CI needs no file from `out/`.

## Status

- The model facts below come from the model cards, the file lists of the model host and the config files of the model repos. The read date is 2026-12-25.
- The script `model` downloads the pinned files with no API key. It checks the size and the SHA-256 of each file.
- The files go to `spikes/help-embeddings/out/<model id>/`. That folder is in `.gitignore`, so no model file is in git.
- The script `start` measures one variant. It makes no network call: it does not download, and `fetch` throws during the run.
- The section Results has the runs of 2026-12-25.
- The section Recommendation selects all-MiniLM-L6-v2 with the file `onnx/model_quint8_avx2.onnx`.
- The server uses the recommended file with `HELP_RETRIEVER=minilm` (2026-12-26). The default retriever of the server stays `lexical`.

## Candidates

The spike measures 3 model files of 2 models. It measures 4 variants, because the bge model card gives a query instruction as an option.

| Variant | Model | File | Query text |
| --- | --- | --- | --- |
| `minilm-l6-v2` | all-MiniLM-L6-v2 | `onnx/model.onnx` | The query |
| `minilm-l6-v2-int8` | all-MiniLM-L6-v2 | `onnx/model_quint8_avx2.onnx` | The query |
| `bge-small-en-v1.5` | bge-small-en-v1.5 | `onnx/model.onnx` | The query |
| `bge-small-en-v1.5-instruction` | bge-small-en-v1.5 | `onnx/model.onnx` | The query instruction, then the query |

The variant id `minilm-l6-v2-int8` is a short name of the quantized file.
The model card does not describe the ONNX files. The file name says `quint8` and `avx2`. This spike did not read the quantization settings of the file.

The passage text of an article is the title, a full stop, a space and the body. This rule is a choice of this spike.
No passage gets the query instruction. The bge model card says: "In all cases, **no instruction** needs to be added to passages."

## Model facts

The tensor facts come from the output of `pnpm -C spikes/help-embeddings model` with `onnxruntime-node` 1.31.1.
The 3 files have the same tensors.

### all-MiniLM-L6-v2

| Fact | Value | Source |
| --- | --- | --- |
| Model | all-MiniLM-L6-v2. The base model is `nreimers/MiniLM-L6-H384-uncased`, with 6 layers and a hidden size of 384. | Model card; `config.json` (`num_hidden_layers` 6, `hidden_size` 384) |
| Model repo | `sentence-transformers/all-MiniLM-L6-v2` on Hugging Face | https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2 |
| Version | Commit `1110a243fdf4706b3f48f1d95db1a4f5529b4d41` of the model repo (last change 2026-06-01T06:29:13Z) | https://huggingface.co/api/models/sentence-transformers/all-MiniLM-L6-v2/revision/main |
| Licence | Apache-2.0 | Model card front matter `license: apache-2.0` |
| File 1 | `onnx/model.onnx`, 90405214 bytes, SHA-256 `6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452` | Fields `size` and `lfs.oid` of https://huggingface.co/api/models/sentence-transformers/all-MiniLM-L6-v2/tree/main/onnx |
| File 2 | `onnx/model_quint8_avx2.onnx`, 23046789 bytes, SHA-256 `b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21` | The same file list |
| Source URL | `https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/<file>` | Model host, public, no API key |
| Input tensors | `input_ids`, `attention_mask` and `token_type_ids`: each `int64`, `[batch_size, sequence_length]` | `pnpm -C spikes/help-embeddings model` |
| Output tensor | `last_hidden_state`: `float32`, `[batch_size, sequence_length, 384]` | `pnpm -C spikes/help-embeddings model` |
| Pooling | The mean of the token vectors with the attention mask, then an L2 normalization | Model card (`mean_pooling` and `F.normalize`); `1_Pooling/config.json` (`pooling_mode_mean_tokens` true); `modules.json` (`2_Normalize`) |
| Maximum length | 256 word pieces. The model card says: "By default, input text longer than 256 word pieces is truncated." | Model card; `sentence_bert_config.json` (`max_seq_length` 256) |
| Tokenizer | `tokenizer.json`, 466247 bytes, SHA-256 `be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037`. BERT WordPiece, lower case, 30522 tokens. | See the section Tokenizer |

### bge-small-en-v1.5

| Fact | Value | Source |
| --- | --- | --- |
| Model | bge-small-en-v1.5, a BERT model with 12 layers and a hidden size of 384 | Model card; `config.json` (`num_hidden_layers` 12, `hidden_size` 384) |
| Model repo | `BAAI/bge-small-en-v1.5` on Hugging Face | https://huggingface.co/BAAI/bge-small-en-v1.5 |
| Version | v1.5. Commit `5c38ec7c405ec4b44b94cc5a9bb96e735b38267a` of the model repo (last change 2024-02-22T03:36:23Z) | https://huggingface.co/api/models/BAAI/bge-small-en-v1.5/revision/main |
| Licence | MIT. The section License of the model card says: "The released models can be used for commercial purposes free of charge." | Model card front matter `license: mit`; section License |
| File | `onnx/model.onnx`, 133093490 bytes, SHA-256 `828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35` | Fields `size` and `lfs.oid` of https://huggingface.co/api/models/BAAI/bge-small-en-v1.5/tree/main/onnx |
| Source URL | `https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a/<file>` | Model host, public, no API key |
| Input tensors | `input_ids`, `attention_mask` and `token_type_ids`: each `int64`, `[batch_size, sequence_length]` | `pnpm -C spikes/help-embeddings model` |
| Output tensor | `last_hidden_state`: `float32`, `[batch_size, sequence_length, 384]` | `pnpm -C spikes/help-embeddings model` |
| Pooling | The vector of the first token (`[CLS]`), then an L2 normalization | Model card ("select the last hidden state of the first token (i.e., [CLS])"); `1_Pooling/config.json` (`pooling_mode_cls_token` true); `modules.json` (`2_Normalize`) |
| Maximum length | 512 tokens | `sentence_bert_config.json` (`max_seq_length` 512) |
| Query instruction | `Represent this sentence for searching relevant passages: ` | Model card, table Model List |
| Tokenizer | `tokenizer.json`, 711396 bytes, SHA-256 `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66`. BERT WordPiece, lower case, 30522 tokens. | See the section Tokenizer |

The bge model card says about the instruction: "The best method to decide whether to add instructions for queries is choosing the setting that achieves better performance on your task."
Thus the spike measures bge with and without the instruction.

### Tokenizer

The host gives no SHA-256 for `tokenizer.json`, because the file is not in LFS.
The file list gives its git blob SHA-1: `cb202bfe2e3c98645018a6d12f182a434c9d3e02` (MiniLM) and `688882a79f44442ddc1f60d70334a7ff5df0fb47` (bge).
The downloaded files have these blob SHA-1 values. The SHA-256 values in the tables come from these downloaded files.

The 2 `tokenizer.json` files have the same settings:

- Normalizer `BertNormalizer`: `clean_text` true, `handle_chinese_chars` true, `strip_accents` null, `lowercase` true.
- Pre-tokenizer `BertPreTokenizer`. Model `WordPiece`: `unk_token` `[UNK]`, prefix `##`, `max_input_chars_per_word` 100, 30522 tokens.
- Post-processor `TemplateProcessing`: `[CLS]` (id 101), the text, `[SEP]` (id 102).

The MiniLM file also sets a truncation and a padding of 128 tokens. The spike does not use them: it encodes 1 text at a time with no padding.
The longest text of the help search has 87 tokens with `[CLS]` and `[SEP]`, so no text is cut.

`tokenizer.ts` is a TypeScript copy of these steps. It throws for a `tokenizer.json` with other settings.
The script `reference` encodes each text with the Hugging Face tokenizers library 1.0.1 and writes `reference/tokens-reference.json`.
Before each measurement, the script `start` compares the ids of `tokenizer.ts` with that file. If one id is different, the run stops.

## Licences

- all-MiniLM-L6-v2: Apache-2.0. The licence permits use, change and redistribution. A copy must keep the licence and the notices.
- bge-small-en-v1.5: MIT. The licence permits use and redistribution if the copy keeps the copyright notice and the licence.
- This spike does not redistribute a model file: the files are in `out/`, which is not in git.
- `onnxruntime-node` 1.31.1: MIT (the `license` field of its package.json). It is the only runtime dependency of the spike.
- The Python package `tokenizers` 1.0.1: Apache-2.0 (the `license_expression` field of https://pypi.org/pypi/tokenizers/json). Only the script `reference` uses it.
- The spike adds no package to `apps/server`. It makes no account and uses no paid service.

## Commands

Run each command from the repo root. No command needs an API key.

1. Install the dependencies of the spike: `pnpm -C spikes/help-embeddings install`
2. Download the files of all models and show the tensors: `pnpm -C spikes/help-embeddings model`
3. Download the files of one model: `pnpm -C spikes/help-embeddings model --model minilm-l6-v2-int8`
4. Run the unit tests (fake fetch, fake model, no network, no model file): `pnpm -C spikes/help-embeddings test`
5. Run the typecheck: `pnpm -C spikes/help-embeddings typecheck`
6. Measure one variant: `pnpm -C spikes/help-embeddings start --variant minilm-l6-v2-int8`
7. Write `out/results.md` from the results of all measured variants: `pnpm -C spikes/help-embeddings report`
8. Make the reference ids again: `pnpm -C spikes/help-embeddings reference`

The script `reference` needs uv. uv gets the pinned Python package `tokenizers` from PyPI. The script reads only the downloaded `tokenizer.json` files.

The script `model` downloads a file only if the file in `out/` has a different SHA-256.
If the host refuses the download, the script writes `Download refused: HTTP <status>` and stops with exit code 1.
If the size of the download is not the pinned value, the script writes `Size mismatch`. If the SHA-256 is not the pinned value, it writes `SHA-256 mismatch`.
In both cases, the script stops with exit code 1.
The script downloads only the ONNX file and `tokenizer.json`. It runs no script of the model repo.

The script `start` uses the corpus, the query set, the lexical retriever and the hit rule of `apps/server` with no change.
Its option `--repeats=<n>` sets the number of measured rounds, from 1 to 1000. The default is 50, as in the report of the help search.

## Method

The hit rule is the rule of [docs/help-search-report.md](../../docs/help-search-report.md).
A query that expects an article is a hit at 1 if the first result is that article. It is a hit at 3 if that article is in the first 3 results.
A query that expects `none` is a hit only if the retriever gives no result.

The lexical retriever gives no result when no word of the query is in the corpus. An embeddings retriever gives a cosine score for each article, so it always gives 3 articles.
Thus it needs a minimum score for the 8 queries that expect `none`.
The spike gives 3 results for each retriever:

- No minimum score.
- The minimum score that all 50 queries select. The rule is the rule of the lexical retriever: the most hits at 1, then the most hits at 3. If 2 values are equal, the lower value wins.
- Leave-one-out: each query gets the minimum score that the other 49 queries select. Thus no query is scored with a value that it selected.

The grid of the cosine score is 0.00 to 1.00, with a step of 0.01. The lexical grid is 0 to 6, with a step of 0.25 (the grid of `lexical-retriever.ts`).
The lexical value of the server (2.75) was selected with all 50 queries. Thus leave-one-out is the fair comparison for both retrievers.

One sample of time is 1 awaited search for 1 query, with a limit of 3 results. A search with a model includes the tokenizer, the model call, the pooling and the cosine scores.
The article vectors are made 1 time, before the measurement. The search uses the minimum score that all queries selected.
First, the script does 1 round through all queries with no measurement. Then it does 50 rounds with measurement, so n is 50 queries times 50 rounds.
The median and the p90 use the nearest-rank method of `apps/server/scripts/help-search/report.ts`.
The script also measures the lexical retriever in the same process, before the model loads.

The session options are the options of `spikes/silero-vad` and `apps/server`: CPU, 1 intra-op thread and 1 inter-op thread.
Each variant ran in its own process, under the check lock of the worktrees (`heavy.mjs --exclusive`). Thus no other check of the worktrees ran at the same time.
Other programs ran on the machine at the same time.

The memory is the resident set size (RSS) of the process, from `process.memoryUsage().rss`.
The model RSS is the RSS after the 21 article vectors minus the RSS after the import of `onnxruntime-node`. Thus it includes the session and the work memory of the model.
The peak RSS is `process.resourceUsage().maxRSS` of the whole process. It includes Node.js, tsx and the corpus.
Each memory value comes from 1 process run (n = 1). The spike does not force a garbage collection.

## Results

The runs were on 2026-12-25, on one machine: Node.js v24.24.0, win32, x64, AMD Ryzen 7 6800H with Radeon Graphics, 16 logical CPUs.
The tables are a copy of `out/results.md`.
In the hit rate table, the columns All have n = 50 queries, the columns Article have n = 42 and the column None has n = 8.

### Hit rate

The columns give the hit rate of all queries at 1 and at 3. Then they give the queries that expect an article, and the queries that expect `none`.

| Retriever | Minimum score | All at 1 | All at 3 | Article at 1 | Article at 3 | None |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| bm25-lexical | 2.75 (server value) | 68.0 % (34 of 50) | 74.0 % (37 of 50) | 64.3 % (27 of 42) | 71.4 % (30 of 42) | 87.5 % (7 of 8) |
| bm25-lexical | 2.75 (selected with all queries) | 68.0 % (34 of 50) | 74.0 % (37 of 50) | 64.3 % (27 of 42) | 71.4 % (30 of 42) | 87.5 % (7 of 8) |
| bm25-lexical | leave-one-out (0.00 to 2.75) | 62.0 % (31 of 50) | 68.0 % (34 of 50) | 64.3 % (27 of 42) | 71.4 % (30 of 42) | 50.0 % (4 of 8) |
| minilm-l6-v2 | none | 70.0 % (35 of 50) | 80.0 % (40 of 50) | 83.3 % (35 of 42) | 95.2 % (40 of 42) | 0.0 % (0 of 8) |
| minilm-l6-v2 | 0.37 (selected with all queries) | 84.0 % (42 of 50) | 94.0 % (47 of 50) | 81.0 % (34 of 42) | 92.9 % (39 of 42) | 100.0 % (8 of 8) |
| minilm-l6-v2 | leave-one-out (0.27 to 0.37) | 80.0 % (40 of 50) | 90.0 % (45 of 50) | 81.0 % (34 of 42) | 92.9 % (39 of 42) | 75.0 % (6 of 8) |
| minilm-l6-v2-int8 | none | 72.0 % (36 of 50) | 80.0 % (40 of 50) | 85.7 % (36 of 42) | 95.2 % (40 of 42) | 0.0 % (0 of 8) |
| minilm-l6-v2-int8 | 0.36 (selected with all queries) | 86.0 % (43 of 50) | 94.0 % (47 of 50) | 83.3 % (35 of 42) | 92.9 % (39 of 42) | 100.0 % (8 of 8) |
| minilm-l6-v2-int8 | leave-one-out (0.27 to 0.36) | 82.0 % (41 of 50) | 90.0 % (45 of 50) | 83.3 % (35 of 42) | 92.9 % (39 of 42) | 75.0 % (6 of 8) |
| bge-small-en-v1.5 | none | 68.0 % (34 of 50) | 78.0 % (39 of 50) | 81.0 % (34 of 42) | 92.9 % (39 of 42) | 0.0 % (0 of 8) |
| bge-small-en-v1.5 | 0.63 (selected with all queries) | 80.0 % (40 of 50) | 90.0 % (45 of 50) | 78.6 % (33 of 42) | 90.5 % (38 of 42) | 87.5 % (7 of 8) |
| bge-small-en-v1.5 | leave-one-out (0.58 to 0.66) | 74.0 % (37 of 50) | 84.0 % (42 of 50) | 76.2 % (32 of 42) | 88.1 % (37 of 42) | 62.5 % (5 of 8) |
| bge-small-en-v1.5-instruction | none | 68.0 % (34 of 50) | 78.0 % (39 of 50) | 81.0 % (34 of 42) | 92.9 % (39 of 42) | 0.0 % (0 of 8) |
| bge-small-en-v1.5-instruction | 0.64 (selected with all queries) | 84.0 % (42 of 50) | 92.0 % (46 of 50) | 81.0 % (34 of 42) | 90.5 % (38 of 42) | 100.0 % (8 of 8) |
| bge-small-en-v1.5-instruction | leave-one-out (0.60 to 0.64) | 82.0 % (41 of 50) | 90.0 % (45 of 50) | 81.0 % (34 of 42) | 90.5 % (38 of 42) | 87.5 % (7 of 8) |

The lexical row with the server value has the same hit rates as `docs/help-search-report.md`: 68.0 % at 1 and 74.0 % at 3 (n = 50).
Thus the spike uses the same data and the same hit rule as that report.

### Paired comparison at 1

Both retrievers use leave-one-out. The p-value is the two-sided exact McNemar test of the 2 columns with a hit for one retriever only.

| Variant | Hit at 1 for bm25-lexical only | Hit at 1 for the variant only | Both | Neither | p | n |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| minilm-l6-v2 | 0 | 9 | 31 | 10 | 0.0039 | 50 |
| minilm-l6-v2-int8 | 0 | 10 | 31 | 9 | 0.0020 | 50 |
| bge-small-en-v1.5 | 3 | 9 | 28 | 10 | 0.1460 | 50 |
| bge-small-en-v1.5-instruction | 1 | 11 | 30 | 8 | 0.0063 | 50 |

### Time for one query

The column Added median is the median of the variant minus the median of the lexical retriever in the same run.

| Retriever | Search median (ms) | Search p90 (ms) | n (searches) | Inference median (ms) | Inference p90 (ms) | Added median (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| bm25-lexical (run of minilm-l6-v2) | 0.008 | 0.014 | 2500 | n/a | n/a | 0 |
| bm25-lexical (run of minilm-l6-v2-int8) | 0.009 | 0.016 | 2500 | n/a | n/a | 0 |
| bm25-lexical (run of bge-small-en-v1.5) | 0.008 | 0.014 | 2500 | n/a | n/a | 0 |
| bm25-lexical (run of bge-small-en-v1.5-instruction) | 0.008 | 0.012 | 2500 | n/a | n/a | 0 |
| minilm-l6-v2 | 6.230 | 9.404 | 2500 | 6.094 | 9.182 | 6.222 |
| minilm-l6-v2-int8 | 4.422 | 10.331 | 2500 | 4.284 | 9.909 | 4.413 |
| bge-small-en-v1.5 | 10.507 | 13.759 | 2500 | 10.385 | 13.582 | 10.499 |
| bge-small-en-v1.5-instruction | 16.580 | 25.922 | 2500 | 16.416 | 25.581 | 16.572 |

In the bge variant with the instruction, the instruction comes before each query, so each query has more tokens.
This variant has the slowest search of the 4 variants.

### Load time and memory

| Variant | ONNX file (bytes) | Session create (ms) | Article vectors (ms, 1 run) | Runtime import RSS (MiB) | Model RSS (MiB) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| minilm-l6-v2 | 90405214 | 950.9 | 825.3 | 2.8 | 116.3 | 242.4 |
| minilm-l6-v2-int8 | 23046789 | 1201.5 | 542.8 | 2.9 | 56.7 | 163.0 |
| bge-small-en-v1.5 | 133093490 | 461.7 | 1077.3 | 2.6 | 159.2 | 284.6 |
| bge-small-en-v1.5-instruction | 133093490 | 451.3 | 1066.2 | 2.8 | 159.1 | 286.4 |

## Recommendation

Use all-MiniLM-L6-v2 with the file `onnx/model_quint8_avx2.onnx` (variant `minilm-l6-v2-int8`), with a minimum cosine score.
Keep the lexical retriever as the default until the human steps are done.

The reasons:

1. With leave-one-out, the variant gives 82.0 % at 1 (41 of 50) and 90.0 % at 3 (45 of 50). The lexical retriever gives 62.0 % (31 of 50) and 68.0 % (34 of 50).
2. In the paired comparison at 1, 10 queries are a hit for the variant only, and 0 queries for the lexical retriever only. The exact McNemar p is 0.0020 (n = 50 queries).
3. The file `onnx/model.onnx` of the same model gives 80.0 % at 1 (40 of 50) with leave-one-out. The difference is 1 query, so this set shows no difference between the 2 files.
4. The quantized file has 23046789 bytes, and `onnx/model.onnx` has 90405214 bytes. Its model RSS is 56.7 MiB, against 116.3 MiB (n = 1 run each).
5. The bge variant with the instruction also gives 82.0 % at 1 with leave-one-out. But its search median is 16.580 ms (n = 2500 searches), and its file has 133093490 bytes.
6. The search of the variant has a median of 4.422 ms and a p90 of 10.331 ms (n = 2500 searches). The added median is 4.413 ms.

The minimum score that all queries select for the variant is 0.36. With leave-one-out, the selected values are from 0.27 to 0.36.
A server value must come from a larger query set, because this set selected the value.

## Limits

- One agent wrote the articles, the queries and both retrievers, so the query set is not an independent test.
- The set has 50 queries, and only 8 of them expect `none`. A difference of 1 or 2 queries is not a real difference.
- The minimum score of each retriever was selected with this query set. Leave-one-out gives a result with no query in its own selection.
- The spike selected the recommended variant after it saw the results of 4 variants. This selection also used this query set.
- The times come from one machine. Other programs ran on that machine at the same time.
- The spike measured the quantized file on one CPU only. It did not measure it on the CI runner or on a deploy host.
- Each memory value comes from 1 run. RSS also includes memory that the process keeps after a garbage collection.
- No Python run of a model was compared with the vectors of this spike. The pooling follows the code of the model cards.
- The tokenizer check covers the 71 texts of each variant. The corpus and the queries have only ASCII characters.
- `onnxruntime-node` 1.31.1 cannot stop a call of `session.run` that has started. Its type file says that the run option `terminate` is "available only in WebAssembly backend". Thus the adapter can check the signal only before and after the model call.
- The spike measures the retriever only. A turn with `search_help` also makes a second LLM request, and the spike does not measure it.

## Human steps

These steps need Vipin. Vipin did steps 1 and 2 on 2026-12-26. Steps 3 and 4 are open.

1. Approve the contract change below in `apps/server/src/adapters/types.ts`. Reason: the file is a human-owned contract.
2. Select how the model file gets to the server and to CI (decision below).
3. Measure the model on the CPU of the deploy host before a change of the default.
4. Get queries from a person who did not write the articles. Then select the minimum score again.

### Contract change

Add this block to `apps/server/src/adapters/types.ts`, after the section `// --- Tool ---` and before the section `// --- Clips ---`.
The other parts of the file do not change. A failed search is an error of the tool `search_help`, so `STAGE_ERROR_CODES` does not change.

```ts
// --- Embeddings ---
export interface EmbeddingsAdapter {
  readonly name: string;
  /** The number of values in each vector. */
  readonly dimension: number;
  /**
   * Gives the vector of one text, with an L2 length of 1. The adapter adds the
   * prefix of the model for the kind of text. Rejects when the signal is aborted.
   */
  embed(text: string, kind: "query" | "passage", signal: AbortSignal): Promise<Float32Array>;
}
```

### Server files

After the approval, an agent can write these files:

- `apps/server/src/adapters/embeddings/minilm-onnx.ts`: the adapter. It is the only file that imports `onnxruntime-node` for the model. It loads the ONNX file and `tokenizer.json`, with the session options of the Silero adapter. It copies `tokenizer.ts` and `pooling.ts` of this spike. It checks the signal before and after `session.run`.
- `apps/server/src/adapters/embeddings/minilm-onnx.test.ts`: tests with a fake runner and a small fake `tokenizer.json`, as `apps/server/src/adapters/vad/silero.test.ts` does. No test needs the model file.
- `apps/server/src/tools/help/embedding-retriever.ts`: a copy of `embedding-retriever.ts` of this spike, on `EmbeddingsAdapter`. It has the `HelpRetriever` interface, so `search_help` does not change.
- `apps/server/src/tools/help/config.ts`: a new value `HELP_RETRIEVER`, `lexical` (default) or `minilm`.
- `apps/server/src/adapters/factory.ts`: with `HELP_RETRIEVER=minilm`, make the adapter and the retriever. Make the 21 article vectors in `preloadModels`, as for the Silero model.

The search runs inside the tool call of `search_help`. It is not a new pipeline stage of the turn.

### Decision: the model file on the server and in CI

- Option A (recommended): commit the quantized file (23046789 bytes) and its `tokenizer.json` to `apps/server/src/assets/models/`, with the Apache-2.0 licence text. The Silero model is in that folder now. The Dockerfile copies `apps/server`, so the image gets the files. CI gets them with the checkout and needs no network.
- Option B: keep the files out of git. A script downloads them with the pinned SHA-256, as `download-model.ts` does. The Dockerfile runs it in the stage `server-deps`, and CI keeps the files in a cache with the SHA-256 as the key. Then each image build needs access to huggingface.co.

Both options need no account and no API key.
With both options, the unit tests in CI use a fake runner. Only a test that loads the real file needs the file in CI.

## Work that is not done

- Vipin approved the contract change (helpemb-1) and option B (helpemb-2) on 2026-12-26. The model files stay out of git.
- The server has the model now: `HELP_RETRIEVER=minilm` selects the embeddings retriever. See [docs/help-search.md](../../docs/help-search.md).
- A change of the default retriever of the server. The default stays `lexical`.
- A measurement on the CI runner and on the deploy host (helpemb-3).
- An independent query set (helpemb-4), and eval scenarios with the model.
- A Python run of a model to compare the vectors.
