# Changelog

## 1.1.0

A bug sweep. Every fix below was reproduced first, on macOS 26 with real data.

### Fixed

**Calendar — all five tools failed on current macOS.**
The server looked for the Calendar database in three places, none of which
exist on macOS 14 or later, and queried a table layout the database does not
have. It now reads `~/Library/Group Containers/group.com.apple.calendar/`
(falling back to `~/Library/Calendars/`) using the real layout. Beyond working
at all:

- Repeating events appear on every day they occur. Previously only the first
  occurrence of a series could ever match a date.
- A multi-day event shows up on each day it spans, not just the day it starts.
- `apple_calendar_range` reads a plain date as a day in your timezone. It used
  to be read as UTC, shifting the range by your UTC offset. `2026-3-1`,
  `2026/03/01` and `March 1, 2026` count as whole days too; a bare year or
  year-month is refused.
- All-day events are returned as dates with `all_day: true`; timed events as
  local time with an offset. Cancelled and hidden events are left out.

**Safari — bookmarks and Reading List always failed.**
Both converted `Bookmarks.plist` to JSON with `plutil`, which refuses any file
containing dates or binary data. That file contains both. The plist is now
parsed directly. Reading List items gain `date_added` and `preview`.

**Reminders**

- `apple_reminders_complete` completed the reminder and then reported an
  error ("Unexpected end of JSON input").
- `apple_reminders_create` with a list that doesn't exist reported the same
  JSON error instead of "List not found".
- A line break in a reminder's notes made create fail with a syntax error.
- `due_date: "2026-12-01"` created a reminder due on 30 November west of
  Greenwich. A plain date now makes an all-day reminder on that day.
- Listing, searching and "due" asked the Reminders app about every reminder
  individually — completed ones included — and timed out on large libraries.
  They now fetch each list in a handful of calls.

**Notes**

- `apple_notes_create` flattened multi-line text into one line and treated
  `<` … `>` as markup. Line breaks and angle brackets are now kept. (Runs of
  spaces and tabs are still passed through as typed; Notes may collapse them.)
- A fractional `limit` failed with "datatype mismatch"; a negative one
  returned the entire library. Applies to every tool that takes a count.
- Notes in Recently Deleted were listed, searched and counted.
- `apple_notes_get` took around eight seconds; it now takes about one.
- A new note went to a folder literally named "Notes", which failed where the
  default folder has another name. It now uses the account's default folder.

**Contacts**

- Only the single largest account store was read, so contacts in a second
  account (work Exchange, a second CardDAV account) were invisible. Every
  account with Contacts enabled is now read.
- "Largest" could select the leftover store of an account whose Contacts sync
  had been turned off. Those are now skipped, including when no account has
  Contacts on and everything lives in On My Mac.
- Birthdays came back as a UTC timestamp, with year 1604 when none was set.
  They are now `YYYY-MM-DD`, or `--MM-DD` without a year.

**Everywhere**

- `%` and `_` in a search acted as wildcards; searching for `%` matched
  everything. Searches are now literal.
- Values passed to the Notes and Reminders apps are sent as data rather than
  spliced into script source, so no input can break or alter a script.
- A call waiting on a macOS permission prompt reported
  `spawnSync /bin/sh ETIMEDOUT`. It now says what to click.
- The server reported version 1.0.0 regardless of the installed version.

**Packaging**

- The `dist/` committed to this repository predated the 1.0.1 Contacts fix, so
  running from a clone without rebuilding ran the old code. Build output is no
  longer committed; `npm install` builds it. (The published npm package was
  not affected.)
- `better-sqlite3` moves from `^11` to `^12`. Version 11 ships no prebuilt
  binary for Node 24, so installing there required a compiler toolchain.
  Node 20 is now the minimum.

### Changed

- **Contact ids are strings** (the contact's own identifier, e.g.
  `…:ABPerson`), because a row number is only unique within one account. A
  numeric id from an earlier version still resolves against the main account.
- `apple_calendar_search` orders by closeness to today instead of latest
  first, and gives recurring events a `next_occurrence`.
- `apple_safari_search_history` returns one row per page (its latest visit)
  instead of one per visit. `domain` is the page's host name.
- Safari bookmark folders use the names Safari shows ("Favorites",
  "Bookmarks Menu"). The old internal names still work as filters.

### Added

- `apple_notes_get` accepts `id` and `folder`, and reports when a title is
  shared by several notes. Titles are not unique.
- `apple_reminders_complete` accepts `id`. Reminder results include `id`, and
  list counts include `incomplete`.
- `apple_calendar_range` accepts `limit`. Calendars list their account.
  Contacts results name their `source` account when there is more than one.
- A test suite (`npm test`) that runs against fixture databases, and CI.

### Found in review before release

An independent review of this branch reproduced the following on fixtures;
all are fixed and tested.

- A database macOS refuses to let the server see was reported as "not
  found" where it should have pointed at Full Disk Access.
- Where daylight saving starts at midnight (Beirut, Cairo, Santiago, Havana),
  "today" ran an hour into tomorrow on the day the clocks change.
- A multi-day event straddling the edge of Calendar's occurrence table was
  listed twice; a repeating event already under way could be reported as its
  own "next occurrence".
- Completing a reminder by name counted other open reminders of that name in
  one list only.
- A contact record with no identifier of its own could resolve to a different
  person in another account; a group could be fetched as an empty contact.
- If the Notes app could not resolve a note by id, the title fallback could
  return a different note with the same title. It now refuses to guess.
- History search reported the latest *matching* visit, not the page's latest.
- Events on a disabled account's calendar were listed.

### Not verified

Reminders could not be exercised against the real app while preparing this
release: the machine used had no one present to answer the macOS automation
prompt. The Reminders changes are covered by tests against a stand-in for the
scripting interface, and each new fast path falls back to the previous
call-by-call approach if the app refuses it — but run the Reminders tools once
by hand before publishing.
