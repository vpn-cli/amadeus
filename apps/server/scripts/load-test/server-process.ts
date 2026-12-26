/**
 * The server child process of the load test: the real server (src/main.ts) with the fake STT, LLM and TTS adapters
 * and the real Silero VAD. It can limit the process to one logical processor or to a list of logical processors,
 * it sets the number of Silero VAD workers (VAD_WORKERS), and it gives the probe messages of the process (probe.ts)
 * through the IPC channel.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { type ProbeMessage, isProbeMessage } from "./probe.js";
import type { AffinityResult } from "./types.js";

/** The fixed variables of the server process. An empty value gives the default of the server. */
export const SERVER_ENV_FIXED: Readonly<Record<string, string>> = Object.freeze({
  VOICE_MODE: "agent",
  VOICE_ADAPTERS: "fake",
  VAD_PROVIDER: "silero",
  STT_PROVIDER: "fake",
  LLM_PROVIDER: "fake",
  TTS_PROVIDER: "fake",
  TTS_VOICE: "",
  HOST: "127.0.0.1",
  LOG_LEVEL: "warn",
  OTEL_TRACES_EXPORTER: "none",
  ALLOWED_ORIGINS: "",
  RATE_LIMIT_PER_MINUTE: "",
  MAX_CONCURRENT_SESSIONS: "",
  DAILY_CALL_LIMIT: "",
  TRUSTED_PROXY_HOPS: "",
  SHUTDOWN_DRAIN_MS: "",
  SESSION_CONNECT_TTL_MS: "",
  SESSION_DATA_TTL_MS: "",
});

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;

/**
 * The environment of the server process. It copies each variable of base that has a value and whose name
 * does not contain KEY, TOKEN, SECRET or PASSWORD. Then it sets the fixed values, PORT, DATABASE_PATH and
 * VAD_WORKERS. VAD_WORKERS always comes from vadWorkers (default 0), not from base.
 */
export function buildServerEnv(
  base: Readonly<Record<string, string | undefined>>,
  port: number,
  databasePath: string,
  vadWorkers = 0,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || SECRET_NAME.test(name)) continue;
    env[name] = value;
  }
  Object.assign(env, SERVER_ENV_FIXED);
  env.PORT = String(port);
  env.DATABASE_PATH = databasePath;
  env.VAD_WORKERS = String(vadWorkers);
  return env;
}

export interface AffinityCommand {
  readonly file: string;
  readonly args: readonly string[];
}

function checkCpuIndex(cpuIndex: number): void {
  if (!Number.isInteger(cpuIndex) || cpuIndex < 0 || cpuIndex > 30) {
    throw new RangeError(`cpuIndex must be an integer from 0 to 30, got ${cpuIndex}`);
  }
}

/**
 * The commands that limit the process pid to the logical processor cpuIndex. The stdout of the last command is
 * the read-back. Null if the platform has no method.
 * @throws RangeError if cpuIndex is not an integer from 0 to 30, or if pid is not a positive integer.
 */
export function affinityCommands(platform: NodeJS.Platform, pid: number, cpuIndex: number): readonly AffinityCommand[] | null {
  checkCpuIndex(cpuIndex);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`affinityCommands: pid must be a positive integer, got ${pid}`);
  }
  const mask = String(2 ** cpuIndex);
  if (platform === "win32") {
    return [
      {
        file: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid}; $p.ProcessorAffinity = [IntPtr]${mask}; (Get-Process -Id ${pid}).ProcessorAffinity.ToInt64()`,
        ],
      },
    ];
  }
  if (platform === "linux") {
    return [
      { file: "taskset", args: ["-a", "-cp", String(cpuIndex), String(pid)] },
      { file: "taskset", args: ["-cp", String(pid)] },
    ];
  }
  return null;
}

/** True if the read-back shows that the process runs on the logical processor cpuIndex only. */
export function parseAffinityReadback(platform: NodeJS.Platform, stdout: string, cpuIndex: number): boolean {
  if (platform === "win32") return stdout.trim() === String(2 ** cpuIndex);
  if (platform === "linux") {
    const match = /current affinity list: (\S+)/.exec(stdout);
    return match?.[1] === String(cpuIndex);
  }
  return false;
}

/**
 * The sorted copy of a list of logical processors.
 * @throws RangeError for an empty list, an index that is not an integer from 0 to 30, or the same index 2 times.
 */
function sortedCpuList(cpuIndexes: readonly number[]): number[] {
  if (cpuIndexes.length === 0) throw new RangeError("the list of logical processors is empty");
  for (const index of cpuIndexes) checkCpuIndex(index);
  const sorted = [...cpuIndexes].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === sorted[i - 1]) throw new RangeError(`the list of logical processors has the index ${sorted[i]} 2 times`);
  }
  return sorted;
}

/** The affinity mask of a list of logical processors: the sum of 2 ** index. [0, 2, 4] gives 21. */
export function affinityMask(cpuIndexes: readonly number[]): number {
  return sortedCpuList(cpuIndexes).reduce((mask, index) => mask + 2 ** index, 0);
}

/**
 * The commands that limit the process pid to the list of logical processors. The stdout of the last command is
 * the read-back. Null if the platform has no method. For one index the result is equal to affinityCommands.
 * @throws RangeError for a list that is not valid (see sortedCpuList), or if pid is not a positive integer.
 */
export function affinityCommandsForList(
  platform: NodeJS.Platform,
  pid: number,
  cpuIndexes: readonly number[],
): readonly AffinityCommand[] | null {
  const sorted = sortedCpuList(cpuIndexes);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`affinityCommandsForList: pid must be a positive integer, got ${pid}`);
  }
  const mask = String(affinityMask(sorted));
  if (platform === "win32") {
    return [
      {
        file: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid}; $p.ProcessorAffinity = [IntPtr]${mask}; (Get-Process -Id ${pid}).ProcessorAffinity.ToInt64()`,
        ],
      },
    ];
  }
  if (platform === "linux") {
    return [
      { file: "taskset", args: ["-a", "-cp", sorted.join(","), String(pid)] },
      { file: "taskset", args: ["-cp", String(pid)] },
    ];
  }
  return null;
}

