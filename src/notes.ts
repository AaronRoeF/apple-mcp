import type Database from 'better-sqlite3';
import { openDB, columnsOf } from './utils/sqlite.js';
import { coreDataToISO } from './utils/dates.js';
import { runJXA } from './utils/jxa.js';
import { intArg, strArg, requireStr, likePattern } from './utils/args.js';
import { ok, err, guard, UserError, type ToolResult } from './utils/result.js';

const NOTES_DB_PATH = '~/Library/Group Containers/group.com.apple.notes/NoteStore.sqlite';

const log = (...args: unknown[]) => console.error('[apple-notes]', ...args);

// JXA globals, available only inside functions shipped to osascript.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const Application: any;

/** Tool definitions for Apple Notes */
export const notesTools = [
  {
    name: 'apple_notes_list',
    description: 'List notes with id, title, snippet, folder name, and dates. Returns a paginated JSON array.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: 'Max notes to return (default 20)' },
        offset: { type: 'number', description: 'Number of notes to skip (default 0)' },
      },
    },
  },
  {
    name: 'apple_notes_search',
    description: 'Search notes by keyword in title and snippet text.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keyword' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'apple_notes_get',
    description: 'Get the full plaintext body of a note, by id (from list/search results) or by exact title. When several notes share a title, the most recently modified one is returned and the result says how many matched. Uses JXA to read from Apple Notes app.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Exact title of the note' },
        id: { type: 'number', description: 'Note id from apple_notes_list / apple_notes_search — unambiguous, unlike a title' },
        folder: { type: 'string', description: 'Only match notes in this folder (optional, with title)' },
      },
    },
  },
  {
    name: 'apple_notes_folders',
    description: 'List all Apple Notes folders with note counts.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'apple_notes_recent',
    description: 'Get the N most recently modified notes.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        count: { type: 'number', description: 'Number of recent notes (default 10)' },
      },
    },
  },
  {
    name: 'apple_notes_by_folder',
    description: 'Get all notes in a specific folder by folder name.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        folder: { type: 'string', description: 'Folder name' },
        limit: { type: 'number', description: 'Max results (default 50)' },
      },
      required: ['folder'],
    },
  },
  {
    name: 'apple_notes_create',
    description: 'Create a new note in Apple Notes. The body is plain text; line breaks are kept. Uses JXA.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Note title' },
        body: { type: 'string', description: 'Note body text' },
        folder: { type: 'string', description: "Target folder name (default: the account's default folder)" },
      },
      required: ['title', 'body'],
    },
  },
  {
    name: 'apple_notes_stats',
    description: 'Get aggregate statistics: total notes, notes per folder, date range.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
];

/** Handle a Notes tool call. Returns null if tool name not recognized. */
export function handleNotesTool(name: string, args: Record<string, unknown>): ToolResult | null {
  return guard(log, () => {
    switch (name) {
      case 'apple_notes_list':
        return handleList(args);
      case 'apple_notes_search':
        return handleSearch(args);
      case 'apple_notes_get':
        return handleGet(args);
      case 'apple_notes_folders':
        return handleFolders();
      case 'apple_notes_recent':
        return handleRecent(args);
      case 'apple_notes_by_folder':
        return handleByFolder(args);
      case 'apple_notes_create':
        return handleCreate(args);
      case 'apple_notes_stats':
        return handleStats();
      default:
        return null;
    }
  });
}

// --- Schema ---

/**
 * Notes keeps every object in one Core Data table whose column names carry
 * numeric suffixes that shift between macOS releases (a note's creation date
 * has been ZCREATIONDATE1 and ZCREATIONDATE3). Resolve them once per query
 * from the columns this database actually has.
 */
