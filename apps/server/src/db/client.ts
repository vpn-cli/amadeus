import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_FOLDER = path.resolve(__dirname, "migrations");

export type AppDb = NodeSQLiteDatabase & {
  $client: DatabaseSync;
};

export interface DatabaseHandle {
  readonly db: AppDb;
  readonly client: DatabaseSync;
  readonly path: string;
  close(): void;
}

function isInMemoryPath(dbPath: string): boolean {
  return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

/**
 * Opens a node:sqlite DatabaseSync connection, configures SQLite pragmas,
 * wraps it with Drizzle ORM, and applies pending migrations.
 */
export function openDatabase(
  dbPath: string,
  options: { readonly migrationsFolder?: string } = {},
): DatabaseHandle {
  const inMemory = isInMemoryPath(dbPath);
  if (!inMemory) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const client = new DatabaseSync(dbPath);
  client.exec("PRAGMA foreign_keys = ON;");
  if (!inMemory) {
    client.exec("PRAGMA journal_mode = WAL;");
    client.exec("PRAGMA synchronous = NORMAL;");
    client.exec("PRAGMA busy_timeout = 5000;");
  }

  const db = drizzle({ client });
  migrate(db, {
    migrationsFolder: options.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER,
  });

  let closed = false;
  return {
    db,
    client,
    path: dbPath,
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      client.close();
    },
  };
}
