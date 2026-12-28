import { randomUUID } from "node:crypto";
import type { SessionMode } from "@amadeus/protocol";

export interface SessionRecord {
  readonly id: string;
  readonly mode: SessionMode;
  readonly createdAt: number;
  connected: boolean;
  connectTimer: ReturnType<typeof setTimeout> | null;
}

export type ClaimResult = "ok" | "unknown" | "in_use";

/**
 * Tracks created sessions in memory and expires unconnected sessions after TTL.
 */
export class SessionStore {
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #connectTtlMs: number;

  constructor(connectTtlMs: number) {
    this.#connectTtlMs = connectTtlMs;
  }

  create(mode: SessionMode = "echo"): SessionRecord {
    const id = randomUUID();
    const record: SessionRecord = {
      id,
      mode,
      createdAt: Date.now(),
      connected: false,
      connectTimer: null,
    };

    const timer = setTimeout(() => {
      const current = this.#sessions.get(id);
      if (current && !current.connected) {
        this.#sessions.delete(id);
      }
    }, this.#connectTtlMs);
    timer.unref?.();

    record.connectTimer = timer;
    this.#sessions.set(id, record);
    return record;
  }

  claim(id: string): ClaimResult {
    const record = this.#sessions.get(id);
    if (!record) {
      return "unknown";
    }
    if (record.connected) {
      return "in_use";
    }
    if (record.connectTimer !== null) {
      clearTimeout(record.connectTimer);
      record.connectTimer = null;
    }
    record.connected = true;
    return "ok";
  }

  release(id: string): void {
    const record = this.#sessions.get(id);
    if (!record) {
      return;
    }
    if (record.connectTimer !== null) {
      clearTimeout(record.connectTimer);
      record.connectTimer = null;
    }
    this.#sessions.delete(id);
  }

  getMode(id: string): SessionMode | undefined {
    return this.#sessions.get(id)?.mode;
  }

  has(id: string): boolean {
    return this.#sessions.has(id);
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** A new array of the IDs in the store: created, and not expired or released. */
  sessionIds(): string[] {
    return [...this.#sessions.keys()];
  }

  clear(): void {
    for (const record of this.#sessions.values()) {
      if (record.connectTimer !== null) {
        clearTimeout(record.connectTimer);
        record.connectTimer = null;
      }
    }
    this.#sessions.clear();
  }
}
