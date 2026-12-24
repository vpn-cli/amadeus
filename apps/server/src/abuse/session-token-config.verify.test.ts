import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  SESSION_TOKEN_SECRET_MIN_LENGTH,
  loadSessionTokenConfig,
  parseSessionTokenSecret,
} from "./session-token-config.js";

const V32 = "abcdefghijklmnopqrstuvwxyzABCDEF";
const V31 = "QRSTUVWXYZabcdefghijklmnopqrstu";

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("the function did not throw");
}

describe("verify S2: SESSION_TOKEN_SECRET config", () => {
  it("verify S2: the minimum length is 32", () => {
    expect(V32).toHaveLength(32);
    expect(V31).toHaveLength(31);
    expect(SESSION_TOKEN_SECRET_MIN_LENGTH).toBe(32);
  });

  it("verify S2: no value, an empty value and spaces only give secret null", () => {
    expect(loadSessionTokenConfig({})).toEqual({ secret: null });
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: "" })).toEqual({ secret: null });
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: "   " })).toEqual({ secret: null });
    expect(parseSessionTokenSecret(undefined)).toBeNull();
  });

  it("verify S2: a value of 32 characters is the secret, with the spaces around it removed", () => {
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: V32 })).toEqual({ secret: V32 });
    expect(loadSessionTokenConfig({ SESSION_TOKEN_SECRET: `  ${V32}  ` })).toEqual({ secret: V32 });
    expect(parseSessionTokenSecret(`  ${V32}  `)).toBe(V32);
  });

  it("verify S2: a value of 31 characters throws, and the error names the variable and not the value", () => {
    for (const raw of [V31, `  ${V31}  `]) {
      const error = thrown(() => loadSessionTokenConfig({ SESSION_TOKEN_SECRET: raw }));
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("SESSION_TOKEN_SECRET");
      expect(message).not.toContain(V31);
      expect(inspect(error, { depth: 8 })).not.toContain(V31);
    }
    expect(() => parseSessionTokenSecret(V31)).toThrow(/SESSION_TOKEN_SECRET/);
  });
});
