import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BASE_SYSTEM_PROMPT_V3,
  HELP_SEARCH_PROMPT_PARAGRAPH,
  HELP_SEARCH_PROMPT_VERSION,
  PROMPT_VERSION,
  selectSystemPrompt,
} from "../pipeline/prompt.js";
import type { HelpArticle } from "./help/corpus.js";
import type { HelpRetriever, HelpSearchHit, HelpSearchOptions } from "./help/retriever.js";
import {
  AppToolExecutor,
  TOOL_SCHEMA_VERSION,
  TOOL_SCHEMA_VERSION_HELP,
  TOOLS_V4_DEFINITIONS,
  TOOLS_V4_HELP_DEFINITIONS,
  toolSchemaVersionOf,
} from "./registry.js";
import {
  boundHelpText,
  createSearchHelpTool,
  SEARCH_HELP_DEFINITION,
  SEARCH_HELP_MAX_ARTICLES,
  SEARCH_HELP_MAX_QUERY_CHARS,
  SEARCH_HELP_MAX_TEXT_CHARS,
  SEARCH_HELP_NOT_FOUND_MESSAGE,
  SEARCH_HELP_TOOL_NAME,
  SearchHelpArgsSchema,
} from "./search-help.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S4). Do not change it.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** JSON.stringify of SEARCH_HELP_DEFINITION in plan-help-texts.json (key help.SEARCH_HELP_DEFINITION). */
const PLAN_DEFINITION_JSON =
  "{\"name\":\"search_help\",\"description\":\"Search the help articles of the shop for a general question, for example about delivery, returns, refunds, payment, warranty or the account. Do not use it for the status of one order.\",\"parametersJsonSchema\":{\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\",\"description\":\"The question of the user in a few words, e.g. 'return a damaged item'.\"}},\"required\":[\"query\"],\"additionalProperties\":false}}";
const PLAN_DEFINITION_SHA256 = "d2133b032ac5763c955b4cfd09c5ef2a604c0bc5141a272a4d83ae711c950536";

const article = (n: number, bodyText = `Body text of article ${n}.`): HelpArticle => ({
  id: `article-${n}`,
  title: `Title of article ${n}`,
  body: bodyText,
});

interface StubRetriever extends HelpRetriever {
  readonly calls: { query: string; options: HelpSearchOptions }[];
}

function stubRetriever(hits: readonly HelpSearchHit[] | (() => Promise<readonly HelpSearchHit[]>)): StubRetriever {
  const calls: { query: string; options: HelpSearchOptions }[] = [];
  return {
    name: "stub",
    calls,
    search(query, options) {
      calls.push({ query, options });
      return typeof hits === "function" ? hits() : Promise.resolve(hits);
    },
  };
}

const ctx = (signal: AbortSignal = new AbortController().signal) => ({
  sessionId: "s-help",
  timezone: "Asia/Kolkata",
  signal,
});

/** Each key of a value, at each level. */
function allKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      allKeys(item, out);
    }
  }
  return out;
}
const idKeys = (value: unknown): string[] =>
  allKeys(value).filter((key) => key === "id" || key.endsWith("_id") || key.endsWith("Id"));

