import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadWebClientDir } from "./config.js";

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
