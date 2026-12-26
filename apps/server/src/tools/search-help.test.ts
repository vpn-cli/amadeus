import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BASE_SYSTEM_PROMPT_V3,
  HELP_SEARCH_PROMPT_PARAGRAPH,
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
  SEARCH_HELP_DEFINITION,
  SEARCH_HELP_MAX_TEXT_CHARS,
  SEARCH_HELP_NOT_FOUND_MESSAGE,
  SearchHelpArgsSchema,
  boundHelpText,
  createSearchHelpTool,
} from "./search-help.js";

const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const helpArticle = (ref: string, body = `The body of ${ref}.`): HelpArticle => ({
  id: ref,
  title: `The title of ${ref}`,
  body,
});

interface RecordingRetriever extends HelpRetriever {
  readonly calls: { query: string; options: HelpSearchOptions }[];
}

function recordingRetriever(
  answer: readonly HelpSearchHit[] | (() => Promise<readonly HelpSearchHit[]>),
): RecordingRetriever {
  const calls: { query: string; options: HelpSearchOptions }[] = [];
  return {
    name: "recording",
    calls,
    search(query, options) {
      calls.push({ query, options });
      return typeof answer === "function" ? answer() : Promise.resolve(answer);
    },
  };
}

const toolCtx = (signal: AbortSignal = new AbortController().signal) => ({
  sessionId: "s-help-unit",
  timezone: "UTC",
  signal,
});

function keysAtEachLevel(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keysAtEachLevel(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      keysAtEachLevel(item, out);
    }
  }
  return out;
}

const orderIdLikeKeys = (value: unknown): string[] =>
  keysAtEachLevel(value).filter((k) => k === "id" || k.endsWith("_id") || k.endsWith("Id"));

describe("search_help: SHA-256 values", () => {
  it("the help prompt and the help tool definitions agree with the SHA-256 values of help-v1", () => {
    expect(sha256(HELP_SEARCH_PROMPT_PARAGRAPH)).toBe(
      "1b176c31f52288383f83529c836885dd1a1c62048dc59090416d93b5295ea089",
    );
    expect(sha256(selectSystemPrompt({ helpSearch: true }).systemPrompt)).toBe(
      "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470",
    );
    expect(sha256(JSON.stringify(TOOLS_V4_HELP_DEFINITIONS))).toBe(
      "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc",
    );
    // The base values of main do not change.
    expect(sha256(JSON.stringify(TOOLS_V4_DEFINITIONS))).toBe(
      "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7",
    );
    expect(sha256(BASE_SYSTEM_PROMPT_V3)).toBe(
      "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b",
    );
    expect(PROMPT_VERSION).toBe("voice-v3.3");
    expect(TOOL_SCHEMA_VERSION).toBe("tools-v4");
  });
});

describe("search_help: SearchHelpArgsSchema", () => {
  it("trims the query and accepts 300 characters", () => {
    expect(SearchHelpArgsSchema.parse({ query: "  refund time  " })).toEqual({
      query: "refund time",
    });
    expect(SearchHelpArgsSchema.safeParse({ query: "q".repeat(300) }).success).toBe(true);
  });

  it.each<[string, unknown]>([
    ["no query", {}],
    ["an empty query", { query: "" }],
    ["a query of spaces", { query: "   " }],
    ["a number", { query: 5 }],
    ["301 characters", { query: "q".repeat(301) }],
    ["an unknown key", { query: "x", limit: 3 }],
  ])("rejects %s", (_label, input) => {
    expect(SearchHelpArgsSchema.safeParse(input).success).toBe(false);
  });
});

describe("search_help: boundHelpText", () => {
  it("cuts at the last space and adds ...", () => {
    expect(boundHelpText("short", 10)).toBe("short");
    expect(boundHelpText("aaa bbb ccc ddd", 10)).toBe("aaa...");
    expect(boundHelpText("abcdefghijkl", 10)).toBe("abcdefg...");
  });
});

