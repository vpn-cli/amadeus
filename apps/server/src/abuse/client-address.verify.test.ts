import { describe, expect, it } from "vitest";
import {
  UNKNOWN_CLIENT_ADDRESS,
  resolveClientAddress,
  type ClientAddressInput,
} from "./client-address.js";

describe("verify S1: resolveClientAddress", () => {
  it("UNKNOWN_CLIENT_ADDRESS is \"unknown\"", () => {
    expect(UNKNOWN_CLIENT_ADDRESS).toBe("unknown");
  });

  const cases: ReadonlyArray<readonly [ClientAddressInput, string]> = [
    [{ remoteAddress: "10.0.0.5", forwardedFor: "203.0.113.7", trustedProxyHops: 0 }, "10.0.0.5"],
    [{ remoteAddress: "10.0.0.5", forwardedFor: undefined, trustedProxyHops: 0 }, "10.0.0.5"],
    [{ remoteAddress: undefined, forwardedFor: undefined, trustedProxyHops: 0 }, "unknown"],
    [
      { remoteAddress: "10.0.0.5", forwardedFor: "198.51.100.9, 203.0.113.7", trustedProxyHops: 1 },
      "203.0.113.7",
    ],
    [
      { remoteAddress: "10.0.0.5", forwardedFor: "198.51.100.9, 203.0.113.7", trustedProxyHops: 2 },
      "198.51.100.9",
    ],
    [
      { remoteAddress: "10.0.0.5", forwardedFor: "198.51.100.9, 203.0.113.7", trustedProxyHops: 5 },
      "198.51.100.9",
    ],
    [{ remoteAddress: "10.0.0.5", forwardedFor: undefined, trustedProxyHops: 1 }, "10.0.0.5"],
    [{ remoteAddress: "10.0.0.5", forwardedFor: " , 203.0.113.7 ,", trustedProxyHops: 1 }, "203.0.113.7"],
    [
      {
        remoteAddress: "10.0.0.5",
        forwardedFor: ["198.51.100.9", "203.0.113.7, 192.0.2.4"],
        trustedProxyHops: 1,
      },
      "192.0.2.4",
    ],
  ];

  it.each(cases)("resolveClientAddress(%j) returns %j", (input, expected) => {
    expect(resolveClientAddress(input)).toBe(expected);
  });
});
