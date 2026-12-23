import { describe, expect, it } from "vitest";
import { isOriginAllowed, normalizeOrigin } from "./origin.js";

describe("normalizeOrigin", () => {
  it.each([
    ["https://demo.example.com", "https://demo.example.com"],
    ["HTTPS://Demo.Example.com:443/", "https://demo.example.com"],
    ["  http://localhost:5173 ", "http://localhost:5173"],
    ["https://demo.example.com:8443", "https://demo.example.com:8443"],
    ["http://demo.example.com:80", "http://demo.example.com"],
  ])("returns the canonical origin of %j", (input, expected) => {
    expect(normalizeOrigin(input)).toBe(expected);
  });

  it.each([
    ["a path", "https://demo.example.com/path"],
    ["a query", "https://demo.example.com/?a=1"],
    ["a fragment", "https://demo.example.com/#top"],
    ["no scheme", "demo.example.com"],
    ["no scheme with a port", "localhost:5173"],
    ["a scheme other than http or https", "ftp://demo.example.com"],
    ["the opaque origin", "null"],
    ["a wildcard", "*"],
    ["an empty value", ""],
    ["only spaces", "   "],
  ])("returns null for %s", (_name, input) => {
    expect(normalizeOrigin(input)).toBeNull();
  });
});

describe("isOriginAllowed", () => {
  const allowed = ["https://demo.example.com"] as const;

  it.each([
    ["https://demo.example.com", true],
    ["https://DEMO.example.com:443", true],
    ["http://demo.example.com", false],
    ["https://demo.example.com:8443", false],
    ["https://evil.example", false],
    ["null", false],
    ["https://demo.example.com/path", false],
  ] as const)("isOriginAllowed(%j, allowed) is %j", (header, expected) => {
    expect(isOriginAllowed(header, allowed)).toBe(expected);
  });

  it("refuses an absent header when a list is set", () => {
    expect(isOriginAllowed(undefined, allowed)).toBe(false);
  });

  it("refuses each origin when the list is empty", () => {
    expect(isOriginAllowed("https://evil.example", [])).toBe(false);
    expect(isOriginAllowed("https://demo.example.com", [])).toBe(false);
  });

  it("allows each value when the list is null (the check is off)", () => {
    expect(isOriginAllowed(undefined, null)).toBe(true);
    expect(isOriginAllowed("https://evil.example", null)).toBe(true);
    expect(isOriginAllowed("null", null)).toBe(true);
  });

  it("allows each origin of a list with more than one value", () => {
    const list = ["https://demo.example.com", "http://localhost:5173"];
    expect(isOriginAllowed("http://localhost:5173", list)).toBe(true);
    expect(isOriginAllowed("https://demo.example.com", list)).toBe(true);
    expect(isOriginAllowed("http://localhost:5174", list)).toBe(false);
  });
});
