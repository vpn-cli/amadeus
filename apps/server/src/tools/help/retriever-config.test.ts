// Locked test of subtask S4 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The config value HELP_RETRIEVER. It is a separate function, so that loadHelpSearchConfig does not change.
import { describe, expect, it } from "vitest";
import { DEFAULT_HELP_RETRIEVER, HELP_RETRIEVER_NAMES, loadHelpRetrieverName } from "./config.js";

describe("loadHelpRetrieverName", () => {
  it("has the names lexical and minilm, and the default lexical", () => {
    expect(HELP_RETRIEVER_NAMES).toEqual(["lexical", "minilm"]);
    expect(DEFAULT_HELP_RETRIEVER).toBe("lexical");
  });

  it.each([[{}], [{ HELP_RETRIEVER: "" }], [{ HELP_RETRIEVER: "   " }], [{ HELP_RETRIEVER: "lexical" }], [{ HELP_RETRIEVER: " lexical " }]])(
    "%j gives lexical",
    (env) => {
      expect(loadHelpRetrieverName(env)).toBe("lexical");
    },
  );

  it.each([[{ HELP_RETRIEVER: "minilm" }], [{ HELP_RETRIEVER: " minilm " }]])("%j gives minilm", (env) => {
    expect(loadHelpRetrieverName(env)).toBe("minilm");
  });

  it.each(["MiniLM", "bm25", "on", "yes"])("HELP_RETRIEVER=%j throws an Error that names HELP_RETRIEVER and the value", (value) => {
    expect(() => loadHelpRetrieverName({ HELP_RETRIEVER: value })).toThrow(Error);
    expect(() => loadHelpRetrieverName({ HELP_RETRIEVER: value })).toThrow(/HELP_RETRIEVER/);
    expect(() => loadHelpRetrieverName({ HELP_RETRIEVER: value })).toThrow(JSON.stringify(value));
  });

  it("gives the exact error message", () => {
    expect(() => loadHelpRetrieverName({ HELP_RETRIEVER: "bm25" })).toThrow('HELP_RETRIEVER must be "lexical" or "minilm", not "bm25"');
  });

  it("does not read the other variables", () => {
    expect(loadHelpRetrieverName({ HELP_SEARCH: "on" })).toBe("lexical");
    expect(loadHelpRetrieverName({ HELP_SEARCH: "off", HELP_RETRIEVER: "minilm" })).toBe("minilm");
  });
});
