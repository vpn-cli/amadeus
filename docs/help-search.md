# Help search

This document tells how the help search works, how to enable it and how to measure it. It also tells what is not done.

## What it does

The tool `search_help` gives the best help articles of the demo shop to the LLM.
The LLM can then answer a general question, for example about delivery, returns, refunds, payment, warranty or the account.
The LLM must answer only from the articles in the tool result.

This is part 1 of the help-article search of Phase 4 (docs/ROADMAP.md section 8).
Part 1 has the corpus, the labeled query set, a lexical retriever with no model, the tool and a measurement command.
With a real LLM, the default of `HELP_SEARCH` comes from `PROMPT_VERSION`. The help search is on by default with `voice-v4`, and off by default with `voice-v3.3`.
Part 3 adds an embeddings retriever with a local model. The lexical retriever stays the default retriever.

The code is in `apps/server/src/tools/search-help.ts` and `apps/server/src/tools/help/`.

## Data

The help articles and the queries are demo data.
The shop, its rules, its times and its prices are invented for this repo. They are not the rules of a real shop.

The corpus is `apps/server/config/help/articles.json`. It has 21 articles. Each article has an `id`, a `title` and a `body`.
The query set is `apps/server/config/help/queries.json`. It has 50 queries. Each query has an `id`, a `query` and an `expected` value.
The `expected` value is the id of the article that answers the query, or `none`.
Of the 50 queries, 42 queries expect an article, and 8 queries expect `none`.

The file `apps/server/config/help/user-text-pairs.json` has 164 pairs for the second search. The section "Rule of the second search" tells about them.

The code in `apps/server/src/tools/help/corpus.ts` and `apps/server/src/tools/help/query-set.ts` reads and validates the 2 files.
A query must not copy or contain the title of an article. Each `expected` value must be the id of an article or `none`.

## Retriever

The small interface `HelpRetriever` is in `apps/server/src/tools/help/retriever.ts`.
A retriever has a `name` and a `search` function. The search gives the best articles first, or an empty list if no article matches.
The search takes a limit and the AbortSignal of the turn. It rejects if the signal is aborted.
The tool depends only on this interface. Thus a later retriever can replace the lexical retriever with no change to the tool.

The lexical retriever is `createLexicalHelpRetriever` in `apps/server/src/tools/help/lexical-retriever.ts`. Its name is `bm25-lexical`.
It is pure TypeScript. It uses no model, no network, no I/O and no clock. It makes its index 1 time, when it is made.

The retriever makes tokens from the text in these steps:

1. It changes the text to lower case.
2. It removes contractions. For example, it removes "doesn't", and "I've" becomes "I". These parts are common words only.
3. It splits the text at each character that is not a-z or 0-9.
4. It removes the words of a fixed list of common English words.
5. It removes 1 final ing, ed, es or s from each word.

The score is the BM25 score. The values of `DEFAULT_LEXICAL_PARAMS` are:

| Value | Default | Meaning |
| --- | --- | --- |
| `k1` | 1.2 | The BM25 saturation of the term frequency. |
| `b` | 0.75 | The BM25 normalization of the length. |
| `titleWeight` | 3 | A title token counts as this number of body tokens. |
| `minScore` | 2.75 | A hit must have this score or more. |

In words: k1 is 1.2, b is 0.75, the title weight is 3 and the minimum score is 2.75.
If 2 hits have the same score, the article id gives the sequence.
The title weight and the minimum score were selected with the committed query set. Thus the query set is not an independent test.

## Embeddings retriever

The embeddings retriever is the second retriever of the help search. The value `HELP_RETRIEVER=minilm` selects it.
It uses the model all-MiniLM-L6-v2 in ONNX, with the quantized file of the spike [spikes/help-embeddings](../spikes/help-embeddings/README.md).

These files make the embeddings retriever:

- `apps/server/src/adapters/types.ts` has the interface `EmbeddingsAdapter`. Vipin approved this contract change on 2026-12-26 (helpemb-1).
- `apps/server/src/adapters/embeddings/minilm-onnx.ts` is the adapter. It is the only file that loads the embeddings model with `onnxruntime-node`.
- `apps/server/src/adapters/embeddings/tokenizer.ts` and `apps/server/src/adapters/embeddings/pooling.ts` are copies of the spike code.
- `apps/server/src/tools/help/embedding-retriever.ts` is the retriever. It has the `HelpRetriever` interface, so the tool `search_help` does not change.

