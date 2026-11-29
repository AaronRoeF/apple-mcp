import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleCalendarTool } from '../dist/calendar.js';
import { localDateString, localISOString } from '../dist/utils/dates.js';
import { makeHome, makeDB, call, cd, day } from './helpers.mjs';

const MODERN_PATH = 'Library/Group Containers/group.com.apple.calendar/Calendar.sqlitedb';
const LEGACY_PATH = 'Library/Calendars/Calendar.sqlitedb';

/** All-day events are stored in floating time: midnight UTC of the local date. */
const floating = (date, h = 0, m = 0, s = 0) => cd(new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), h, m, s)));

/**
 * Build a Calendar store shaped like the real one: events in CalendarItem,
 * one OccurrenceCache row per day each occurrence touches.
 */
function buildCalendar(home, path = MODERN_PATH) {
  return makeDB(home, path, db => {
    db.exec(`
      CREATE TABLE Store (ROWID INTEGER PRIMARY KEY, name TEXT, disabled INTEGER);
      CREATE TABLE Calendar (ROWID INTEGER PRIMARY KEY, store_id INTEGER, title TEXT, color TEXT);
      CREATE TABLE Location (ROWID INTEGER PRIMARY KEY, title TEXT, address TEXT);
      CREATE TABLE CalendarItem (
        ROWID INTEGER PRIMARY KEY, summary TEXT, description TEXT, location_id INTEGER,
        start_date REAL, end_date REAL, all_day INTEGER, calendar_id INTEGER,
        status INTEGER, hidden INTEGER, has_recurrences INTEGER, entity_type INTEGER, url TEXT);
      CREATE TABLE OccurrenceCache (
        day REAL, event_id INTEGER, calendar_id INTEGER, store_id INTEGER,
        occurrence_date REAL, occurrence_start_date REAL, occurrence_end_date REAL);
      CREATE TABLE _SqliteDatabaseProperties (key TEXT, value TEXT);
    `);
    db.prepare(`INSERT INTO Store VALUES (1, 'iCloud', 0), (2, 'Old account', 1)`).run();
    db.prepare(`INSERT INTO Calendar VALUES (1, 1, 'Home', '#FF0000'), (2, 1, 'Work', NULL), (3, 2, 'Disabled', NULL)`).run();
    db.prepare(`INSERT INTO Location VALUES (1, 'Room 4', '1 Main St')`).run();
    db.prepare(`INSERT INTO _SqliteDatabaseProperties VALUES ('OccurrenceCacheStart', ?), ('OccurrenceCacheEnd', ?)`)
      .run(String(cd(day(-365))), String(cd(day(365))));

    const item = db.prepare(`INSERT INTO CalendarItem
      (ROWID, summary, description, location_id, start_date, end_date, all_day, calendar_id, status, hidden, has_recurrences, entity_type, url)
      VALUES (@id, @summary, @description, @location, @start, @end, @allDay, @calendar, @status, @hidden, @recurring, 2, @url)`);
    const occ = db.prepare(`INSERT INTO OccurrenceCache VALUES (@day, @event, 1, 1, @date, @start, @end)`);
    const add = (id, summary, start, end, extra = {}) => item.run({
      id, summary, start, end, description: null, location: null, allDay: 0, calendar: 1,
      status: 1, hidden: 0, recurring: 0, url: null, ...extra,
    });

    // 1: a plain meeting today, 10:00-11:00.
    add(1, 'Standup', cd(day(0, 10)), cd(day(0, 11)), { location: 1, description: 'Bring notes', calendar: 2 });
    occ.run({ day: cd(day(0)), event: 1, date: cd(day(0, 10)), start: null, end: cd(day(0, 11)) });

    // 2: a weekly series that began 70 days ago; the cache holds each occurrence.
    add(2, 'Weekly 50% sync', cd(day(-70, 14)), cd(day(-70, 15)), { recurring: 1 });
    for (const offset of [-7, 0, 7]) {
      occ.run({ day: cd(day(offset)), event: 2, date: cd(day(offset, 14)), start: null, end: cd(day(offset, 15)) });
    }

    // 3: an all-day trip from yesterday through tomorrow — one cache row per day.
    add(3, 'Trip', floating(day(-1)), floating(day(1), 23, 59, 59), { allDay: 1 });
    const tripEnd = new Date(day(2).getTime() - 1000);
    occ.run({ day: cd(day(-1)), event: 3, date: cd(day(-1)), start: null, end: cd(tripEnd) });
    occ.run({ day: cd(day(0)), event: 3, date: cd(day(0)), start: cd(day(-1)), end: cd(tripEnd) });
    occ.run({ day: cd(day(1)), event: 3, date: cd(day(1)), start: cd(day(-1)), end: cd(tripEnd) });

    // 4 and 5: cancelled and hidden events today must not appear.
    add(4, 'Cancelled', cd(day(0, 12)), cd(day(0, 13)), { status: 3 });
    occ.run({ day: cd(day(0)), event: 4, date: cd(day(0, 12)), start: null, end: cd(day(0, 13)) });
    add(5, 'Hidden', cd(day(0, 12)), cd(day(0, 13)), { hidden: 1 });
    occ.run({ day: cd(day(0)), event: 5, date: cd(day(0, 12)), start: null, end: cd(day(0, 13)) });

    // 6: tomorrow at 09:00.
    add(6, 'Dentist', cd(day(1, 9)), cd(day(1, 9, 30)), { url: 'https://example.com/appt' });
    occ.run({ day: cd(day(1)), event: 6, date: cd(day(1, 9)), start: null, end: cd(day(1, 9, 30)) });

    // 7: ended exactly at midnight this morning — not one of today's events.
    add(7, 'Late party', cd(day(-1, 22)), cd(day(0)));
    occ.run({ day: cd(day(-1)), event: 7, date: cd(day(-1, 22)), start: null, end: cd(day(0)) });

    // 10: on a calendar whose account is disabled — hidden, like the calendar itself.
    add(10, 'Old account event', cd(day(0, 16)), cd(day(0, 17)), { calendar: 3 });
    occ.run({ day: cd(day(0)), event: 10, date: cd(day(0, 16)), start: null, end: cd(day(0, 17)) });

    // 11: a conference that began before the occurrence cache and runs into it.
    // Its rows inside the window and its own start date both match a range
    // that straddles the edge.
    add(11, 'Edge conference', cd(day(-366, 9)), cd(day(-364, 17)));
    occ.run({ day: cd(day(-365)), event: 11, date: cd(day(-365)), start: cd(day(-366, 9)), end: cd(day(-364, 17)) });
    occ.run({ day: cd(day(-364)), event: 11, date: cd(day(-364)), start: cd(day(-366, 9)), end: cd(day(-364, 17)) });

    // 12: a repeating two-day offsite, one occurrence under way now and one next week.
    add(12, 'Offsite', cd(day(-30, 0)), cd(day(-29, 23, 59)), { recurring: 1 });
    occ.run({ day: cd(day(-1)), event: 12, date: cd(day(-1)), start: null, end: cd(day(0, 23, 59)) });
    occ.run({ day: cd(day(0)), event: 12, date: cd(day(0)), start: cd(day(-1)), end: cd(day(0, 23, 59)) });
    occ.run({ day: cd(day(6)), event: 12, date: cd(day(6)), start: null, end: cd(day(7, 23, 59)) });

    // 8 and 9: long before the occurrence cache begins.
    add(8, 'Ancient meeting', cd(day(-2000, 10)), cd(day(-2000, 11)));
    add(9, 'Ancient holiday', floating(day(-2000)), floating(day(-2000), 23, 59, 59), { allDay: 1 });
  });
}

