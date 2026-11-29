import Database from 'better-sqlite3';
import { existsSync } from 'fs';
import { expandHome } from './paths.js';

const FULL_DISK_ACCESS_HINT =
  'macOS may be blocking access. Grant Full Disk Access to the app that launches this server ' +
  '(your terminal, Claude Desktop, etc.) in System Settings > Privacy & Security > Full Disk Access, then restart it.';

/**
 * Open a SQLite database in read-only mode.
 * Expands ~ to the user's home directory.
 */
export function openDB(path: string): Database.Database {
  const resolved = expandHome(path);
  if (!existsSync(resolved)) {
    throw new Error(`Database not found: ${path}`);
  }
  try {
    return new Database(resolved, { readonly: true, fileMustExist: true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unable to open database|authorization denied|not permitted|SQLITE_CANTOPEN|SQLITE_AUTH/i.test(message)) {
      throw new Error(`Cannot open ${path}. ${FULL_DISK_ACCESS_HINT} (${message})`);
    }
    throw error;
  }
}

/** Column names of a table (empty set if the table does not exist). */
export function columnsOf(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as Array<{ name: string }>;
  return new Set(rows.map(r => r.name));
}

/** True if the database has a table with this name. */
export function hasTable(db: Database.Database, table: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;
}
