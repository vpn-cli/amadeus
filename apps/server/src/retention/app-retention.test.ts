import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, getDataRetentionJob, type BuildAppOptions } from "../app.js";
import { DATA_RETENTION_DAYS_MESSAGE } from "../config.js";
import { openDatabase } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { SessionRetentionRepository } from "../db/retention-repo.js";
import { ConnectionDrainer } from "../lifecycle/drain.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { NODE_RETENTION_FS, type RetentionDirEntry, type RetentionFs } from "./sweep.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S4).
// Each test builds an app with a temp database file and a VirtualTimerScheduler. Each HTTP
// request uses app.inject. No test waits for real hours.

const DAY = 86_400_000;
/** The wall time of new VirtualClock() at now 0. */
const WALL0 = 1_700_000_000_000;

interface LogLine {
  readonly level: number;
  readonly msg?: string;
  readonly [key: string]: unknown;
}

const apps: FastifyInstance[] = [];
const dirs: string[] = [];

beforeEach(() => {
  // The value of the shell must not change a test. "" gives the default 0.
  vi.stubEnv("DATA_RETENTION_DAYS", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) {
    await app.close();
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function makeDirs(): Promise<{ readonly dbPath: string; readonly recDir: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "retention-app-"));
  dirs.push(base);
  const recDir = path.join(base, "records");
  await mkdir(recDir, { recursive: true });
  return { dbPath: path.join(base, "db", "amadeus.db"), recDir };
}

interface SeedRow {
  readonly id: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

/** Writes sessions rows with TurnRepository through a second connection, then closes it. */
function seedSessions(dbPath: string, rows: readonly SeedRow[]): void {
  const handle = openDatabase(dbPath);
  try {
    const repo = new TurnRepository(handle.db);
    for (const row of rows) {
      repo.createSession({ id: row.id, startedAt: row.startedAt, timezone: "UTC", config: {} });
      if (row.endedAt !== null) {
        repo.endSession({ sessionId: row.id, endedAt: row.endedAt, endReason: "user_end_call" });
      }
    }
  } finally {
    handle.close();
  }
}

async function writeAt(file: string, ms: number): Promise<string> {
  await writeFile(file, "x");
  await utimes(file, ms / 1000, ms / 1000);
  return file;
}

async function writeRecord(dir: string, id: string, ms: number): Promise<string[]> {
  return [
    await writeAt(path.join(dir, `${id}.mic.wav`), ms),
    await writeAt(path.join(dir, `${id}.agent.wav`), ms),
    await writeAt(path.join(dir, `${id}.json`), ms),
  ];
}

async function existing(paths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    try {
      await stat(p);
      out.push(path.basename(p));
    } catch {
      // The file does not exist.
    }
  }
  return out;
}

function makeLogger() {
  const lines: LogLine[] = [];
  const raw: string[] = [];
  return {
    lines,
    raw,
    logger: {
      level: "info",
      stream: {
        write(line: string): void {
          raw.push(line);
          lines.push(JSON.parse(line) as LogLine);
        },
      },
    },
    linesWith(msg: string): LogLine[] {
      return lines.filter((line) => line.msg === msg);
    },
    rawWith(msg: string): string[] {
      return raw.filter((line) => (JSON.parse(line) as LogLine).msg === msg);
    },
    errorLines(): LogLine[] {
      return lines.filter((line) => line.level >= 50);
    },
  };
}

async function makeApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const app = await buildApp({
    webClientDir: null,
    sessionToken: { secret: null },
    summary: { enabled: false },
    ...options,
  });
  apps.push(app);
  return app;
}

/** Closes the app and removes it from the list of afterEach. */
async function closeApp(app: FastifyInstance): Promise<void> {
  const index = apps.indexOf(app);
  if (index >= 0) apps.splice(index, 1);
  await app.close();
}

async function statusOf(app: FastifyInstance, id: string): Promise<number> {
  return (await app.inject({ method: "GET", url: `/sessions/${id}` })).statusCode;
}

