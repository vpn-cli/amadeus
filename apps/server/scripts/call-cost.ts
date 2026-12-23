import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, type DatabaseHandle } from "../src/db/client.js";
import { TurnRepository } from "../src/db/repo.js";
import { loadDatabasePath } from "../src/config.js";
import {
  DEFAULT_PRICE_TABLE_PATH,
  loadPriceTable,
  type PriceTable,
} from "../src/usage/price-table.js";
import { buildCallCostReport, renderCallCostText } from "../src/usage/report.js";

/**
 * `pnpm -C apps/server cost`: prints the usage and the cost of one call from
 * the SQLite database and the price table. It reads no `.env` file and makes
 * no network call. It never makes a database file.
 */

export interface CallCostIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative --db or --prices path starts from. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export const CALL_COST_EXIT_OK = 0;
/** A usage error or an input error. */
export const CALL_COST_EXIT_USAGE = 2;

export const CALL_COST_USAGE = [
  "Usage: pnpm -C apps/server cost <session-id> [options]",
  "       pnpm -C apps/server cost --last [options]",
  "",
  "Prints the usage and the cost of one call: STT audio, LLM tokens, TTS characters,",
  "the total cost and the cost for each minute. A price that is not known prints as 'unknown'.",
  "",
  "Options:",
  "  --last            Use the call with the latest start time.",
  "  --db=<path>       The SQLite file (default: DATABASE_PATH, or apps/server/data/amadeus.db).",
  "  --prices=<path>   The price table file (default: apps/server/config/price-table.json).",
  "  --json            Print the report as JSON.",
  "  --help            Print this text.",
  "",
  "Exit codes: 0 the report is printed, 2 a usage or input error.",
].join("\n");

interface ParsedArgs {
  readonly sessionId: string | null;
  readonly last: boolean;
  readonly db: string | null;
  readonly prices: string | null;
  readonly json: boolean;
  readonly help: boolean;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const sessionIds: string[] = [];
  let last = false;
  let db: string | null = null;
  let prices: string | null = null;
  let json = false;
  let help = false;
  let problem: string | null = null;
  const fail = (text: string): void => {
    problem ??= text;
  };
  const value = (arg: string, name: string): string => {
    const text = arg.slice(name.length + 1);
    if (text === "") {
      fail(`The ${name} option needs a value.`);
    }
    return text;
  };

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "--help") {
      help = true;
    } else if (arg === "--last") {
      last = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("--db=")) {
      db = value(arg, "--db");
    } else if (arg.startsWith("--prices=")) {
      prices = value(arg, "--prices");
    } else if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`);
    } else {
      sessionIds.push(arg);
    }
  }

  if (sessionIds.length > 1) {
    fail(`Give one session ID only. Got ${sessionIds.length}: ${sessionIds.join(", ")}`);
  }
  if (sessionIds.length > 0 && last) {
    fail("Give a session ID or --last, not both.");
  }
  if (sessionIds.length === 0 && !last) {
    fail("Give a session ID or --last.");
  }

  return {
    sessionId: sessionIds[0] ?? null,
    last,
    db,
    prices,
    json,
    help,
    problem,
  };
}

function isInMemoryPath(dbPath: string): boolean {
  return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function runCallCostCli(argv: readonly string[], io: CallCostIo): number {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout(CALL_COST_USAGE);
    return CALL_COST_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CALL_COST_USAGE}`);
    return CALL_COST_EXIT_USAGE;
  }

  let dbPath: string;
  try {
    dbPath =
      args.db === null
        ? loadDatabasePath({ DATABASE_PATH: io.env.DATABASE_PATH })
        : path.resolve(io.cwd, args.db);
  } catch (err) {
    io.stderr(`Database path error: ${errorMessage(err)}`);
    return CALL_COST_EXIT_USAGE;
  }
  // openDatabase makes a file that does not exist. Check first.
  if (!isInMemoryPath(dbPath) && !existsSync(dbPath)) {
    io.stderr(`Database file not found: ${dbPath}`);
    return CALL_COST_EXIT_USAGE;
  }

  const pricesPath =
    args.prices === null ? DEFAULT_PRICE_TABLE_PATH : path.resolve(io.cwd, args.prices);
  let table: PriceTable;
  try {
    table = loadPriceTable(pricesPath);
  } catch (err) {
    io.stderr(`Price table error: ${errorMessage(err)}`);
    return CALL_COST_EXIT_USAGE;
  }

  let handle: DatabaseHandle | null = null;
  try {
    handle = openDatabase(dbPath);
    const repo = new TurnRepository(handle.db);
    // parseArgs makes sure that sessionId is not null when --last is not given.
    const sessionId = args.last ? repo.getLatestSessionId() : args.sessionId;
    if (sessionId === null) {
      io.stderr(`The database has no session. Database: ${dbPath}`);
      return CALL_COST_EXIT_USAGE;
    }
    const report = buildCallCostReport(repo, sessionId, table);
    if (report === null) {
      io.stderr(`Session not found: ${sessionId}`);
      return CALL_COST_EXIT_USAGE;
    }
    io.stdout(args.json ? JSON.stringify(report, null, 2) : renderCallCostText(report));
    return CALL_COST_EXIT_OK;
  } catch (err) {
    io.stderr(`Database error: ${errorMessage(err)}`);
    return CALL_COST_EXIT_USAGE;
  } finally {
    handle?.close();
  }
}

const nodeIo: CallCostIo = {
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  // pnpm sets INIT_CWD to the directory in which the user started the command.
  cwd: process.env.INIT_CWD ?? process.cwd(),
  env: process.env,
};

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  process.exitCode = runCallCostCli(process.argv.slice(2), nodeIo);
}
