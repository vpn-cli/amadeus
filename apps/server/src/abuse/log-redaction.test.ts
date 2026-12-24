import { describe, expect, it } from "vitest";
import { REDACTED_VALUE, redactTokenInUrl } from "./log-redaction.js";

describe("redactTokenInUrl", () => {
  it.each([
    ["/sessions/abc", "/sessions/abc"],
    ["/healthz?a=1", "/healthz?a=1"],
    ["", ""],
    ["?", "?"],
    ["/x?", "/x?"],
    ["/x?a=1&&b=2", "/x?a=1&&b=2"],
  ])("keeps %j with no parameter token as %j", (input, output) => {
    expect(redactTokenInUrl(input)).toBe(output);
  });

  it.each([
    ["/sessions/abc?token=v1.17.xyz", "/sessions/abc?token=[redacted]"],
    ["/ws/voice?session_id=s1&token=T0k", "/ws/voice?session_id=s1&token=[redacted]"],
    ["/ws/voice?token=T0k&session_id=s1", "/ws/voice?token=[redacted]&session_id=s1"],
    ["/x?a=1&token=T0k&b=2&token=U1v", "/x?a=1&token=[redacted]&b=2&token=[redacted]"],
    ["?token=T0k", "?token=[redacted]"],
  ])("replaces the value of each parameter token: %j gives %j", (input, output) => {
    expect(redactTokenInUrl(input)).toBe(output);
  });

  it("replaces an empty value and a value that has more '=' or '?' characters", () => {
    expect(redactTokenInUrl("/x?token=")).toBe("/x?token=[redacted]");
    expect(redactTokenInUrl("/x?token=a?b=c")).toBe("/x?token=[redacted]");
    expect(redactTokenInUrl("/x?token=a=b&c=d")).toBe("/x?token=[redacted]&c=d");
  });

  it("decodes the name before the comparison and keeps the name as written", () => {
    expect(redactTokenInUrl("/x?%74oken=T0k")).toBe("/x?%74oken=[redacted]");
    expect(redactTokenInUrl("/x?t%6Fk%65n=T0k&a=1")).toBe("/x?t%6Fk%65n=[redacted]&a=1");
  });

  it("keeps a name that only contains the word token, and a pair with no '='", () => {
    expect(redactTokenInUrl("/x?mytoken=T0k&token_id=U1v")).toBe("/x?mytoken=T0k&token_id=U1v");
    expect(redactTokenInUrl("/x?Token=T0k&TOKEN=U1v")).toBe("/x?Token=T0k&TOKEN=U1v");
    expect(redactTokenInUrl("/x?token&a=1")).toBe("/x?token&a=1");
    expect(redactTokenInUrl("/x?a=token")).toBe("/x?a=token");
  });

  it("keeps a name that decodeURIComponent cannot read and does not throw", () => {
    expect(redactTokenInUrl("/x?%zz=1&token=T0k")).toBe("/x?%zz=1&token=[redacted]");
    expect(redactTokenInUrl("/x?%E0%A4%A=1")).toBe("/x?%E0%A4%A=1");
    expect(() => redactTokenInUrl("/x?%=%&token=%%")).not.toThrow();
    expect(redactTokenInUrl("/x?%=%&token=%%")).toBe("/x?%=%&token=[redacted]");
  });

  it("keeps the path before the first '?' as it is, also when the path has the word token", () => {
    expect(redactTokenInUrl("/token=abc?token=T0k")).toBe("/token=abc?token=[redacted]");
  });

  it("uses the text [redacted]", () => {
    expect(REDACTED_VALUE).toBe("[redacted]");
  });
});
