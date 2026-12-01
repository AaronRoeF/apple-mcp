import type Database from 'better-sqlite3';
import { openDB, columnsOf, hasTable } from './utils/sqlite.js';
import { expandHome, pathState, FULL_DISK_ACCESS_HINT } from './utils/paths.js';
import {
  coreDataToDate,
  dateToCoreData,
  parseDateArg,
  startOfLocalDay,
  localDateString,
  localISOString,
} from './utils/dates.js';
import { intArg, requireStr, likePattern } from './utils/args.js';
import { ok, guard, UserError, type ToolResult } from './utils/result.js';

/**
 * Where Calendar keeps its SQLite store. macOS 14 (Sonoma) moved it into a
 * group container; earlier releases keep it under ~/Library/Calendars.
 */
const CALENDAR_DB_CANDIDATES = [
  '~/Library/Group Containers/group.com.apple.calendar/Calendar.sqlitedb',
  '~/Library/Calendars/Calendar.sqlitedb',
];

const DAY_SECONDS = 86400;

const log = (...args: unknown[]) => console.error('[apple-calendar]', ...args);

function openCalendarDB(): Database.Database {
  const states = CALENDAR_DB_CANDIDATES.map(candidate => pathState(expandHome(candidate)));
  const path = CALENDAR_DB_CANDIDATES[states.indexOf('present')];
  if (!path) {
    if (states.includes('denied')) {
      throw new Error(`Cannot read the Apple Calendar database. ${FULL_DISK_ACCESS_HINT}`);
    }
    throw new Error(
      'Apple Calendar database not found. Checked:\n' +
      CALENDAR_DB_CANDIDATES.map(p => `  - ${p}`).join('\n') +
      '\n\nOpen the Calendar app once so it creates its database, then try again.'
    );
  }
  const db = openDB(path);
  if (!hasTable(db, 'CalendarItem') || !hasTable(db, 'Calendar')) {
    db.close();
    throw new Error(`Unsupported Calendar database layout at ${path} (no CalendarItem table).`);
  }
  return db;
}

/** Tool definitions for Apple Calendar */
export const calendarTools = [
  {
    name: 'apple_calendar_today',
    description: "Get today's events across all calendars, including recurring events and multi-day events already in progress. Times are local, with a UTC offset; all-day events use plain dates.",
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'apple_calendar_range',
    description: 'Get events in a date range, with recurring events expanded. A plain date (2025-03-01) means that whole day in local time; end_date is inclusive.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        start_date: { type: 'string', description: 'Start date (ISO 8601, e.g. 2025-03-01 or 2025-03-01T09:00)' },
        end_date: { type: 'string', description: 'End date (ISO 8601, e.g. 2025-03-31). A plain date includes that whole day.' },
        limit: { type: 'number', description: 'Max events (default 200)' },
      },
      required: ['start_date', 'end_date'],
    },
  },
  {
    name: 'apple_calendar_calendars',
    description: 'List all calendars with the account each belongs to.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'apple_calendar_search',
    description: 'Search events by title, closest to today first. A recurring event appears once, with its first date and its next occurrence.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keyword for event title' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'apple_calendar_upcoming',
    description: 'Get next N upcoming events from now, with recurring events expanded.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        count: { type: 'number', description: 'Number of upcoming events (default 10)' },
      },
    },
  },
];

/** Handle a Calendar tool call. Returns null if tool name not recognized. */
export function handleCalendarTool(name: string, args: Record<string, unknown>): ToolResult | null {
  return guard(log, () => {
    switch (name) {
      case 'apple_calendar_today':
        return handleToday();
      case 'apple_calendar_range':
        return handleRange(args);
      case 'apple_calendar_calendars':
        return handleCalendars();
      case 'apple_calendar_search':
        return handleSearch(args);
      case 'apple_calendar_upcoming':
        return handleUpcoming(args);
      default:
        return null;
    }
  });
}

// --- Tool handlers ---

function handleToday() {
  const now = new Date();
  const start = startOfLocalDay(now);
  const end = startOfLocalDay(now, 1);
  const db = openCalendarDB();
  try {
    return ok(eventsBetween(db, start, end, 500).map(formatOccurrence));
  } finally {
    db.close();
  }
}