The retriever makes 1 vector for each of the 21 articles in `preloadModels`, at the server start.
The passage text of an article is the title, a full stop, a space and the body.
For each search, the adapter makes 1 vector of the query. The score of an article is the cosine similarity of the 2 vectors.
A hit must have a score of 0.36 or more. This minimum cosine score comes from the spike.
If 2 hits have the same score, the article id gives the sequence.

The model card of all-MiniLM-L6-v2 gives no prefix for a query or a passage. Thus the adapter adds an empty prefix.
Each vector has 384 values and an L2 length of 1. A text gets a maximum of 256 tokens, with `[CLS]` and `[SEP]`.

Each search takes the AbortSignal of the turn. If the signal is aborted before the search, the search rejects and makes no model call.
A started model call cannot stop, because `onnxruntime-node` cannot stop a started run.
Thus the search rejects at once on abort, and the late result is dropped.

The tests are in `apps/server/src/adapters/embeddings/minilm-onnx.test.ts` and `apps/server/src/tools/help/embedding-retriever.test.ts`.
They use a fake runner or a fake `EmbeddingsAdapter`. They need no model file and no API key.

### Model files

The model files are not in git. Vipin approved this option (option B of helpemb-2) on 2026-12-26.
Download the files with `pnpm -C apps/server model:embeddings` from the repo root.
The command writes the files to `apps/server/models/minilm-l6-v2-int8/`. That folder is in `.gitignore`.

The source is the repo `sentence-transformers/all-MiniLM-L6-v2` on huggingface.co, at the commit `1110a243fdf4706b3f48f1d95db1a4f5529b4d41`.

| File in the repo of the model | Size | SHA-256 |
| --- | --- | --- |
| `onnx/model_quint8_avx2.onnx` | 23046789 bytes | `b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21` |
| `tokenizer.json` | 466247 bytes | `be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037` |

The command checks the size and the SHA-256 of each file. If a check fails, it deletes the file and exits with a non-zero code.
The download needs no account and no API key.

If a model file is absent, `preloadModels` rejects and the server start stops.
The message names the absent file and the download command `pnpm -C apps/server model:embeddings`.

### Docker image

The default image build does not download the model. Thus it needs no network access to huggingface.co.
The build argument `HELP_EMBEDDINGS=minilm` adds the download to the stage `server-deps`. Give it as `--build-arg HELP_EMBEDDINGS=minilm` to `docker build`.
The default value of the build argument is `off`. A different value stops the build.
The CI job `container` builds the image with the default value.

## Tool

The tool `search_help` is in `apps/server/src/tools/search-help.ts`.
The Zod schema `SearchHelpArgsSchema` permits 1 key, `query`. The query is a string of 1 to 300 characters after a trim.
The schema does not accept a different key.

The tool gives a maximum of 3 articles, with the best article first.
The text of each article has a maximum of 500 characters. A longer body is cut at the last space, and the tool adds "...".

The found result has the keys `found` (true), `query` and `articles`. Each article has the keys `ref`, `title` and `text`.
The `query` of a found result is the text that matched.
The not_found result has the keys `found` (false), `query`, `status` and `message`.
The `status` is `not_found`, and the `message` is "No help article matches this question."

The tool uses the AbortSignal of the tool context. If the signal is aborted before the search, the tool rejects and does not call the retriever.
If the signal aborts during the search, the tool rejects at once. An error of the retriever goes to the tool executor.

The result uses the key `ref` for the article id, not `id`.
Reason: `extractKnownIdsFromToolResult` in `apps/server/src/pipeline/spoken-form.ts` reads each key `id`, `*_id` and `*Id` as an order ID.

`AppToolExecutor` in `apps/server/src/tools/registry.ts` adds `search_help` only when it gets a help retriever.
With `PROMPT_VERSION=voice-v3.3`, the tool definitions are `TOOLS_V4_HELP_DEFINITIONS`: `get_order_status`, then `search_help`. Their version label is `tools-v4+help-v1`.
The system prompt then gets 1 help paragraph after the base prompt. Its version label is `voice-v3.3+help-v1`.
With `PROMPT_VERSION=voice-v4` (the default), the tool definitions are `TOOLS_V5_HELP_DEFINITIONS`. Their version label is `tools-v5+help-v2`.
The prompt label is then `voice-v4+help-v2`.
The session record gets these 2 labels.

