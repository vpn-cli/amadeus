import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_ERROR_CLIP_FILENAME, loadAgentErrorClip } from "./file.js";

describe("loadAgentErrorClip", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-clips-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loadAgentErrorClip gives undefined when the file is not there", () => {
    expect(loadAgentErrorClip(dir)).toBeUndefined();
  });

  it("loadAgentErrorClip gives undefined for an empty file", () => {
    writeFileSync(path.join(dir, AGENT_ERROR_CLIP_FILENAME), new Uint8Array(0));
    expect(loadAgentErrorClip(dir)).toBeUndefined();
  });

  it("loadAgentErrorClip gives the bytes of the file", () => {
    const bytes = new Uint8Array([1, 2, 254, 255]);
    writeFileSync(path.join(dir, AGENT_ERROR_CLIP_FILENAME), bytes);
    const clip = loadAgentErrorClip(dir);
    expect(clip).toBeInstanceOf(Uint8Array);
    expect(Array.from(clip!)).toEqual([1, 2, 254, 255]);
  });

  it("AGENT_ERROR_CLIP_FILENAME is fallback-error.pcm", () => {
    expect(AGENT_ERROR_CLIP_FILENAME).toBe("fallback-error.pcm");
  });
});