function handleRange(args: Record<string, unknown>) {
  const start = parseDateArg(requireStr(args, 'start_date'));
  const end = parseDateArg(requireStr(args, 'end_date'));
  if (!start) throw new UserError('Invalid start_date — use ISO 8601 format (e.g. 2025-03-01)');
  if (!end) throw new UserError('Invalid end_date — use ISO 8601 format (e.g. 2025-03-31)');

  // A plain end date means "through the end of that day".
  const endExclusive = end.dateOnly ? startOfLocalDay(end.date, 1) : end.date;
  if (endExclusive.getTime() <= start.date.getTime()) {
    throw new UserError('end_date must be after start_date.');
  }

  const limit = intArg(args, 'limit', 200, { max: 2000 });
  const db = openCalendarDB();
  try {
    return ok(eventsBetween(db, start.date, endExclusive, limit).map(formatOccurrence));
  } finally {
    db.close();
  }
}

function handleCalendars() {
  const db = openCalendarDB();
  try {
    const withStore = hasTable(db, 'Store');
    const rows = db.prepare(`
      SELECT
        c.ROWID AS id,
        c.title AS name,
        c.color AS color,
        ${withStore ? 's.name' : 'NULL'} AS account
      FROM Calendar c
      ${withStore ? 'LEFT JOIN Store s ON s.ROWID = c.store_id' : ''}
      WHERE c.title IS NOT NULL
        ${withStore ? 'AND COALESCE(s.disabled, 0) = 0' : ''}
      ORDER BY account ASC, c.title ASC
    `).all() as Array<{ id: number; name: string; color: string | null; account: string | null }>;

    return ok(rows);
  } finally {
    db.close();
  }
}

function handleSearch(args: Record<string, unknown>) {
  const query = requireStr(args, 'query');
  const limit = intArg(args, 'limit', 20);

  const db = openCalendarDB();
  try {
    const q = eventQueryParts(db);
    const nextStart = hasTable(db, 'OccurrenceCache')
      ? `(SELECT MIN(COALESCE(o.occurrence_start_date, o.occurrence_date))
            FROM OccurrenceCache o
           WHERE o.event_id = ci.ROWID
             AND COALESCE(o.occurrence_start_date, o.occurrence_date) >= @now)`
      : 'NULL';

    const rows = db.prepare(`
      SELECT ${q.columns},
        ci.start_date AS occ_start,
        ci.end_date AS occ_end,
        ${nextStart} AS next_start
      FROM CalendarItem ci
      ${q.joins}
      WHERE ci.summary LIKE @pattern ESCAPE '\\'
        AND ${q.visible}
      ORDER BY ABS(COALESCE(next_start, ci.start_date) - @now) ASC
      LIMIT @limit
    `).all({ pattern: likePattern(query), now: dateToCoreData(new Date()), limit }) as Array<EventRow & { next_start: number | null }>;

    return ok(rows.map(row => {
      const event = formatOccurrence(fromItem(row));
      if (row.has_recurrences !== 1 || row.next_start == null) return event;
      const next = coreDataToDate(row.next_start);
      return { ...event, next_occurrence: row.all_day === 1 ? localDateString(next) : localISOString(next) };
    }));
  } finally {
    db.close();
  }
}

function handleUpcoming(args: Record<string, unknown>) {
  const count = intArg(args, 'count', 10);
  const now = new Date();
  const nowCD = dateToCoreData(now);

  const db = openCalendarDB();
  try {
    const q = eventQueryParts(db);
    const window = occurrenceWindow(db);
    const found: Occurrence[] = [];

    if (window && nowCD < window.end) {
      const rows = db.prepare(`
        SELECT ${q.columns},
          COALESCE(o.occurrence_start_date, o.occurrence_date) AS occ_start,
          MAX(o.occurrence_end_date) AS occ_end
        FROM OccurrenceCache o
        JOIN CalendarItem ci ON ci.ROWID = o.event_id
        ${q.joins}
        WHERE o.day >= @dayFloor
          AND COALESCE(o.occurrence_start_date, o.occurrence_date) >= @now
          AND ${q.visible}
        GROUP BY ci.ROWID, occ_start
        ORDER BY occ_start ASC, ci.ROWID ASC
        LIMIT @limit
      `).all({ dayFloor: nowCD - 2 * DAY_SECONDS, now: nowCD, limit: count }) as EventRow[];
      found.push(...rows.map(fromCache));
    }

    // Past the end of the occurrence cache (or without one), fall back to the
    // events' own start dates. Recurring events are not expanded there.
    if (found.length < count) {
      const from = window ? Math.max(nowCD, window.end) : nowCD;
      const rows = db.prepare(`
        SELECT ${q.columns}, ci.start_date AS occ_start, ci.end_date AS occ_end
        FROM CalendarItem ci
        ${q.joins}
        WHERE ci.start_date >= @from - ${DAY_SECONDS}
          AND ${q.visible}
        ORDER BY ci.start_date ASC
        LIMIT @limit
      `).all({ from, limit: count + 50 }) as EventRow[];
      const cutoff = coreDataToDate(from).getTime();
      found.push(...rows.map(fromItem).filter(o => o.start.getTime() >= cutoff));
    }

    return ok(uniqueOccurrences(found).slice(0, count).map(formatOccurrence));
  } finally {
    db.close();
  }
}