function noteSchema(db: Database.Database) {
  const cols = columnsOf(db, 'ZICCLOUDSYNCINGOBJECT');
  if (!cols.has('ZTITLE1') || !cols.has('ZFOLDER')) {
    throw new Error('Unsupported Notes database layout (ZICCLOUDSYNCINGOBJECT has no ZTITLE1/ZFOLDER).');
  }
  const firstOf = (alias: string, names: string[]) => {
    const present = names.filter(n => cols.has(n)).map(n => `${alias}.${n}`);
    return present.length === 0 ? 'NULL' : present.length === 1 ? present[0] : `COALESCE(${present.join(', ')})`;
  };

  const created = firstOf('n', ['ZCREATIONDATE3', 'ZCREATIONDATE1', 'ZCREATIONDATE']);
  const modified = firstOf('n', ['ZMODIFICATIONDATE1', 'ZMODIFICATIONDATE']);
  const folderTitle = cols.has('ZTITLE2') ? 'f.ZTITLE2' : 'NULL';
  const snippet = cols.has('ZSNIPPET') ? 'n.ZSNIPPET' : 'NULL';

  // A live note has a title, is not flagged for deletion, and is not sitting
  // in Recently Deleted (the folder with ZFOLDERTYPE = 1).
  const live = [
    'n.ZTITLE1 IS NOT NULL',
    cols.has('ZMARKEDFORDELETION') ? 'COALESCE(n.ZMARKEDFORDELETION, 0) != 1' : '1',
    cols.has('ZFOLDERTYPE') ? 'COALESCE(f.ZFOLDERTYPE, 0) != 1' : '1',
  ].join(' AND ');

  const liveFolder = [
    `${folderTitle} IS NOT NULL`,
    cols.has('ZMARKEDFORDELETION') ? 'COALESCE(f.ZMARKEDFORDELETION, 0) != 1' : '1',
    cols.has('ZFOLDERTYPE') ? 'COALESCE(f.ZFOLDERTYPE, 0) != 1' : '1',
  ].join(' AND ');

  const select = `
      SELECT
        n.Z_PK AS id,
        n.ZTITLE1 AS title,
        ${snippet} AS snippet,
        ${modified} AS modified,
        ${created} AS created,
        ${folderTitle} AS folder
      FROM ZICCLOUDSYNCINGOBJECT n
      LEFT JOIN ZICCLOUDSYNCINGOBJECT f ON n.ZFOLDER = f.Z_PK`;

  return { select, live, liveFolder, created, modified, folderTitle, snippet };
}

// --- Tool handlers ---

function handleList(args: Record<string, unknown>) {
  const limit = intArg(args, 'limit', 20);
  const offset = intArg(args, 'offset', 0, { min: 0, max: Number.MAX_SAFE_INTEGER });

  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    const rows = db.prepare(`
      ${s.select}
      WHERE ${s.live}
      ORDER BY modified DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset) as NoteRow[];

    return ok(rows.map(formatNote));
  } finally {
    db.close();
  }
}

function handleSearch(args: Record<string, unknown>) {
  const query = requireStr(args, 'query');
  const limit = intArg(args, 'limit', 20);
  const pattern = likePattern(query);

  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    const rows = db.prepare(`
      ${s.select}
      WHERE ${s.live}
        AND (n.ZTITLE1 LIKE ? ESCAPE '\\' OR ${s.snippet} LIKE ? ESCAPE '\\')
      ORDER BY modified DESC
      LIMIT ?
    `).all(pattern, pattern, limit) as NoteRow[];

    return ok(rows.map(formatNote));
  } finally {
    db.close();
  }
}

/**
 * Find the note a get request refers to, straight from the database.
 * Returns the most recently modified match, how many notes matched, and the
 * identifier the Notes app uses for it.
 */
export function resolveNote(args: Record<string, unknown>): { note: NoteRow; matches: number; scriptingId: string } | null {
  const title = strArg(args, 'title');
  const folder = strArg(args, 'folder');
  const id = args.id === undefined || args.id === null || args.id === '' ? undefined : Number(args.id);
  if (id !== undefined && !Number.isInteger(id)) throw new UserError('Invalid id: expected a note id from apple_notes_list.');
  if (id === undefined && title === undefined) throw new UserError('Missing required parameter: title (or id)');

  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    let rows: NoteRow[];
    if (id !== undefined) {
      rows = db.prepare(`${s.select} WHERE ${s.live} AND n.Z_PK = ?`).all(id) as NoteRow[];
    } else {
      rows = db.prepare(`
        ${s.select}
        WHERE ${s.live}
          AND n.ZTITLE1 = ?
          ${folder !== undefined ? `AND ${s.folderTitle} = ? COLLATE NOCASE` : ''}
        ORDER BY modified DESC
      `).all(...(folder !== undefined ? [title, folder] : [title])) as NoteRow[];
    }
    if (rows.length === 0) return null;

    // The Notes app addresses a note as x-coredata://<store UUID>/ICNote/p<primary key>.
    const meta = db.prepare(`SELECT Z_UUID AS uuid FROM Z_METADATA LIMIT 1`).get() as { uuid: string } | undefined;
    if (!meta?.uuid) throw new Error('Notes database has no store identifier (Z_METADATA.Z_UUID).');

    return {
      note: rows[0],
      matches: rows.length,
      scriptingId: `x-coredata://${meta.uuid}/ICNote/p${rows[0].id}`,
    };
  } finally {
    db.close();
  }
}

