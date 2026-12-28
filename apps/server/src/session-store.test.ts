import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "./session-store.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S4).

afterEach(() => {
  vi.useRealTimers();
});

describe("SessionStore.sessionIds", () => {
  it("lists the created sessions, drops a released session, and is empty after clear()", () => {
    const store = new SessionStore(60_000);
    expect(store.sessionIds()).toEqual([]);
    const a = store.create("echo");
    const b = store.create("agent");
    expect([...store.sessionIds()].sort()).toEqual([a.id, b.id].sort());

    store.release(a.id);
    expect(store.sessionIds()).toEqual([b.id]);

    store.clear();
    expect(store.sessionIds()).toEqual([]);
  });

  it("gives a new array for each call", () => {
    const store = new SessionStore(60_000);
    const a = store.create();
    const first = store.sessionIds();
    const second = store.sessionIds();
    expect(first).toEqual([a.id]);
    expect(second).toEqual([a.id]);
    expect(first).not.toBe(second);
    store.clear();
  });

  it("keeps a connected session and drops an unconnected session after the connect TTL", () => {
    vi.useFakeTimers();
    const store = new SessionStore(1_000);
    const a = store.create();
    const b = store.create();
    expect(store.claim(a.id)).toBe("ok");
    expect([...store.sessionIds()].sort()).toEqual([a.id, b.id].sort());
    vi.advanceTimersByTime(1_001);
    expect(store.sessionIds()).toEqual([a.id]);
    store.clear();
  });
});
