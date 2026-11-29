import { UserError } from './result.js';

type Args = Record<string, unknown>;

/**
 * Read an integer argument. Accepts numbers and numeric strings, truncates
 * fractions, and clamps to [min, max]. SQLite rejects a fractional LIMIT
 * ("datatype mismatch") and treats a negative one as "no limit", so every
 * count that reaches a query goes through here.
 */
export function intArg(args: Args, key: string, fallback: number, opts: { min?: number; max?: number } = {}): number {
  const { min = 1, max = 500 } = opts;
  const raw = args[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new UserError(`Invalid ${key}: expected a number.`);
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Read an optional string argument. Numbers are accepted and stringified. */
export function strArg(args: Args, key: string): string | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') return String(raw);
  if (typeof raw !== 'string') throw new UserError(`Invalid ${key}: expected a string.`);
  return raw === '' ? undefined : raw;
}

/** Read a required string argument. */
export function requireStr(args: Args, key: string): string {
  const value = strArg(args, key);
  if (value === undefined) throw new UserError(`Missing required parameter: ${key}`);
  return value;
}

/** Read a boolean argument. Accepts true/false and "true"/"false". */
export function boolArg(args: Args, key: string, fallback = false): boolean {
  const raw = args[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new UserError(`Invalid ${key}: expected true or false.`);
}

/**
 * Build a "contains" LIKE pattern that matches the query literally.
 * Use with `LIKE ? ESCAPE '\'` — otherwise a "%" or "_" typed by the
 * user acts as a wildcard.
 */
export function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, c => `\\${c}`)}%`;
}
