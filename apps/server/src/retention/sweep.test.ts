import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { SessionRetentionRepository } from "../db/retention-repo.js";
import {
  MAX_SESSIONS_PER_SWEEP,
  NODE_RETENTION_FS,
  RETENTION_DELETE_BATCH_SIZE,
  recordFileSessionId,
  runRetentionSweep,
  yieldToEventLoop,
  type RetentionFs,
} from "./sweep.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S3).
// No test waits for real time: the sweep gets a fixed nowMs, and fs.utimes sets the file times.

const NOW = 1_700_000_000_000;
const DAYS = 7;
const DAY = 86_400_000;
const LIMIT = NOW - DAYS * DAY;
const OLD = NOW - 30 * DAY;
const RECENT = NOW - DAY;

const U = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";

const handles: DatabaseHandle[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    handle.close();
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function makeBase(): Promise<{ readonly base: string; readonly recDir: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "retention-sweep-"));
  dirs.push(base);
  const recDir = path.join(base, "records");
  await mkdir(recDir, { recursive: true });
  return { base, recDir };
}

function openDb(): { readonly handle: DatabaseHandle; readonly repo: SessionRetentionRepository } {
  const handle = openDatabase(":memory:");
  handles.push(handle);
  return { handle, repo: new SessionRetentionRepository(handle.db) };
}

function insertSession(client: DatabaseSync, id: string, startedAt: number, endedAt: number | null): void {
  client
    .prepare(
      "INSERT INTO sessions (id, started_at, ended_at, end_reason, timezone, config_json) VALUES (?, ?, ?, ?, 'UTC', '{}')",
    )
    .run(id, startedAt, endedAt, endedAt === null ? null : "user_end_call");
}

function sessionCount(client: DatabaseSync, id?: string): number {
  const row = (
    id === undefined
      ? client.prepare("SELECT COUNT(*) AS n FROM sessions").get()
      : client.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = ?").get(id)
  ) as { n: number } | undefined;
  return Number(row?.n ?? Number.NaN);
}

/** Writes a small file and sets its access time and modification time to `ms`. */
async function writeAt(file: string, ms: number): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "x");
  await utimes(file, ms / 1000, ms / 1000);
  return file;
}

/** The 3 record files of one session ID, at the time `ms`. */
async function writeRecord(dir: string, id: string, ms: number): Promise<string[]> {
  return [
    await writeAt(path.join(dir, `${id}.mic.wav`), ms),
    await writeAt(path.join(dir, `${id}.agent.wav`), ms),
    await writeAt(path.join(dir, `${id}.json`), ms),
  ];
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function existing(paths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    if (await exists(p)) out.push(path.basename(p));
  }
  return out;
}

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Exactly 1 info line with only the 2 counts, and no session ID in its arguments. */
function expectOneSummaryLine(
  log: ReturnType<typeof makeLog>,
  deletedSessions: number,
  deletedFiles: number,
  ids: readonly string[],
): void {
  expect(log.info).toHaveBeenCalledTimes(1);
  expect(log.info).toHaveBeenCalledWith(
    { deleted_sessions: deletedSessions, deleted_files: deletedFiles },
    "data_retention_sweep",
  );
  const text = JSON.stringify(log.info.mock.calls);
  for (const id of ids) {
    expect(text.includes(id), `info line holds ${id}`).toBe(false);
  }
}

