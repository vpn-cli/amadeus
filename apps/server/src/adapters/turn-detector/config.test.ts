import { describe, expect, it } from "vitest";
import { DEFAULT_TURN_POLICY_CONFIG } from "../../vad/turn-policy.js";
import { loadTurnDetectorConfig } from "../factory.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S5).
// The config of the turn detector. Only adapters/factory.ts reads the selection (requirement 19,
// eval rule R11), so the loader is exported from ../factory.js.
// Each test gives its env object to the loader. No test reads process.env or a .env file.

type Env = Record<string, string | undefined>;

/** A message that has the exact name of the variable (TURN_DETECTOR is not a part of TURN_DETECTOR_TIMEOUT_MS here). */
function nameRegExp(name: string): RegExp {
  return new RegExp(`${name}(?![A-Z_])`);
}

describe("loadTurnDetectorConfig", () => {
  it("gives the defaults for an empty env", () => {
    expect(loadTurnDetectorConfig({})).toEqual({
      detector: "off",
      policy: DEFAULT_TURN_POLICY_CONFIG,
      scoreTimeoutMs: 300,
    });
  });

  it("each default wait is 550 ms, the value of DEFAULT_TURN_POLICY_CONFIG", () => {
    const { policy } = loadTurnDetectorConfig({});
    expect(policy).toEqual({
      endSilenceMs: 550,
      completeThreshold: 0.7,
      completeSilenceMs: 550,
      incompleteThreshold: 0.3,
      incompleteSilenceMs: 550,
    });
  });

  it("an empty value or spaces give the default", () => {
    const env: Env = {
      TURN_DETECTOR: "",
      TURN_COMPLETE_SILENCE_MS: "",
      TURN_INCOMPLETE_SILENCE_MS: "  ",
      TURN_COMPLETE_THRESHOLD: "",
      TURN_INCOMPLETE_THRESHOLD: " ",
      TURN_DETECTOR_TIMEOUT_MS: "",
    };
    expect(loadTurnDetectorConfig(env)).toEqual({
      detector: "off",
      policy: DEFAULT_TURN_POLICY_CONFIG,
      scoreTimeoutMs: 300,
    });
  });

  it("selects the text rule with the default policy", () => {
    expect(loadTurnDetectorConfig({ TURN_DETECTOR: "text-rule" })).toEqual({
      detector: "text-rule",
      policy: DEFAULT_TURN_POLICY_CONFIG,
      scoreTimeoutMs: 300,
    });
    expect(loadTurnDetectorConfig({ TURN_DETECTOR: " text-rule " }).detector).toBe("text-rule");
    expect(loadTurnDetectorConfig({ TURN_DETECTOR: "off" }).detector).toBe("off");
  });

  it("selects the Smart Turn detector with the default policy", () => {
    expect(loadTurnDetectorConfig({ TURN_DETECTOR: "smart-turn" })).toEqual({
      detector: "smart-turn",
      policy: DEFAULT_TURN_POLICY_CONFIG,
      scoreTimeoutMs: 300,
    });
    expect(loadTurnDetectorConfig({ TURN_DETECTOR: " smart-turn " }).detector).toBe("smart-turn");
  });

  it("the default stays off when TURN_DETECTOR has no value", () => {
    expect(loadTurnDetectorConfig({}).detector).toBe("off");
    expect(loadTurnDetectorConfig({ TURN_DETECTOR: undefined }).detector).toBe("off");
  });

  it("the error text of a wrong TURN_DETECTOR value names off, text-rule and smart-turn", () => {
    expect(() => loadTurnDetectorConfig({ TURN_DETECTOR: "banana" })).toThrow(
      'TURN_DETECTOR must be "off", "text-rule" or "smart-turn", or no value. Got "banana".',
    );
  });

  it("reads the 5 values of the policy and the time limit", () => {
    const config = loadTurnDetectorConfig({
      TURN_DETECTOR: "text-rule",
      TURN_COMPLETE_SILENCE_MS: "256",
      TURN_INCOMPLETE_SILENCE_MS: "1024",
      TURN_COMPLETE_THRESHOLD: "0.8",
      TURN_INCOMPLETE_THRESHOLD: "0.2",
      TURN_DETECTOR_TIMEOUT_MS: "500",
    });
    expect(config).toEqual({
      detector: "text-rule",
      policy: {
        endSilenceMs: 550,
        completeThreshold: 0.8,
        completeSilenceMs: 256,
        incompleteThreshold: 0.2,
        incompleteSilenceMs: 1024,
      },
      scoreTimeoutMs: 500,
    });
  });

  it("accepts the limits of each range", () => {
    const config = loadTurnDetectorConfig({
      TURN_DETECTOR: "text-rule",
      TURN_COMPLETE_SILENCE_MS: "0",
      TURN_COMPLETE_THRESHOLD: "1",
      TURN_INCOMPLETE_THRESHOLD: "0",
      TURN_DETECTOR_TIMEOUT_MS: "10000",
    });
    expect(config.policy).toMatchObject({
      completeSilenceMs: 0,
      completeThreshold: 1,
      incompleteThreshold: 0,
    });
    expect(config.scoreTimeoutMs).toBe(10000);
    expect(loadTurnDetectorConfig({ TURN_DETECTOR_TIMEOUT_MS: "1" }).scoreTimeoutMs).toBe(1);
  });

  it.each<[string, string]>([
    ["TURN_DETECTOR", "smart_turn"],
    ["TURN_DETECTOR", "on"],
    ["TURN_DETECTOR", "Text-Rule"],
    ["TURN_DETECTOR", "banana"],
    ["TURN_COMPLETE_SILENCE_MS", "abc"],
    ["TURN_COMPLETE_SILENCE_MS", "-1"],
    ["TURN_COMPLETE_SILENCE_MS", "12.5"],
    ["TURN_INCOMPLETE_SILENCE_MS", "1e3"],
    ["TURN_INCOMPLETE_SILENCE_MS", "-1"],
    ["TURN_COMPLETE_THRESHOLD", "1.5"],
    ["TURN_COMPLETE_THRESHOLD", "x"],
    ["TURN_INCOMPLETE_THRESHOLD", "-0.1"],
    ["TURN_INCOMPLETE_THRESHOLD", "high"],
    ["TURN_DETECTOR_TIMEOUT_MS", "0"],
    ["TURN_DETECTOR_TIMEOUT_MS", "abc"],
    ["TURN_DETECTOR_TIMEOUT_MS", "10001"],
    ["TURN_DETECTOR_TIMEOUT_MS", "-5"],
  ])("%s=%s throws an error that names the variable", (name, value) => {
    const env: Env = { [name]: value };
    if (name !== "TURN_DETECTOR") {
      env.TURN_DETECTOR = "text-rule";
    }
    expect(() => loadTurnDetectorConfig(env)).toThrow(nameRegExp(name));
  });

  it.each<[string, string]>([
    ["TURN_COMPLETE_SILENCE_MS", "600"],
    ["TURN_INCOMPLETE_SILENCE_MS", "500"],
    ["TURN_INCOMPLETE_THRESHOLD", "0.7"],
    ["TURN_COMPLETE_THRESHOLD", "0.3"],
  ])("%s=%s gives an invalid policy and throws", (name, value) => {
    expect(() => loadTurnDetectorConfig({ TURN_DETECTOR: "text-rule", [name]: value })).toThrow(
      /^Invalid turn policy config:/,
    );
  });

  it("a wrong value also throws when the detector is off or has no value", () => {
    expect(() => loadTurnDetectorConfig({ TURN_COMPLETE_SILENCE_MS: "600" })).toThrow(
      /^Invalid turn policy config:/,
    );
    expect(() => loadTurnDetectorConfig({ TURN_DETECTOR: "off", TURN_INCOMPLETE_SILENCE_MS: "500" })).toThrow(
      /^Invalid turn policy config:/,
    );
    expect(() => loadTurnDetectorConfig({ TURN_COMPLETE_THRESHOLD: "x" })).toThrow(
      nameRegExp("TURN_COMPLETE_THRESHOLD"),
    );
    expect(() => loadTurnDetectorConfig({ TURN_DETECTOR_TIMEOUT_MS: "abc" })).toThrow(
      nameRegExp("TURN_DETECTOR_TIMEOUT_MS"),
    );
  });

  it("the thresholds 0.3 and 0.3 give an invalid policy", () => {
    expect(() =>
      loadTurnDetectorConfig({
        TURN_DETECTOR: "text-rule",
        TURN_COMPLETE_THRESHOLD: "0.3",
        TURN_INCOMPLETE_THRESHOLD: "0.3",
      }),
    ).toThrow(/^Invalid turn policy config:/);
  });
});