describe("search_help: the tool", () => {
  it("gives 3 of 5 hits in the sequence of the retriever, with ref, title and text", async () => {
    const refs = ["e-five", "b-two", "i-nine", "a-one", "g-seven"];
    const retriever = recordingRetriever(
      refs.map((ref, i) => ({ article: helpArticle(ref), score: 5 - i })),
    );
    const result = await createSearchHelpTool(retriever).run({ query: "refund" }, toolCtx());
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        found: true,
        query: "refund",
        articles: ["e-five", "b-two", "i-nine"].map((ref) => ({
          ref,
          title: `The title of ${ref}`,
          text: `The body of ${ref}.`,
        })),
      }),
    );
    expect(orderIdLikeKeys(result)).toEqual([]);
  });

  it("bounds the text of a body of 2000 characters", async () => {
    const body = "abcd ".repeat(400);
    expect(body).toHaveLength(2000);
    const retriever = recordingRetriever([{ article: helpArticle("long-one", body), score: 1 }]);
    const result = (await createSearchHelpTool(retriever).run({ query: "abcd" }, toolCtx())) as {
      articles: { text: string }[];
    };
    const text = result.articles[0]!.text;
    expect(text.length).toBeLessThanOrEqual(SEARCH_HELP_MAX_TEXT_CHARS);
    expect(text.endsWith("...")).toBe(true);
  });

  it("gives the structured not_found result with no id key", async () => {
    const result = await createSearchHelpTool(recordingRetriever([])).run(
      { query: "gift cards" },
      toolCtx(),
    );
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        found: false,
        query: "gift cards",
        status: "not_found",
        message: SEARCH_HELP_NOT_FOUND_MESSAGE,
      }),
    );
    expect(orderIdLikeKeys(result)).toEqual([]);
  });

  it("gives the query, the limit 3 and the signal of the context to the retriever", async () => {
    const retriever = recordingRetriever([]);
    const controller = new AbortController();
    await createSearchHelpTool(retriever).run({ query: "warranty" }, toolCtx(controller.signal));
    expect(retriever.calls).toHaveLength(1);
    expect(retriever.calls[0]!.query).toBe("warranty");
    expect(retriever.calls[0]!.options.limit).toBe(3);
    expect(retriever.calls[0]!.options.signal).toBe(controller.signal);
  });

  it("rejects an aborted signal before it calls the retriever", async () => {
    const retriever = recordingRetriever([]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      createSearchHelpTool(retriever).run({ query: "refund" }, toolCtx(controller.signal)),
    ).rejects.toThrow(/aborted/);
    expect(retriever.calls).toHaveLength(0);
  });

  it("rejects at the abort when the search promise never settles", async () => {
    const retriever = recordingRetriever(() => new Promise<readonly HelpSearchHit[]>(() => {}));
    const controller = new AbortController();
    const run = createSearchHelpTool(retriever).run({ query: "refund" }, toolCtx(controller.signal));
    await Promise.resolve();
    controller.abort();
    await expect(run).rejects.toThrow(/aborted/);
  });

  it("gives the error of the retriever", async () => {
    const retriever = recordingRetriever(() => Promise.reject(new Error("index broke")));
    await expect(
      createSearchHelpTool(retriever).run({ query: "refund" }, toolCtx()),
    ).rejects.toThrow(/index broke/);
  });
});

describe("search_help: AppToolExecutor", () => {
  it("keeps the definitions of main with no help retriever", async () => {
    const executor = new AppToolExecutor();
    expect(executor.definitions).toBe(TOOLS_V4_DEFINITIONS);
    await expect(
      executor.execute("search_help", '{"query":"refund"}', toolCtx()),
    ).rejects.toThrow(/Unknown tool: search_help/);
  });

  it("adds search_help with a help retriever", async () => {
    const retriever = recordingRetriever([{ article: helpArticle("refund-time"), score: 1 }]);
    const executor = new AppToolExecutor({ helpRetriever: retriever });
    expect(executor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
    expect(executor.definitions.map((d) => d.name)).toEqual(["get_order_status", "search_help"]);
    expect(TOOLS_V4_HELP_DEFINITIONS[1]).toBe(SEARCH_HELP_DEFINITION);
    expect(
      await executor.execute("get_order_status", '{"order_id":"1042"}', toolCtx()),
    ).toEqual(await new AppToolExecutor().execute("get_order_status", '{"order_id":"1042"}', toolCtx()));
    expect(await executor.execute("search_help", '{"query":" refund "}', toolCtx())).toEqual({
      found: true,
      query: "refund",
      articles: [{ ref: "refund-time", title: "The title of refund-time", text: "The body of refund-time." }],
    });
    await expect(executor.execute("search_help", "{}", toolCtx())).rejects.toThrow(
      /Invalid arguments for search_help/,
    );
  });

  it("gives the tool schema version of a definition list", () => {
    expect(toolSchemaVersionOf(TOOLS_V4_DEFINITIONS)).toBe(TOOL_SCHEMA_VERSION);
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_DEFINITIONS)).toBe(TOOL_SCHEMA_VERSION_HELP);
    expect(toolSchemaVersionOf([])).toBe("tools-v4");
  });
});
