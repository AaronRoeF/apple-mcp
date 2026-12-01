// Shared test helpers. Tests run against the compiled output in dist/ and
// never touch real Apple data: APPLE_MCP_HOME points the server at a
// throwaway home directory holding small fixture databases.
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

export const CORE_DATA_EPOCH = 978307200;

/** Core Data timestamp (seconds since 2001-01-01 UTC) for a Date. */
export const cd = date => date.getTime() / 1000 - CORE_DATA_EPOCH;

/** Create an empty fake home directory and point the server at it. */
export function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'apple-mcp-test-'));
  const previous = process.env.APPLE_MCP_HOME;
  process.env.APPLE_MCP_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.APPLE_MCP_HOME;
    else process.env.APPLE_MCP_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

/** Create a SQLite database at home-relative `path`, run `build(db)`, close it. */
export function makeDB(home, path, build) {
  const full = join(home, path);
  mkdirSync(dirname(full), { recursive: true });
  const db = new Database(full);
  try {
    build(db);
  } finally {
    db.close();
  }
  return full;
}

/** Call a tool handler; return parsed JSON on success or { error } on failure. */
export function call(handler, name, args = {}) {
  const result = handler(name, args);
  if (result === null) throw new Error(`Handler does not know tool ${name}`);
  const text = result.content[0].text;
  return result.isError ? { error: text } : JSON.parse(text);
}

/** Local midnight `offsetDays` from today. */
export function day(offsetDays = 0, hours = 0, minutes = 0) {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hours, minutes, 0);
}
