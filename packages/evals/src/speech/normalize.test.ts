import { describe, expect, it } from "vitest";
import { normalizeTranscript } from "./normalize.js";

describe("normalizeTranscript", () => {
  it.each([
    ["Hi, can you check the status of order 1042?", "hi can you check the status of order 1042"],
    ["order one zero four two", "order 1042"],
    ["order 1 0 4 2", "order 1042"],
    ["order one oh four two", "order 1042"],
    ["order 4 5 1, 2 8 9", "order 451289"],
    ["order 451,289", "order 451289"],
    ["What\u2019s today\u2019s date?", "whats todays date"],
    ["It is 6 p.m. now", "it is 6 pm now"],
    ["Oh, okay", "oh okay"],
    ["Which carrier handled that one?", "which carrier handled that 1"],
    ["USB-C charger", "usb c charger"],
    ["Order #1042 \u2014 thanks!", "order 1042 thanks"],
    ["\uFF21\uFF22\uFF23", "abc"],
    ["order \uFF11\uFF10\uFF14\uFF12", "order 1042"],
    ["oh oh 7", "007"],
    ["My order number is", "my order number is"],
  ])("normalizes %j", (input, expected) => {
    expect(normalizeTranscript(input)).toEqual(expected.split(" "));
  });

  it.each(["", "   ", "?!"])("gives no tokens for %j", (input) => {
    expect(normalizeTranscript(input)).toEqual([]);
  });

  it("keeps the documented limits", () => {
    expect(normalizeTranscript("3.5")).toEqual(["35"]);
    expect(normalizeTranscript("1042 2")).toEqual(["10422"]);
    expect(normalizeTranscript("9:39")).toEqual(["939"]);
    expect(normalizeTranscript("oh one")).toEqual(["01"]);
    expect(normalizeTranscript("ten forty two")).toEqual(["ten", "forty", "2"]);
  });
});
