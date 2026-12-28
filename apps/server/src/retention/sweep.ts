import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type { SessionRetentionRepository } from "../db/retention-repo.js";
import { callRecordFileNames } from "../record/call-recorder.js";
import { retentionLimitMs, selectExpired, type RecordFileTime, type SessionTimes } from "./policy.js";

/**
 * The I/O part of the data retention rule. One sweep reads the candidate sessions rows and the
 * record files, applies the pure policy and deletes the expired items. A sweep never rejects:
 * each error gives one error line, and the sweep continues with the next item.
 */

/** The maximum count of sessions rows that one sweep deletes. The next sweep deletes the rest. */
export const MAX_SESSIONS_PER_SWEEP = 500;

/** One entry of the record folder. isFile() is false for a folder and for a symbolic link. */
export interface RetentionDirEntry {
  readonly name: string;
  isFile(): boolean;
}

/** The file functions of the sweep. Tests can replace them. */
export interface RetentionFs {
  readdir(dir: string): Promise<readonly RetentionDirEntry[]>;
  lstat(file: string): Promise<{ readonly mtimeMs: number }>;
  unlink(file: string): Promise<void>;
}

export const NODE_RETENTION_FS: RetentionFs = {
  readdir: (dir) => readdir(dir, { withFileTypes: true }),
  lstat: (file) => lstat(file),
  unlink: (file) => unlink(file),
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TMP_SUFFIX = ".tmp";

/**
 * The session ID of a record file name, or null. The name must be one of the 3 names of
 * callRecordFileNames(id) for a lower-case UUID, or one of these names with ".tmp" at the end.
 */
export function recordFileSessionId(name: string): string | null {
  const base = name.endsWith(TMP_SUFFIX) ? name.slice(0, -TMP_SUFFIX.length) : name;
  const dot = base.indexOf(".");
  if (dot <= 0) {
    return null;
  }
  const id = base.slice(0, dot);
  if (!UUID_PATTERN.test(id)) {
    return null;
  }
  const names = callRecordFileNames(id);
  return base === names.mic || base === names.agent || base === names.manifest ? id : null;
}

export interface RetentionSweepOptions {
  /** The value of DATA_RETENTION_DAYS. A value that is not more than 0 deletes nothing. */
  readonly days: number;
  /** The wall time of the sweep, in ms. */
  readonly nowMs: number;
  readonly repo: Pick<SessionRetentionRepository, "listSessionTimesBefore" | "deleteSessions">;
  /** The record folder. null means CALL_RECORD is off: the sweep makes no file call. */
  readonly recordDir: string | null;
  /** The IDs of the live sessions and of the open recorders of this process. */
  readonly openSessionIds: ReadonlySet<string>;
  readonly log: Pick<FastifyBaseLogger, "info" | "error">;
  readonly fs?: RetentionFs;
}

export interface RetentionSweepResult {
  readonly deletedSessions: number;
  readonly deletedFiles: number;
}

interface RecordFile {
  readonly file: string;
  readonly sessionId: string;
  readonly mtimeMs: number;
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { readonly code?: unknown }).code === "ENOENT"
  );
}

/** Reads the record files at the top level of the folder. Errors give one error line each. */
async function readRecordFiles(
  dir: string,
  fs: RetentionFs,
  log: RetentionSweepOptions["log"],
): Promise<RecordFile[]> {
  let entries: readonly RetentionDirEntry[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if (!isNotFound(err)) {
      log.error({ err }, "data_retention_file_failed");
    }
    return [];
  }
  const files: RecordFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const sessionId = recordFileSessionId(entry.name);
    if (sessionId === null) {
      continue;
    }
    const file = path.join(dir, entry.name);
    try {
      const stats = await fs.lstat(file);
      files.push({ file, sessionId, mtimeMs: stats.mtimeMs });
    } catch (err) {
      if (!isNotFound(err)) {
        log.error({ err }, "data_retention_file_failed");
      }
    }
  }
  return files;
}

/** Runs one sweep of the data retention rule. It never rejects. */
export async function runRetentionSweep(
  options: RetentionSweepOptions,
): Promise<RetentionSweepResult> {
  const { days, nowMs, repo, recordDir, openSessionIds, log } = options;
  const fs = options.fs ?? NODE_RETENTION_FS;
  let deletedSessions = 0;
  let deletedFiles = 0;

  if (days > 0) {
    const limit = retentionLimitMs(nowMs, days);

    let rows: SessionTimes[] = [];
    try {
      rows = repo.listSessionTimesBefore(limit);
    } catch (err) {
      log.error({ err }, "data_retention_db_failed");
    }

    const files = recordDir === null ? [] : await readRecordFiles(recordDir, fs, log);
    const recordFiles: RecordFileTime[] = files.map(({ sessionId, mtimeMs }) => ({
      sessionId,
      mtimeMs,
    }));

    const selection = selectExpired({ nowMs, days, sessions: rows, recordFiles, openSessionIds });

    const ids = selection.sessionIds.slice(0, MAX_SESSIONS_PER_SWEEP);
    if (ids.length > 0) {
      try {
        deletedSessions = repo.deleteSessions(ids);
      } catch (err) {
        log.error({ err }, "data_retention_db_failed");
        deletedSessions = 0;
      }
    }

    const expired = new Set(selection.recordSessionIds);
    for (const { file, sessionId } of files) {
      if (!expired.has(sessionId)) {
        continue;
      }
      try {
        await fs.unlink(file);
        deletedFiles += 1;
      } catch (err) {
        if (!isNotFound(err)) {
          log.error({ err }, "data_retention_file_failed");
        }
      }
    }
  }

  log.info({ deleted_sessions: deletedSessions, deleted_files: deletedFiles }, "data_retention_sweep");
  return { deletedSessions, deletedFiles };
}