// --- Queries ---

interface EventRow {
  id: number;
  title: string | null;
  notes: string | null;
  all_day: number | null;
  has_recurrences: number | null;
  url: string | null;
  calendar_name: string | null;
  loc_title: string | null;
  loc_address: string | null;
  occ_start: number | null;
  occ_end: number | null;
}

/** One concrete occurrence of an event, with real start/end instants. */
interface Occurrence {
  row: EventRow;
  start: Date;
  end: Date | null;
}

/** SELECT list, joins, and visibility filter shared by every event query. */
function eventQueryParts(db: Database.Database) {
  const itemCols = columnsOf(db, 'CalendarItem');
  const withLocation = itemCols.has('location_id') && hasTable(db, 'Location');
  const withStore = hasTable(db, 'Store') && columnsOf(db, 'Store').has('disabled');

  const columns = `
        ci.ROWID AS id,
        ci.summary AS title,
        ci.description AS notes,
        ci.all_day AS all_day,
        ci.has_recurrences AS has_recurrences,
        ci.url AS url,
        c.title AS calendar_name,
        ${withLocation ? 'l.title' : 'NULL'} AS loc_title,
        ${withLocation ? 'l.address' : 'NULL'} AS loc_address`;

  const joins = `
      LEFT JOIN Calendar c ON c.ROWID = ci.calendar_id
      ${withStore ? 'LEFT JOIN Store s ON s.ROWID = c.store_id' : ''}
      ${withLocation ? 'LEFT JOIN Location l ON l.ROWID = ci.location_id' : ''}`;

  // Skip hidden items, cancelled events (status 3, as in EventKit's
  // EKEventStatus), calendars of a disabled account, and — where the store
  // mixes them in — reminders.
  const visible = [
    withStore ? 'COALESCE(s.disabled, 0) = 0' : '1',
    itemCols.has('hidden') ? 'COALESCE(ci.hidden, 0) = 0' : '1',
    itemCols.has('status') ? 'COALESCE(ci.status, 0) != 3' : '1',
    itemCols.has('entity_type') ? '(ci.entity_type IS NULL OR ci.entity_type = 2)' : '1',
  ].join(' AND ');

  return { columns, joins, visible };
}

/**
 * The span covered by Calendar's OccurrenceCache — its own pre-expanded table
 * of every occurrence of every event, recurring ones included. Null when the
 * store has no usable cache.
 */
