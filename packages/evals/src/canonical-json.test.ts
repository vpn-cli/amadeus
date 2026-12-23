import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.js";

describe("canonicalJson", () => {
  it("writes the keys of each object in sorted sequence, at each level", () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}');
  });

  it("gives equal text for equal values with a different key sequence", () => {
    expect(canonicalJson({ a: 1, b: [true, "x"] })).toBe(canonicalJson({ b: [true, "x"], a: 1 }));
  });

  it("keeps the sequence of array items", () => {
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
  });

  it.each([
    ["text", "a\"b", '"a\\"b"'],
    ["a number", 1042, "1042"],
    ["true", true, "true"],
    ["null", null, "null"],
    ["an empty object", {}, "{}"],
    ["an empty array", [], "[]"],
  ])("writes %s as JSON", (_label, value, expected) => {
    expect(canonicalJson(value)).toBe(expected);
  });

  it("gives text that JSON.parse reads back to an equal value", () => {
    const value = { order_id: "1042", nested: { list: [1, "two", null, { k: false }] } };

    expect(JSON.parse(canonicalJson(value))).toEqual(value);
  });

  it("leaves out an object property with the value undefined", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
  });

  it("writes null for undefined in an array", () => {
    expect(canonicalJson([1, undefined, 2])).toBe("[1,null,2]");
  });

  it("gives the text undefined for undefined at the top level", () => {
    expect(canonicalJson(undefined)).toBe("undefined");
  });
});
