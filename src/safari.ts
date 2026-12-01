import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { openDB } from './utils/sqlite.js';
import { coreDataToISO, unixToCoreData } from './utils/dates.js';
import { expandHome, pathState, FULL_DISK_ACCESS_HINT } from './utils/paths.js';
import { parseBinaryPlist } from './utils/bplist.js';
import { intArg, strArg, requireStr, likePattern } from './utils/args.js';
import { ok, err, guard, type ToolResult } from './utils/result.js';

const HISTORY_DB_PATH = '~/Library/Safari/History.db';
const BOOKMARKS_PLIST_PATH = '~/Library/Safari/Bookmarks.plist';

const log = (...args: unknown[]) => console.error('[apple-safari]', ...args);

/** Tool definitions for Safari */
export const safariTools = [
  {
    name: 'apple_safari_history',
    description: 'Get recent Safari browsing history. Returns URLs, titles, visit times.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: 'Max entries to return (default 30)' },
        days: { type: 'number', description: 'How many days back to look (default 7)' },
      },
    },
  },
  {
    name: 'apple_safari_search_history',
    description: 'Search Safari browsing history by URL or page title keyword. Each page appears once, with its most recent visit.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keyword (matches URL and title)' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'apple_safari_bookmarks',
    description: 'List Safari bookmarks. Optionally filter by folder name.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        folder: { type: 'string', description: 'Filter by folder name (optional)' },
      },
    },
  },
  {
    name: 'apple_safari_reading_list',
    description: 'Get all items from Safari Reading List, newest first, with the date added and preview text.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
];

/** Handle a Safari tool call. Returns null if tool name not recognized. */
export function handleSafariTool(name: string, args: Record<string, unknown>): ToolResult | null {
  return guard(log, () => {
    switch (name) {
      case 'apple_safari_history':
        return handleHistory(args);
      case 'apple_safari_search_history':
        return handleSearchHistory(args);
      case 'apple_safari_bookmarks':
        return handleBookmarks(args);
      case 'apple_safari_reading_list':
        return handleReadingList();
      default:
        return null;
    }
  });
}

// --- Tool handlers ---

function handleHistory(args: Record<string, unknown>) {
  const limit = intArg(args, 'limit', 30);
  const rawDays = args.days === undefined || args.days === null || args.days === '' ? 7 : Number(args.days);
  const days = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 7;

  const cutoffCoreData = unixToCoreData(Date.now() / 1000 - days * 86400);

  const db = openDB(HISTORY_DB_PATH);
  try {
    const rows = db.prepare(`
      SELECT
        hi.url,
        hi.visit_count,
        hv.title,
        hv.visit_time
      FROM history_visits hv
      JOIN history_items hi ON hv.history_item = hi.id
      WHERE hv.visit_time > ?
      ORDER BY hv.visit_time DESC
      LIMIT ?
    `).all(cutoffCoreData, limit) as HistoryRow[];

    return ok(rows.map(formatHistoryRow));
  } finally {
    db.close();
  }
}

function handleSearchHistory(args: Record<string, unknown>) {
  const query = requireStr(args, 'query');
  const limit = intArg(args, 'limit', 20);
  const pattern = likePattern(query);

  const db = openDB(HISTORY_DB_PATH);
  try {
    // One row per page, not per visit — otherwise a page opened fifty times
    // fills the whole result. A page matches if its URL or the title of any
    // visit matches; the row then shows its most recent visit of all. SQLite
    // takes the bare columns from the row that supplies MAX(), so the title
    // is the one from that latest visit.
    const rows = db.prepare(`
      SELECT
        hi.url,
        hi.visit_count,
        hv.title,
        MAX(hv.visit_time) AS visit_time
      FROM history_items hi
      JOIN history_visits hv ON hv.history_item = hi.id
      WHERE hi.url LIKE @p ESCAPE '\\'
        OR hi.id IN (SELECT history_item FROM history_visits WHERE title LIKE @p ESCAPE '\\')
      GROUP BY hi.id
      ORDER BY visit_time DESC
      LIMIT @limit
    `).all({ p: pattern, limit }) as HistoryRow[];

    return ok(rows.map(formatHistoryRow));
  } finally {
    db.close();
  }
}

