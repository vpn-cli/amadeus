# Help search

This document tells how the help search works, how to enable it and how to measure it. It also tells what is not done.

## What it does

The tool `search_help` gives the best help articles of the demo shop to the LLM.
The LLM can then answer a general question, for example about delivery, returns, refunds, payment, warranty or the account.
The LLM must answer only from the articles in the tool result.

This is part 1 of the help-article search of Phase 4 (docs/ROADMAP.md section 8).
Part 1 has the corpus, the labeled query set, a lexical retriever with no model, the tool and a measurement command.
The help search is off by default.

The code is in `apps/server/src/tools/search-help.ts` and `apps/server/src/tools/help/`.

## Data

The help articles and the queries are demo data.
The shop, its rules, its times and its prices are invented for this repo. They are not the rules of a real shop.

The corpus is `apps/server/config/help/articles.json`. It has 21 articles. Each article has an `id`, a `title` and a `body`.
The query set is `apps/server/config/help/queries.json`. It has 50 queries. Each query has an `id`, a `query` and an `expected` value.
The `expected` value is the id of the article that answers the query, or `none`.
Of the 50 queries, 42 queries expect an article, and 8 queries expect `none`.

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
2. It splits the text at each character that is not a-z or 0-9.
3. It removes the words of a fixed list of common English words.
4. It removes 1 final ing, ed, es or s from each word.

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

## Tool

The tool `search_help` is in `apps/server/src/tools/search-help.ts`.
The Zod schema `SearchHelpArgsSchema` permits 1 key, `query`. The query is a string of 1 to 300 characters after a trim.
The schema does not accept a different key.

The tool gives a maximum of 3 articles, with the best article first.
The text of each article has a maximum of 500 characters. A longer body is cut at the last space, and the tool adds "...".

The found result has the keys `found` (true), `query` and `articles`. Each article has the keys `ref`, `title` and `text`.
The not_found result has the keys `found` (false), `query`, `status` and `message`.
The `status` is `not_found`, and the `message` is "No help article matches this question."

The tool uses the AbortSignal of the tool context. If the signal is aborted before the search, the tool rejects and does not call the retriever.
If the signal aborts during the search, the tool rejects at once. An error of the retriever goes to the tool executor.

The result uses the key `ref` for the article id, not `id`.
Reason: `extractKnownIdsFromToolResult` in `apps/server/src/pipeline/spoken-form.ts` reads each key `id`, `*_id` and `*Id` as an order ID.

`AppToolExecutor` in `apps/server/src/tools/registry.ts` adds `search_help` only when it gets a help retriever.
Then the tool definitions are `TOOLS_V4_HELP_DEFINITIONS`: `get_order_status`, then `search_help`. Their version label is `tools-v4+help-v1`.
The system prompt then gets 1 help paragraph after the base prompt. Its version label is `voice-v3.3+help-v1`.
The session record gets these 2 labels.

The tool `search_help` runs in the tool stage that exists. Thus no new pipeline stage is necessary.
No new mark in `apps/server/src/metrics/turn-timer.ts` is necessary.

The test `apps/server/src/tools/search-help.turn.test.ts` uses `FakeLlmAdapter`. It runs a turn that calls `search_help`.
The test shows that the tool result is in the next LLM request. It needs no API key.

## Config

The server reads 1 environment variable. `.env.example` lists it with no value.

| Variable | Permitted values | Default |
| --- | --- | --- |
| `HELP_SEARCH` | `on` or `off` | `off` |

The default is off. Reason: the tool changes the tool list and the system prompt, and then the eval recordings are out of date.
With the default config, the tool definitions and the system prompt are byte-identical to main.
The test `apps/server/src/adapters/factory.help.test.ts` shows this.

A variable with no value, or with only spaces, gets the default.
A wrong value stops the server start with an error that names `HELP_SEARCH`. An example of a wrong value is `HELP_SEARCH=yes`.

The tool is active only with a real LLM provider. With the fake LLM, the server keeps the default tools and the default system prompt.
Then it writes the warn log line `help_search_needs_real_llm`.
With `HELP_SEARCH=on` and a real LLM, the server writes the log line `help_search_on` at the start.
This line gives the article count, the retriever name, the prompt version and the tool schema version.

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

## Licence

This task adds no third-party component, no model and no paid service.
The retriever is code of this repo. BM25 is a published formula. The code does not copy the code of a different project.
The articles and the queries were written for this repo.
The task uses only the dependencies that the repo already has. It adds no new dependency.

## Not done

- The local embeddings model in ONNX in the server. The spike [spikes/help-embeddings](../spikes/help-embeddings/README.md) measured 3 model files and recommends one.
  The server part waits for a contract change and a decision of Vipin.
- A recording of the eval set `agent-tools`, which has turns that need `search_help`. The live record run waits for Vipin. Also not done: scenarios for faithfulness to the articles and for a prompt injection in an article.
- A live call with the tool. It is a human step.
- A change of the default. The help search stays off by default.
- The tool `search_help` with the fake LLM. With the fake LLM, the help search stays off.

## Human steps

These steps need a person. An agent must not do them.

The live call with `HELP_SEARCH=on` is a human step. Reason: it needs real keys, and a person must listen to each answer.
No live call with the tool was done for this task.

Steps of the live call:

1. Set `HELP_SEARCH=on` and `VOICE_ADAPTERS=real` in `.env` at the repo root.
2. From the repo root, start the app with pnpm dev.
3. Open the web client and start a call.
4. Ask 2 questions that an article answers. Ask 1 question that no article answers.
5. Listen to each answer. Make sure that each answer agrees with the articles.
6. Read `GET /sessions/<session id>`. Find the `search_help` tool calls and their results.