describe("data retention in buildApp", { timeout: 15_000 }, () => {
  it("DATA_RETENTION_DAYS 0: no job, no timer, no log line, and an old session stays", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    seedSessions(dbPath, [{ id: oldId, startedAt: WALL0 - 400 * DAY - 60_000, endedAt: WALL0 - 400 * DAY }]);
    const files = await writeRecord(recDir, oldId, WALL0 - 400 * DAY);
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: true, dir: recDir },
      clock,
      retentionScheduler: scheduler,
    });

    await app.ready();
    expect(scheduler.liveCount).toBe(0);
    expect(getDataRetentionJob(app)).toBeNull();
    scheduler.advanceBy(7_200_000);
    expect(log.linesWith("data_retention_on")).toEqual([]);
    expect(log.linesWith("data_retention_sweep")).toEqual([]);
    expect(await statusOf(app, oldId)).toBe(200);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
  });

  it("first sweep after ready: deletes the expired session and the old record files, keeps the rest", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    const recentId = randomUUID();
    const orphanId = randomUUID();
    seedSessions(dbPath, [
      { id: oldId, startedAt: WALL0 - 8 * DAY - 60_000, endedAt: WALL0 - 8 * DAY },
      { id: recentId, startedAt: WALL0 - DAY - 60_000, endedAt: WALL0 - DAY },
    ]);
    const oldFiles = await writeRecord(recDir, oldId, WALL0 - 8 * DAY);
    const orphanFiles = await writeRecord(recDir, orphanId, WALL0 - 8 * DAY);
    const recentFiles = await writeRecord(recDir, recentId, WALL0 - DAY);
    const notes = await writeAt(path.join(recDir, "notes.txt"), WALL0 - 8 * DAY);
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: true, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      config: { dataRetentionDays: 7 },
    });

    expect(scheduler.liveCount).toBe(0);
    await app.ready();
    expect(scheduler.liveCount).toBe(1);
    const on = log.linesWith("data_retention_on");
    expect(on).toHaveLength(1);
    expect(on[0]!.days).toBe(7);
    expect(log.linesWith("data_retention_sweep")).toHaveLength(0);
    // No row and no file is deleted before the first sweep.
    expect(await existing(oldFiles)).toHaveLength(3);

    scheduler.advanceBy(0);
    await getDataRetentionJob(app)!.idle();

    expect(await statusOf(app, oldId)).toBe(404);
    expect(await statusOf(app, recentId)).toBe(200);
    expect(await existing([...oldFiles, ...orphanFiles])).toEqual([]);
    expect(await existing([...recentFiles, notes])).toEqual(
      [...recentFiles, notes].map((p) => path.basename(p)),
    );
    const sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.level).toBe(30);
    expect(sweeps[0]!.deleted_sessions).toBe(1);
    expect(sweeps[0]!.deleted_files).toBe(6);
    const rawSweep = log.rawWith("data_retention_sweep")[0]!;
    for (const id of [oldId, recentId, orphanId]) {
      expect(rawSweep.includes(id), `sweep line holds ${id}`).toBe(false);
    }
    expect(log.errorLines()).toEqual([]);
    expect(scheduler.liveCount).toBe(1);
  });

  it("next sweep after 3_600_000 ms uses the later wall time of the clock", async () => {
    const { dbPath, recDir } = await makeDirs();
    const laterId = randomUUID();
    seedSessions(dbPath, [
      { id: laterId, startedAt: WALL0 - 8 * DAY, endedAt: WALL0 - 7 * DAY + 1_800_000 },
    ]);
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: true, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    scheduler.advanceBy(0);
    const job = getDataRetentionJob(app)!;
    await job.idle();
    expect(await statusOf(app, laterId)).toBe(200);
    expect(log.linesWith("data_retention_sweep")).toHaveLength(1);
    expect(log.linesWith("data_retention_sweep")[0]!.deleted_sessions).toBe(0);

    scheduler.advanceBy(3_599_999);
    await job.idle();
    expect(log.linesWith("data_retention_sweep")).toHaveLength(1);

    scheduler.advanceBy(1);
    await job.idle();
    const sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(2);
    expect(sweeps[1]!.deleted_sessions).toBe(1);
    expect(await statusOf(app, laterId)).toBe(404);
    expect(job.completedSweeps).toBe(2);
  });

  it("open session stays: a session of the session store is not deleted, a closed twin is deleted", async () => {
    const { dbPath, recDir } = await makeDirs();
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: false, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    const created = await app.inject({ method: "POST", url: "/sessions" });
    expect(created.statusCode).toBe(201);
    const openId = (created.json() as { session_id: string }).session_id;
    const twinId = randomUUID();
    seedSessions(dbPath, [
      { id: openId, startedAt: WALL0 - 8 * DAY, endedAt: null },
      { id: twinId, startedAt: WALL0 - 8 * DAY, endedAt: null },
    ]);

    scheduler.advanceBy(0);
    await getDataRetentionJob(app)!.idle();

    expect(await statusOf(app, openId)).toBe(200);
    expect(await statusOf(app, twinId)).toBe(404);
    const sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.deleted_sessions).toBe(1);
  });

  it("CALL_RECORD off: deletes the old rows, keeps every file of the folder, logs no error line", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    const orphanId = randomUUID();
    seedSessions(dbPath, [{ id: oldId, startedAt: WALL0 - 8 * DAY - 60_000, endedAt: WALL0 - 8 * DAY }]);
    const files = [
      ...(await writeRecord(recDir, oldId, WALL0 - 8 * DAY)),
      ...(await writeRecord(recDir, orphanId, WALL0 - 8 * DAY)),
    ];
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: false, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    scheduler.advanceBy(0);
    await getDataRetentionJob(app)!.idle();

    expect(await statusOf(app, oldId)).toBe(404);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    const sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.deleted_sessions).toBe(1);
    expect(sweeps[0]!.deleted_files).toBe(0);
    expect(log.errorLines()).toEqual([]);
  });

  it("close stops the sweep: app.close() during a sweep stops it before its first delete batch and resolves after the sweep line, with no error line", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    seedSessions(dbPath, [{ id: oldId, startedAt: WALL0 - 8 * DAY - 60_000, endedAt: WALL0 - 8 * DAY }]);
    const files = [
      ...(await writeRecord(recDir, oldId, WALL0 - 8 * DAY)),
      ...(await writeRecord(recDir, randomUUID(), WALL0 - 8 * DAY)),
    ];
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: true, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    scheduler.advanceBy(0);
    // The sweep runs now: it reads the folder before it logs its line.
    expect(log.linesWith("data_retention_sweep")).toHaveLength(0);

    await closeApp(app);

    // onClose aborts the signal of the sweep, so the sweep deletes no row and no file.
    const sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.deleted_sessions).toBe(0);
    expect(sweeps[0]!.deleted_files).toBe(0);
    expect(log.errorLines()).toEqual([]);
    expect(scheduler.liveCount).toBe(0);
    expect(await existing(files)).toEqual(files.map((p) => path.basename(p)));
    const check = openDatabase(dbPath);
    try {
      const row = check.client.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = ?").get(oldId) as {
        n: number;
      };
      expect(Number(row.n)).toBe(1);
    } finally {
      check.close();
    }
  });

  it("open call: while a /ws/voice socket is open, the sweep deletes no row; after the close, the next sweep deletes it", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    seedSessions(dbPath, [{ id: oldId, startedAt: WALL0 - 8 * DAY - 60_000, endedAt: WALL0 - 8 * DAY }]);
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const drainer = new ConnectionDrainer({ scheduler, clock });
    // A socket of the drainer is an open call (readyState 1 = OPEN).
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
    });
    drainer.track(socket);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: false, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      drainer,
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    scheduler.advanceBy(0);
    const job = getDataRetentionJob(app)!;
    await job.idle();
    let sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.deleted_sessions).toBe(0);
    expect(sweeps[0]!.rows_postponed).toBe(true);
    expect(await statusOf(app, oldId)).toBe(200);

    socket.emit("close");
    expect(drainer.openCount).toBe(0);
    scheduler.advanceBy(3_600_000);
    await job.idle();
    sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(2);
    expect(sweeps[1]!.deleted_sessions).toBe(1);
    expect(sweeps[1]!.rows_postponed).toBeUndefined();
    expect(await statusOf(app, oldId)).toBe(404);
    expect(log.errorLines()).toEqual([]);
  });

  it("slow sweep: close continues after 2000 ms with 1 warning line, and no delete batch starts after the stop", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    seedSessions(dbPath, [{ id: oldId, startedAt: WALL0 - 8 * DAY - 60_000, endedAt: WALL0 - 8 * DAY }]);
    await writeRecord(recDir, oldId, WALL0 - 8 * DAY);
    // A slow file layer: readdir resolves only when the test opens the gate.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const readdir = vi.fn(async (dir: string): Promise<readonly RetentionDirEntry[]> => {
      await gate;
      return NODE_RETENTION_FS.readdir(dir);
    });
    const retentionFs: RetentionFs = { ...NODE_RETENTION_FS, readdir };
    const deleteSpy = vi.spyOn(SessionRetentionRepository.prototype, "deleteSessions");
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: true, dir: recDir },
      clock,
      retentionScheduler: scheduler,
      retentionFs,
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    scheduler.advanceBy(0);
    await vi.waitFor(() => {
      expect(readdir).toHaveBeenCalledTimes(1);
    });
    const job = getDataRetentionJob(app)!;
    expect(scheduler.liveCount).toBe(0);

    let closed = false;
    const closing = closeApp(app).then(() => {
      closed = true;
    });
    // onClose aborts the sweep and starts the 2000 ms timer of the scheduler.
    await vi.waitFor(() => {
      expect(scheduler.liveCount).toBe(1);
    });
    scheduler.advanceBy(1999);
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    scheduler.advanceBy(1);
    await closing;
    expect(closed).toBe(true);
    const timeouts = log.linesWith("data_retention_stop_timeout");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]!.level).toBe(40);
    expect(timeouts[0]!.timeout_ms).toBe(2000);
    expect(log.linesWith("data_retention_sweep")).toHaveLength(0);

    // The slow readdir ends after the close: the sweep starts no batch and deletes no file.
    openGate();
    await job.idle();
    expect(deleteSpy).not.toHaveBeenCalled();
    const sweeps = log.linesWith("data_retention_sweep");
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.deleted_sessions).toBe(0);
    expect(sweeps[0]!.deleted_files).toBe(0);
    expect(log.errorLines()).toEqual([]);
    const check = openDatabase(dbPath);
    try {
      const row = check.client.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = ?").get(oldId) as {
        n: number;
      };
      expect(Number(row.n)).toBe(1);
    } finally {
      check.close();
    }
    deleteSpy.mockRestore();
  });

  it("default scheduler: with no retentionScheduler option, the first sweep runs after ready and close resolves", async () => {
    const { dbPath, recDir } = await makeDirs();
    const oldId = randomUUID();
    seedSessions(dbPath, [{ id: oldId, startedAt: WALL0 - 8 * DAY - 60_000, endedAt: WALL0 - 8 * DAY }]);
    const log = makeLogger();
    const app = await makeApp({
      logger: log.logger,
      databasePath: dbPath,
      callRecord: { enabled: false, dir: recDir },
      clock: new VirtualClock(),
      config: { dataRetentionDays: 7 },
    });
    await app.ready();
    await vi.waitFor(
      () => {
        expect(log.linesWith("data_retention_sweep")).toHaveLength(1);
      },
      { timeout: 5000, interval: 10 },
    );
    expect(log.linesWith("data_retention_sweep")[0]!.deleted_sessions).toBe(1);
    await expect(closeApp(app)).resolves.toBeUndefined();
    expect(log.errorLines()).toEqual([]);
  });

  it("wrong value: buildApp rejects dataRetentionDays -1 and 1.5 with DATA_RETENTION_DAYS_MESSAGE", async () => {
    for (const days of [-1, 1.5]) {
      await expect(
        buildApp({
          logger: false,
          databasePath: ":memory:",
          webClientDir: null,
          config: { dataRetentionDays: days },
        }),
      ).rejects.toThrow(DATA_RETENTION_DAYS_MESSAGE);
    }
  });
});
