import { describe, expect, it } from "vitest";
import { redactTokenInUrl } from "./log-redaction.js";

const CASES: ReadonlyArray<readonly [string, string]> = [
  ["/sessions/abc", "/sessions/abc"],
  ["/healthz?a=1", "/healthz?a=1"],
  ["/sessions/abc?token=v1.17.xyz", "/sessions/abc?token=[redacted]"],
  ["/ws/voice?session_id=s1&token=T0k", "/ws/voice?session_id=s1&token=[redacted]"],
  ["/ws/voice?token=T0k&session_id=s1", "/ws/voice?token=[redacted]&session_id=s1"],
  ["/x?a=1&token=T0k&b=2&token=U1v", "/x?a=1&token=[redacted]&b=2&token=[redacted]"],
  ["/x?%74oken=T0k", "/x?%74oken=[redacted]"],
  ["/x?mytoken=T0k&token_id=U1v", "/x?mytoken=T0k&token_id=U1v"],
  ["/x?token=", "/x?token=[redacted]"],
  ["/x?token=a?b=c", "/x?token=[redacted]"],
  ["", ""],
  ["/x?%zz=1&token=T0k", "/x?%zz=1&token=[redacted]"],
];

describe("verify S3: redactTokenInUrl", () => {
  it.each(CASES)("verify S3: %j gives %j", (input, output) => {
    expect(redactTokenInUrl(input)).toBe(output);
  });
});