describe("verify S4: the constants and the definition", () => {
  it("have the plan values", () => {
    expect(SEARCH_HELP_TOOL_NAME).toBe("search_help");
    expect(SEARCH_HELP_MAX_ARTICLES).toBe(3);
    expect(SEARCH_HELP_MAX_TEXT_CHARS).toBe(500);
    expect(SEARCH_HELP_MAX_QUERY_CHARS).toBe(300);
    expect(SEARCH_HELP_NOT_FOUND_MESSAGE).toBe("No help article matches this question.");
    expect(TOOL_SCHEMA_VERSION_HELP).toBe("tools-v4+help-v1");
    expect(HELP_SEARCH_PROMPT_VERSION).toBe("voice-v3.3+help-v1");
  });

  it("SEARCH_HELP_DEFINITION is the text of the plan, with the keys in sequence", () => {
    expect(JSON.stringify(SEARCH_HELP_DEFINITION)).toBe(PLAN_DEFINITION_JSON);
    expect(sha256(JSON.stringify(SEARCH_HELP_DEFINITION))).toBe(PLAN_DEFINITION_SHA256);
  });

  it("TOOLS_V4_HELP_DEFINITIONS is the order tool, then search_help", () => {
    expect(TOOLS_V4_HELP_DEFINITIONS).toHaveLength(2);
    expect(TOOLS_V4_HELP_DEFINITIONS[0]).toBe(TOOLS_V4_DEFINITIONS[0]);
    expect(TOOLS_V4_HELP_DEFINITIONS[1]).toBe(SEARCH_HELP_DEFINITION);
    expect(JSON.stringify(TOOLS_V4_HELP_DEFINITIONS)).toHaveLength(788);
  });

  it("the SHA-256 values of the base and of help-v1 agree with the plan", () => {
    expect(JSON.stringify(TOOLS_V4_DEFINITIONS)).toHaveLength(346);
    expect(sha256(JSON.stringify(TOOLS_V4_DEFINITIONS))).toBe(
      "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7",
    );
    expect(BASE_SYSTEM_PROMPT_V3).toHaveLength(1517);
    expect(sha256(BASE_SYSTEM_PROMPT_V3)).toBe("f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b");
    expect(HELP_SEARCH_PROMPT_PARAGRAPH).toHaveLength(321);
    expect(sha256(HELP_SEARCH_PROMPT_PARAGRAPH)).toBe(
      "1b176c31f52288383f83529c836885dd1a1c62048dc59090416d93b5295ea089",
    );
    const on = selectSystemPrompt({ helpSearch: true }).systemPrompt;
    expect(on).toHaveLength(1840);
    expect(sha256(on)).toBe("97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470");
    expect(sha256(JSON.stringify(TOOLS_V4_HELP_DEFINITIONS))).toBe(
      "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc",
    );
    expect(PROMPT_VERSION).toBe("voice-v3.3");
    expect(TOOL_SCHEMA_VERSION).toBe("tools-v4");
  });

  it("toolSchemaVersionOf gives the label of a definition list", () => {
    expect(toolSchemaVersionOf(TOOLS_V4_DEFINITIONS)).toBe("tools-v4");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_DEFINITIONS)).toBe("tools-v4+help-v1");
    expect(toolSchemaVersionOf([])).toBe("tools-v4");
    expect(toolSchemaVersionOf([SEARCH_HELP_DEFINITION])).toBe("tools-v4+help-v1");
  });
});