The tool `search_help` runs in the tool stage that exists. Thus no new pipeline stage is necessary.
No new mark in `apps/server/src/metrics/turn-timer.ts` is necessary.

The test `apps/server/src/tools/search-help.turn.test.ts` uses `FakeLlmAdapter`. It runs a turn that calls `search_help`.
The test shows that the tool result is in the next LLM request. It needs no API key.

### Second search with the user text

The LLM writes the query of the first search. If this search finds no article, the tool searches 1 more time.
The second search uses the final text of the user turn.
Reason: the LLM can write the question in other words, and the new words can match no article.

The live call of 2026-12-28 showed this fault. The user said "How long does delivery take?", and the LLM searched for "delivery time".
With the lexical retriever, the best score of "delivery time" is 1.84, and it is for a wrong article (n = 1 query).
The minimum score is 2.75, so the search found nothing. The agent said that it did not have the information.
The words of the user give the article `delivery-time` the score 8.17 (n = 1 query).

These are the rules of the second search:

- It runs only if the first search finds no article.
- It does not run if the user text is empty or is equal to the query of the LLM.
- It has the same retriever, the same limit of 3 articles and the same minimum score as the first search.
- The lexical retriever also asks for a stronger match. The section "Rule of the second search" gives this rule.
- It has the same AbortSignal. If the signal is aborted between the 2 searches, the second search does not run.
- If it fails with an error, the tool gives the not_found result of the first search. No log line shows this error.
- The 2 searches are 1 tool call. Thus the time limit of the tool (3000 ms) applies to the 2 searches together.

The form of the result does not change. If the second search finds an article, the `query` of the result is the user text.
This `query` has a maximum of 300 characters. The tool cuts a longer text, but it searches with the full text.
If no search finds an article, the `query` of the not_found result is the query of the LLM.
Thus a stored tool call shows which text matched: compare the `query` of the arguments with the `query` of the result.

The function `runTools` in `apps/server/src/runtime/executors/tools.ts` reads the user text from the session state.
It gives the text to the method `executeWithUserText` of the tool executor. The interface is in `apps/server/src/tools/user-text.ts`.
`ToolContext` does not change. A plain `execute` call gives no user text, so it does not do a second search.

The test `apps/server/src/tools/search-help.user-text.test.ts` uses the lexical retriever and the 50 queries of the query set.
With each query as the user text, the tool gives the same result as before (n = 50 queries).
If the first search finds an article, the user text of a different query does not change the result.

If the user asks 2 questions in 1 turn, the second search can also find the article of the other question.
The system prompt tells the LLM to answer only from the articles. No measurement with a real LLM exists for this case.

### Rule of the second search

The fault: with only the minimum score, the second search finds a wrong article for many questions that no article answers.
A full question has more words than a short query, and the score is the sum of the words that match.
Thus 1 common word can be sufficient. For example, no article tells about points.
But the text "Do I get points when I order items with my account?" gives `damaged-or-wrong-item` the score 4.18 (n = 1 query).

The rule: the score, multiplied by the share of the words, must be 2 or more.
The share is the number of different words of the user that the article has, divided by the number of different words of the user.
The words are the tokens of the retriever, so a stop word does not count. A word that is in no article counts.
In the example, the article has 1 of the 4 words, so the value is 4.18 x 0.25 = 1.05, and the tool gives `not_found`.
For "How long does delivery take?", the article `delivery-time` has 3 of 3 words, so the value stays 8.17.

The value 2 is `MIN_USER_TEXT_MATCH` in `apps/server/src/tools/help/lexical-retriever.ts`.
The tool gives the option `userText` to the retriever for the second search only. The first search did not change.

The test data are the 164 pairs in `apps/server/config/help/user-text-pairs.json`. A pair has a query of the LLM, a text of the user and the expected article.
There are 84 pairs with an article, 4 for each of the 21 articles, and 80 pairs that no article answers.
An agent wrote all pairs before the first measurement, and no pair changed after it. They are test data only, never training data.
One half selects the rule, and the other half only tests it. Each half has 42 pairs with an article and 40 pairs with no article.

