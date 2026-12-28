// @vitest-environment node
// Locked test of run 20261227-0627-shots, subtask S2. Do not change this file.
// The file names use the state "first-screen" (not "landing"), and the result lines use the
// form "SHOT-OK ...", "SHOTS-CHECK FAIL ..." and "SHOTS-CHECK PASS files=14", because the evals of the run require them.
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodePalettePng, MAX_SHOT_BYTES } from "./png-shrink.js";
import {
  SHOT_STATES,
  SHOT_VIEWPORTS,
  checkShotFiles,
  expectedShotFiles,
  runOnce,
  shotCheckLines,
  type ShotFileCheck,
} from "./shots-helpers.js";

const EXPECTED_FILES = [
  "first-screen-1440x900.png",
  "first-screen-390x844.png",
  "call-speaking-1440x900.png",
  "call-speaking-390x844.png",
  "call-tool-turn-1440x900.png",
  "call-tool-turn-390x844.png",
  "waterfall-1440x900.png",
  "waterfall-390x844.png",
  "transcript-1440x900.png",
  "transcript-390x844.png",
  "summary-1440x900.png",
  "summary-390x844.png",
  "inspector-1440x900.png",
  "inspector-390x844.png",
];

/** A valid palette PNG of the given size, with a few colour stripes. */
function palettePng(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const k = Math.floor(x / 37) % 20;
      pixels[i] = k * 12;
      pixels[i + 1] = 255 - k * 12;
      pixels[i + 2] = (y >> 4) & 0xff;
    }
  }
  return encodePalettePng({ width, height, channels: 3, pixels });
}

const WIDE = palettePng(1440, 900);
const PHONE = palettePng(390, 844);
const TINY = palettePng(10, 10);

let dir = "";

async function writeAllValid(target: string): Promise<void> {
  for (const f of EXPECTED_FILES) {
    await writeFile(path.join(target, f), f.endsWith("-1440x900.png") ? WIDE : PHONE);
  }
}

function waitedFor(files: readonly string[]): Record<string, string> {
  return Object.fromEntries(files.map((f) => [f, `[data-testid="x"][data-state="${f}"]`]));
}

function resultOf(results: readonly ShotFileCheck[], file: string): ShotFileCheck {
  const r = results.find((x) => x.file === file);
  expect(r).toBeDefined();
  return r!;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "shots-helpers-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("constants", () => {
  it("SHOT_VIEWPORTS are 1440 x 900 and 390 x 844, in this order", () => {
    expect(SHOT_VIEWPORTS).toEqual([
      { tag: "1440x900", width: 1440, height: 900 },
      { tag: "390x844", width: 390, height: 844 },
    ]);
  });

  it("SHOT_STATES are the 7 states, in this order", () => {
    expect(SHOT_STATES).toEqual([
      "first-screen",
      "call-speaking",
      "call-tool-turn",
      "waterfall",
      "transcript",
      "summary",
      "inspector",
    ]);
  });

  it("expectedShotFiles() gives the 14 names, state-major", () => {
    expect(expectedShotFiles()).toEqual(EXPECTED_FILES);
  });
});

describe("checkShotFiles", () => {
  it("gives ok for each file when all 14 files are valid PNGs of the right size", async () => {
    await writeAllValid(dir);
    const results = await checkShotFiles(dir);
    expect(results.map((r) => r.file)).toEqual(EXPECTED_FILES);
    for (const r of results) {
      expect(r.ok).toBe(true);
      expect(r.reason).toBeNull();
      expect(r.bytes).toBe(r.file.endsWith("-1440x900.png") ? WIDE.length : PHONE.length);
      expect(r.bytes).toBeGreaterThan(0);
    }
  });

  it("gives 'missing' and bytes 0 for a file that does not exist", async () => {
    await writeAllValid(dir);
    await unlink(path.join(dir, "call-speaking-390x844.png"));
    const results = await checkShotFiles(dir);
    expect(results).toHaveLength(14);
    expect(resultOf(results, "call-speaking-390x844.png")).toEqual({
      file: "call-speaking-390x844.png",
      ok: false,
      bytes: 0,
      reason: "missing",
    });
    expect(results.filter((r) => r.ok)).toHaveLength(13);
  });

  it("gives 'empty' for a file of 0 bytes", async () => {
    await writeAllValid(dir);
    await writeFile(path.join(dir, "transcript-1440x900.png"), new Uint8Array(0));
    const results = await checkShotFiles(dir);
    expect(resultOf(results, "transcript-1440x900.png")).toEqual({
      file: "transcript-1440x900.png",
      ok: false,
      bytes: 0,
      reason: "empty",
    });
    expect(results.filter((r) => r.ok)).toHaveLength(13);
  });

  it("gives 'not a PNG' for a file that is not a PNG", async () => {
    await writeAllValid(dir);
    await writeFile(path.join(dir, "summary-390x844.png"), "this is text, not a PNG");
    const r = resultOf(await checkShotFiles(dir), "summary-390x844.png");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("not a PNG");
    expect(r.bytes).toBe(Buffer.byteLength("this is text, not a PNG"));
  });

  it("gives 'larger than 400000 bytes' for a file of more than MAX_SHOT_BYTES bytes", async () => {
    await writeAllValid(dir);
    const big = new Uint8Array(MAX_SHOT_BYTES + 1);
    big.set(WIDE);
    await writeFile(path.join(dir, "waterfall-1440x900.png"), big);
    const r = resultOf(await checkShotFiles(dir), "waterfall-1440x900.png");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("larger than 400000 bytes");
    expect(r.bytes).toBe(MAX_SHOT_BYTES + 1);
  });

  it("gives 'wrong size 10x10' for a PNG whose IHDR size is not the size of its viewport tag", async () => {
    await writeAllValid(dir);
    await writeFile(path.join(dir, "inspector-1440x900.png"), TINY);
    const r = resultOf(await checkShotFiles(dir), "inspector-1440x900.png");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wrong size 10x10");
  });

  it("gives 'wrong size 1440x900' for a wide PNG under a phone name", async () => {
    await writeAllValid(dir);
    await writeFile(path.join(dir, "first-screen-390x844.png"), WIDE);
    const r = resultOf(await checkShotFiles(dir), "first-screen-390x844.png");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wrong size 1440x900");
  });
});

