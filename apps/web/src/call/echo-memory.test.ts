import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ECHO_HINT_MAX_AGE_MS,
  clearEchoDelay,
  readEchoDelay,
  saveEchoDelay,
} from "./echo-memory.js";

const NOW = 1_798_000_000_000;

describe("the echo delay of the last call", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives the stored delay, and stores only the delay and a time", () => {
    expect(readEchoDelay(NOW)).toBeNull();
    saveEchoDelay(648.4, NOW);
    expect(readEchoDelay(NOW + 1000)).toBe(648);
    expect(localStorage).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!)).toEqual({
      delay_ms: 648,
      at_ms: NOW,
    });
    clearEchoDelay();
    expect(localStorage).toHaveLength(0);
  });

  it("ends after 7 days", () => {
    saveEchoDelay(650, NOW);
    expect(readEchoDelay(NOW + ECHO_HINT_MAX_AGE_MS)).toBe(650);
    expect(readEchoDelay(NOW + ECHO_HINT_MAX_AGE_MS + 1)).toBeNull();
  });

  it.each([
    "{",
    "null",
    "650",
    "[]",
    `{"delay_ms":650}`,
    `{"delay_ms":"650","at_ms":${NOW}}`,
    `{"delay_ms":-1,"at_ms":${NOW}}`,
    `{"delay_ms":1501,"at_ms":${NOW}}`,
    `{"delay_ms":650,"at_ms":${NOW + 1}}`,
  ])("gives null for the stored text %j", (text) => {
    saveEchoDelay(650, NOW);
    localStorage.setItem(localStorage.key(0)!, text);
    expect(readEchoDelay(NOW)).toBeNull();
  });

  it("does nothing if the storage is not available", () => {
    const refuse = () => {
      throw new DOMException("The storage is not available", "SecurityError");
    };
    for (const storage of [undefined, { getItem: refuse, setItem: refuse, removeItem: refuse }]) {
      vi.stubGlobal("localStorage", storage);
      expect(() => saveEchoDelay(650, NOW)).not.toThrow();
      expect(readEchoDelay(NOW)).toBeNull();
      expect(() => clearEchoDelay()).not.toThrow();
    }
  });
});