The command `pnpm -C apps/server help-second-search` compares the rules on the first half.
A result is wrong if it has articles, but not the expected article. A result is good if it has the expected article.
The counts are for the full tool: the first search, and then the second search if the first search finds nothing.
The selection takes the rule with the fewest wrong results. It permits a loss of at most 1 good pair in 20, and it must keep the live case.

This table gives the best permitted rule of each family on the first half (n = 82 pairs for each row):

| Rule | Wrong results (n = 82 pairs) | Wrong, and no article answers (n = 40 pairs) | Good results (n = 42 pairs) |
| --- | --- | --- | --- |
| Before: only the minimum score 2.75 | 32 | 30 | 40 |
| Minimum score 4 | 21 | 19 | 39 |
| Share of the words 0.5 | 17 | 15 | 39 |
| Share with word weights 0.3 | 19 | 16 | 38 |
| 1 word in the title | 27 | 23 | 38 |
| Margin of 1.5 between the first 2 articles | 18 | 16 | 38 |
| 1 word in the title, and share 0.4 | 15 | 12 | 38 |
| Score x share with word weights 1.5 | 17 | 14 | 38 |
| **Score x share 2 (selected)** | **14** | **12** | **39** |

The family "1 word in the title, and share with word weights" has no permitted rule that is better than the rule before.
The articles have no tags, so no rule uses tags.

The held-out half had 1 measurement, after the commit of the rule. `pnpm -C apps/server help-second-search --held-out` gives it again:

| Held-out half | Before | After | n |
| --- | --- | --- | --- |
| Wrong results of the tool | 36 | 15 | 82 pairs |
| Wrong results, and no article answers | 33 | 13 | 40 pairs |
| Good results of the tool | 38 | 37 | 42 pairs |
| Wrong results of the second search only | 26 | 5 | 46 pairs |
| Good results of the second search only | 12 | 11 | 14 pairs |
| Wrong results of each user text alone | 36 | 11 | 82 pairs |
| Good results of each user text alone | 38 | 35 | 42 pairs |

The rows for the second search have only the pairs for which the first search finds nothing.
The rows for each user text alone show the second search for all pairs, as if the first search always finds nothing.

These are the limits of the measurement:

- An agent wrote the pairs, not a real caller. The query of the LLM in each pair is also a text of the agent, not the output of an LLM.
- The first count was for each user text alone. With that count, no rule of the first list kept 19 of 20 good pairs.
- Then the count changed to the full tool, and the 2 families with "score x share" came into the list. The held-out half had no run at that time.
- The limit of 1 lost pair in 20 is for the full tool. Only 8 pairs with an article come to the second search in the first half, and 14 in the held-out half.
- For the second search only, the loss is larger: 1 of 8 good pairs in the first half, and 1 of 12 in the held-out half.
- With no lost pair of the second search, the selection gives "score x share 1.5": 20 wrong results in place of 14 (n = 82 pairs).
- For each user text alone in the first half, 40 good pairs become 33 (n = 42 pairs).
- The query set has 42 queries that expect an article. With each query as the user text, 30 good results become 23 (n = 42 queries).
- A long text with many other words has a small share, so the rule can remove the correct article.
  An example is "I have tried three times now and I cannot log in to my account, what do I do?" (n = 1 pair).
- The pairs have no contractions. A test changes the pairs to contractions such as "don't" and gets the same articles.
- After the change, most wrong results come from the first search: 10 of 15 in the held-out half (n = 82 pairs). This change does not repair them.

The rule is for the lexical retriever. The embeddings retriever does not use the option `userText`, so it keeps the minimum cosine score of 0.36.
Its score is not a sum of words, so a long text does not add to the score. No measurement with the pairs exists, because the model file was not on the disk.

The test `apps/server/scripts/help-second-search.test.ts` keeps the selected rule and the counts for the rule before and after.
It also makes sure that the tool gives the same articles as the command for each of the 164 pairs.

## Config

The server reads 2 variables for the help search. `.env.example` lists them with no value.

| Variable | Permitted values | Default |
| --- | --- | --- |
| `HELP_SEARCH` | `on` or `off` | `on` with `PROMPT_VERSION=voice-v4`, `off` with `PROMPT_VERSION=voice-v3.3` |
| `HELP_RETRIEVER` | `lexical` or `minilm` | `lexical` |