describe("verify S4: selectSystemPrompt", () => {
  it("helpSearch false gives the base prompt and the base version", () => {
    const off = selectSystemPrompt({ helpSearch: false });
    expect(off.systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(off.promptVersion).toBe("voice-v3.3");
  });

  it("helpSearch true adds the help paragraph as paragraph 6", () => {
    const on = selectSystemPrompt({ helpSearch: true });
    expect(on.promptVersion).toBe("voice-v3.3+help-v1");
    expect(on.systemPrompt).toBe(`${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}`);
    const paragraphs = on.systemPrompt.split("\n\n");
    expect(paragraphs).toHaveLength(6);
    expect(paragraphs[5]).toBe(HELP_SEARCH_PROMPT_PARAGRAPH);
    expect(HELP_SEARCH_PROMPT_PARAGRAPH).not.toContain("\n");
  });
});

describe("verify S4: SearchHelpArgsSchema", () => {
  it("trims the query", () => {
    expect(SearchHelpArgsSchema.parse({ query: "  refund time  " })).toEqual({ query: "refund time" });
    expect(SearchHelpArgsSchema.safeParse({ query: "x".repeat(300) }).success).toBe(true);
  });

  it.each([
    ["{}", {}],
    ["an empty query", { query: "" }],
    ["a query of spaces", { query: "   " }],
    ["a number", { query: 5 }],
    ["a query of 301 characters", { query: "x".repeat(301) }],
    ["an unknown key", { query: "x", limit: 3 }],
  ])("rejects %s", (_label, input) => {
    expect(SearchHelpArgsSchema.safeParse(input).success).toBe(false);
  });
});

describe("verify S4: boundHelpText", () => {
  it("gives the results of the plan", () => {
    expect(boundHelpText("short", 10)).toBe("short");
    expect(boundHelpText("exactly 10", 10)).toBe("exactly 10");
    expect(boundHelpText("aaa bbb ccc ddd", 10)).toBe("aaa...");
    expect(boundHelpText("abcdefghijkl", 10)).toBe("abcdefg...");
    expect(boundHelpText("abc  defghijk", 10)).toBe("abc...");
  });

  it("bounds a body of 2000 characters to 500 characters or fewer, with ... at the end", () => {
    const long = "word ".repeat(400);
    const text = boundHelpText(long, 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.endsWith("...")).toBe(true);
    expect(long.startsWith(text.slice(0, -3))).toBe(true);
    expect(text.slice(0, -3).endsWith(" ")).toBe(false);
  });
});

describe("verify S4: createSearchHelpTool", () => {
  it("has the name, the description and the schema of the plan", () => {
    const tool = createSearchHelpTool(stubRetriever([]));
    expect(tool.name).toBe("search_help");
    expect(tool.description).toBe(SEARCH_HELP_DEFINITION.description);
    expect(tool.argsSchema).toBe(SearchHelpArgsSchema);
  });

  it("gives the first 3 of 5 hits, in the sequence of the retriever, with the keys in sequence", async () => {
    const hits = [5, 2, 9, 1, 7].map((n, i) => ({ article: article(n), score: 10 - i }));
    const retriever = stubRetriever(hits);
    const result = (await createSearchHelpTool(retriever).run({ query: "refund" }, ctx())) as Record<
      string,
      unknown
    >;
    expect(Object.keys(result)).toEqual(["found", "query", "articles"]);
    expect(result.found).toBe(true);
    expect(result.query).toBe("refund");
    const articles = result.articles as Record<string, unknown>[];
    expect(articles).toHaveLength(3);
    expect(articles.map((a) => a.ref)).toEqual(["article-5", "article-2", "article-9"]);
    for (const a of articles) {
      expect(Object.keys(a)).toEqual(["ref", "title", "text"]);
    }
    expect(articles[0]).toEqual({ ref: "article-5", title: "Title of article 5", text: "Body text of article 5." });
    expect(idKeys(result)).toEqual([]);
  });

  it("bounds the text of a body of 2000 characters", async () => {
    const body = "word ".repeat(400).trim() + " end.";
    const result = (await createSearchHelpTool(stubRetriever([{ article: article(1, body), score: 1 }])).run(
      { query: "word" },
      ctx(),
    )) as { articles: { text: string }[] };
    expect(result.articles[0]!.text.length).toBeLessThanOrEqual(500);
    expect(result.articles[0]!.text.endsWith("...")).toBe(true);
  });

  it("gives the structured not_found result for no hit", async () => {
    const result = await createSearchHelpTool(stubRetriever([])).run({ query: "gift cards" }, ctx());
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        found: false,
        query: "gift cards",
        status: "not_found",
        message: "No help article matches this question.",
      }),
    );
    expect(idKeys(result)).toEqual([]);
  });

  it("gives the query, the limit 3 and the same signal object to the retriever, 1 time", async () => {
    const retriever = stubRetriever([]);
    const controller = new AbortController();
    await createSearchHelpTool(retriever).run({ query: "return an item" }, ctx(controller.signal));
    expect(retriever.calls).toHaveLength(1);
    expect(retriever.calls[0]!.query).toBe("return an item");
    expect(retriever.calls[0]!.options.limit).toBe(3);
    expect(retriever.calls[0]!.options.signal).toBe(controller.signal);
  });

  it("rejects with aborted for an aborted signal, and does not call the retriever", async () => {
    const retriever = stubRetriever([]);
    const controller = new AbortController();
    controller.abort();
    await expect(createSearchHelpTool(retriever).run({ query: "refund" }, ctx(controller.signal))).rejects.toThrow(
      /aborted/,
    );
    expect(retriever.calls).toHaveLength(0);
  });

  it("rejects with aborted at once when the signal aborts while the retriever runs", async () => {
    const retriever = stubRetriever(() => new Promise<readonly HelpSearchHit[]>(() => {}));
    const controller = new AbortController();
    const run = createSearchHelpTool(retriever).run({ query: "refund" }, ctx(controller.signal));
    await Promise.resolve();
    controller.abort();
    await expect(run).rejects.toThrow(/aborted/);
  });

  it("rejects when the retriever needs 150 ms, does not read the signal, and the signal aborts after 20 ms", async () => {
    const retriever = stubRetriever(
      () => new Promise<readonly HelpSearchHit[]>((resolve) => setTimeout(() => resolve([{ article: article(1), score: 1 }]), 150)),
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(createSearchHelpTool(retriever).run({ query: "refund" }, ctx(controller.signal))).rejects.toThrow(
      /aborted/,
    );
  });

  it("rejects when the retriever throws", async () => {
    const retriever = stubRetriever(() => Promise.reject(new Error("retriever broke")));
    await expect(createSearchHelpTool(retriever).run({ query: "refund" }, ctx())).rejects.toThrow(Error);
  });
});

