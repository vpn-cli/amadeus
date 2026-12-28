import { describe, expect, it } from "vitest";
import { findOrderIds, scoreOrderId } from "./order-id.js";

describe("findOrderIds", () => {
  it.each([
    ["Can you check the status of order 451289?", ["451289"]],
    ["order 1 0 4 2", ["1042"]],
    ["order one oh four two", ["1042"]],
    ["Which carrier handled that one?", []],
    ["order 1042 and order 1089, then 1042 again", ["1042", "1089"]],
    ["order 4 5 1, 2 8 9", ["451289"]],
  ])("finds the IDs of %j", (text, expected) => {
    expect(findOrderIds(text)).toEqual(expected);
  });

  it("joins the digits of a time (known limit)", () => {
    expect(findOrderIds("it is 9:39 PM")).toEqual(["939"]);
  });

  it("ignores numbers with fewer digits than minDigits", () => {
    expect(findOrderIds("order 104", 4)).toEqual([]);
    expect(findOrderIds("order 104")).toEqual(["104"]);
    expect(findOrderIds("order 42")).toEqual([]);
  });

  it("throws RangeError for a minDigits that is not a positive integer", () => {
    expect(() => findOrderIds("order 1042", 0)).toThrow(RangeError);
    expect(() => findOrderIds("order 1042", 2.5)).toThrow(RangeError);
  });
});

describe("scoreOrderId", () => {
  it("gives correct for the label ID in digits, and the app gets it too", () => {
    expect(scoreOrderId("1042", "check order 1042")).toEqual({
      expected: "1042",
      transcriptIds: ["1042"],
      outcome: "correct",
      appIds: ["1042"],
      appCorrect: true,
    });
  });

  it("gives correct for spaced digits, and the app gets the ID too", () => {
    const score = scoreOrderId("1042", "check order 1 0 4 2");
    expect(score.outcome).toBe("correct");
    expect(score.appIds).toEqual(["1042"]);
    expect(score.appCorrect).toBe(true);
  });

  it("gives correct for a transcript that is only the ID, and the app gets the ID too (G33)", () => {
    const score = scoreOrderId("1042", "1042");
    expect(score.outcome).toBe("correct");
    expect(score.appIds).toEqual(["1042"]);
    expect(score.appCorrect).toBe(true);
  });

  it("gives correct for an ID after other words with no word 'order', but the app gets no ID", () => {
    const score = scoreOrderId("1042", "I meant 1042");
    expect(score.outcome).toBe("correct");
    expect(score.appIds).toEqual([]);
    expect(score.appCorrect).toBe(false);
  });

  it.each([
    ["check order 1043", "wrong"],
    ["check order 1042 or 1043", "wrong"],
    ["check my order", "missed"],
  ])("gives %j the outcome %s", (transcript, outcome) => {
    expect(scoreOrderId("1042", transcript).outcome).toBe(outcome);
  });

  it("gives none and appCorrect for a label and a transcript with no ID", () => {
    const score = scoreOrderId(null, "what time is it");
    expect(score.outcome).toBe("none");
    expect(score.appCorrect).toBe(true);
  });

  it("gives spurious for an ID in a transcript of a label with no ID", () => {
    const score = scoreOrderId(null, "order 2099 please");
    expect(score.outcome).toBe("spurious");
    expect(score.transcriptIds).toEqual(["2099"]);
    expect(score.appIds).toEqual(["2099"]);
    expect(score.appCorrect).toBe(false);
  });
});
