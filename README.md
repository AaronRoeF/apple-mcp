# apple-mcp

MCP server for macOS Apple apps. Provides 28 read/write tools across Notes, Reminders, Calendar, Contacts, and Safari -- all running locally on your Mac via SQLite and JXA (JavaScript for Automation).

## Install

### Claude Code

```bash
claude mcp add apple -- npx @roebot0/apple-mcp
```

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "apple": {
      "command": "npx",
      "args": ["@roebot0/apple-mcp"]
    }
  }
}
```

## Tools

### Notes (8 tools)

| Tool | Description |
|------|-------------|
| `apple_notes_list` | List notes with title, snippet, folder, and dates (paginated) |
| `apple_notes_search` | Search notes by keyword in title and snippet |
| `apple_notes_get` | Get full plaintext body of a note by id or exact title |
| `apple_notes_folders` | List all folders with note counts |
| `apple_notes_recent` | Get N most recently modified notes |
| `apple_notes_by_folder` | Get notes in a specific folder (50 by default; raise `limit` for more) |
| `apple_notes_create` | Create a new plain-text note (default folder, or one you name) |
| `apple_notes_stats` | Aggregate stats: total notes, per-folder counts, date range |

### Reminders (6 tools)

| Tool | Description |
|------|-------------|
| `apple_reminders_lists` | List all reminder lists with total and incomplete counts |
| `apple_reminders_list` | Get reminders in a specific list |
| `apple_reminders_due` | Get reminders due today, in the next 7 days, or overdue |
| `apple_reminders_search` | Search reminders by keyword across all lists |
| `apple_reminders_create` | Create a new reminder with optional due date and priority |
| `apple_reminders_complete` | Mark a reminder as complete by name or id |

### Calendar (5 tools)

| Tool | Description |
|------|-------------|
| `apple_calendar_today` | Get today's events across all calendars, recurring events included |
| `apple_calendar_range` | Get events in a date range (local dates, end inclusive) |
| `apple_calendar_calendars` | List all calendars with their accounts |
| `apple_calendar_search` | Search events by title, closest to today first |
| `apple_calendar_upcoming` | Get next N upcoming events |

### Contacts (5 tools)

| Tool | Description |
|------|-------------|
| `apple_contacts_search` | Search contacts by name, email, or company, across accounts |
| `apple_contacts_get` | Get full contact details by ID (emails, phones, etc.) |
| `apple_contacts_recent` | Get recently modified contacts |
| `apple_contacts_company` | List contacts at a specific company |
| `apple_contacts_stats` | Contact count and top companies |

### Safari (4 tools)

| Tool | Description |
|------|-------------|
| `apple_safari_history` | Get recent browsing history |
| `apple_safari_search_history` | Search history by URL or page title (one result per page) |
| `apple_safari_bookmarks` | List bookmarks, optionally filtered by folder |
| `apple_safari_reading_list` | Get all Reading List items with date added and preview |

## Requirements

- **macOS** (uses native SQLite databases and JXA automation)
- **Node.js >= 20**

### Permissions

macOS guards this data, and it grants access to the app that *launches* the server (your terminal, Claude Desktop, an editor), not to the server itself.

- **Full Disk Access** — required for Safari history, bookmarks, and Reading List. The Notes, Calendar, and Contacts databases also live in locations current macOS protects, so if any tool reports that it cannot open its database, this is the fix: System Settings > Privacy & Security > Full Disk Access, then restart the app.
- **Automation** — the first Reminders call, and the first `apple_notes_get` / `apple_notes_create`, make macOS ask whether the launching app may control Reminders or Notes. Click **Allow**. If nobody answers the prompt, the call waits and then reports a timeout; grants can also be managed in System Settings > Privacy & Security > Automation. A server started with no one at the screen (over SSH, from a scheduled job) cannot answer the prompt, so grant it once interactively first.

## How it works

- **Notes, Calendar, Contacts, Safari history**: Read directly from local SQLite databases (read-only)
- **Notes create, Reminders (all), Notes get**: Use JXA (`osascript -l JavaScript`) to interact with the native apps
- **Safari bookmarks/reading list**: Parse the Bookmarks.plist file

No network requests. No API keys. Everything stays on your Mac.

### Things worth knowing

- **Calendar** reads Calendar's own table of expanded occurrences, so a weekly meeting appears on each day it happens. That table covers a window of a few years around today; outside it, a repeating event appears only at its first date. Event times are local with a UTC offset (`2026-03-01T09:30:00-08:00`); all-day events use plain dates. Events you have declined are still listed.
- **Contacts** reads every account that has Contacts switched on (iCloud, Exchange, Google, …) and ignores the data macOS leaves behind for accounts where it is switched off. It learns which is which from the macOS accounts database; if that can't be read, it falls back to the single largest store. Contact ids are strings and are unique across accounts.
- **Notes** leaves out anything in Recently Deleted. Titles are not unique — `apple_notes_get` accepts the `id` shown by list and search, and says so when a title matches more than one note.
- **Dates you pass in**: a plain date such as `2026-03-01` (or `2026/3/1`, or `March 1, 2026`) means that whole day in your own timezone. A year or a year and month alone is refused, not guessed at.

## Development

```bash
git clone https://github.com/AaronRoeF/apple-mcp.git
cd apple-mcp
npm install     # also builds dist/
npm test        # builds, then runs the test suite
```

`dist/` is build output and is not committed. The tests run against small fixture databases in a temporary directory (the server reads `APPLE_MCP_HOME` in place of your home directory when it is set), so they never touch your own notes, contacts, or calendar and need no permissions.

To test locally with Claude Code:

```bash
claude mcp add apple -- node /path/to/apple-mcp/start-mcp-server.js
```

## License

MIT
