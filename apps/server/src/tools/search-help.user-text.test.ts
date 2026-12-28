import { describe, expect, it } from "vitest";
import { loadHelpCorpus, type HelpArticle } from "./help/corpus.js";
import { createLexicalHelpRetriever } from "./help/lexical-retriever.js";
import { loadHelpQuerySet } from "./help/query-set.js";
import type { HelpRetriever, HelpSearchHit, HelpSearchOptions } from "./help/retriever.js";
import { AppToolExecutor } from "./registry.js";
import {
  SEARCH_HELP_MAX_QUERY_CHARS,
  SEARCH_HELP_NOT_FOUND_MESSAGE,
  createSearchHelpTool,
} from "./search-help.js";
import { isUserTextToolExecutor } from "./user-text.js";

// The live call of 2026-12-28 (session 9d1e69fd-835d-4c7c-8c42-cec7a4d5ab02): the model rewrote the words
// of the user, and the search of the rewritten query found no article.
const LIVE_QUERY = "delivery time";
const LIVE_USER_TEXT = "How long does delivery take?";

const corpus = loadHelpCorpus();
const realRetriever = createLexicalHelpRetriever(corpus.articles);

const ARTICLE: HelpArticle = { id: "delivery-time", title: "How long delivery takes", body: "3 to 5 days." };
const HIT: HelpSearchHit = { article: ARTICLE, score: 5 };

type Answer = (query: string, options: HelpSearchOptions) => Promise<readonly HelpSearchHit[]>;

function recordingRetriever(answer: Answer): HelpRetriever & { readonly queries: string[]; readonly options: HelpSearchOptions[] } {
  const queries: string[] = [];
  const options: HelpSearchOptions[] = [];
  return {
    name: "recording",
    queries,
    options,
    search(query, searchOptions) {
      queries.push(query);
      options.push(searchOptions);
      return answer(query, searchOptions);
    },
  };
}

const toolCtx = (signal: AbortSignal = new AbortController().signal) => ({
  sessionId: "s-help-user-text",
  timezone: "UTC",
  signal,
});

const notFound = (query: string) => ({
  found: false,
  query,
  status: "not_found",
  message: SEARCH_HELP_NOT_FOUND_MESSAGE,
});

const foundWith = (query: string) => ({
  found: true,
  query,
  articles: [{ ref: ARTICLE.id, title: ARTICLE.title, text: ARTICLE.body }],
});