function handleBookmarks(args: Record<string, unknown>) {
  const folderFilter = strArg(args, 'folder')?.toLowerCase();
  const root = readBookmarksPlist();
  if (!root) return err('Safari Bookmarks.plist not found. Safari may not be installed or has no bookmarks.');

  const bookmarks: BookmarkEntry[] = [];
  flattenBookmarks(root, [], bookmarks);

  const filtered = bookmarks.filter(
    b => !folderFilter || [...b.folderPath, ...b.rawPath].some(f => f.toLowerCase().includes(folderFilter))
  );

  return ok(filtered.map(b => ({
    title: b.title,
    url: b.url,
    folder: b.folderPath.join(' > ') || '(root)',
  })));
}

function handleReadingList() {
  const root = readBookmarksPlist();
  if (!root) return err('Safari Bookmarks.plist not found. Safari may not be installed or has no bookmarks.');

  const folder = (root.Children ?? []).find(child => child.Title === READING_LIST_FOLDER);
  const items = (folder?.Children ?? [])
    .filter(node => node.URLString)
    .map(node => {
      const added = node.ReadingList?.DateAdded;
      const preview = node.ReadingList?.PreviewText;
      return {
        title: node.URIDictionary?.title || node.URLString!,
        url: node.URLString!,
        date_added: added instanceof Date ? added.toISOString() : null,
        preview: typeof preview === 'string' && preview ? preview : null,
      };
    });

  items.sort((a, b) => (b.date_added ?? '').localeCompare(a.date_added ?? ''));
  return ok(items);
}

// --- Helpers ---

interface HistoryRow {
  url: string;
  visit_count: number;
  title: string | null;
  visit_time: number;
}

function formatHistoryRow(row: HistoryRow) {
  return {
    url: row.url,
    domain: hostOf(row.url),
    title: row.title || '',
    visit_count: row.visit_count,
    visited_at: coreDataToISO(row.visit_time),
  };
}

/** Host name of a URL without a leading "www."; empty when there is none. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

const READING_LIST_FOLDER = 'com.apple.ReadingList';

/** Safari's internal names for its built-in folders. */
const FOLDER_NAMES: Record<string, string> = {
  BookmarksBar: 'Favorites',
  BookmarksMenu: 'Bookmarks Menu',
};

interface BookmarkEntry {
  title: string;
  url: string;
  /** Folder names as Safari shows them. */
  folderPath: string[];
  /** Folder names as stored (e.g. "BookmarksBar"), still accepted by the folder filter. */
  rawPath: string[];
}

interface PlistNode {
  WebBookmarkType?: string;
  Title?: string;
  Children?: PlistNode[];
  URLString?: string;
  URIDictionary?: { title?: string };
  ReadingList?: { DateAdded?: unknown; PreviewText?: unknown };
}

/**
 * Read Safari's Bookmarks.plist. Returns null if the file does not exist.
 *
 * The file is a binary plist holding dates (Reading List) and raw data (sync
 * state), neither of which `plutil -convert json` can express — it fails on
 * the whole file. So the binary form is parsed directly; an XML plist is
 * first converted to binary with plutil, which is lossless.
 */
function readBookmarksPlist(): PlistNode | null {
  const path = expandHome(BOOKMARKS_PLIST_PATH);
  const state = pathState(path);
  if (state === 'missing') return null;
  if (state === 'denied') throw new Error(`Cannot read Safari's Bookmarks.plist. ${FULL_DISK_ACCESS_HINT}`);

  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read Safari's Bookmarks.plist. ${FULL_DISK_ACCESS_HINT} (${message})`);
  }

  if (data.toString('latin1', 0, 6) !== 'bplist') {
    data = execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', '-', path], { maxBuffer: 256 * 1024 * 1024 });
  }
  return parseBinaryPlist(data) as PlistNode;
}

function flattenBookmarks(node: PlistNode, path: string[], out: BookmarkEntry[], rawPath: string[] = []) {
  if (node.WebBookmarkType === 'WebBookmarkTypeLeaf') {
    if (node.URLString) {
      out.push({
        title: node.URIDictionary?.title || node.URLString,
        url: node.URLString,
        folderPath: [...path],
        rawPath: [...rawPath],
      });
    }
    return;
  }

  // The Reading List lives in the same tree; it has its own tool.
  if (node.Title === READING_LIST_FOLDER) return;

  if (node.Children) {
    const folderName = node.Title ? FOLDER_NAMES[node.Title] ?? node.Title : '';
    const newPath = folderName ? [...path, folderName] : path;
    const newRawPath = node.Title ? [...rawPath, node.Title] : rawPath;
    for (const child of node.Children) {
      flattenBookmarks(child, newPath, out, newRawPath);
    }
  }
}
