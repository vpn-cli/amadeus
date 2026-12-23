import { describe, expect, it } from "vitest";
import { isOriginAllowed, normalizeOrigin } from "./origin.js";

describe("verify S1: normalizeOrigin", () => {
  it.each([
    ["https://demo.example.com", "https://demo.example.com"],
    ["HTTPS://Demo.Example.com:443/", "https://demo.example.com"],
    ["  http://localhost:5173 ", "http://localhost:5173"],
    ["https://demo.example.com:8443", "https://demo.example.com:8443"],
  ])("normalizeOrigin(%j) returns %j", (input, expected) => {
    expect(normalizeOrigin(input)).toBe(expected);
  });

  it.each([
    "https://demo.example.com/path",
    "https://demo.example.com/?a=1",
    "demo.example.com",
    "localhost:5173",
    "ftp://demo.example.com",
    "null",
    "*",
    "",
  ])("normalizeOrigin(%j) returns null", (input) => {
    expect(normalizeOrigin(input)).toBeNull();
  });
});

describe("verify S1: isOriginAllowed", () => {
  const allowed = ["https://demo.example.com"] as const;

  it.each([
    ["https://demo.example.com", true],
    ["https://DEMO.example.com:443", true],
    ["http://demo.example.com", false],
    ["https://demo.example.com:8443", false],
    ["https://evil.example", false],
    ["null", false],
  ] as const)("isOriginAllowed(%j, allowed) returns %j", (header, expected) => {
    expect(isOriginAllowed(header, allowed)).toBe(expected);
  });

  it("refuses an absent header when a list is set", () => {
    expect(isOriginAllowed(undefined, allowed)).toBe(false);
  });

  it("refuses each origin with an empty list", () => {
    expect(isOriginAllowed("https://evil.example", [])).toBe(false);
  });

  it("allows each value when the list is null (the check is off)", () => {
    expect(isOriginAllowed(undefined, null)).toBe(true);
    expect(isOriginAllowed("https://evil.example", null)).toBe(true);
  });
});
