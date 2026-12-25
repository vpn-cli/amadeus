import { describe, expect, it } from "vitest";
import { SentenceSplitter, stripMarkdownForSpeech } from "./chunker.js";

describe("SentenceSplitter", () => {
  it("splits at sentence boundaries once following whitespace arrives", () => {
    const splitter = new SentenceSplitter();

    expect(splitter.push("Hello there.")).toEqual([]);
    expect(splitter.push(" How are you? ")).toEqual([
      "Hello there.",
      "How are you?",
    ]);
    expect(splitter.push("Fine!")).toEqual([]);
    expect(splitter.flush()).toEqual(["Fine!"]);
  });

  it("does not split on abbreviations, decimals, or ellipses", () => {
    const splitter = new SentenceSplitter();

    expect(
      splitter.push(
        "Dr. Patel weighed 3.5 kg, e.g. apples, at 3 a.m. in the U.S. before... Wait for it! Done.",
      ),
    ).toEqual([
      "Dr. Patel weighed 3.5 kg, e.g. apples, at 3 a.m. in the U.S. before... Wait for it!",
    ]);
    expect(splitter.flush()).toEqual(["Done."]);
  });

  it("keeps closing quotes and brackets attached to the sentence", () => {
    const splitter = new SentenceSplitter();

    expect(splitter.push('She said "Shipped!" Today.')).toEqual([
      'She said "Shipped!"',
    ]);
    expect(splitter.flush()).toEqual(["Today."]);
  });

  it("never flushes mid-sentence on long clauses with commas, semicolons, or colons (I12)", () => {
    const splitter = new SentenceSplitter();
    const longClause =
      "Because the carrier updated the route: first through Pune, then through Mumbai; we still wait";

    expect(splitter.push(longClause)).toEqual([]);
    expect(splitter.push(".")).toEqual([]);
    expect(splitter.push(" Next")).toEqual([`${longClause}.`]);
    expect(splitter.flush()).toEqual(["Next"]);
  });

  it("strips lightweight markdown formatting when emitting sentences", () => {
    expect(
      stripMarkdownForSpeech("### Status: Your **order** `1042` is *ready*."),
    ).toBe("Status: Your order 1042 is ready.");

    const splitter = new SentenceSplitter();
    expect(splitter.push("Your **order** is ready. Next step.")).toEqual([
      "Your order is ready.",
    ]);
    expect(splitter.flush()).toEqual(["Next step."]);
  });
});

describe("SentenceSplitter.pendingText (G29)", () => {
  it("gives the buffer text that is not yet a returned sentence", () => {
    const splitter = new SentenceSplitter();
    expect(splitter.pendingText).toBe("");
    expect(splitter.push("No worries!")).toEqual([]);
    expect(splitter.pendingText).toBe("No worries!");
    expect(splitter.push(" Let")).toEqual(["No worries!"]);
    expect(splitter.pendingText).toBe("Let");
    expect(splitter.push(" me pull")).toEqual([]);
    expect(splitter.pendingText).toBe("Let me pull");
    splitter.reset();
    expect(splitter.pendingText).toBe("");
  });
});