The default of `HELP_SEARCH` is a part of the prompt version. `PROMPT_VERSION` has no value by default, so the server uses `voice-v4`.
With `voice-v4`, the help search is on by default, with the lexical retriever and no model file. `HELP_SEARCH=off` still turns it off.
With `voice-v3.3`, the help search is off by default. Reason: the eval recordings use `voice-v3.3` with the default tools.
With `PROMPT_VERSION=voice-v3.3` and no `HELP_SEARCH` value, the tool definitions and the system prompt are byte-identical to the base commit.
The test `apps/server/src/adapters/factory.help.test.ts` shows this. The test `apps/server/src/adapters/factory.prompt-version.test.ts` shows the `voice-v4` default.

A variable with no value, or with only spaces, gets the default.
A wrong value stops the server start with an error that names `HELP_SEARCH`. An example of a wrong value is `HELP_SEARCH=yes`.
A wrong value of `HELP_RETRIEVER` also stops the server start, with an error that names `HELP_RETRIEVER`.
The value is case-sensitive, so `HELP_RETRIEVER=MiniLM` is a wrong value. This rule applies also when the help search is off.

The value `minilm` applies only when the help search is on.
With the help search off, the server loads no embeddings model. Then `HELP_RETRIEVER=minilm` gives the warn log line `help_retriever_needs_help_search`.
With the fake LLM, the help search stays off, and the server loads no embeddings model.

The tool is active only with a real LLM provider. With the fake LLM, the server keeps the default tools and the default system prompt.
With the fake or demo LLM, `HELP_SEARCH` has the default `off` for each `PROMPT_VERSION`.
Only `HELP_SEARCH=on` with the fake or demo LLM gives the warn log line `help_search_needs_real_llm`.
When the help search is on with a real LLM, the server writes the log line `help_search_on` at the start.
This line gives the article count, the retriever name, the prompt version and the tool schema version.
With `HELP_RETRIEVER=minilm`, the retriever name is `minilm-l6-v2-int8`.

## Measurement

The command `pnpm -C apps/server help-search-report` measures the retriever on the query set. Run it from the repo root.
It gives the hit rate at 1 and at 3, with n. It also gives the retrieval time: the median, the p90 and n.
With no option, the command writes no file. It reads no `.env` file and makes no network call.

The command has these options:

- `--write`: write the report to docs/help-search-report.md.
- `--out=<path>`: write the report to a different file. A relative path starts from the repo root.
- `--repeats=<n>`: the number of measured searches for each query, from 1 to 1000. The default is 50.

Give `--write` or `--out=<path>`, not both.

The measured numbers are in [help-search-report.md](help-search-report.md). This document does not copy them.
The roadmap gives no target value for these numbers. Thus there is no target value and no pass rule.

### Compare the 2 retrievers

The command `pnpm -C apps/server help-retriever-compare` measures both retrievers of the server code on the 50 queries. Run it from the repo root.
Download the model files first. If a model file is absent, the command exits with the code 3.
The command reads no `.env` file, makes no network call and writes no file.
It does 50 measured searches for each query, so each query time has n = 2500 searches. The option `--repeats` changes the number.

The measured result of 2026-12-26 (n = 1 run). The CPU is AMD Ryzen 7 6800H with Radeon Graphics, with Node.js v24.24.0 on win32, x64.

| Retriever | Minimum score | Hit rate at 1 (n = 50 queries) | Hit rate at 3 (n = 50 queries) | Query time: median | Query time: p90 | n of the query time |
| --- | --- | --- | --- | --- | --- | --- |
| `bm25-lexical` | 2.75 | 68.0 % (34 of 50) | 74.0 % (37 of 50) | 0.007 ms | 0.010 ms | 2500 searches |
| `minilm-l6-v2-int8` | 0.36 | 86.0 % (43 of 50) | 94.0 % (47 of 50) | 3.853 ms | 4.668 ms | 2500 searches |

| Retriever | Queries that expect an article: at 1 (n = 42 queries) | Queries that expect an article: at 3 (n = 42 queries) | Queries that expect `none` (n = 8 queries) |
| --- | --- | --- | --- |
| `bm25-lexical` | 64.3 % (27 of 42) | 71.4 % (30 of 42) | 87.5 % (7 of 8) |
| `minilm-l6-v2-int8` | 83.3 % (35 of 42) | 92.9 % (39 of 42) | 100.0 % (8 of 8) |

