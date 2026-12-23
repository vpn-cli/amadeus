import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { DailyCallRepository } from "./daily-call-repo.js";

describe("DailyCallRepository", () => {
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

  function openMemoryRepo(): DailyCallRepository {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    return new DailyCallRepository(handle.db);
  }

  it("gives 0 for a day that has no row", () => {
    const repo = openMemoryRepo();
    expect(repo.getCount("2026-01-15")).toBe(0);
  });

  it("makes the row with count 1 on the first increment, then adds 1", () => {
    const repo = openMemoryRepo();
    expect(repo.increment("2026-01-15")).toBe(1);
    expect(repo.increment("2026-01-15")).toBe(2);
    expect(repo.increment("2026-01-15")).toBe(3);
    expect(repo.getCount("2026-01-15")).toBe(3);
  });

  it("keeps a separate count for each day", () => {
    const repo = openMemoryRepo();
    repo.increment("2026-01-15");
    repo.increment("2026-01-15");
    repo.increment("2026-01-15");
    expect(repo.getCount("2026-01-16")).toBe(0);
    expect(repo.increment("2026-01-16")).toBe(1);
    expect(repo.getCount("2026-01-15")).toBe(3);
    expect(repo.getCount("2026-01-16")).toBe(1);
  });

  it("does not examine the form of the day key", () => {
    const repo = openMemoryRepo();
    expect(repo.increment("not-a-day")).toBe(1);
    expect(repo.getCount("not-a-day")).toBe(1);
  });

  it("keeps the count in a database file after a close and a new open", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-daily-calls-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "daily.db");

    const first = openDatabase(dbPath);
    handles.push(first);
    const firstRepo = new DailyCallRepository(first.db);
    expect(firstRepo.increment("2026-01-15")).toBe(1);
    expect(firstRepo.increment("2026-01-15")).toBe(2);
    first.close();

    const second = openDatabase(dbPath);
    handles.push(second);
    const secondRepo = new DailyCallRepository(second.db);
    expect(secondRepo.getCount("2026-01-15")).toBe(2);
    expect(secondRepo.increment("2026-01-15")).toBe(3);
  });
});