function occurrenceWindow(db: Database.Database): { start: number; end: number } | null {
  if (!hasTable(db, 'OccurrenceCache') || !hasTable(db, '_SqliteDatabaseProperties')) return null;
  const rows = db.prepare(
    `SELECT key, value FROM _SqliteDatabaseProperties WHERE key IN ('OccurrenceCacheStart', 'OccurrenceCacheEnd')`
  ).all() as Array<{ key: string; value: string | number | null }>;
  const props = new Map(rows.map(r => [r.key, Number(r.value)]));
  const start = props.get('OccurrenceCacheStart');
  const end = props.get('OccurrenceCacheEnd');
  if (start == null || end == null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

/**
 * Every occurrence overlapping [start, end), soonest first.
 *
 * Inside the occurrence-cache window this reads the cache, so repeating
 * events show up on each day they occur and a multi-day event shows up on
 * every day it spans. Outside the window it falls back to each event's own
 * start date, where repeating events appear only at their first occurrence.
 */
function eventsBetween(db: Database.Database, start: Date, end: Date, limit: number): Occurrence[] {
  const s = dateToCoreData(start);
  const e = dateToCoreData(end);
  const q = eventQueryParts(db);
  const window = occurrenceWindow(db);
  const found: Occurrence[] = [];

  if (window && s < window.end && e > window.start) {
    // The cache holds one row per day an occurrence touches. For the first
    // day occurrence_date is the real start; for later days it is that day's
    // start and occurrence_start_date carries the real one. Grouping on the
    // real start folds those rows back into a single occurrence.
    const rows = db.prepare(`
      SELECT ${q.columns},
        COALESCE(o.occurrence_start_date, o.occurrence_date) AS occ_start,
        MAX(o.occurrence_end_date) AS occ_end
      FROM OccurrenceCache o
      JOIN CalendarItem ci ON ci.ROWID = o.event_id
      ${q.joins}
      WHERE o.day >= @dayFloor AND o.day < @dayCeil
        AND o.occurrence_date < @end
        AND (o.occurrence_date >= @start OR o.occurrence_end_date > @start)
        AND ${q.visible}
      GROUP BY ci.ROWID, occ_start
      ORDER BY occ_start ASC, ci.ROWID ASC
      LIMIT @limit
    `).all({ dayFloor: s - 2 * DAY_SECONDS, dayCeil: e + DAY_SECONDS, start: s, end: e, limit }) as EventRow[];
    found.push(...rows.map(fromCache));
  }

  if (!window || s < window.start || e > window.end) {
    if (window) log('Range extends beyond the occurrence cache; repeating events are not expanded there.');
    const outsideWindow = window ? 'AND (ci.start_date < @winStart OR ci.start_date >= @winEnd)' : '';
    const rows = db.prepare(`
      SELECT ${q.columns}, ci.start_date AS occ_start, ci.end_date AS occ_end
      FROM CalendarItem ci
      ${q.joins}
      WHERE ci.start_date < @end + ${DAY_SECONDS}
        AND COALESCE(ci.end_date, ci.start_date) > @start - ${DAY_SECONDS}
        ${outsideWindow}
        AND ${q.visible}
      ORDER BY ci.start_date ASC
      LIMIT @limit
    `).all({
      start: s,
      end: e,
      limit: limit + 100,
      ...(window ? { winStart: window.start, winEnd: window.end } : {}),
    }) as EventRow[];

    // The SQL bounds are a day loose because all-day events are stored in
    // "floating" time; apply the exact overlap test once they are normalized.
    const startMs = start.getTime();
    const endMs = end.getTime();
    found.push(...rows.map(fromItem).filter(o => {
      const oStart = o.start.getTime();
      const oEnd = o.end ? o.end.getTime() : oStart;
      return oStart < endMs && (oStart >= startMs || oEnd > startMs);
    }));
  }

  return uniqueOccurrences(found).slice(0, limit);
}

/** A row from OccurrenceCache: start and end are already real instants. */
function fromCache(row: EventRow): Occurrence {
  return {
    row,
    start: coreDataToDate(row.occ_start ?? 0),
    end: row.occ_end != null ? coreDataToDate(row.occ_end) : null,
  };
}

/**
 * A row straight from CalendarItem. All-day events are stored in "floating"
 * time — midnight UTC stands for midnight wherever the user is — so their UTC
 * calendar fields are re-read as local ones.
 */
function fromItem(row: EventRow): Occurrence {
  const toDate = (timestamp: number): Date => {
    const date = coreDataToDate(timestamp);
    if (row.all_day !== 1) return date;
    return new Date(
      date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(),
      date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(),
    );
  };
  return {
    row,
    start: toDate(row.occ_start ?? 0),
    end: row.occ_end != null ? toDate(row.occ_end) : null,
  };
}

function sortOccurrences(list: Occurrence[]): Occurrence[] {
  return list.sort((a, b) => a.start.getTime() - b.start.getTime() || a.row.id - b.row.id);
}

/**
 * Sorted, with repeats removed. An event that straddles the edge of the
 * occurrence cache is found once in the cache and once by the fallback.
 */
function uniqueOccurrences(list: Occurrence[]): Occurrence[] {
  const seen = new Set<string>();
  return sortOccurrences(list).filter(o => {
    const key = `${o.row.id}:${o.start.getTime()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatOccurrence({ row, start, end }: Occurrence) {
  const allDay = row.all_day === 1;
  const show = (date: Date) => (allDay ? localDateString(date) : localISOString(date));
  return {
    id: row.id,
    title: row.title || '(untitled)',
    start: show(start),
    end: end ? show(end) : null,
    all_day: allDay,
    location: row.loc_title || row.loc_address || null,
    notes: row.notes || null,
    calendar: row.calendar_name || '(unknown)',
    recurring: row.has_recurrences === 1,
    ...(row.url ? { url: row.url } : {}),
  };
}
