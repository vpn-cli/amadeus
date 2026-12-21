import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clientBargeInTriggers, DEFAULT_CLIENT_BARGE_IN_CONFIG, type ClientBargeInConfig } from "./barge-in-rule.js";
import { REPO_ROOT } from "./manifest.js";

function repeat(value: number, count: number): number[] {
  return Array.from({ length: count }, () => value);
}

describe("clientBargeInTriggers", () => {
  it("gives one trigger at 96 ms for 3 windows at 0.7", () => {
    expect(clientBargeInTriggers(repeat(0.7, 3))).toEqual([{ startMs: 0, triggerAtMs: 96 }]);
  });

  it("gives no trigger for 2 windows at 0.7 and then 8 windows at 0.1", () => {
    expect(clientBargeInTriggers([...repeat(0.7, 2), ...repeat(0.1, 8)])).toEqual([]);
  });

  it("does not count a value between the negative and the positive threshold as speech", () => {
    expect(clientBargeInTriggers([0.7, 0.5, 0.5, 0.7, 0.7])).toEqual([{ startMs: 0, triggerAtMs: 160 }]);
  });

  it("counts the speech frames of one run across short dips", () => {
    expect(clientBargeInTriggers([0.1, 0.7, 0.1, 0.1, 0.7, 0.7])).toEqual([{ startMs: 32, triggerAtMs: 192 }]);
  });

  it("does not reset the redemption count for a value between the thresholds", () => {
    const probabilities = [...repeat(0.7, 3), ...repeat(0.1, 7), 0.5, 0.1, ...repeat(0.7, 3)];

    expect(clientBargeInTriggers(probabilities)).toEqual([
      { startMs: 0, triggerAtMs: 96 },
      { startMs: 384, triggerAtMs: 480 },
    ]);
  });

  it("needs 8 windows below 0.4 before a second trigger", () => {
    expect(clientBargeInTriggers([...repeat(0.7, 3), ...repeat(0.1, 7), ...repeat(0.7, 3)])).toEqual([
      { startMs: 0, triggerAtMs: 96 },
    ]);
    expect(clientBargeInTriggers([...repeat(0.7, 3), ...repeat(0.1, 8), ...repeat(0.7, 3)])).toEqual([
      { startMs: 0, triggerAtMs: 96 },
      { startMs: 352, triggerAtMs: 448 },
    ]);
  });

  it("uses the thresholds and the minimum speech time of the config", () => {
    const config: ClientBargeInConfig = { ...DEFAULT_CLIENT_BARGE_IN_CONFIG, positiveSpeechThreshold: 0.5, minSpeechMs: 160 };

    expect(clientBargeInTriggers(repeat(0.55, 5), config)).toEqual([{ startMs: 0, triggerAtMs: 160 }]);
    expect(clientBargeInTriggers(repeat(0.55, 4), config)).toEqual([]);
  });

  it.each<[string, Partial<ClientBargeInConfig>]>([
    ["a negative threshold above the positive threshold", { negativeSpeechThreshold: 0.7 }],
    ["a positive threshold above 1", { positiveSpeechThreshold: 1.2 }],
    ["minSpeechMs that is not a multiple of 32", { minSpeechMs: 100 }],
    ["minSpeechMs of 0", { minSpeechMs: 0 }],
    ["redemptionMs that is not a multiple of 32", { redemptionMs: 250 }],
  ])("throws a RangeError for %s", (_name, change) => {
    expect(() => clientBargeInTriggers([0.7], { ...DEFAULT_CLIENT_BARGE_IN_CONFIG, ...change })).toThrow(RangeError);
  });

  it("throws a RangeError for a probability that is not finite", () => {
    expect(() => clientBargeInTriggers([0.7, Number.NaN])).toThrow(RangeError);
  });
});

describe("drift against the web client", () => {
  async function readRepoText(file: string): Promise<string> {
    return readFile(path.join(REPO_ROOT, file), "utf8");
  }

  function numberIn(source: string, key: string): number {
    const match = new RegExp(`\\b${key}:\\s*([0-9.]+)`).exec(source);
    if (match?.[1] === undefined) {
      throw new Error(`${key} not found`);
    }
    return Number(match[1]);
  }

  it("has the 4 values of DEFAULT_BARGE_IN_VAD_CONFIG in apps/web/src/audio/vad-detector.ts", async () => {
    const source = await readRepoText("apps/web/src/audio/vad-detector.ts");
    const start = source.indexOf("export const DEFAULT_BARGE_IN_VAD_CONFIG = {");
    const block = source.slice(start, source.indexOf("} as const;", start));

    expect(start).toBeGreaterThanOrEqual(0);
    expect(block).toContain('model: "v5"');
    expect({
      positiveSpeechThreshold: numberIn(block, "positiveSpeechThreshold"),
      negativeSpeechThreshold: numberIn(block, "negativeSpeechThreshold"),
      minSpeechMs: numberIn(block, "minSpeechMs"),
      redemptionMs: numberIn(block, "redemptionMs"),
    }).toEqual(DEFAULT_CLIENT_BARGE_IN_CONFIG);
  });

  it("copies the rule of @ricky0123/vad-web 0.0.31, the version that apps/web pins and installs", async () => {
    const webPackage = JSON.parse(await readRepoText("apps/web/package.json")) as {
      dependencies?: Record<string, string>;
    };
    expect(webPackage.dependencies?.["@ricky0123/vad-web"]).toBe("0.0.31");

    const installedDir = "apps/web/node_modules/@ricky0123/vad-web";
    const installed = JSON.parse(await readRepoText(`${installedDir}/package.json`)) as { version?: string };
    expect(installed.version).toBe("0.0.31");

    const processor = await readRepoText(`${installedDir}/dist/frame-processor.js`);
    expect(processor).toContain("const isSpeech = probs.isSpeech >= this.options.positiveSpeechThreshold;");
    expect(processor).toContain("this.speechFrameCount === this.minSpeechFrames &&");
    expect(processor).toContain("++this.redemptionCounter >= this.redemptionFrames");
    expect(processor).toContain("const minSpeechFrames = Math.floor(options.minSpeechMs / msPerFrame);");
  });
});
