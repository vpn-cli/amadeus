import { describe, expect, it } from "vitest";
import { isLoopbackHost } from "./loopback.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S1. isLoopbackHost is the pure loopback rule of the
 * start warning of CALL_SUMMARY_PROVIDER=local. The input has the form of `new URL(x).hostname`.
 */

describe("isLoopbackHost", () => {
  it.each([
    // The 6 hosts of the task.
    ["localhost", true],
    ["127.0.0.1", true],
    ["127.5.5.5", true],
    ["[::1]", true],
    ["192.168.1.20", false],
    ["llm.example.com", false],
    // Other values of the interface.
    ["::1", true],
    ["127.255.255.255", true],
    ["127.0.0.0", true],
    ["LOCALHOST", true],
    ["LocalHost", true],
    ["10.0.0.5", false],
    ["172.16.0.9", false],
    ["localhost.example.com", false],
    ["localhost.", false],
    ["127.0.0.1.example.com", false],
    ["0.0.0.0", false],
    ["[::]", false],
    ["[::2]", false],
    ["127.0.0", false],
    ["127.0.0.256", false],
    ["128.0.0.1", false],
    ["", false],
  ] as const)("%j gives %s", (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });

  it("gives the same result as the hostname of a parsed URL", () => {
    const cases: readonly (readonly [string, boolean])[] = [
      ["http://localhost:8081/v1", true],
      ["http://127.0.0.1:8081/v1", true],
      ["http://127.5.5.5:8081/v1", true],
      ["http://[::1]:8081/v1", true],
      ["http://192.168.1.20:8081/v1", false],
      ["https://llm.example.com/v1", false],
      ["http://127.0.0.1.example.com:8081/v1", false],
    ];
    for (const [url, expected] of cases) {
      expect(isLoopbackHost(new URL(url).hostname), url).toBe(expected);
    }
  });
});