describe("verify S4: AppToolExecutor", () => {
  it("with no helpRetriever: the definitions of main, and search_help is an unknown tool", async () => {
    const executor = new AppToolExecutor();
    expect(executor.definitions).toBe(TOOLS_V4_DEFINITIONS);
    expect(TOOLS_V4_DEFINITIONS).toHaveLength(1);
    await expect(executor.execute("search_help", '{"query":"refund"}', ctx())).rejects.toThrow(
      /Unknown tool: search_help/,
    );
  });

  it("with a helpRetriever: the help definitions, the same order result and the tool", async () => {
    const retriever = stubRetriever([{ article: article(1), score: 1 }]);
    const executor = new AppToolExecutor({ helpRetriever: retriever });
    expect(executor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
    expect(executor.definitions.map((d) => d.name)).toEqual(["get_order_status", "search_help"]);
    expect(await executor.execute("get_order_status", '{"order_id":"1042"}', ctx())).toEqual(
      await new AppToolExecutor().execute("get_order_status", '{"order_id":"1042"}', ctx()),
    );
    const result = (await executor.execute("search_help", '{"query":"  refund time  "}', ctx())) as Record<
      string,
      unknown
    >;
    expect(result.found).toBe(true);
    expect(result.query).toBe("refund time");
    expect(retriever.calls[0]!.query).toBe("refund time");
  });

  it.each([
    ["{}", "{}"],
    ["an empty query", '{"query":""}'],
    ["a query of spaces", '{"query":"   "}'],
    ["a number", '{"query":42}'],
    ["an unknown key", '{"query":"refund","limit":5}'],
    ["a query of 2000 characters", JSON.stringify({ query: "x".repeat(2000) })],
  ])("rejects the arguments %s with Invalid arguments for search_help", async (_label, args) => {
    const executor = new AppToolExecutor({ helpRetriever: stubRetriever([]) });
    await expect(executor.execute("search_help", args, ctx())).rejects.toThrow(/Invalid arguments for search_help/);
  });

  it("rejects arguments that are not JSON", async () => {
    const executor = new AppToolExecutor({ helpRetriever: stubRetriever([]) });
    await expect(executor.execute("search_help", "{query: refund", ctx())).rejects.toThrow(Error);
  });
});