function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: test error`), { code });
}

/** A RetentionFs that calls NODE_RETENTION_FS, with spies and optional replacements. */
function makeFs(overrides: Partial<RetentionFs> = {}) {
  const readdir = vi.fn((dir: string) =>
    overrides.readdir !== undefined ? overrides.readdir(dir) : NODE_RETENTION_FS.readdir(dir),
  );
  const lstat = vi.fn((file: string) =>
    overrides.lstat !== undefined ? overrides.lstat(file) : NODE_RETENTION_FS.lstat(file),
  );
  const unlink = vi.fn((file: string) =>
    overrides.unlink !== undefined ? overrides.unlink(file) : NODE_RETENTION_FS.unlink(file),
  );
  const fs: RetentionFs = { readdir, lstat, unlink };
  return { fs, readdir, lstat, unlink };
}

describe("recordFileSessionId", () => {
  it.each([
    `${U}.mic.wav`,
    `${U}.agent.wav`,
    `${U}.json`,
    `${U}.mic.wav.tmp`,
    `${U}.agent.wav.tmp`,
    `${U}.json.tmp`,
  ])("gives the session ID for %s", (name) => {
    expect(recordFileSessionId(name)).toBe(U);
  });

  it.each([
    "notes.txt",
    `${U}.wav`,
    `${U}.mic.wav.bak`,
    `${U}.mic.wav.old`,
    `${U}.json.bak`,
    `${U}.mp3`,
    "not-a-uuid.json",
    "not-a-uuid.mic.wav",
    `${U.toUpperCase()}.json`,
    `${U}.JSON`,
    `${U}.json.tmp.tmp`,
    `${U}.tmp`,
    `x${U}.json`,
    `${U.replace(/-/g, "")}.json`,
    U,
  ])("gives null for %s", (name) => {
    expect(recordFileSessionId(name)).toBeNull();
  });
});

describe("runRetentionSweep", { timeout: 15_000 }, () => {
  it("MAX_SESSIONS_PER_SWEEP is 500", () => {
    expect(MAX_SESSIONS_PER_SWEEP).toBe(500);
  });

  it("keeps each file with another name, each folder, each file of a subfolder and each file outside the record folder", async () => {
    const { base, recDir } = await makeBase();
    const { repo } = openDb();
    const other = randomUUID();
    const kept = [
      await writeAt(path.join(recDir, "notes.txt"), OLD),
      await writeAt(path.join(recDir, `${other}.wav`), OLD),
      await writeAt(path.join(recDir, `${other}.mic.wav.bak`), OLD),
      await writeAt(path.join(recDir, `${other}.mic.wav.old`), OLD),
      await writeAt(path.join(recDir, `${other}.json.bak`), OLD),
      await writeAt(path.join(recDir, `${other}.mp3`), OLD),
      await writeAt(path.join(recDir, "not-a-uuid.json"), OLD),
      await writeAt(path.join(recDir, "not-a-uuid.mic.wav"), OLD),
      await writeAt(path.join(recDir, `${other.toUpperCase()}.json`), OLD),
      await writeAt(path.join(recDir, `${other.replace(/-/g, "")}.json`), OLD),
      await writeAt(path.join(recDir, `x${other}.json`), OLD),
      await writeAt(path.join(recDir, "sub", `${other}.json`), OLD),
      await writeAt(path.join(recDir, "sub", `${other}.mic.wav`), OLD),
      await writeAt(path.join(base, `${other}.json`), OLD),
      await writeAt(path.join(base, `${other}.mic.wav`), OLD),
    ];
    const folder = path.join(recDir, `${randomUUID()}.json`);
    await mkdir(folder);
    await utimes(folder, OLD / 1000, OLD / 1000);
    await utimes(path.join(recDir, "sub"), OLD / 1000, OLD / 1000);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(await existing(kept)).toEqual(kept.map((p) => path.basename(p)));
    expect((await stat(folder)).isDirectory()).toBe(true);
    expect((await stat(path.join(recDir, "sub"))).isDirectory()).toBe(true);
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 0, [other]);
  });

  it("deletes the expired record files of a UUID (with a .json.tmp file) and its row, and keeps a recent record", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const oldId = randomUUID();
    const newId = randomUUID();
    insertSession(handle.client, oldId, OLD - 60_000, OLD);
    insertSession(handle.client, newId, RECENT - 60_000, RECENT);
    const oldFiles = [
      ...(await writeRecord(recDir, oldId, OLD)),
      await writeAt(path.join(recDir, `${oldId}.json.tmp`), OLD),
    ];
    const newFiles = await writeRecord(recDir, newId, RECENT);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
    });

    expect(result).toEqual({ deletedSessions: 1, deletedFiles: 4 });
    expect(await existing(oldFiles)).toEqual([]);
    expect(await existing(newFiles)).toEqual(newFiles.map((p) => path.basename(p)));
    expect(sessionCount(handle.client, oldId)).toBe(0);
    expect(sessionCount(handle.client, newId)).toBe(1);
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 1, 4, [oldId, newId]);
  });

  it("with recordDir null (CALL_RECORD off), deletes the expired rows, keeps each old record file and calls no fs function", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const id = randomUUID();
    insertSession(handle.client, id, OLD - 60_000, OLD);
    const files = await writeRecord(recDir, id, OLD);
    const spies = makeFs();
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 1, deletedFiles: 0 });
    expect(sessionCount(handle.client, id)).toBe(0);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    expect(spies.readdir).not.toHaveBeenCalled();
    expect(spies.lstat).not.toHaveBeenCalled();
    expect(spies.unlink).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 1, 0, [id]);
  });

  it("with a record folder that does not exist, deletes the rows, gives 0 files, logs no error line and makes no folder", async () => {
    const { base } = await makeBase();
    const absent = path.join(base, "absent-records");
    const { handle, repo } = openDb();
    const id = randomUUID();
    insertSession(handle.client, id, OLD - 60_000, OLD);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: absent,
      openSessionIds: new Set<string>(),
      log,
    });

    expect(result).toEqual({ deletedSessions: 1, deletedFiles: 0 });
    expect(sessionCount(handle.client, id)).toBe(0);
    expect(await exists(absent)).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 1, 0, [id]);
  });

  it("deletes a maximum of 500 sessions in one sweep, oldest first, in batches of RETENTION_DELETE_BATCH_SIZE", async () => {
    const { handle, repo } = openDb();
    const ids: string[] = [];
    handle.client.exec("BEGIN");
    for (let i = 0; i < 501; i += 1) {
      const id = randomUUID();
      ids.push(id);
      insertSession(handle.client, id, LIMIT - 1 - i - 60_000, LIMIT - 1 - i);
    }
    handle.client.exec("COMMIT");
    const deleteSpy = vi.spyOn(repo, "deleteSessions");

    const log1 = makeLog();
    const first = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log: log1,
    });
    expect(first).toEqual({ deletedSessions: 500, deletedFiles: 0 });
    const batches = Math.ceil(500 / RETENTION_DELETE_BATCH_SIZE);
    expect(deleteSpy).toHaveBeenCalledTimes(batches);
    const sent = deleteSpy.mock.calls.map((call) => call[0]);
    expect(sent.flat()).toHaveLength(500);
    expect(new Set(sent.flat()).size).toBe(500);
    for (const batch of sent) {
      expect(batch.length).toBeLessThanOrEqual(RETENTION_DELETE_BATCH_SIZE);
    }
    // Oldest first: ids[500] has the oldest ended_at.
    expect(sent[0]![0]).toBe(ids[500]);
    expect(sessionCount(handle.client)).toBe(1);
    // The newest expired row (ended_at = limit - 1 ms) is the one that stays.
    expect(sessionCount(handle.client, ids[0]!)).toBe(1);
    expectOneSummaryLine(log1, 500, 0, ids);

    const log2 = makeLog();
    const second = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log: log2,
    });
    expect(second).toEqual({ deletedSessions: 1, deletedFiles: 0 });
    expect(deleteSpy).toHaveBeenCalledTimes(batches + 1);
    expect(sessionCount(handle.client)).toBe(0);
    expectOneSummaryLine(log2, 1, 0, ids);
  });

  it("keeps an open session with ended_at null and an old started_at, and its old record files", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const openId = randomUUID();
    const closedId = randomUUID();
    insertSession(handle.client, openId, OLD, null);
    insertSession(handle.client, closedId, OLD, null);
    const openFiles = await writeRecord(recDir, openId, OLD);
    const closedFiles = await writeRecord(recDir, closedId, OLD);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set([openId]),
      log,
    });

    expect(result).toEqual({ deletedSessions: 1, deletedFiles: 3 });
    expect(sessionCount(handle.client, openId)).toBe(1);
    expect(sessionCount(handle.client, closedId)).toBe(0);
    expect(await existing(openFiles)).toEqual(openFiles.map((p) => path.basename(p)));
    expect(await existing(closedFiles)).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 1, 3, [openId, closedId]);
  });

  it("logs 1 error line when listSessionTimesBefore throws, resolves, and still deletes the expired files", async () => {
    const { recDir } = await makeBase();
    const orphan = randomUUID();
    const files = await writeRecord(recDir, orphan, OLD);
    const deleteSessions = vi.fn((ids: readonly string[]) => ids.length);
    const repo = {
      listSessionTimesBefore: (): never => {
        throw new Error("database read failed");
      },
      deleteSessions,
    };
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 3 });
    expect(await existing(files)).toEqual([]);
    expect(deleteSessions).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      "data_retention_db_failed",
    );
    expectOneSummaryLine(log, 0, 3, [orphan]);
  });

  it("logs 1 error line when deleteSessions throws, resolves with 0 sessions, and still deletes the expired files", async () => {
    const { recDir } = await makeBase();
    const id = randomUUID();
    const files = await writeRecord(recDir, id, OLD);
    const repo = {
      listSessionTimesBefore: () => [{ id, startedAt: OLD - 60_000, endedAt: OLD }],
      deleteSessions: (): never => {
        throw new Error("database is locked");
      },
    };
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 3 });
    expect(await existing(files)).toEqual([]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      "data_retention_db_failed",
    );
    expectOneSummaryLine(log, 0, 3, [id]);
  });

  it("logs 1 error line when unlink fails with EPERM for one file, and deletes the other expired files", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const first = randomUUID();
    const second = randomUUID();
    const firstFiles = await writeRecord(recDir, first, OLD);
    const secondFiles = await writeRecord(recDir, second, OLD);
    const failing = path.join(recDir, `${first}.mic.wav`);
    const spies = makeFs({
      unlink: (file) =>
        path.basename(file) === path.basename(failing)
          ? Promise.reject(fsError("EPERM"))
          : NODE_RETENTION_FS.unlink(file),
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 5 });
    expect(await existing([...firstFiles, ...secondFiles])).toEqual([path.basename(failing)]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      "data_retention_file_failed",
    );
    expectOneSummaryLine(log, 0, 5, [first, second]);
  });

  it("does not count a file that is already gone at unlink (ENOENT) and logs no error line for it", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const id = randomUUID();
    const files = await writeRecord(recDir, id, OLD);
    const gone = path.join(recDir, `${id}.agent.wav`);
    const spies = makeFs({
      unlink: (file) =>
        path.basename(file) === path.basename(gone)
          ? Promise.reject(fsError("ENOENT"))
          : NODE_RETENTION_FS.unlink(file),
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 2 });
    expect(await existing(files)).toEqual([path.basename(gone)]);
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 2, [id]);
  });

  it("logs 1 error line when readdir fails with a code other than ENOENT, and still deletes the expired rows", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const id = randomUUID();
    insertSession(handle.client, id, OLD - 60_000, OLD);
    const files = await writeRecord(recDir, id, OLD);
    const spies = makeFs({ readdir: () => Promise.reject(fsError("EACCES")) });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 1, deletedFiles: 0 });
    expect(sessionCount(handle.client, id)).toBe(0);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      "data_retention_file_failed",
    );
    expectOneSummaryLine(log, 1, 0, [id]);
  });

  it("keeps each file of a record with an lstat error other than ENOENT and logs 1 warning line; ENOENT gives no line; deletes the other expired records", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const goneId = randomUUID();
    const deniedId = randomUUID();
    const okId = randomUUID();
    const goneFiles = await writeRecord(recDir, goneId, OLD);
    const deniedFiles = await writeRecord(recDir, deniedId, OLD);
    const okFiles = await writeRecord(recDir, okId, OLD);
    const spies = makeFs({
      lstat: (file) => {
        const name = path.basename(file);
        if (name === `${goneId}.mic.wav`) return Promise.reject(fsError("ENOENT"));
        if (name === `${deniedId}.mic.wav`) return Promise.reject(fsError("EACCES"));
        return NODE_RETENTION_FS.lstat(file);
      },
    });
    const log = makeLog();

    await expect(
      runRetentionSweep({
        days: DAYS,
        nowMs: NOW,
        repo,
        recordDir: recDir,
        openSessionIds: new Set<string>(),
        log,
        fs: spies.fs,
      }),
    ).resolves.toEqual({ deletedSessions: 0, deletedFiles: 5 });

    expect(await existing(okFiles)).toEqual([]);
    expect(await existing(deniedFiles)).toEqual(deniedFiles.map((p) => path.basename(p)));
    // ENOENT keeps the behavior before the fix: the 2 other files of goneId are deleted.
    expect(await existing(goneFiles)).toEqual([`${goneId}.mic.wav`]);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { sessionId: deniedId, code: "EACCES" },
      "data_retention_record_kept",
    );
    expectOneSummaryLine(log, 0, 5, [goneId, deniedId, okId]);
  });

  it("keeps each old file of a record when the lstat of its newest file fails with EACCES", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const id = randomUUID();
    const oldFiles = [
      await writeAt(path.join(recDir, `${id}.mic.wav`), OLD),
      await writeAt(path.join(recDir, `${id}.agent.wav`), OLD),
    ];
    // The newest file of the record is recent, so the record is not expired.
    const newest = await writeAt(path.join(recDir, `${id}.json`), RECENT);
    const spies = makeFs({
      lstat: (file) =>
        path.basename(file) === path.basename(newest)
          ? Promise.reject(fsError("EACCES"))
          : NODE_RETENTION_FS.lstat(file),
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(await existing([...oldFiles, newest])).toEqual(
      [...oldFiles, newest].map((p) => path.basename(p)),
    );
    expect(spies.unlink).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith({ sessionId: id, code: "EACCES" }, "data_retention_record_kept");
    expectOneSummaryLine(log, 0, 0, [id]);
  });

  it("gives 1 warning line for a record with 2 lstat errors, with the code of one of them, and UNKNOWN for an error with no code", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const twice = randomUUID();
    const noCode = randomUUID();
    const twiceFiles = await writeRecord(recDir, twice, OLD);
    const noCodeFiles = await writeRecord(recDir, noCode, OLD);
    const spies = makeFs({
      lstat: (file) => {
        const name = path.basename(file);
        if (name === `${twice}.mic.wav`) return Promise.reject(fsError("EACCES"));
        if (name === `${twice}.agent.wav`) return Promise.reject(fsError("EPERM"));
        if (name === `${noCode}.json`) return Promise.reject(new Error("no code"));
        return NODE_RETENTION_FS.lstat(file);
      },
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(await existing([...twiceFiles, ...noCodeFiles])).toEqual(
      [...twiceFiles, ...noCodeFiles].map((p) => path.basename(p)),
    );
    expect(log.warn).toHaveBeenCalledTimes(2);
    // The readdir order of the 2 files is not fixed, so the code is the code of either file.
    expect(log.warn).toHaveBeenCalledWith(
      { sessionId: twice, code: expect.stringMatching(/^(EACCES|EPERM)$/) },
      "data_retention_record_kept",
    );
    expect(log.warn).toHaveBeenCalledWith({ sessionId: noCode, code: "UNKNOWN" }, "data_retention_record_kept");
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 0, [twice, noCode]);
  });

  it("deletes the old files of a record when its newest file is gone at lstat (ENOENT)", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const id = randomUUID();
    // The JSON file stays, so the record is complete; the newest file is a WAV file.
    const oldFiles = [
      await writeAt(path.join(recDir, `${id}.mic.wav`), OLD),
      await writeAt(path.join(recDir, `${id}.json`), OLD),
    ];
    const newest = await writeAt(path.join(recDir, `${id}.agent.wav`), RECENT);
    const spies = makeFs({
      lstat: (file) =>
        path.basename(file) === path.basename(newest)
          ? Promise.reject(fsError("ENOENT"))
          : NODE_RETENTION_FS.lstat(file),
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 2 });
    expect(await existing(oldFiles)).toEqual([]);
    expect(spies.unlink).toHaveBeenCalledTimes(2);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 2, [id]);
  });

  it("with days 0, calls no repo or fs function, deletes nothing and logs 1 info line with 0 and 0", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const id = randomUUID();
    insertSession(handle.client, id, OLD - 365 * DAY, OLD - 365 * DAY);
    const files = await writeRecord(recDir, id, OLD - 365 * DAY);
    const listSpy = vi.spyOn(repo, "listSessionTimesBefore");
    const deleteSpy = vi.spyOn(repo, "deleteSessions");
    const spies = makeFs();
    const log = makeLog();

    const result = await runRetentionSweep({
      days: 0,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(listSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(spies.readdir).not.toHaveBeenCalled();
    expect(spies.lstat).not.toHaveBeenCalled();
    expect(spies.unlink).not.toHaveBeenCalled();
    expect(sessionCount(handle.client, id)).toBe(1);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 0, [id]);
  });
});

describe("runRetentionSweep incomplete records", { timeout: 15_000 }, () => {
  it("keeps an old record with WAV files and no JSON file, and logs 1 warning line with the count", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const crashed = randomUUID();
    const tmpOnly = randomUUID();
    const complete = randomUUID();
    insertSession(handle.client, crashed, OLD - 60_000, OLD);
    const crashedFiles = [
      await writeAt(path.join(recDir, `${crashed}.mic.wav`), OLD),
      await writeAt(path.join(recDir, `${crashed}.agent.wav`), OLD),
    ];
    // A .json.tmp file is not the JSON file: the rename did not happen.
    const tmpOnlyFiles = [
      await writeAt(path.join(recDir, `${tmpOnly}.mic.wav`), OLD),
      await writeAt(path.join(recDir, `${tmpOnly}.json.tmp`), OLD),
    ];
    const completeFiles = await writeRecord(recDir, complete, OLD);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
    });

    // The sessions row follows its own rule and goes; the incomplete files stay.
    expect(result).toEqual({ deletedSessions: 1, deletedFiles: 3 });
    expect(sessionCount(handle.client, crashed)).toBe(0);
    expect(await existing(crashedFiles)).toEqual(crashedFiles.map((p) => path.basename(p)));
    expect(await existing(tmpOnlyFiles)).toEqual(tmpOnlyFiles.map((p) => path.basename(p)));
    expect(await existing(completeFiles)).toEqual([]);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith({ incomplete_records: 2 }, "data_retention_incomplete_kept");
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 1, 3, [crashed, tmpOnly, complete]);
  });

  it("deletes an old complete record and logs no incomplete line", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const id = randomUUID();
    const files = await writeRecord(recDir, id, OLD);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 3 });
    expect(await existing(files)).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 3, [id]);
  });

  it("does not count a recent incomplete record or an open incomplete record", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const recent = randomUUID();
    const open = randomUUID();
    const recentFile = await writeAt(path.join(recDir, `${recent}.mic.wav`), RECENT);
    const openFile = await writeAt(path.join(recDir, `${open}.mic.wav`), OLD);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set([open]),
      log,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(await existing([recentFile, openFile])).toEqual([recentFile, openFile].map((p) => path.basename(p)));
    expect(log.warn).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 0, 0, [recent, open]);
  });

  it("keeps a record whose JSON file is gone at lstat (ENOENT), because it has no JSON file", async () => {
    const { recDir } = await makeBase();
    const { repo } = openDb();
    const id = randomUUID();
    const files = await writeRecord(recDir, id, OLD);
    const spies = makeFs({
      lstat: (file) =>
        path.basename(file) === `${id}.json` ? Promise.reject(fsError("ENOENT")) : NODE_RETENTION_FS.lstat(file),
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(spies.unlink).not.toHaveBeenCalled();
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    expect(log.warn).toHaveBeenCalledWith({ incomplete_records: 1 }, "data_retention_incomplete_kept");
  });
});

/** Inserts `n` expired sessions rows. The result is oldest first (ended_at OLD, OLD + 1, ...). */
function insertExpired(client: DatabaseSync, n: number): string[] {
  const ids: string[] = [];
  client.exec("BEGIN");
  for (let i = 0; i < n; i += 1) {
    const id = randomUUID();
    ids.push(id);
    insertSession(client, id, OLD + i - 60_000, OLD + i);
  }
  client.exec("COMMIT");
  return ids;
}

describe("runRetentionSweep delete batches", { timeout: 15_000 }, () => {
  it("120 expired rows with batchSize 50 give 3 delete transactions of 50, 50 and 20 rows, oldest first", async () => {
    const { handle, repo } = openDb();
    const ids = insertExpired(handle.client, 120);
    const deleteSpy = vi.spyOn(repo, "deleteSessions");
    const transactionSpy = vi.spyOn(handle.db, "transaction");
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log,
      batchSize: 50,
    });

    expect(result).toEqual({ deletedSessions: 120, deletedFiles: 0 });
    expect(deleteSpy.mock.calls.map((call) => call[0])).toEqual([
      ids.slice(0, 50),
      ids.slice(50, 100),
      ids.slice(100, 120),
    ]);
    expect(transactionSpy).toHaveBeenCalledTimes(3);
    expect(sessionCount(handle.client)).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
    expectOneSummaryLine(log, 120, 0, ids);
  });

  it("asks listSessionTimesBefore for a maximum of 500 rows plus the count of open sessions (the LIMIT)", async () => {
    const { handle, repo } = openDb();
    insertExpired(handle.client, 3);
    const listSpy = vi.spyOn(repo, "listSessionTimesBefore");
    const open = new Set([randomUUID(), randomUUID()]);

    await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: open,
      log: makeLog(),
    });

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith(LIMIT, MAX_SESSIONS_PER_SWEEP + 2);
  });

  it("open sessions in the oldest rows do not lower the cap: 500 expired rows are deleted", async () => {
    const { handle, repo } = openDb();
    const openIds = [randomUUID(), randomUUID()];
    for (const id of openIds) {
      insertSession(handle.client, id, OLD - DAY, null);
    }
    insertExpired(handle.client, 501);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set(openIds),
      log,
      batchSize: 100,
    });

    expect(result).toEqual({ deletedSessions: 500, deletedFiles: 0 });
    expect(sessionCount(handle.client)).toBe(3);
    for (const id of openIds) {
      expect(sessionCount(handle.client, id)).toBe(1);
    }
  });

  it("yields to the event loop before each batch", async () => {
    const { handle, repo } = openDb();
    insertExpired(handle.client, 120);
    const events: string[] = [];
    vi.spyOn(repo, "deleteSessions").mockImplementation(function (this: SessionRetentionRepository, batch) {
      events.push(`delete ${batch.length}`);
      return SessionRetentionRepository.prototype.deleteSessions.call(this, batch);
    });

    await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log: makeLog(),
      batchSize: 50,
      yieldToEventLoop: async () => {
        events.push("yield");
      },
    });

    expect(events).toEqual(["yield", "delete 50", "yield", "delete 50", "yield", "delete 20"]);
  });

  it("the default yield lets a setImmediate callback of batch 1 run before batch 2", async () => {
    const { handle, repo } = openDb();
    insertExpired(handle.client, 60);
    const events: string[] = [];
    vi.spyOn(repo, "deleteSessions").mockImplementation(function (this: SessionRetentionRepository, batch) {
      events.push(`delete ${batch.length}`);
      if (events.length === 1) {
        setImmediate(() => events.push("io callback"));
      }
      return SessionRetentionRepository.prototype.deleteSessions.call(this, batch);
    });

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log: makeLog(),
      batchSize: 50,
    });

    expect(result).toEqual({ deletedSessions: 60, deletedFiles: 0 });
    expect(events).toEqual(["delete 50", "io callback", "delete 10"]);
  });

  it("yieldToEventLoop resolves after one setImmediate turn", async () => {
    const events: string[] = [];
    setImmediate(() => events.push("immediate"));
    await yieldToEventLoop();
    events.push("after yield");
    expect(events).toEqual(["immediate", "after yield"]);
  });

  it("stops between batches when the signal aborts, deletes no file and logs its summary line", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const ids = insertExpired(handle.client, 120);
    const files = await writeRecord(recDir, ids[0]!, OLD);
    const deleteSpy = vi.spyOn(repo, "deleteSessions");
    const spies = makeFs();
    const controller = new AbortController();
    let yields = 0;
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
      signal: controller.signal,
      batchSize: 50,
      yieldToEventLoop: async () => {
        yields += 1;
        // onClose aborts the signal while batch 1 is done and batch 2 waits.
        if (yields === 2) controller.abort();
      },
    });

    expect(result).toEqual({ deletedSessions: 50, deletedFiles: 0 });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(sessionCount(handle.client)).toBe(70);
    expect(spies.unlink).not.toHaveBeenCalled();
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    expectOneSummaryLine(log, 50, 0, ids);
  });

  it("with a signal that is aborted before the first batch, deletes no row and no file", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const ids = insertExpired(handle.client, 3);
    const files = await writeRecord(recDir, ids[0]!, OLD);
    const deleteSpy = vi.spyOn(repo, "deleteSessions");
    const spies = makeFs();
    const controller = new AbortController();
    controller.abort();
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      fs: spies.fs,
      signal: controller.signal,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 0 });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(spies.unlink).not.toHaveBeenCalled();
    expect(sessionCount(handle.client)).toBe(3);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    expectOneSummaryLine(log, 0, 0, ids);
  });

  it("a database error in batch 2 keeps the count of batch 1, stops the row deletes and logs 1 error line", async () => {
    const { handle, repo } = openDb();
    const ids = insertExpired(handle.client, 120);
    let calls = 0;
    vi.spyOn(repo, "deleteSessions").mockImplementation(function (this: SessionRetentionRepository, batch) {
      calls += 1;
      if (calls === 2) throw new Error("database is locked");
      return SessionRetentionRepository.prototype.deleteSessions.call(this, batch);
    });
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log,
      batchSize: 50,
    });

    expect(result).toEqual({ deletedSessions: 50, deletedFiles: 0 });
    expect(calls).toBe(2);
    expect(sessionCount(handle.client)).toBe(70);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      "data_retention_db_failed",
    );
    expectOneSummaryLine(log, 50, 0, ids);
  });

  it("while a call is open, deletes no row, still deletes the expired files, and logs rows_postponed: true", async () => {
    const { recDir } = await makeBase();
    const { handle, repo } = openDb();
    const ids = insertExpired(handle.client, 3);
    const files = await writeRecord(recDir, ids[0]!, OLD);
    const deleteSpy = vi.spyOn(repo, "deleteSessions");
    const callOpen = vi.fn(() => true);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: recDir,
      openSessionIds: new Set<string>(),
      log,
      callOpen,
    });

    expect(result).toEqual({ deletedSessions: 0, deletedFiles: 3 });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(callOpen).toHaveBeenCalledTimes(1);
    expect(sessionCount(handle.client)).toBe(3);
    expect(await existing(files)).toEqual([]);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      { deleted_sessions: 0, deleted_files: 3, rows_postponed: true },
      "data_retention_sweep",
    );
  });

  it("a call that opens after batch 1 stops the row deletes before batch 2", async () => {
    const { handle, repo } = openDb();
    insertExpired(handle.client, 120);
    let checks = 0;
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log,
      batchSize: 50,
      callOpen: () => {
        checks += 1;
        return checks >= 2;
      },
    });

    expect(result).toEqual({ deletedSessions: 50, deletedFiles: 0 });
    expect(checks).toBe(2);
    expect(sessionCount(handle.client)).toBe(70);
    expect(log.info).toHaveBeenCalledWith(
      { deleted_sessions: 50, deleted_files: 0, rows_postponed: true },
      "data_retention_sweep",
    );
  });

  it("with no open call, callOpen is asked before each batch and the summary line has no rows_postponed field", async () => {
    const { handle, repo } = openDb();
    const ids = insertExpired(handle.client, 120);
    const callOpen = vi.fn(() => false);
    const log = makeLog();

    const result = await runRetentionSweep({
      days: DAYS,
      nowMs: NOW,
      repo,
      recordDir: null,
      openSessionIds: new Set<string>(),
      log,
      batchSize: 50,
      callOpen,
    });

    expect(result).toEqual({ deletedSessions: 120, deletedFiles: 0 });
    expect(callOpen).toHaveBeenCalledTimes(3);
    expectOneSummaryLine(log, 120, 0, ids);
  });

    it("uses RETENTION_DELETE_BATCH_SIZE for a batchSize that is not a positive integer", async () => {
    const { handle, repo } = openDb();
    insertExpired(handle.client, RETENTION_DELETE_BATCH_SIZE + 1);
    for (const batchSize of [0, -1, 2.5]) {
      const deleteSpy = vi.spyOn(repo, "deleteSessions").mockImplementation((batch) => batch.length);
      await runRetentionSweep({
        days: DAYS,
        nowMs: NOW,
        repo,
        recordDir: null,
        openSessionIds: new Set<string>(),
        log: makeLog(),
        batchSize,
      });
      expect(deleteSpy.mock.calls.map((call) => call[0].length)).toEqual([RETENTION_DELETE_BATCH_SIZE, 1]);
      deleteSpy.mockRestore();
    }
  });
});