function handleGet(args: Record<string, unknown>) {
  const found = resolveNote(args);
  if (!found) {
    return err(args.id != null && args.id !== '' ? `No note found with id: ${args.id}` : 'No note found with that title');
  }

  const result = runJXA(jxaReadNote, { id: found.scriptingId, title: found.note.title }, { app: 'Notes' });
  if ('error' in result) return err(result.error);

  return ok({
    id: found.note.id,
    title: result.title,
    body: result.body,
    folder: found.note.folder,
    creationDate: result.creationDate,
    modificationDate: result.modificationDate,
    ...(found.matches > 1
      ? {
          matches: found.matches,
          note: `${found.matches} notes share this title; this is the most recently modified. Pass an id from apple_notes_search to read another.`,
        }
      : {}),
  });
}

function handleFolders() {
  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    const rows = db.prepare(`
      SELECT
        f.Z_PK AS id,
        ${s.folderTitle} AS name,
        COUNT(n.Z_PK) AS note_count
      FROM ZICCLOUDSYNCINGOBJECT f
      LEFT JOIN ZICCLOUDSYNCINGOBJECT n
        ON n.ZFOLDER = f.Z_PK
        AND ${s.live}
      WHERE ${s.liveFolder}
      GROUP BY f.Z_PK, name
      ORDER BY note_count DESC, name ASC
    `).all() as Array<{ id: number; name: string; note_count: number }>;

    return ok(rows);
  } finally {
    db.close();
  }
}

function handleRecent(args: Record<string, unknown>) {
  const count = intArg(args, 'count', 10);

  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    const rows = db.prepare(`
      ${s.select}
      WHERE ${s.live}
      ORDER BY modified DESC
      LIMIT ?
    `).all(count) as NoteRow[];

    return ok(rows.map(formatNote));
  } finally {
    db.close();
  }
}

function handleByFolder(args: Record<string, unknown>) {
  const folder = requireStr(args, 'folder');
  const limit = intArg(args, 'limit', 50);

  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    const rows = db.prepare(`
      ${s.select}
      WHERE ${s.live}
        AND ${s.folderTitle} = ? COLLATE NOCASE
      ORDER BY modified DESC
      LIMIT ?
    `).all(folder, limit) as NoteRow[];

    return ok(rows.map(formatNote));
  } finally {
    db.close();
  }
}

/**
 * Notes stores a body as HTML. Passing plain text straight through drops
 * every line break and swallows anything that looks like a tag, so escape
 * the text and put each line in its own block.
 */
export function textToNoteHTML(text: string): string {
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return text
    .replace(/(\r\n|\r|\n)$/, '') // one trailing line break is not an extra empty paragraph
    .split(/\r\n|\r|\n/)
    .map(line => `<div>${line === '' ? '<br>' : escape(line)}</div>`)
    .join('');
}

function handleCreate(args: Record<string, unknown>) {
  const title = requireStr(args, 'title');
  const body = requireStr(args, 'body');
  const folder = strArg(args, 'folder');

  const result = runJXA(
    jxaCreateNote,
    { title, html: textToNoteHTML(body), folder: folder ?? null },
    { app: 'Notes' },
  );
  if ('error' in result) return err(result.error);
  return ok(result);
}