/** The indexes of a Linux CPU list such as "0-2,4", or null if the text is not a CPU list. */
function parseLinuxCpuList(text: string): Set<number> | null {
  const indexes = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (match === null) return null;
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    if (last < first || last > 4095) return null;
    for (let index = first; index <= last; index += 1) indexes.add(index);
  }
  return indexes;
}

/**
 * True if the read-back shows that the process runs on exactly the list of logical processors.
 * win32: the trimmed text is the mask. linux: the list after "current affinity list: " is the same set.
 * @throws RangeError for a list that is not valid (see sortedCpuList).
 */
export function parseAffinityReadbackForList(platform: NodeJS.Platform, stdout: string, cpuIndexes: readonly number[]): boolean {
  const sorted = sortedCpuList(cpuIndexes);
  if (platform === "win32") return stdout.trim() === String(affinityMask(sorted));
  if (platform === "linux") {
    const match = /current affinity list: (\S+)/.exec(stdout);
    if (match?.[1] === undefined) return false;
    const read = parseLinuxCpuList(match[1]);
    return read !== null && read.size === sorted.length && sorted.every((index) => read.has(index));
  }
  return false;
}

export class LoadServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoadServerError";
  }
}

export interface LoadServer {
  readonly pid: number;
  readonly port: number;
  readonly affinity: AffinityResult;
  hasExited(): boolean;
  logTail(): readonly string[];
  stop(): Promise<void>;
}

export interface StartLoadServerOptions {
  readonly affinity: "one-core" | "none";
  readonly cpuIndex: number;
  /** The logical processors of the core limit (default: [cpuIndex]). */
  readonly cpuIndexes?: readonly number[];
  /** The value of VAD_WORKERS in the server process (default: 0). */
  readonly vadWorkers?: number;
  readonly onProbe: (message: ProbeMessage) => void;
  readonly startTimeoutMs?: number;
}

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ENTRY_ARGS = ["--import", "tsx", "scripts/load-test/server-entry.ts"] as const;
const LOG_TAIL_LINES = 50;
const AFFINITY_COMMAND_TIMEOUT_MS = 15000;
const DEFAULT_START_TIMEOUT_MS = 30000;
const READY_POLL_MS = 100;
const READY_REQUEST_TIMEOUT_MS = 2000;
const KILL_FALLBACK_MS = 5000;
const AFFINITY_HINT = "Use --affinity=none for a run with no core limit.";

/** The live child processes. The exit handler stops each of them. */
const liveChildren = new Set<ChildProcess>();
let exitHandlerAdded = false;

function addExitHandler(): void {
  if (exitHandlerAdded) return;
  exitHandlerAdded = true;
  process.on("exit", () => {
    for (const child of liveChildren) {
      try {
        child.kill();
      } catch {
        // The process is already gone.
      }
    }
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function getStatus(port: number, route: string): Promise<number | null> {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: route, agent: false, timeout: READY_REQUEST_TIMEOUT_MS }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? null));
      response.on("error", () => resolve(null));
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", () => resolve(null));
  });
}

function runCommand(command: AffinityCommand): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command.file,
      [...command.args],
      { timeout: AFFINITY_COMMAND_TIMEOUT_MS, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error !== null) reject(new Error(`${command.file}: ${error.message}${stderr ? ` ${stderr.trim()}` : ""}`));
        else resolve(stdout);
      },
    );
  });
}

