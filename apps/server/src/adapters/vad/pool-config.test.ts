// Locked test of subtask S2 (run 20261225-1128-vadpool). The verifier wrote it before the code.
import { describe, expect, it } from "vitest";
import { loadVadWorkers } from "./pool-config.js";

const MESSAGE = "VAD_WORKERS must be an integer from 0 to 16, written with digits only, or no value.";

describe("loadVadWorkers", () => {
  it("gives 0 for no value, an empty value and spaces only", () => {
    expect(loadVadWorkers({})).toBe(0);
    expect(loadVadWorkers({ VAD_WORKERS: undefined })).toBe(0);
    expect(loadVadWorkers({ VAD_WORKERS: "" })).toBe(0);
    expect(loadVadWorkers({ VAD_WORKERS: "   " })).toBe(0);
    expect(loadVadWorkers({ VAD_WORKERS: " \t " })).toBe(0);
  });

  it("gives the integer for 0, 1, 16 and a value with spaces around it", () => {
    expect(loadVadWorkers({ VAD_WORKERS: "0" })).toBe(0);
    expect(loadVadWorkers({ VAD_WORKERS: "1" })).toBe(1);
    expect(loadVadWorkers({ VAD_WORKERS: "16" })).toBe(16);
    expect(loadVadWorkers({ VAD_WORKERS: " 2 " })).toBe(2);
  });

  it("throws for a value that is not an integer from 0 to 16 written with digits only", () => {
    for (const value of ["17", "-1", "1.5", "two", "1e1", "+1", "0x2"]) {
      let thrown: unknown = null;
      try {
        loadVadWorkers({ VAD_WORKERS: value });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, value).toBeInstanceOf(Error);
      expect((thrown as Error).message, value).toBe(MESSAGE);
    }
  });
});
