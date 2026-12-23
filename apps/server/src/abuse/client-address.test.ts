import { describe, expect, it } from "vitest";
import {
  UNKNOWN_CLIENT_ADDRESS,
  resolveClientAddress,
  type ClientAddressInput,
} from "./client-address.js";

describe("resolveClientAddress", () => {
  it("UNKNOWN_CLIENT_ADDRESS is \"unknown\"", () => {
    expect(UNKNOWN_CLIENT_ADDRESS).toBe("unknown");
  });

  describe("with 0 trusted hops (the default)", () => {
    const cases: ReadonlyArray<readonly [string, ClientAddressInput, string]> = [
      [
        "ignores the forwarded header",
        { remoteAddress: "10.0.0.5", forwardedFor: "203.0.113.7", trustedProxyHops: 0 },
        "10.0.0.5",
      ],
      [
        "returns the socket address",
        { remoteAddress: "10.0.0.5", forwardedFor: undefined, trustedProxyHops: 0 },
        "10.0.0.5",
      ],
      [
        "returns unknown when the socket address is absent",
        { remoteAddress: undefined, forwardedFor: undefined, trustedProxyHops: 0 },
        UNKNOWN_CLIENT_ADDRESS,
      ],
      [
        "ignores an array header",
        { remoteAddress: "10.0.0.5", forwardedFor: ["203.0.113.7"], trustedProxyHops: 0 },
        "10.0.0.5",
      ],
    ];
    it.each(cases)("%s", (_name, input, expected) => {
      expect(resolveClientAddress(input)).toBe(expected);
    });
  });

  describe("with trusted proxy hops", () => {
    const cases: ReadonlyArray<readonly [string, ClientAddressInput, string]> = [
      [
        "1 hop takes the last forwarded entry",
        { remoteAddress: "10.0.0.5", forwardedFor: "198.51.100.9, 203.0.113.7", trustedProxyHops: 1 },
        "203.0.113.7",
      ],
      [
        "2 hops take the entry before it",
        { remoteAddress: "10.0.0.5", forwardedFor: "198.51.100.9, 203.0.113.7", trustedProxyHops: 2 },
        "198.51.100.9",
      ],
      [
        "more hops than entries take the first entry",
        { remoteAddress: "10.0.0.5", forwardedFor: "198.51.100.9, 203.0.113.7", trustedProxyHops: 5 },
        "198.51.100.9",
      ],
      [
        "no header gives the socket address",
        { remoteAddress: "10.0.0.5", forwardedFor: undefined, trustedProxyHops: 1 },
        "10.0.0.5",
      ],
      [
        "empty parts are removed",
        { remoteAddress: "10.0.0.5", forwardedFor: " , 203.0.113.7 ,", trustedProxyHops: 1 },
        "203.0.113.7",
      ],
      [
        "an array gives its values in sequence",
        {
          remoteAddress: "10.0.0.5",
          forwardedFor: ["198.51.100.9", "203.0.113.7, 192.0.2.4"],
          trustedProxyHops: 1,
        },
        "192.0.2.4",
      ],
      [
        "an empty header gives the socket address",
        { remoteAddress: "10.0.0.5", forwardedFor: "", trustedProxyHops: 1 },
        "10.0.0.5",
      ],
      [
        "an absent socket address with no header gives unknown",
        { remoteAddress: undefined, forwardedFor: undefined, trustedProxyHops: 1 },
        UNKNOWN_CLIENT_ADDRESS,
      ],
      [
        "an absent socket address still counts as one chain item",
        { remoteAddress: undefined, forwardedFor: "203.0.113.7", trustedProxyHops: 1 },
        "203.0.113.7",
      ],
    ];
    it.each(cases)("%s", (_name, input, expected) => {
      expect(resolveClientAddress(input)).toBe(expected);
    });
  });

  it("a client cannot pick its key with a forged header when 1 hop is trusted", () => {
    // The client sends a forged entry; the trusted proxy appends the real peer address.
    const input: ClientAddressInput = {
      remoteAddress: "10.0.0.5",
      forwardedFor: "1.2.3.4, 203.0.113.7",
      trustedProxyHops: 1,
    };
    expect(resolveClientAddress(input)).toBe("203.0.113.7");
  });
});
