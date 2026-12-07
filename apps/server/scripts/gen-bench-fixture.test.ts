import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import { afterEach, describe, expect, it } from "vitest";
import { detectOrderIntent } from "../src/pipeline/order-intent.js";
import {
  BENCH_LINES,
  BENCH_TARGET_SAMPLE_RATE,
  BENCH_TTS_SAMPLE_RATE,
  BenchManifestSchema,
  PLAIN_TURN_GAP_MS,
  TOOL_TURN_GAP_MS,
  generateBenchFixture,
} from "./gen-bench-fixture.js";

function makeSine24kPcm(durationMs: number, freqHz = 440): Uint8Array {
  const sampleCount = Math.round((durationMs * BENCH_TTS_SAMPLE_RATE) / 1000);
  const out = new Uint8Array(sampleCount * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = Math.round(
      0.35 *
        32_767 *
        Math.sin((2 * Math.PI * freqHz * i) / BENCH_TTS_SAMPLE_RATE),
    );
    view.setInt16(i * 2, val, true);
  }
  return out;
}

describe("gen-bench-fixture", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("defines 16 plain and 4 tool turns with spaced order digits and safe closing", () => {
    expect(BENCH_LINES).toHaveLength(20);
    const toolLines = BENCH_LINES.filter((l) => l.expectedClass === "tool");
    const plainLines = BENCH_LINES.filter((l) => l.expectedClass === "plain");
    expect(toolLines).toHaveLength(4);
    expect(plainLines).toHaveLength(16);

    const homophoneOrNumberRe =
      /^(?:to|too|for|won|oh|zero|one|two|three|four|five|six|seven|eight|nine|ten)$/i;
    for (const tool of toolLines) {
      expect(tool.expectedOrderId).toBeTruthy();
      expect(tool.gapAfterMs).toBe(TOOL_TURN_GAP_MS);
      expect(detectOrderIntent(tool.text)).toBe(true);
      const spacedDigits = tool.expectedOrderId!.split("").join(" ");
      expect(tool.synthesisText).toContain(`order ${spacedDigits}`);
      const match = new RegExp(
        `(?:(\\S+)\\s+)?${spacedDigits}(?:\\s+(\\S+))?`,
      ).exec(tool.synthesisText);
      const before = (match?.[1] ?? "").replace(/[^a-z0-9]/gi, "");
      const after = (match?.[2] ?? "").replace(/[^a-z0-9]/gi, "");
      expect(before).not.toMatch(homophoneOrNumberRe);
      expect(after).not.toMatch(homophoneOrNumberRe);
    }

    for (const plain of plainLines) {
      expect(plain.expectedOrderId).toBeNull();
      expect(plain.gapAfterMs).toBe(PLAIN_TURN_GAP_MS);
      expect(detectOrderIntent(plain.text)).toBe(false);
    }

    const lastLine = BENCH_LINES[BENCH_LINES.length - 1]!;
    expect(lastLine.text.toLowerCase()).not.toMatch(/\b(bye|goodbye)\b/);
  });

  it("generates 20 trimmed 16 kHz mono PCM16LE WAV clips and manifest.json without API keys", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-gen-bench-"));
    tempDirs.push(tempDir);

    const synthesizedCalls: Array<{ text: string; turnId: number }> = [];
    const manifest = await generateBenchFixture({
      outDir: tempDir,
      userVoice: "aura-2-apollo-en",
      agentVoice: "aura-2-phoebe-en",
      synthesize24kPcm: async (text, turnId) => {
        synthesizedCalls.push({ text, turnId });
        return makeSine24kPcm(400);
      },
    });

    expect(synthesizedCalls).toHaveLength(20);
    expect(manifest.voice).toBe("aura-2-apollo-en");
    expect(manifest.agentVoice).toBe("aura-2-phoebe-en");

    const diskManifest = BenchManifestSchema.parse(
      JSON.parse(await readFile(path.join(tempDir, "manifest.json"), "utf8")),
    );
    expect(diskManifest.clips).toHaveLength(20);

    for (const clip of diskManifest.clips) {
      const wavBytes = new Uint8Array(
        await readFile(path.join(tempDir, clip.file)),
      );
      const parsed = parseWav(wavBytes);
      expect(parsed.format).toBe("pcm16");
      expect(parsed.sampleRate).toBe(BENCH_TARGET_SAMPLE_RATE);
      expect(parsed.channels).toBe(1);
      expect(parsed.durationMs).toBeGreaterThan(300);
      expect(parsed.durationMs).toBeLessThan(500);
    }
  });

  it("rejects matching user and agent voices", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-gen-bench-"));
    tempDirs.push(tempDir);

    await expect(
      generateBenchFixture({
        outDir: tempDir,
        userVoice: "aura-2-phoebe-en",
        agentVoice: "aura-2-phoebe-en",
        synthesize24kPcm: async () => makeSine24kPcm(300),
      }),
    ).rejects.toThrow(/must differ/);
  });
});