The minilm retriever has the higher hit rate at 1 and at 3 (n = 50 queries). The lexical retriever has the lower hit rate at 1 and at 3.
The minilm search is slower. Its median query time is 3.853 ms, and the lexical median is 0.007 ms (n = 2500 searches each).
The lexical hit rates are equal to the values in [help-search-report.md](help-search-report.md).

The value 0.36 was selected with the same 50 queries in the spike. Thus these hit rates are not an independent test.
With leave-one-out, the spike gave 82.0 % (41 of 50) at 1 and 90.0 % (45 of 50) at 3.
The default stays `lexical`. Reason: the measurement on the CPU of the deploy host is not done (helpemb-3), and no independent query set exists (helpemb-4).

## Licence

The model all-MiniLM-L6-v2 has the licence Apache-2.0.
The source is https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2 at the pinned commit `1110a243fdf4706b3f48f1d95db1a4f5529b4d41`.
No model file is in git. The download command gets the files from the source at the pinned commit.
`onnxruntime-node` (MIT) was already a dependency of `apps/server`. The task adds no npm dependency.
The tokenizer and the pooling are copies of the spike code of this repo.
The help search uses no paid service, no account and no API key.
The retriever is code of this repo. BM25 is a published formula. The code does not copy the code of a different project.
The articles and the queries were written for this repo.
The task uses only the dependencies that the repo already has. It adds no new dependency.

## Not done

- A measurement of the minilm retriever on the CPU of the deploy host (helpemb-3). It is a human step.
- An independent query set from a person who did not write the articles (helpemb-4). Then the minimum scores can be selected again.
- A change of the default retriever. The default stays `lexical` until helpemb-3 and helpemb-4 are done.
- A CI step that downloads the model. The CI tests use a fake runner and need no model file.
- A recording of the eval set `agent-tools`, which has turns that need `search_help`. The live record run waits for Vipin. Also not done: scenarios for faithfulness to the articles and for a prompt injection in an article.
- A test of the rule of the second search with pairs from real calls. The present pairs are texts of an agent.
- A measurement of the second search with the minilm retriever. It needs the model file on the disk.
- A better rule for a long user text, for example a limit for the number of counted words. It needs new pairs, because the held-out half is no longer new.
- A stronger rule for the first search. In the 2 halves, the first search gives a wrong article for 15 of 80 pairs that no article answers (n = 80 pairs).
- A second live call with the tool, after the repair of the search miss of 2026-12-28. It is a human step.
- A recording of the eval scenarios with `PROMPT_VERSION=voice-v4` and the help search on. The live record run waits for Vipin.
- The tool `search_help` with the fake LLM. With the fake LLM, the help search stays off.

## Human steps

These steps need a person. An agent must not do them.

The live call with `HELP_SEARCH=on` is a human step. Reason: it needs real keys, and a person must listen to each answer.
A live call on 2026-12-28 showed the search miss of the section "Second search with the user text". No live call was done after the repair.

Steps of the live call:

1. Set `VOICE_ADAPTERS=real` in `.env` at the repo root. With `PROMPT_VERSION=voice-v3.3`, also set `HELP_SEARCH=on`.
2. From the repo root, start the app with pnpm dev.
3. Open the web client and start a call.
4. Ask "How long does delivery take?". Then ask 1 more question that an article answers.
5. Ask 1 question that no article answers, for example "Do I get points when I order items with my account?". The agent must say that it does not have the information.
6. Listen to each answer. Make sure that each answer agrees with the articles.
7. Read `GET /sessions/<session id>`. Find the `search_help` tool calls and their results.

The measurement on the CPU of the deploy host is a human step (helpemb-3). Reason: an agent has no access to the deploy host.

1. On the deploy host, run `pnpm -C apps/server model:embeddings` from the repo root.
2. Run `pnpm -C apps/server help-retriever-compare` from the repo root.
3. Compare the hit rates and the query times with the tables in the section Measurement.

An independent query set is a human step (helpemb-4). Reason: a person who did not write the articles must write the queries.
A change of the default retriever needs a decision of Vipin after helpemb-3 and helpemb-4.
