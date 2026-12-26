// Locked test of subtask F1.1 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// The tests use no mock and no network address. The model test loads the real Silero model of the repo.
// Each test puts back the first value of ORT_DISABLE_TELEMETRY (afterEach).
import { afterEach, describe, expect, it } from "vitest";
import { disableOrtTelemetry } from "./ort-telemetry.js";
import { SileroWorkerPool } from "./silero-pool.js";
import { DEFAULT_SILERO_MODEL_PATH, SileroModelCache } from "./silero.js";

const FIRST_VALUE = process.env.ORT_DISABLE_TELEMETRY;
const MODEL_TEST_MS = 30_000;

function removeVariable(): void {
  delete process.env.ORT_DISABLE_TELEMETRY;
}

afterEach(() => {
  if (FIRST_VALUE === undefined) {
    removeVariable();
  } else {
    process.env.ORT_DISABLE_TELEMETRY = FIRST_VALUE;
  }
});

describe("disableOrtTelemetry", () => {
  it("sets the value 1 when the variable is undefined, empty or only spaces", () => {
    const absent: Record<string, string | undefined> = { OTHER: "x" };
    disableOrtTelemetry(absent);
    expect(absent).toEqual({ OTHER: "x", ORT_DISABLE_TELEMETRY: "1" });

    const undefinedValue: Record<string, string | undefined> = { ORT_DISABLE_TELEMETRY: undefined };
    disableOrtTelemetry(undefinedValue);
    expect(undefinedValue.ORT_DISABLE_TELEMETRY).toBe("1");

    const empty: Record<string, string | undefined> = { ORT_DISABLE_TELEMETRY: "" };
    disableOrtTelemetry(empty);
    expect(empty).toEqual({ ORT_DISABLE_TELEMETRY: "1" });

    const spaces: Record<string, string | undefined> = { ORT_DISABLE_TELEMETRY: "  " };
    disableOrtTelemetry(spaces);
    expect(spaces).toEqual({ ORT_DISABLE_TELEMETRY: "1" });
  });

  it("changes nothing when the variable has a value", () => {
    for (const value of ["0", "1", "false", "true"]) {
      const env: Record<string, string | undefined> = { ORT_DISABLE_TELEMETRY: value, OTHER: "y" };
      disableOrtTelemetry(env);
      expect(env, value).toEqual({ ORT_DISABLE_TELEMETRY: value, OTHER: "y" });
    }
  });

  it("uses process.env when it gets no argument", () => {
    removeVariable();
    expect(process.env.ORT_DISABLE_TELEMETRY).toBeUndefined();
    disableOrtTelemetry();
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe("1");
  });

  it("does not change a value 0 of process.env", () => {
    process.env.ORT_DISABLE_TELEMETRY = "0";
    disableOrtTelemetry();
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe("0");
  });
});

describe("the call sites of disableOrtTelemetry", () => {
  it(
    "sets the value 1 when SileroModelCache loads the real model with its default loader",
    async () => {
      removeVariable();
      const runner = await new SileroModelCache().get(DEFAULT_SILERO_MODEL_PATH);
      try {
        expect(process.env.ORT_DISABLE_TELEMETRY).toBe("1");
      } finally {
        await runner.release?.();
      }
    },
    MODEL_TEST_MS,
  );

  it("sets the value 1 before SileroWorkerPool calls createWorker", async () => {
    removeVariable();
    const seen: (string | undefined)[] = [];
    const pool = new SileroWorkerPool({
      size: 1,
      createWorker: () => {
        seen.push(process.env.ORT_DISABLE_TELEMETRY);
        throw new Error("this test starts no worker");
      },
    });
    try {
      await expect(pool.ready()).rejects.toMatchObject({ stage: "vad", code: "vad_open_failed" });
      expect(seen).toEqual(["1"]);
    } finally {
      await pool.close();
    }
  });
});
