/**
 * CoreData / NSDate epoch starts at 2001-01-01T00:00:00Z.
 * Unix epoch starts at 1970-01-01T00:00:00Z.
 * The offset is the number of seconds between them.
 */
export const CORE_DATA_EPOCH_OFFSET = 978307200;

/** Convert a CoreData timestamp to a Unix timestamp (seconds). */
export function coreDataToUnix(timestamp: number): number {
  return timestamp + CORE_DATA_EPOCH_OFFSET;
}

/** Convert a CoreData timestamp to an ISO 8601 string. */
export function coreDataToISO(timestamp: number): string {
  return new Date(coreDataToUnix(timestamp) * 1000).toISOString();
}

/** Convert a CoreData timestamp to a Date. */
export function coreDataToDate(timestamp: number): Date {
  return new Date(coreDataToUnix(timestamp) * 1000);
}

/** Convert a Unix timestamp (seconds) to a CoreData timestamp. */
export function unixToCoreData(timestamp: number): number {
  return timestamp - CORE_DATA_EPOCH_OFFSET;
}

/** Convert a Date to a CoreData timestamp. */
export function dateToCoreData(date: Date): number {
  return unixToCoreData(date.getTime() / 1000);
}

const pad = (n: number, width = 2) => String(Math.abs(n)).padStart(width, '0');

/** Local calendar date of a Date, as YYYY-MM-DD. */
export function localDateString(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Local time of a Date as ISO 8601 with a UTC offset, e.g. 2026-03-01T09:30:00-08:00. */
export function localISOString(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  return (
    `${localDateString(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.trunc(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`
  );
}

/**
 * The start of a Date's local day, or of the day `offsetDays` away.
 *
 * Built from calendar fields each time. Where daylight saving starts at
 * midnight (Beirut, Cairo, Santiago, Havana) that day begins at 01:00, and
 * stepping from it with setDate() would carry the 01:00 into every later day.
 */
export function startOfLocalDay(date: Date, offsetDays = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offsetDays);
}

/** The same local wall-clock time `days` later (DST-safe, unlike adding 86400 s). */
export function addLocalDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

export interface ParsedDate {
  date: Date;
  /** True when the input named a calendar day with no time of day. */
  dateOnly: boolean;
}

/**
 * Parse a user-supplied date.
 *
 * A bare "YYYY-MM-DD" means that day in the user's own timezone. JavaScript's
 * Date parses that form as UTC midnight, which lands on the previous day
 * anywhere west of Greenwich — so it is handled here explicitly. Anything else
 * is left to Date, which reads zone-less date-times as local time.
 *
 * Returns null if the value is not a valid date.
 */
export function parseDateArg(value: string): ParsedDate | null {
  const trimmed = value.trim();
  // A year or a year and month names no day; Date would read it as UTC.
  if (/^\d{4}([-/]\d{1,2})?$/.test(trimmed)) return null;
  // A date with a zone but no time ("2026-12-01Z") is read as UTC midnight too.
  if (/^\d{4}-\d{2}-\d{2}(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) return null;

  const dayMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(trimmed);
  if (dayMatch) {
    const [year, month, day] = [Number(dayMatch[1]), Number(dayMatch[2]), Number(dayMatch[3])];
    const date = new Date(year, month - 1, day);
    // Reject impossible days (e.g. 2026-02-31), which Date silently rolls over.
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return { date, dateOnly: true };
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  // "March 1, 2026" names a day just as "2026-03-01" does: no clock time in it.
  const hasTime = /\d{1,2}:\d{2}|T\d/i.test(trimmed);
  return { date: hasTime ? date : startOfLocalDay(date), dateOnly: !hasTime };
}
