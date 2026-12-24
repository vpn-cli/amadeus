import { describe, expect, it } from "vitest";
import {
  SESSION_TOKEN_SECRET_MIN_LENGTH,
  loadSessionTokenConfig,
  parseSessionTokenSecret,
} from "./session-token-config.js";

const SECRET_32 = "0123456789abcdefghijklmnopqrstuv";
const SECRET_31 = SECRET_32.slice(0, 31);

describe("parseSessionTokenSecret", () => {
  it("gives null for no value, an empty value and spaces only", () => {
    expect(parseSessionTokenSecret(undefined)).toBeNull();
    expect(parseSessionTokenSecret("")).toBeNull();
    expect(parseSessionTokenSecret("   ")).toBeNull();
    expect(parseSessionTokenSecret("\t \n")).toBeNull();
  });

  it("gives a value of 32 characters or more, with no spaces at the start and the end", () => {
    expect(SESSION_TOKEN_SECRET_MIN_LENGTH).toBe(32);
    expect(SECRET_32).toHaveLength(32);
    expect(parseSessionTokenSecret(SECRET_32)).toBe(SECRET_32);
    expect(parseSessionTokenSecret(`  ${SECRET_32}  `)).toBe(SECRET_32);
    expect(parseSessionTokenSecret(`${SECRET_32}x`)).toBe(`${SECRET_32}x`);
  });

  it("throws for a value of 31 characters, and the message names the variable and not the value", () => {
    for (const raw of [SECRET_31, `  ${SECRET_31}  `, "short-secret"]) {
      let message = "";
      try {
        parseSessionTokenSecret(raw);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        message = (error as Error).message;
      }
      expect(message).toContain("SESSION_TOKEN_SECRET");
      expect(message).toContain("32");
      expect(message).not.toContain(raw.trim());
    }
  });
});

describe("loadSessionTokenConfig", () => {
  it("turns the token off when SESSION_TOKEN_SECRET has no value", () => {
    expect(loadSessionTokenConfig({})).toEqual({ secret: null });
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: "" })).toEqual({ secret: null });
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: "   " })).toEqual({ secret: null });
  });

  it("reads the secret from SESSION_TOKEN_SECRET", () => {
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: SECRET_32 })).toEqual({ secret: SECRET_32 });
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: `  ${SECRET_32}  ` })).toEqual({
      secret: SECRET_32,
    });
  });

  it("throws for a secret that is too short", () => {
    expect(() => loadSessionTokenConfig({ SESSION_TOKEN_SECRET: SECRET_31 })).toThrow(
      /SESSION_TOKEN_SECRET/,
    );
    expect(() => loadSessionTokenConfig({ SESSION_TOKEN_SECRET: ` ${SECRET_31} ` })).toThrow(Error);
  });
});
