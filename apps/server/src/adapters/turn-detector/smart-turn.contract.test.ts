// The 3 cases of detectors.contract.test.ts for the Smart Turn adapter, with the real host and fake workers.
// detectors.contract.test.ts does not change: this file adds the Smart Turn adapter to the same contract.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeSmartTurnWorkers } from "../fakes/fake-smart-turn-worker.js";
import { AdapterError, type TurnDetectorAdapter } from "../types.js";
import { SmartTurnWorkerHost } from "./smart-turn-host.js";
import { SmartTurnTurnDetectorAdapter } from "./smart-turn.js";

let dir: string;
let host: SmartTurnWorkerHost;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-contract-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the contract test");
  const modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  host = new SmartTurnWorkerHost({
    modelPath,
    expected: { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") },
    env: {},
    createWorker: createFakeSmartTurnWorkers().createWorker,
  });
});

afterAll(async () => {
  await host.close();
  await rm(dir, { recursive: true, force: true });
});

/** One 640 B PCM16LE frame of a quiet tone. */
function frame(): Uint8Array {
  const bytes = new Uint8Array(640);
  const view = new DataView(bytes.buffer);
  for (let j = 0; j < 320; j += 1) view.setInt16(2 * j, Math.round(1000 * Math.sin(j / 5)), true);
  return bytes;
}

const make = (): TurnDetectorAdapter => new SmartTurnTurnDetectorAdapter({ host });

describe("TurnDetectorAdapter contract: smart-turn detector with fake workers", () => {
  it("gives a score from 0 to 1, or null, for a turn", async () => {
    const session = await make().open();
    session.startTurn(1);
    session.push?.(frame());
    const score = await session.score(
      { turnId: 1, transcript: "What time is it right now?", silenceMs: 256 },
      new AbortController().signal,
    );
    expect(score === null || (score >= 0 && score <= 1)).toBe(true);
    expect(score).not.toBeNull();
    await session.close();
  });

  it("gives a detector failure as an AdapterError of the stage vad and the code turn_detector_error", async () => {
    const session = await make().open();
    await session.close();
    const err = await session
      .score({ turnId: 1, transcript: "Thanks.", silenceMs: 600 }, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).stage).toBe("vad");
    expect((err as AdapterError).code).toBe("turn_detector_error");
  });

  it("stops a score call with an aborted signal, with the code aborted", async () => {
    const session = await make().open();
    session.startTurn(1);
    session.push?.(frame());
    const controller = new AbortController();
    controller.abort();
    await expect(
      session.score({ turnId: 1, transcript: "Thanks.", silenceMs: 600 }, controller.signal),
    ).rejects.toMatchObject({ stage: "vad", code: "aborted" });
    await session.close();
  });
});