describe("search_help: the second search with the user text", () => {
  it("finds the article of the live call with the words of the user", async () => {
    const tool = createSearchHelpTool(realRetriever);
    expect(await tool.run({ query: LIVE_QUERY }, toolCtx())).toEqual(notFound(LIVE_QUERY));

    const result = (await tool.run({ query: LIVE_QUERY }, toolCtx(), LIVE_USER_TEXT)) as {
      found: boolean;
      query: string;
      articles: { ref: string }[];
    };
    expect(Object.keys(result)).toEqual(["found", "query", "articles"]);
    expect(result.found).toBe(true);
    // The query of the result is the text that matched.
    expect(result.query).toBe(LIVE_USER_TEXT);
    expect(result.articles.map((article) => article.ref)).toEqual(["delivery-time"]);
  });

  // The evidence of the follow-up of PR #117: no article tells about points. The word "items" gave 4.18.
  it("finds no article for a question that no article answers", async () => {
    const userText = "Do I get points when I order items with my account?";
    const hits = await realRetriever.search(userText, { limit: 3, signal: new AbortController().signal });
    expect(hits.map((hit) => hit.article.id)).toEqual(["damaged-or-wrong-item"]);
    expect(await createSearchHelpTool(realRetriever).run({ query: "loyalty points" }, toolCtx(), userText)).toEqual(
      notFound("loyalty points"),
    );
  });

  it("does not run when the query of the model matches", async () => {
    const retriever = recordingRetriever(() => Promise.resolve([HIT]));
    const result = await createSearchHelpTool(retriever).run({ query: "how long" }, toolCtx(), LIVE_USER_TEXT);
    expect(retriever.queries).toEqual(["how long"]);
    expect(JSON.stringify(result)).toBe(JSON.stringify(foundWith("how long")));
  });

  it("gives the not_found result of the model query when both searches find nothing", async () => {
    const retriever = recordingRetriever(() => Promise.resolve([]));
    const result = await createSearchHelpTool(retriever).run(
      { query: "gift cards" },
      toolCtx(),
      "Can I buy a gift card?",
    );
    expect(retriever.queries).toEqual(["gift cards", "Can I buy a gift card?"]);
    expect(JSON.stringify(result)).toBe(JSON.stringify(notFound("gift cards")));
  });

  it("uses the limit and the signal of the first search", async () => {
    const retriever = recordingRetriever(() => Promise.resolve([]));
    const { signal } = new AbortController();
    await createSearchHelpTool(retriever).run({ query: LIVE_QUERY }, toolCtx(signal), LIVE_USER_TEXT);
    expect(retriever.options).toHaveLength(2);
    expect(retriever.options.map((o) => o.limit)).toEqual([3, 3]);
    expect(retriever.options.every((o) => o.signal === signal)).toBe(true);
  });

  it("tells the retriever that only the text of the second search is the sentence of the user", async () => {
    const retriever = recordingRetriever(() => Promise.resolve([]));
    await createSearchHelpTool(retriever).run({ query: LIVE_QUERY }, toolCtx(), LIVE_USER_TEXT);
    expect(retriever.options.map((o) => o.userText)).toEqual([undefined, true]);
  });

  it("does not run when the signal aborts between the 2 searches", async () => {
    const controller = new AbortController();
    const first: Promise<readonly HelpSearchHit[]> = Promise.resolve([]);
    const retriever = recordingRetriever(() => first);
    const run = createSearchHelpTool(retriever).run(
      { query: LIVE_QUERY },
      toolCtx(controller.signal),
      LIVE_USER_TEXT,
    );
    // The tool listens to `first` before this line, so the abort comes after the first search settled.
    void first.then(() => controller.abort());
    await expect(run).rejects.toThrow(/search_help aborted/);
    expect(retriever.queries).toEqual([LIVE_QUERY]);
  });

  it("rejects at once when the signal aborts during the second search", async () => {
    const controller = new AbortController();
    const retriever = recordingRetriever((query) => {
      if (query === LIVE_QUERY) return Promise.resolve([]);
      queueMicrotask(() => controller.abort());
      return new Promise(() => {});
    });
    await expect(
      createSearchHelpTool(retriever).run({ query: LIVE_QUERY }, toolCtx(controller.signal), LIVE_USER_TEXT),
    ).rejects.toThrow(/search_help aborted/);
    expect(retriever.queries).toEqual([LIVE_QUERY, LIVE_USER_TEXT]);
  });

  it("gives the not_found result of the first search when the second search fails", async () => {
    const retriever = recordingRetriever((query) =>
      query === LIVE_QUERY ? Promise.resolve([]) : Promise.reject(new Error("model run failed")),
    );
    const result = await createSearchHelpTool(retriever).run({ query: LIVE_QUERY }, toolCtx(), LIVE_USER_TEXT);
    expect(retriever.queries).toEqual([LIVE_QUERY, LIVE_USER_TEXT]);
    expect(result).toEqual(notFound(LIVE_QUERY));
  });

  it.each([
    ["an empty user text", ""],
    ["a user text of spaces", "   "],
    ["a user text that is equal to the query", ` ${LIVE_QUERY} `],
  ])("does not run with %s", async (_label, userText) => {
    const retriever = recordingRetriever(() => Promise.resolve([]));
    const result = await createSearchHelpTool(retriever).run({ query: LIVE_QUERY }, toolCtx(), userText);
    expect(retriever.queries).toEqual([LIVE_QUERY]);
    expect(result).toEqual(notFound(LIVE_QUERY));
  });

  it("searches all of a long user text, and bounds the query of the result", async () => {
    const longText = `${"so I was at home and ".repeat(20)}how long does delivery take?`;
    const retriever = recordingRetriever((query) => Promise.resolve(query === longText ? [HIT] : []));
    const result = (await createSearchHelpTool(retriever).run({ query: LIVE_QUERY }, toolCtx(), longText)) as {
      found: boolean;
      query: string;
    };
    expect(result.found).toBe(true);
    expect(result.query.length).toBeLessThanOrEqual(SEARCH_HELP_MAX_QUERY_CHARS);
    expect(result.query.startsWith("so I was at home")).toBe(true);
  });
});

