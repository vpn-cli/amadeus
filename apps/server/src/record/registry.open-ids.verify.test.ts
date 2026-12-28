import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { RecordWriter } from "./call-recorder.js";
import { CallRecordRegistry } from "./registry.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S4).

const ID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function instantWriter(): RecordWriter {
  return {
    append: async () => {},
    finalize: async () => {},
  };
}

describe("CallRecordRegistry.openSessionIds (verifier S4)", () => {
  it("lists the open recorders in create order, and drops a recorder when its files are complete", async () => {
    const log = { error: vi.fn() };
    const registry = new CallRecordRegistry({
      dir: os.tmpdir(),
      log,
      createWriter: () => instantWriter(),
    });
    expect(registry.openSessionIds()).toEqual([]);

    const a = registry.create(ID_A);
    registry.create(ID_B);
    expect(registry.openSessionIds()).toEqual([ID_A, ID_B]);
    expect(registry.openSessionIds()).not.toBe(registry.openSessionIds());
    expect(registry.openCount).toBe(2);

    a.end("user_end_call");
    await a.closed;
    await flush();
    expect(registry.openSessionIds()).toEqual([ID_B]);
    expect(registry.openCount).toBe(1);

    await registry.closeAll();
    expect(registry.openSessionIds()).toEqual([]);
    expect(registry.openCount).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
  });
});
