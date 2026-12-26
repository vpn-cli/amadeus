// @vitest-environment node
import { describe, expect, it } from "vitest";
import { SESSION_QUERY_PARAM, isSessionIdWellFormed, readSessionParam } from "./session-id.js";

const ID = "11111111-1111-4111-8111-111111111111";

describe("readSessionParam", () => {
  it("uses the query key 'session'", () => {
    expect(SESSION_QUERY_PARAM).toBe("session");
  });

  it.each([
    ["", null],
    ["?mode=echo", null],
    ["?session=", ""],
    ["?session=abc", "abc"],
    ["?session=a&session=b", "a"],
    ["?Session=x", null],
    [`?session=${ID}&mode=echo`, ID],
  ] as const)("gives the value of the key session for %j", (search, expected) => {
    expect(readSessionParam(search)).toBe(expected);
  });
});

describe("isSessionIdWellFormed", () => {
  it.each([
    ID,
    ID.toUpperCase(),
    "00000000-0000-0000-0000-000000000000",
  ])("accepts %j", (value) => {
    expect(isSessionIdWellFormed(value)).toBe(true);
  });

  it.each([
    "abc",
    "",
    `${ID}\n`,
    ` ${ID}`,
    ID.slice(0, -1),
    "../../etc/passwd",
    `${ID}/record`,
  ])("rejects %j", (value) => {
    expect(isSessionIdWellFormed(value)).toBe(false);
  });
});