describe("shotCheckLines", () => {
  it("gives 14 SHOT-OK lines and the last line 'SHOTS-CHECK PASS files=14' when all files are ok", async () => {
    await writeAllValid(dir);
    const results = await checkShotFiles(dir);
    const waited = waitedFor(EXPECTED_FILES);
    const out = shotCheckLines(results, waited);
    expect(out.pass).toBe(true);
    expect(out.lines).toEqual([
      ...results.map((r) => `SHOT-OK ${r.file} bytes=${r.bytes} waited=${waited[r.file]}`),
      "SHOTS-CHECK PASS files=14",
    ]);
  });

  it("fails with a line that names the missing file", async () => {
    await writeAllValid(dir);
    await unlink(path.join(dir, "call-tool-turn-1440x900.png"));
    const out = shotCheckLines(await checkShotFiles(dir), waitedFor(EXPECTED_FILES));
    expect(out.pass).toBe(false);
    expect(out.lines).toContain("SHOTS-CHECK FAIL call-tool-turn-1440x900.png: missing");
    expect(out.lines.filter((l) => l.startsWith("SHOTS-CHECK PASS"))).toEqual([]);
    expect(out.lines.filter((l) => l.startsWith("SHOT-OK "))).toHaveLength(13);
  });

  it("fails with a line that names the empty file", async () => {
    await writeAllValid(dir);
    await writeFile(path.join(dir, "inspector-390x844.png"), new Uint8Array(0));
    const out = shotCheckLines(await checkShotFiles(dir), waitedFor(EXPECTED_FILES));
    expect(out.pass).toBe(false);
    expect(out.lines).toContain("SHOTS-CHECK FAIL inspector-390x844.png: empty");
    expect(out.lines.filter((l) => l.startsWith("SHOTS-CHECK PASS"))).toEqual([]);
  });

  it("fails for a valid file that has no named wait", async () => {
    await writeAllValid(dir);
    const waited = waitedFor(EXPECTED_FILES.filter((f) => f !== "waterfall-390x844.png"));
    const out = shotCheckLines(await checkShotFiles(dir), waited);
    expect(out.pass).toBe(false);
    expect(out.lines).toContain("SHOTS-CHECK FAIL waterfall-390x844.png: no named wait");
    expect(out.lines.filter((l) => l.startsWith("SHOTS-CHECK PASS"))).toEqual([]);
  });

  it("fails for a valid file whose named wait is an empty string", async () => {
    await writeAllValid(dir);
    const waited = { ...waitedFor(EXPECTED_FILES), "summary-1440x900.png": "" };
    const out = shotCheckLines(await checkShotFiles(dir), waited);
    expect(out.pass).toBe(false);
    expect(out.lines).toContain("SHOTS-CHECK FAIL summary-1440x900.png: no named wait");
  });
});

// Added for the CodeRabbit finding of #102 (the signal cleanup of e2e/shots.ts). No test sends a real signal.
describe("runOnce", () => {
  it("runs the cleanup steps one time for a signal call and a finally call, and the second call waits for the first", async () => {
    const steps: string[] = [];
    let processesStopped = (): void => {};
    const stopped = new Promise<void>((resolve) => {
      processesStopped = resolve;
    });
    const cleanUp = runOnce(async () => {
      steps.push("stop the processes");
      await stopped;
      steps.push("remove the temporary folder");
    });

    const signalCall = cleanUp();
    let finallyCallEnded = false;
    const finallyCall = cleanUp().then(() => {
      finallyCallEnded = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(steps).toEqual(["stop the processes"]);
    expect(finallyCallEnded).toBe(false);

    processesStopped();
    await Promise.all([signalCall, finallyCall]);
    expect(finallyCallEnded).toBe(true);
    expect(steps).toEqual(["stop the processes", "remove the temporary folder"]);

    await cleanUp();
    expect(steps).toHaveLength(2);
  });

  it("gives the failure of the one run to each call", async () => {
    let runs = 0;
    const cleanUp = runOnce(async () => {
      runs += 1;
      await Promise.resolve();
      throw new Error("no access to the folder");
    });
    await expect(cleanUp()).rejects.toThrow("no access to the folder");
    await expect(cleanUp()).rejects.toThrow("no access to the folder");
    expect(runs).toBe(1);
  });
});
