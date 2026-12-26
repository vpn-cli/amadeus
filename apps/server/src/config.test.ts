import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_DATA_TTL_MS,
  assertSessionDataTtl,
  loadConfig,
  loadWebClientDir,
} from "./config.js";

// Repo root: 3 levels above apps/server/src, computed from the place of this file.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("loadWebClientDir", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives null when WEB_CLIENT_DIR is not set", () => {
    expect(loadWebClientDir({})).toBeNull();
  });

  it("gives null when WEB_CLIENT_DIR is empty", () => {
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "" })).toBeNull();
  });

  it("gives null when WEB_CLIENT_DIR has only spaces", () => {
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "   " })).toBeNull();
  });

  it("gives an absolute path as it is", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-config-webdir-"));
    tmpDirs.push(dir);
    expect(loadWebClientDir({ WEB_CLIENT_DIR: dir })).toBe(dir);
  });

  it("removes the spaces at the ends of an absolute path", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-config-webdir-"));
    tmpDirs.push(dir);
    expect(loadWebClientDir({ WEB_CLIENT_DIR: `  ${dir}  ` })).toBe(dir);
  });

  it("resolves a relative path from the repo root", () => {
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "apps/web/dist" })).toBe(
      path.resolve(REPO_ROOT, "apps/web/dist"),
    );
  });

  it("does not read the disk: a folder that does not exist gives its path", () => {
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "no/such/folder" })).toBe(
      path.resolve(REPO_ROOT, "no/such/folder"),
    );
  });
});

describe("loadConfig: SESSION_DATA_TTL_MS", () => {
  /** The message of the error that fn throws, or "" when it does not throw. */
  function messageOf(fn: () => unknown): string {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      return (error as Error).message;
    }
    return "";
  }

  it("gives the default of 86400000 ms (24 h) for no value, an empty value and spaces only", () => {
    expect(DEFAULT_SESSION_DATA_TTL_MS).toBe(86_400_000);
    for (const raw of [undefined, "", "   ", "\t \n"]) {
      const cfg = loadConfig(raw === undefined ? {} : { SESSION_DATA_TTL_MS: raw });
      expect(cfg.sessionDataTtlMs).toBe(86_400_000);
      expect(cfg.sessionConnectTtlMs).toBe(60_000);
    }
  });

  it("reads an integer value, with no spaces at the start and the end", () => {
    expect(loadConfig({ SESSION_DATA_TTL_MS: "120000" }).sessionDataTtlMs).toBe(120_000);
    expect(loadConfig({ SESSION_DATA_TTL_MS: "  3600000  " }).sessionDataTtlMs).toBe(3_600_000);
  });

  it("accepts a value equal to SESSION_CONNECT_TTL_MS", () => {
    expect(loadConfig({ SESSION_DATA_TTL_MS: "60000" }).sessionDataTtlMs).toBe(60_000);
    const cfg = loadConfig({ SESSION_CONNECT_TTL_MS: "5000", SESSION_DATA_TTL_MS: "5000" });
    expect(cfg.sessionConnectTtlMs).toBe(5_000);
    expect(cfg.sessionDataTtlMs).toBe(5_000);
  });

  it("throws a clear message for a value that is not an integer", () => {
    for (const raw of ["1.5", "-1", "1e5", "abc", "+120000", "0x10", "120000ms", "9007199254740993"]) {
      const message = messageOf(() => loadConfig({ SESSION_DATA_TTL_MS: raw }));
      expect(message, raw).toBe(
        "SESSION_DATA_TTL_MS must be an integer in ms, written with digits only, or no value.",
      );
    }
  });

  it("throws a clear message for a value smaller than SESSION_CONNECT_TTL_MS", () => {
    expect(messageOf(() => loadConfig({ SESSION_DATA_TTL_MS: "59999" }))).toBe(
      "SESSION_DATA_TTL_MS (59999) must be equal to or larger than SESSION_CONNECT_TTL_MS (60000).",
    );
    expect(messageOf(() => loadConfig({ SESSION_DATA_TTL_MS: "0" }))).toBe(
      "SESSION_DATA_TTL_MS (0) must be equal to or larger than SESSION_CONNECT_TTL_MS (60000).",
    );
    expect(
      messageOf(() =>
        loadConfig({ SESSION_CONNECT_TTL_MS: "120000", SESSION_DATA_TTL_MS: "119999" }),
      ),
    ).toBe(
      "SESSION_DATA_TTL_MS (119999) must be equal to or larger than SESSION_CONNECT_TTL_MS (120000).",
    );
  });

  it("throws when SESSION_CONNECT_TTL_MS is larger than the default and SESSION_DATA_TTL_MS has no value", () => {
    expect(messageOf(() => loadConfig({ SESSION_CONNECT_TTL_MS: "86400001" }))).toBe(
      "SESSION_DATA_TTL_MS (86400000) must be equal to or larger than SESSION_CONNECT_TTL_MS (86400001).",
    );
  });
});

describe("assertSessionDataTtl", () => {
  it("accepts a data life equal to or larger than the connect life", () => {
    expect(() => assertSessionDataTtl(60_000, 60_000)).not.toThrow();
    expect(() => assertSessionDataTtl(60_000, 86_400_000)).not.toThrow();
  });

  it("throws for a data life that is smaller or that is not a safe integer", () => {
    expect(() => assertSessionDataTtl(60_000, 59_999)).toThrow(
      "SESSION_DATA_TTL_MS (59999) must be equal to or larger than SESSION_CONNECT_TTL_MS (60000).",
    );
    for (const data of [Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => assertSessionDataTtl(60_000, data), String(data)).toThrow(
        "SESSION_DATA_TTL_MS must be an integer in ms, written with digits only, or no value.",
      );
    }
  });
});