test('today: timed, recurring and in-progress multi-day events; no cancelled or hidden ones', t => {
  buildCalendar(makeHome(t));
  const events = call(handleCalendarTool, 'apple_calendar_today');

  assert.deepEqual(events.map(e => e.title), ['Trip', 'Offsite', 'Standup', 'Weekly 50% sync']);

  const [trip, , standup, weekly] = events;
  assert.deepEqual(
    { start: trip.start, end: trip.end, all_day: trip.all_day },
    { start: localDateString(day(-1)), end: localDateString(day(1)), all_day: true },
  );
  assert.deepEqual(standup, {
    id: 1, title: 'Standup', start: localISOString(day(0, 10)), end: localISOString(day(0, 11)), all_day: false,
    location: 'Room 4', notes: 'Bring notes', calendar: 'Work', recurring: false,
  });
  // The series started 70 days ago; today's occurrence carries today's date.
  assert.equal(weekly.start, localISOString(day(0, 14)));
  assert.equal(weekly.recurring, true);
});

test('range: a plain date covers the whole local day, end inclusive', t => {
  buildCalendar(makeHome(t));
  const range = (start, end, extra = {}) =>
    call(handleCalendarTool, 'apple_calendar_range', { start_date: start, end_date: end, ...extra });

  const tomorrow = localDateString(day(1));
  assert.deepEqual(range(tomorrow, tomorrow).map(e => e.title), ['Trip', 'Dentist']);
  assert.equal(range(tomorrow, tomorrow)[1].url, 'https://example.com/appt');

  const lastWeek = range(localDateString(day(-7)), localDateString(day(-7)));
  assert.deepEqual(lastWeek.map(e => [e.title, e.start]), [['Weekly 50% sync', localISOString(day(-7, 14))]]);

  // A date-time bound is exact, not widened to the day.
  const morning = range(localISOString(day(0, 9)), localISOString(day(0, 10, 30)));
  assert.deepEqual(morning.map(e => e.title), ['Trip', 'Offsite', 'Standup']);

  assert.equal(range(localDateString(day(-1)), tomorrow, { limit: 2 }).length, 2);
  assert.match(range('garbage', tomorrow).error, /Invalid start_date/);
  assert.match(range(tomorrow, localDateString(day(-3))).error, /must be after/);
  // Unpadded and slash dates are whole days too.
  const d = day(1);
  const loose = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  assert.deepEqual(range(loose, loose).map(e => e.title), ['Trip', 'Dentist']);
  assert.deepEqual(range(tomorrow, loose.replace(/-/g, '/')).map(e => e.title), ['Trip', 'Dentist']);
  assert.match(call(handleCalendarTool, 'apple_calendar_range', { start_date: tomorrow }).error, /Missing required parameter: end_date/);
});