describe("search_help: the 50 queries of queries.json", () => {
  const { queries } = loadHelpQuerySet(corpus);

  it("gives the same result with the query as the user text", async () => {
    expect(queries).toHaveLength(50);
    const tool = createSearchHelpTool(realRetriever);
    for (const { query } of queries) {
      const before = await tool.run({ query }, toolCtx());
      expect(await tool.run({ query }, toolCtx(), query)).toEqual(before);
    }
  });

  it("does not change a result with an article for the user text of each other query", async () => {
    const tool = createSearchHelpTool(realRetriever);
    let withArticle = 0;
    for (const { query } of queries) {
      const before = (await tool.run({ query }, toolCtx())) as { found: boolean };
      if (!before.found) continue;
      withArticle += 1;
      for (const other of queries) {
        expect(await tool.run({ query }, toolCtx(), other.query)).toEqual(before);
      }
    }
    expect(withArticle).toBeGreaterThan(0);
  });
});

describe("AppToolExecutor: the user text", () => {
  const args = JSON.stringify({ query: LIVE_QUERY });

  it("uses the user text only for search_help with a help retriever", () => {
    const executor = new AppToolExecutor({ helpRetriever: realRetriever, actionTool: true });
    expect(isUserTextToolExecutor(executor)).toBe(true);
    expect(executor.definitions.map((d) => [d.name, executor.usesUserText(d.name)])).toEqual([
      ["get_order_status", false],
      ["search_help", true],
      ["cancel_order", false],
    ]);
    expect(new AppToolExecutor().usesUserText("search_help")).toBe(false);
  });

  it("gives the user text to search_help, and a plain execute gives none", async () => {
    const executor = new AppToolExecutor({ helpRetriever: realRetriever });
    expect(await executor.execute("search_help", args, toolCtx())).toEqual(notFound(LIVE_QUERY));
    expect(await executor.executeWithUserText("search_help", args, toolCtx(), LIVE_USER_TEXT)).toMatchObject({
      found: true,
      query: LIVE_USER_TEXT,
      articles: [{ ref: "delivery-time" }],
    });
  });

  it("does the checks of execute before the tool runs", async () => {
    const executor = new AppToolExecutor({ helpRetriever: realRetriever });
    await expect(executor.executeWithUserText("search_help", "{}", toolCtx(), LIVE_USER_TEXT)).rejects.toThrow(
      /Invalid arguments for search_help/,
    );
    await expect(executor.executeWithUserText("no_tool", "{}", toolCtx(), LIVE_USER_TEXT)).rejects.toThrow(
      /Unknown tool: no_tool/,
    );
  });

  it("does not let a user text confirm a cancel", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    expect(
      await executor.executeWithUserText("cancel_order", '{"order_id":"451289"}', toolCtx(), "Yes."),
    ).toMatchObject({ cancelled: false, status: "confirmation_required", reason: "no_question" });
  });
});

describe("isUserTextToolExecutor", () => {
  const base = { definitions: [], execute: (): Promise<unknown> => Promise.resolve({}) };
  const usesUserText = (): boolean => true;
  const executeWithUserText = (): Promise<unknown> => Promise.resolve({});

  it("is true only when both methods are functions", () => {
    expect(isUserTextToolExecutor({ ...base, usesUserText, executeWithUserText } as typeof base)).toBe(true);
    expect(isUserTextToolExecutor(base)).toBe(false);
    expect(isUserTextToolExecutor({ ...base, usesUserText } as typeof base)).toBe(false);
    expect(isUserTextToolExecutor({ ...base, executeWithUserText } as typeof base)).toBe(false);
  });
});
