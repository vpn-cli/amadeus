import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { DailyCallRepository } from "./daily-call-repo.js";

describe("verify S3: DailyCallRepository", () => {
  const handles: DatabaseHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function open(dbPath: string): DatabaseHandle {
    const handle = openDatabase(dbPath);
    handles.push(handle);
    return handle;
  }

  it("counts each UTC day on its own row in an in-memory database", () => {
    const handle = open(":memory:");
    const repo = new DailyCallRepository(handle.db);

    expect(repo.getCount("2026-01-15")).toBe(0);
    expect(repo.increment("2026-01-15")).toBe(1);
    expect(repo.increment("2026-01-15")).toBe(2);
    expect(repo.increment("2026-01-15")).toBe(3);
    expect(repo.getCount("2026-01-15")).toBe(3);
    expect(repo.getCount("2026-01-16")).toBe(0);
    expect(repo.increment("2026-01-16")).toBe(1);
    expect(repo.getCount("2026-01-15")).toBe(3);
    expect(repo.getCount("2026-01-16")).toBe(1);
  });

  it("keeps the count in a database file after a close and a new open", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-daily-verify-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "daily.db");

    const first = open(dbPath);
    const firstRepo = new DailyCallRepository(first.db);
    expect(firstRepo.increment("2026-01-15")).toBe(1);
    expect(firstRepo.increment("2026-01-15")).toBe(2);
    first.close();

    const second = open(dbPath);
    expect(new DailyCallRepository(second.db).getCount("2026-01-15")).toBe(2);
  });
});
