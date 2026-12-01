import type Database from 'better-sqlite3';
import { openDB, columnsOf } from './utils/sqlite.js';
import { coreDataToDate, coreDataToISO } from './utils/dates.js';
import { homeDir, pathState, FULL_DISK_ACCESS_HINT } from './utils/paths.js';
import { intArg, requireStr, likePattern } from './utils/args.js';
import { ok, err, guard, UserError, type ToolResult } from './utils/result.js';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';

const DB_NAME = 'AddressBook-v22.abcddb';

const log = (...args: unknown[]) => console.error('[apple-contacts]', ...args);

// --- Locating the contact stores ---

export interface ContactSource {
  /** Absolute path of the SQLite store. */
  path: string;
  /** "local" for the On My Mac store, otherwise the account's directory name. */
  id: string;
  /** Account type as macOS names it (iCloud, CardDAV, Exchange, …), when known. */
  kind: string | null;
  size: number;
}

/**
 * Find the Contacts stores that are in use.
 *
 * Contacts keeps one SQLite store per account under
 * `AddressBook/Sources/<account id>/`, plus a top-level "On My Mac" store that
 * is empty for most iCloud users. A Mac with iCloud and a work account has
 * contacts in two stores, so every active one is read.
 *
 * "Active" matters: when Contacts sync is switched off for an account, macOS
 * leaves that account's store on disk. Reading it would return a stale
 * duplicate of the address book, and it can be nearly as large as the live
 * one. macOS records which accounts have Contacts enabled in its accounts
 * database, so that is used to decide. If it can't be read, fall back to the
 * single largest store.
 */
export function resolveContactSources(): ContactSource[] {
  const root = join(homeDir(), 'Library', 'Application Support', 'AddressBook');
  const rootState = pathState(root);
  if (rootState === 'denied') throw new Error(`Cannot read the Apple Contacts directory. ${FULL_DISK_ACCESS_HINT}`);
  if (rootState === 'missing') {
    throw new Error(
      `Apple Contacts directory not found at: ${root}\n` +
      'The path may differ on this macOS version.'
    );
  }

  const found: ContactSource[] = [];
  let denied = false;
  const add = (path: string, id: string) => {
    try {
      found.push({ path, id, kind: id === 'local' ? 'On My Mac' : null, size: statSync(path).size });
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      denied = true;
      log(`Skipping unreadable store ${id}:`, e instanceof Error ? e.message : String(e));
    }
  };

  add(join(root, DB_NAME), 'local');
  const sourcesDir = join(root, 'Sources');
  if (pathState(sourcesDir) !== 'missing') {
    try {
      for (const entry of readdirSync(sourcesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) add(join(sourcesDir, entry.name, DB_NAME), entry.name);
      }
    } catch (e) {
      denied = true;
      log('Cannot list contact sources:', e instanceof Error ? e.message : String(e));
    }
  }
  if (found.length === 0) {
    if (denied) throw new Error(`Cannot read the Apple Contacts databases. ${FULL_DISK_ACCESS_HINT}`);
    throw new Error(`No Apple Contacts databases found under: ${root}`);
  }

  const accounts = readContactAccounts(found.filter(s => s.id !== 'local').map(s => s.id));
  const bySize = (a: ContactSource, b: ContactSource) => b.size - a.size;

  let candidates = found;
  if (accounts) {
    const active = found.filter(s => s.id !== 'local' && accounts.get(s.id)?.enabled);
    if (active.length > 0) {
      for (const s of active) s.kind = accounts.get(s.id)?.kind ?? null;
      const local = found.filter(s => s.id === 'local');
      return [...active.sort(bySize), ...local];
    }
    // No account has Contacts on (for instance, everything lives in On My
    // Mac). A store known to be switched off must still not be chosen.
    const notSwitchedOff = found.filter(s => accounts.get(s.id)?.enabled !== false);
    if (notSwitchedOff.length > 0) candidates = notSwitchedOff;
  }

  // No usable account information: the largest remaining store is the best single guess.
  const largest = [...candidates].sort(bySize)[0];
  log(
    candidates === found
      ? `Could not determine active accounts; using the largest store only (${largest.id}).`
      : `No account has Contacts enabled; using the largest store that is not switched off (${largest.id}).`
  );
  return [largest];
}