/** One child process: its pipes, its log tail, its exit and its stop. */
class ServerChild {
  readonly child: ChildProcess;
  private readonly lines: string[] = [];
  private exitedFlag = false;
  readonly exited: Promise<void>;

  constructor(port: number, databasePath: string, vadWorkers: number, onProbe: (message: ProbeMessage) => void) {
    this.child = spawn(process.execPath, [...ENTRY_ARGS], {
      cwd: SERVER_DIR,
      env: buildServerEnv(process.env, port, databasePath, vadWorkers),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    liveChildren.add(this.child);
    this.exited = new Promise((resolve) => {
      const done = (): void => {
        this.exitedFlag = true;
        liveChildren.delete(this.child);
        resolve();
      };
      this.child.once("exit", done);
      this.child.once("error", (error) => {
        this.addLine(`spawn error: ${error.message}`);
        // A spawn error gives no exit event if the process did not start.
        if (this.child.pid === undefined) done();
      });
    });
    this.readLines(this.child.stdout);
    this.readLines(this.child.stderr);
    this.child.on("message", (message: unknown) => {
      if (isProbeMessage(message)) onProbe(message);
    });
  }

  /** Reads a pipe at all times: a full pipe stops the child. */
  private readLines(stream: NodeJS.ReadableStream | null): void {
    if (stream === null) return;
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const parts = (rest + chunk).split(/\r?\n/);
      rest = parts.pop() ?? "";
      for (const part of parts) this.addLine(part);
    });
    stream.on("end", () => {
      if (rest.length > 0) this.addLine(rest);
      rest = "";
    });
  }

  private addLine(line: string): void {
    this.lines.push(line);
    if (this.lines.length > LOG_TAIL_LINES) this.lines.splice(0, this.lines.length - LOG_TAIL_LINES);
  }

  get pid(): number {
    return this.child.pid ?? -1;
  }

  hasExited(): boolean {
    return this.exitedFlag;
  }

  logTail(): readonly string[] {
    return [...this.lines];
  }

  /** Stops the process and waits for its exit. SIGKILL if it did not exit after 5 s. */
  async kill(): Promise<void> {
    if (this.exitedFlag) return;
    this.child.kill();
    let fallback: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      fallback = setTimeout(() => resolve(true), KILL_FALLBACK_MS);
    });
    const ended = await Promise.race([this.exited.then(() => false), timedOut]);
    clearTimeout(fallback);
    if (ended) {
      this.child.kill("SIGKILL");
      await this.exited;
    }
  }
}

async function removeDir(dir: string): Promise<void> {
  // On Windows a file can stay locked for a short time after the exit of the child.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(500);
    }
  }
}

type AffinityOutcome = { readonly ok: true; readonly result: AffinityResult } | { readonly ok: false; readonly reason: string };

/** The sorted list of logical processors of the core limit: options.cpuIndexes, or [options.cpuIndex]. */
function limitList(options: StartLoadServerOptions): number[] {
  return sortedCpuList(options.cpuIndexes ?? [options.cpuIndex]);
}

/** "logical processor 2", or "logical processors 0, 2 and 4". */
function processorsText(cpuIndexes: readonly number[]): string {
  if (cpuIndexes.length === 1) return `logical processor ${String(cpuIndexes[0])}`;
  return `logical processors ${cpuIndexes.slice(0, -1).join(", ")} and ${String(cpuIndexes[cpuIndexes.length - 1])}`;
}

/** The result of a real core limit. For one processor it is the result of part 1, with no cpuIndexes. */
function limitedResult(
  method: "windows-processor-affinity" | "linux-taskset",
  cpuIndexes: readonly number[],
  readback: string,
): AffinityResult {
  const lowest = cpuIndexes[0] ?? 0;
  if (cpuIndexes.length === 1) {
    const detail =
      method === "windows-processor-affinity"
        ? `ProcessorAffinity of the process set to the mask ${2 ** lowest} (logical processor ${lowest}); read-back ${readback}`
        : `taskset -a -cp ${lowest} on all threads of the process; read-back '${readback}'`;
    return { requested: "one-core", limited: true, method, cpuIndex: lowest, detail };
  }
  const detail =
    method === "windows-processor-affinity"
      ? `ProcessorAffinity of the process set to the mask ${affinityMask(cpuIndexes)} (${processorsText(cpuIndexes)}); read-back ${readback}`
      : `taskset -a -cp ${cpuIndexes.join(",")} on all threads of the process (${processorsText(cpuIndexes)}); read-back '${readback}'`;
  return { requested: "one-core", limited: true, method, cpuIndex: lowest, cpuIndexes: [...cpuIndexes], detail };
}

