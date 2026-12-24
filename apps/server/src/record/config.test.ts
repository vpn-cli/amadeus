import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { DEFAULT_CALL_RECORD_DIR, loadCallRecordConfig } from "./config.js";

// This file is apps/server/src/record/config.test.ts, so the repo root is 4 folders up.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadCallRecordConfig", () => {
  it("is off by default with the default folder below apps/server/data", () => {
    expect(DEFAULT_CALL_RECORD_DIR).toBe("apps/server/data/call-records");
    const expectedDir = path.resolve(REPO_ROOT, "apps/server/data/call-records");

    const config = loadCallRecordConfig({});
    expect(config).toEqual({ enabled: false, dir: expectedDir });
    expect(path.isAbsolute(config.dir)).toBe(true);

    // An empty value is the same as no value (a `CALL_RECORD=` line in a .env file).
    expect(loadCallRecordConfig({ CALL_RECORD: "", CALL_RECORD_DIR: "" })).toEqual({
      enabled: false,
      dir: expectedDir,
    });
    expect(loadCallRecordConfig({ CALL_RECORD: "on" })).toEqual({
      enabled: true,
      dir: expectedDir,
    });

    // With no argument, the function reads process.env.
    vi.stubEnv("CALL_RECORD", "");
    vi.stubEnv("CALL_RECORD_DIR", "");
    expect(loadCallRecordConfig()).toEqual({ enabled: false, dir: expectedDir });
  });

  it("reads CALL_RECORD on and off", () => {
    expect(loadCallRecordConfig({ CALL_RECORD: "on" }).enabled).toBe(true);
    expect(loadCallRecordConfig({ CALL_RECORD: "off" }).enabled).toBe(false);
    expect(loadCallRecordConfig({ CALL_RECORD: "" }).enabled).toBe(false);
    expect(loadCallRecordConfig({ CALL_RECORD: " on " }).enabled).toBe(true);
    expect(loadCallRecordConfig({ CALL_RECORD: "off\n" }).enabled).toBe(false);

    vi.stubEnv("CALL_RECORD", "on");
    expect(loadCallRecordConfig().enabled).toBe(true);
    vi.stubEnv("CALL_RECORD", "off");
    expect(loadCallRecordConfig().enabled).toBe(false);
  });

  it("rejects a CALL_RECORD value that is not on or off", () => {
    for (const value of ["yes", "true", "1", "enabled", "of"]) {
      expect(() => loadCallRecordConfig({ CALL_RECORD: value })).toThrow(ZodError);
    }
  });

  it("resolves a relative CALL_RECORD_DIR from the repo root and keeps an absolute path", () => {
    const relative = loadCallRecordConfig({ CALL_RECORD: "on", CALL_RECORD_DIR: "tmp/records" });
    expect(relative.dir).toBe(path.resolve(REPO_ROOT, "tmp/records"));
    expect(path.isAbsolute(relative.dir)).toBe(true);

    const absolute = path.join(os.tmpdir(), "callrec-config-test", "records");
    expect(loadCallRecordConfig({ CALL_RECORD_DIR: absolute }).dir).toBe(absolute);

    vi.stubEnv("CALL_RECORD_DIR", "data/x");
    expect(loadCallRecordConfig().dir).toBe(path.resolve(REPO_ROOT, "data/x"));
  });
});