/**
 * For each account id, whether Contacts sync is enabled and what kind of
 * account it is. Returns null when the accounts database is missing,
 * unreadable, or laid out differently than expected.
 */
function readContactAccounts(ids: string[]): Map<string, { enabled: boolean; kind: string | null }> | null {
  if (ids.length === 0) return null;
  const path = join(homeDir(), 'Library', 'Accounts', 'Accounts4.sqlite');
  if (pathState(path) !== 'present') return null;

  let db: Database.Database | null = null;
  try {
    db = openDB(path);

    // The link table is named after Core Data entity numbers, which vary.
    const link = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'Z_[0-9]*ENABLEDDATACLASSES'`
    ).get() as { name: string } | undefined;
    if (!link) return null;
    const linkCols = [...columnsOf(db, link.name)];
    const accountCol = linkCols.find(c => /ENABLEDACCOUNTS$/.test(c));
    const classCol = linkCols.find(c => /ENABLEDDATACLASSES$/.test(c));
    if (!accountCol || !classCol) return null;
    // These names come from the database itself; quote them as identifiers.
    const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

    const accounts = db.prepare(`
      SELECT a.ZIDENTIFIER AS id, a.Z_PK AS pk, a.ZPARENTACCOUNT AS parent,
             t.ZACCOUNTTYPEDESCRIPTION AS type, pt.ZACCOUNTTYPEDESCRIPTION AS parent_type
      FROM ZACCOUNT a
      LEFT JOIN ZACCOUNTTYPE t ON t.Z_PK = a.ZACCOUNTTYPE
      LEFT JOIN ZACCOUNT p ON p.Z_PK = a.ZPARENTACCOUNT
      LEFT JOIN ZACCOUNTTYPE pt ON pt.Z_PK = p.ZACCOUNTTYPE
      WHERE a.ZIDENTIFIER IN (${ids.map(() => '?').join(', ')})
    `).all(...ids) as Array<{ id: string; pk: number; parent: number | null; type: string | null; parent_type: string | null }>;

    // The setting lives on the parent account (the iCloud or Google login);
    // the contacts store belongs to a child account underneath it.
    const enabledClasses = db.prepare(`
      SELECT d.ZNAME AS name
      FROM ${ident(link.name)} e
      JOIN ZDATACLASS d ON d.Z_PK = e.${ident(classCol)}
      WHERE e.${ident(accountCol)} = ?
    `);

    const result = new Map<string, { enabled: boolean; kind: string | null }>();
    for (const account of accounts) {
      const names = enabledClasses.all(account.parent ?? account.pk) as Array<{ name: string | Buffer | null }>;
      const enabled = names.some(({ name }) => {
        // ZNAME is an archived string; the class name sits inside it as plain bytes.
        const text = Buffer.isBuffer(name) ? name.toString('latin1') : String(name ?? '');
        return /com\.apple\.Dataclass\.Contacts(?![A-Za-z])/.test(text);
      });
      result.set(account.id, { enabled, kind: account.parent_type ?? account.type });
    }
    return result;
  } catch (e) {
    log('Could not read the accounts database:', e instanceof Error ? e.message : String(e));
    return null;
  } finally {
    db?.close();
  }
}

/** Run a query against every active store and concatenate the results. */
function fromEachSource<T>(query: (db: Database.Database, source: ContactSource) => T[]): { rows: T[]; sources: ContactSource[] } {
  const sources = resolveContactSources();
  const rows: T[] = [];
  let opened = 0;
  let lastError: unknown = null;
  for (const source of sources) {
    let db: Database.Database;
    try {
      db = openDB(source.path);
    } catch (e) {
      lastError = e;
      log(`Skipping store ${source.id}:`, e instanceof Error ? e.message : String(e));
      continue;
    }
    opened++;
    try {
      rows.push(...query(db, source));
    } finally {
      db.close();
    }
  }
  if (opened === 0) throw lastError instanceof Error ? lastError : new Error('No Contacts store could be opened.');
  return { rows, sources };
}

/** Tool definitions for Apple Contacts */
export const contactsTools = [
  {
    name: 'apple_contacts_search',
    description: 'Search contacts by name, email, or company, across every account with Contacts enabled.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keyword (matches name, email, or company)' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'apple_contacts_get',
    description: 'Get full contact details by id (from search results), including emails and phone numbers.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Contact id from apple_contacts_search' },
      },
      required: ['id'],
    },
  },
  {
    name: 'apple_contacts_recent',
    description: 'Get recently modified contacts.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        count: { type: 'number', description: 'Number of recent contacts (default 20)' },
      },
    },
  },
  {
    name: 'apple_contacts_company',
    description: 'List contacts at a specific company.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        company: { type: 'string', description: 'Company/organization name' },
        limit: { type: 'number', description: 'Max results (default 50)' },
      },
      required: ['company'],
    },
  },
  {
    name: 'apple_contacts_stats',
    description: 'Contact count and top companies by contact count.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
];

/** Handle a Contacts tool call. Returns null if tool name not recognized. */
export function handleContactsTool(name: string, args: Record<string, unknown>): ToolResult | null {
  return guard(log, () => {
    switch (name) {
      case 'apple_contacts_search':
        return handleSearch(args);
      case 'apple_contacts_get':
        return handleGet(args);
      case 'apple_contacts_recent':
        return handleRecent(args);
      case 'apple_contacts_company':
        return handleCompany(args);
      case 'apple_contacts_stats':
        return handleStats();
      default:
        return null;
    }
  });
}

// --- Tool handlers ---

const SUMMARY_COLUMNS = `
        r.Z_PK AS pk,
        r.ZUNIQUEID AS uid,
        r.ZFIRSTNAME AS first_name,
        r.ZLASTNAME AS last_name,
        r.ZORGANIZATION AS organization,
        r.ZJOBTITLE AS job_title,
        r.ZMODIFICATIONDATE AS modified,
        r.ZSORTINGFIRSTNAME AS sort_first,
        r.ZSORTINGLASTNAME AS sort_last`;

const IS_CONTACT = '(r.ZFIRSTNAME IS NOT NULL OR r.ZLASTNAME IS NOT NULL OR r.ZORGANIZATION IS NOT NULL)';

function handleSearch(args: Record<string, unknown>) {
  const query = requireStr(args, 'query');
  const limit = intArg(args, 'limit', 20);
  const pattern = likePattern(query);

  const { rows, sources } = fromEachSource((db, source) => tag(source, db.prepare(`
      SELECT DISTINCT ${SUMMARY_COLUMNS}
      FROM ZABCDRECORD r
      LEFT JOIN ZABCDEMAILADDRESS e ON e.ZOWNER = r.Z_PK
      WHERE ${IS_CONTACT}
        AND (
          r.ZFIRSTNAME LIKE @p ESCAPE '\\'
          OR r.ZLASTNAME LIKE @p ESCAPE '\\'
          OR r.ZORGANIZATION LIKE @p ESCAPE '\\'
          OR e.ZADDRESS LIKE @p ESCAPE '\\'
          OR (COALESCE(r.ZFIRSTNAME, '') || ' ' || COALESCE(r.ZLASTNAME, '')) LIKE @p ESCAPE '\\'
        )
      ORDER BY r.ZSORTINGFIRSTNAME ASC, r.ZSORTINGLASTNAME ASC
      LIMIT @limit
    `).all({ p: pattern, limit }) as ContactRow[]));

  return ok(rows.sort(byName).slice(0, limit).map(formatContact(sources)));
}

function handleGet(args: Record<string, unknown>) {
  const raw = args.id;
  if (raw === undefined || raw === null || raw === '') throw new UserError('Missing required parameter: id');
  const id = String(raw);
  // "<row>@<store>" is the id of a record that has no identifier of its own.
  const inStore = /^(\d+)@(.+)$/.exec(id);
  // Older versions of this server handed out the bare row number as the id.
  const byRowNumber = inStore !== null || /^\d+$/.test(id);

  const sources = resolveContactSources();
  const searchIn = inStore ? sources.filter(s => s.id === inStore[2]) : byRowNumber ? sources.slice(0, 1) : sources;
  for (const source of searchIn) {
    const db = openDB(source.path);
    try {
      const row = db.prepare(`
        SELECT
          r.Z_PK AS pk,
          r.ZUNIQUEID AS uid,
          r.ZFIRSTNAME AS first_name,
          r.ZLASTNAME AS last_name,
          r.ZORGANIZATION AS organization,
          r.ZJOBTITLE AS job_title,
          r.ZDEPARTMENT AS department,
          r.ZNICKNAME AS nickname,
          r.ZTITLE AS prefix,
          r.ZSUFFIX AS suffix,
          r.ZBIRTHDAY AS birthday,
          r.ZCREATIONDATE AS created,
          r.ZMODIFICATIONDATE AS modified
        FROM ZABCDRECORD r
        WHERE ${byRowNumber ? 'r.Z_PK = ?' : 'r.ZUNIQUEID = ?'}
          AND ${IS_CONTACT}
      `).get(byRowNumber ? Number(inStore ? inStore[1] : id) : id) as ContactDetailRow | undefined;
      if (!row) continue;

      const emails = db.prepare(`
        SELECT ZADDRESS as address, ZLABEL as label
        FROM ZABCDEMAILADDRESS
        WHERE ZOWNER = ?
        ORDER BY ZORDERINGINDEX ASC
      `).all(row.pk) as Array<{ address: string | null; label: string | null }>;

      const phones = db.prepare(`
        SELECT ZFULLNUMBER as number, ZLABEL as label
        FROM ZABCDPHONENUMBER
        WHERE ZOWNER = ?
        ORDER BY ZORDERINGINDEX ASC
      `).all(row.pk) as Array<{ number: string | null; label: string | null }>;

      return ok({
        id: row.uid ?? `${row.pk}@${source.id}`,
        first_name: row.first_name || null,
        last_name: row.last_name || null,
        organization: row.organization || null,
        job_title: row.job_title || null,
        department: row.department || null,
        nickname: row.nickname || null,
        prefix: row.prefix || null,
        suffix: row.suffix || null,
        birthday: row.birthday != null ? formatBirthday(row.birthday) : null,
        created: row.created != null ? coreDataToISO(row.created) : null,
        modified: row.modified != null ? coreDataToISO(row.modified) : null,
        ...(sources.length > 1 && source.kind ? { source: source.kind } : {}),
        emails: emails
          .filter(e => e.address)
          .map(e => ({ address: e.address, label: cleanLabel(e.label) })),
        phones: phones
          .filter(p => p.number)
          .map(p => ({ number: p.number, label: cleanLabel(p.label) })),
      });
    } finally {
      db.close();
    }
  }
  return err(`Contact not found with id: ${id}`);
}

function handleRecent(args: Record<string, unknown>) {
  const count = intArg(args, 'count', 20);

  const { rows, sources } = fromEachSource((db, source) => tag(source, db.prepare(`
      SELECT ${SUMMARY_COLUMNS}
      FROM ZABCDRECORD r
      WHERE ${IS_CONTACT}
      ORDER BY r.ZMODIFICATIONDATE DESC
      LIMIT ?
    `).all(count) as ContactRow[]));

  rows.sort((a, b) => (b.modified ?? -Infinity) - (a.modified ?? -Infinity));
  return ok(rows.slice(0, count).map(formatContact(sources)));
}

function handleCompany(args: Record<string, unknown>) {
  const company = requireStr(args, 'company');
  const limit = intArg(args, 'limit', 50);

  const { rows, sources } = fromEachSource((db, source) => tag(source, db.prepare(`
      SELECT ${SUMMARY_COLUMNS}
      FROM ZABCDRECORD r
      WHERE r.ZORGANIZATION LIKE ? ESCAPE '\\'
      ORDER BY r.ZSORTINGFIRSTNAME ASC, r.ZSORTINGLASTNAME ASC
      LIMIT ?
    `).all(likePattern(company), limit) as ContactRow[]));

  return ok(rows.sort(byName).slice(0, limit).map(formatContact(sources)));
}

function handleStats() {
  interface SourceStats {
    source: ContactSource;
    total: number;
    companies: Array<{ company: string; count: number }>;
    earliest: number | null;
    latest: number | null;
  }

  const { rows: perSource } = fromEachSource<SourceStats>((db, source) => {
    const totals = db.prepare(`
      SELECT COUNT(*) AS total, MIN(r.ZCREATIONDATE) AS earliest, MAX(r.ZMODIFICATIONDATE) AS latest
      FROM ZABCDRECORD r
      WHERE ${IS_CONTACT}
    `).get() as { total: number; earliest: number | null; latest: number | null };

    const companies = db.prepare(`
      SELECT r.ZORGANIZATION AS company, COUNT(*) AS count
      FROM ZABCDRECORD r
      WHERE r.ZORGANIZATION IS NOT NULL AND r.ZORGANIZATION != ''
      GROUP BY r.ZORGANIZATION
    `).all() as Array<{ company: string; count: number }>;

    return [{ source, total: totals.total, companies, earliest: totals.earliest, latest: totals.latest }];
  });

  const companyCounts = new Map<string, number>();
  for (const s of perSource) {
    for (const c of s.companies) companyCounts.set(c.company, (companyCounts.get(c.company) ?? 0) + c.count);
  }
  const topCompanies = [...companyCounts.entries()]
    .map(([company, count]) => ({ company, count }))
    .sort((a, b) => b.count - a.count || a.company.localeCompare(b.company))
    .slice(0, 20);

  const earliest = perSource.map(s => s.earliest).filter((v): v is number => v != null);
  const latest = perSource.map(s => s.latest).filter((v): v is number => v != null);

  return ok({
    total_contacts: perSource.reduce((sum, s) => sum + s.total, 0),
    top_companies: topCompanies,
    date_range: {
      earliest_created: earliest.length ? coreDataToISO(Math.min(...earliest)) : null,
      latest_modified: latest.length ? coreDataToISO(Math.max(...latest)) : null,
    },
    sources: perSource.map(s => ({ source: s.source.kind ?? s.source.id, contacts: s.total })),
  });
}

// --- Helpers ---

interface ContactRow {
  pk: number;
  uid: string | null;
  first_name: string | null;
  last_name: string | null;
  organization: string | null;
  job_title: string | null;
  modified: number | null;
  sort_first: string | null;
  sort_last: string | null;
  source?: ContactSource;
}

interface ContactDetailRow extends ContactRow {
  department: string | null;
  nickname: string | null;
  prefix: string | null;
  suffix: string | null;
  birthday: number | null;
  created: number | null;
}

function tag(source: ContactSource, rows: ContactRow[]): ContactRow[] {
  for (const row of rows) row.source = source;
  return rows;
}

function byName(a: ContactRow, b: ContactRow): number {
  const cmp = (x: string | null, y: string | null) => (x ?? '') < (y ?? '') ? -1 : (x ?? '') > (y ?? '') ? 1 : 0;
  return cmp(a.sort_first, b.sort_first) || cmp(a.sort_last, b.sort_last);
}

function formatContact(sources: ContactSource[]) {
  return (row: ContactRow) => {
    const nameParts = [row.first_name, row.last_name].filter(Boolean);
    return {
      // The contact's own identifier: unique across accounts, unlike a row number.
      id: row.uid ?? `${row.pk}@${row.source?.id ?? 'local'}`,
      name: nameParts.length > 0 ? nameParts.join(' ') : row.organization || '(unnamed)',
      organization: row.organization || null,
      job_title: row.job_title || null,
      modified: row.modified != null ? coreDataToISO(row.modified) : null,
      ...(sources.length > 1 && row.source?.kind ? { source: row.source.kind } : {}),
    };
  };
}

/**
 * Birthdays are stored as noon UTC on the day, and a birthday saved without a
 * year uses 1604. Return the date alone: YYYY-MM-DD, or --MM-DD with no year.
 */
export function formatBirthday(timestamp: number): string {
  const date = coreDataToDate(timestamp);
  const monthDay = `${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  const year = date.getUTCFullYear();
  return year === 1604 ? `--${monthDay}` : `${String(year).padStart(4, '0')}-${monthDay}`;
}

/** Clean up Apple's internal label format (e.g. "_$!<Work>!$_" → "Work") */
function cleanLabel(label: string | null): string {
  if (!label) return 'other';
  const match = label.match(/_\$!<(.+?)>!\$_/);
  return match ? match[1].toLowerCase() : label.toLowerCase();
}