async function applyAffinity(server: ServerChild, options: StartLoadServerOptions): Promise<AffinityOutcome> {
  if (options.affinity === "none") {
    return { ok: true, result: { requested: "none", limited: false, method: "none", cpuIndex: null, detail: "not requested" } };
  }
  if (server.child.pid === undefined) {
    await server.exited;
    return { ok: false, reason: "the server process did not start" };
  }
  const cpuIndexes = limitList(options);
  const commands = affinityCommandsForList(process.platform, server.pid, cpuIndexes);
  if (commands === null) {
    return {
      ok: true,
      result: {
        requested: "one-core",
        limited: false,
        method: "none",
        cpuIndex: null,
        detail: `no method to limit a process to one core on the platform ${process.platform}`,
      },
    };
  }
  const method = process.platform === "win32" ? "windows-processor-affinity" : "linux-taskset";
  let reason = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      let stdout = "";
      for (const command of commands) stdout = await runCommand(command);
      const readback = stdout.trim();
      if (parseAffinityReadbackForList(process.platform, stdout, cpuIndexes)) {
        return { ok: true, result: limitedResult(method, cpuIndexes, readback) };
      }
      reason = `the read-back '${readback}' does not show ${processorsText(cpuIndexes)} only`;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (server.hasExited()) break;
  }
  return { ok: false, reason };
}

type ReadyOutcome = "ready" | "exited" | "timeout";

async function waitReady(server: ServerChild, port: number, timeoutMs: number): Promise<ReadyOutcome> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (server.hasExited()) return "exited";
    const status = await getStatus(port, "/readyz");
    if (status === 200) return server.hasExited() ? "exited" : "ready";
    if (server.hasExited()) return "exited";
    if (performance.now() >= deadline) return "timeout";
    await sleep(READY_POLL_MS);
  }
}

function tailText(server: ServerChild): string {
  const tail = server.logTail();
  return tail.length === 0 ? "(no output)" : tail.join("\n");
}

/**
 * Starts the server child process, limits it to its logical processors (options.cpuIndexes, or the one processor
 * options.cpuIndex) if options.affinity is "one-core",
 * and waits until GET /readyz gives status 200. If the child exits before it is ready, it starts it one more time.
 * @throws LoadServerError if the core limit fails, or if the server does not get ready.
 */
export async function startLoadServer(options: StartLoadServerOptions): Promise<LoadServer> {
  if (options.affinity === "one-core") {
    checkCpuIndex(options.cpuIndex);
    limitList(options);
  }
  const vadWorkers = options.vadWorkers ?? 0;
  if (!Number.isInteger(vadWorkers) || vadWorkers < 0) {
    throw new RangeError(`vadWorkers must be an integer of 0 or more, got ${vadWorkers}`);
  }
  addExitHandler();
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-load-test-"));
  const databasePath = path.join(dir, "load-test.db");
  let lastFailure = "";
  try {
    for (let start = 1; start <= 2; start += 1) {
      const port = await freePort();
      const server = new ServerChild(port, databasePath, vadWorkers, options.onProbe);
      const affinity = await applyAffinity(server, options);
      if (!affinity.ok) {
        const exited = server.hasExited();
        await server.kill();
        if (exited) {
          lastFailure = `start ${start}: the server process exited before it was ready.\n${tailText(server)}`;
          continue;
        }
        throw new LoadServerError(
          `Cannot limit the server process to ${processorsText(limitList(options))} (2 tries): ${affinity.reason}. ${AFFINITY_HINT}`,
        );
      }
      const ready = await waitReady(server, port, startTimeoutMs);
      if (ready === "ready") return makeLoadServer(server, port, affinity.result, dir);
      await server.kill();
      if (ready === "timeout") {
        throw new LoadServerError(`The server was not ready after ${startTimeoutMs} ms. Log tail:\n${tailText(server)}`);
      }
      lastFailure = `start ${start}: the server process exited before it was ready.\n${tailText(server)}`;
    }
    throw new LoadServerError(`The server process exited before it was ready (2 starts). Log tail:\n${lastFailure}`);
  } catch (error) {
    await removeDir(dir).catch(() => {});
    throw error;
  }
}

function makeLoadServer(server: ServerChild, port: number, affinity: AffinityResult, dir: string): LoadServer {
  let stopping: Promise<void> | null = null;
  return {
    pid: server.pid,
    port,
    affinity,
    hasExited: () => server.hasExited(),
    logTail: () => server.logTail(),
    stop: () => {
      stopping ??= (async () => {
        await server.kill();
        await removeDir(dir);
      })();
      return stopping;
    },
  };
}