function handleStats() {
  const db = openDB(NOTES_DB_PATH);
  try {
    const s = noteSchema(db);
    const from = `FROM ZICCLOUDSYNCINGOBJECT n LEFT JOIN ZICCLOUDSYNCINGOBJECT f ON n.ZFOLDER = f.Z_PK WHERE ${s.live}`;

    const totalRow = db.prepare(`SELECT COUNT(*) AS total ${from}`).get() as { total: number };

    const folderRows = db.prepare(`
      SELECT ${s.folderTitle} AS folder, COUNT(n.Z_PK) AS count
      ${from}
      GROUP BY folder
      ORDER BY count DESC
    `).all() as Array<{ folder: string | null; count: number }>;

    const dateRange = db.prepare(`
      SELECT MIN(${s.created}) AS earliest, MAX(${s.modified}) AS latest
      ${from}
    `).get() as { earliest: number | null; latest: number | null };

    return ok({
      total_notes: totalRow.total,
      notes_per_folder: folderRows.map(r => ({
        folder: r.folder || '(unknown)',
        count: r.count,
      })),
      date_range: {
        earliest_created: dateRange.earliest != null ? coreDataToISO(dateRange.earliest) : null,
        latest_modified: dateRange.latest != null ? coreDataToISO(dateRange.latest) : null,
      },
    });
  } finally {
    db.close();
  }
}

// --- JXA scripts (run inside osascript; must be self-contained) ---

interface NoteBody {
  title: string;
  body: string;
  creationDate: string;
  modificationDate: string;
}

export function jxaReadNote(p: { id: string; title: string | null }): NoteBody | { error: string } {
  var app = Application('Notes');
  // properties() returns everything in one Apple event. Each separate
  // property read costs about a second in a large Notes library.
  var props = null;
  try {
    props = app.notes.byId(p.id).properties();
  } catch (e) {
    props = null;
  }
  if (!props && p.title) {
    // Fall back to the title only when it identifies exactly one note; the
    // same note can be listed more than once, so compare ids, not the count.
    var matches = app.notes.whose({ name: p.title });
    var ids = matches.id();
    var distinct = 0;
    for (var i = 0; i < ids.length; i++) if (ids.indexOf(ids[i]) === i) distinct++;
    if (distinct === 1) props = matches[0].properties();
    else if (distinct > 1) return { error: 'The Notes app has ' + distinct + ' notes with that title and could not tell which one was meant.' };
  }
  if (!props) return { error: 'The Notes app could not find that note.' };

  if (props.passwordProtected) {
    return { error: 'That note is locked. Unlock it in the Notes app to read it.' };
  }
  return {
    title: props.name,
    body: props.plaintext,
    creationDate: props.creationDate.toISOString(),
    modificationDate: props.modificationDate.toISOString(),
  };
}

export function jxaCreateNote(p: { title: string; html: string; folder: string | null }): { success: true; title: string; folder: string } | { error: string } {
  var app = Application('Notes');
  var target = null;
  if (p.folder) {
    var folders = app.folders.whose({ name: p.folder });
    if (folders.length === 0) return { error: 'Folder not found: ' + p.folder };
    target = folders[0];
  } else {
    target = app.defaultAccount().defaultFolder();
  }
  var note = app.Note({ name: p.title, body: p.html });
  target.notes.push(note);
  return { success: true, title: p.title, folder: target.name() };
}

// --- Helpers ---

interface NoteRow {
  id: number;
  title: string | null;
  snippet: string | null;
  modified: number | null;
  created: number | null;
  folder: string | null;
}

function formatNote(row: NoteRow) {
  return {
    id: row.id,
    title: row.title || '(untitled)',
    snippet: row.snippet || '',
    folder: row.folder || '(unknown)',
    modified: row.modified != null ? coreDataToISO(row.modified) : null,
    created: row.created != null ? coreDataToISO(row.created) : null,
  };
}