test('range outside the occurrence cache falls back to the events themselves', t => {
  buildCalendar(makeHome(t));
  const old = localDateString(day(-2000));
  const events = call(handleCalendarTool, 'apple_calendar_range', { start_date: old, end_date: old });
  assert.deepEqual(events.map(e => [e.title, e.start, e.all_day]), [
    ['Ancient holiday', old, true],
    ['Ancient meeting', localISOString(day(-2000, 10)), false],
  ]);
  // The neighbouring day must not pick up the floating all-day event.
  const dayBefore = localDateString(day(-2001));
  assert.deepEqual(call(handleCalendarTool, 'apple_calendar_range', { start_date: dayBefore, end_date: dayBefore }), []);
});

test('upcoming: next occurrences from now, soonest first', t => {
  buildCalendar(makeHome(t));
  const events = call(handleCalendarTool, 'apple_calendar_upcoming', { count: 50 });
  const titles = events.map(e => e.title);
  assert.ok(!titles.includes('Trip'), 'an event already under way is not upcoming');
  assert.ok(!titles.includes('Cancelled') && !titles.includes('Hidden'));
  assert.ok(titles.includes('Dentist'));
  assert.equal(titles.filter(x => x === 'Weekly 50% sync').at(-1), 'Weekly 50% sync');
  const starts = events.map(e => new Date(e.start).getTime());
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
  assert.ok(starts.every(s => s >= Date.now() - 1000));
  assert.equal(call(handleCalendarTool, 'apple_calendar_upcoming', { count: 1 }).length, 1);
});

test('search: literal match, recurring events carry their next occurrence', t => {
  buildCalendar(makeHome(t));
  const hits = call(handleCalendarTool, 'apple_calendar_search', { query: '50%' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, 'Weekly 50% sync');
  assert.equal(hits[0].start, localISOString(day(-70, 14)));
  assert.ok(new Date(hits[0].next_occurrence).getTime() >= day(0, 14).getTime());

  // "%" and "_" are not wildcards.
  assert.deepEqual(call(handleCalendarTool, 'apple_calendar_search', { query: '5_%' }), []);
  assert.deepEqual(call(handleCalendarTool, 'apple_calendar_search', { query: 'cancel' }), []);
  // Closest to today first: the events from years ago come last.
  const byDistance = call(handleCalendarTool, 'apple_calendar_search', { query: 'e' }).map(e => e.title);
  assert.ok(byDistance.length > 2);
  assert.ok(byDistance.at(-1).startsWith('Ancient'));
  assert.ok(!byDistance[0].startsWith('Ancient'));
});

test('calendars: listed with their account, disabled accounts left out', t => {
  buildCalendar(makeHome(t));
  assert.deepEqual(call(handleCalendarTool, 'apple_calendar_calendars'), [
    { id: 1, name: 'Home', color: '#FF0000', account: 'iCloud' },
    { id: 2, name: 'Work', color: null, account: 'iCloud' },
  ]);
});

test('finds the store at the pre-Sonoma location too', t => {
  buildCalendar(makeHome(t), LEGACY_PATH);
  assert.equal(call(handleCalendarTool, 'apple_calendar_today').length, 4);
});

test('clear errors when the store is missing or unrecognised', t => {
  const home = makeHome(t);
  assert.match(call(handleCalendarTool, 'apple_calendar_today').error, /Apple Calendar database not found/);
  makeDB(home, MODERN_PATH, db => db.exec('CREATE TABLE ZCALENDARITEM (Z_PK INTEGER)'));
  assert.match(call(handleCalendarTool, 'apple_calendar_today').error, /Unsupported Calendar database layout/);
});

test('an event that straddles the edge of the occurrence cache is listed once', t => {
  buildCalendar(makeHome(t));
  const events = call(handleCalendarTool, 'apple_calendar_range', {
    start_date: localDateString(day(-367)), end_date: localDateString(day(-363)),
  });
  assert.deepEqual(events.map(e => e.title), ['Edge conference']);
});

test('next_occurrence is never an occurrence already under way', t => {
  buildCalendar(makeHome(t));
  const [offsite] = call(handleCalendarTool, 'apple_calendar_search', { query: 'offsite' });
  assert.equal(offsite.recurring, true);
  assert.equal(offsite.next_occurrence, localISOString(day(6)));
});

test('events on a disabled account are hidden everywhere', t => {
  buildCalendar(makeHome(t));
  assert.deepEqual(call(handleCalendarTool, 'apple_calendar_search', { query: 'old account' }), []);
  assert.ok(!call(handleCalendarTool, 'apple_calendar_upcoming', { count: 50 }).some(e => e.title === 'Old account event'));
});
