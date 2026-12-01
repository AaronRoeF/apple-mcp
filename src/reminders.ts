import { runJXA } from './utils/jxa.js';
import { strArg, requireStr, boolArg } from './utils/args.js';
import { parseDateArg, startOfLocalDay, localDateString } from './utils/dates.js';
import { ok, err, guard, UserError, type ToolResult } from './utils/result.js';

const log = (...args: unknown[]) => console.error('[apple-reminders]', ...args);

// JXA globals, available only inside functions shipped to osascript.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const Application: any;

/** Tool definitions for Apple Reminders */
export const remindersTools = [
  {
    name: 'apple_reminders_lists',
    description: 'List all reminder lists with reminder counts. Returns a JSON array of {name, count, incomplete}.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'apple_reminders_list',
    description: 'Get all reminders in a specific list. Returns id, name, completed, due date, priority, and notes for each.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        list_name: { type: 'string', description: 'Name of the reminder list' },
        include_completed: { type: 'boolean', description: 'Include completed reminders (default false)' },
      },
      required: ['list_name'],
    },
  },
  {
    name: 'apple_reminders_due',
    description: 'Get reminders due today, in the next 7 days, or overdue (due before today). Only returns incomplete reminders.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        range: { type: 'string', description: 'Date range: "today", "week", or "overdue" (default "today")' },
      },
    },
  },
  {
    name: 'apple_reminders_search',
    description: 'Search reminders by keyword across all lists (case-insensitive name match).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keyword' },
        include_completed: { type: 'boolean', description: 'Include completed reminders (default false)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'apple_reminders_create',
    description: 'Create a new reminder in Apple Reminders.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Reminder name/title' },
        list_name: { type: 'string', description: 'Target list name (default: the default list)' },
        due_date: { type: 'string', description: 'Due date as ISO 8601 (optional). A plain date (2026-03-01) makes an all-day reminder on that day; add a time (2026-03-01T09:00) for a timed one.' },
        priority: { type: 'string', description: 'Priority: "high", "medium", "low", or "none" (default "none")' },
        body: { type: 'string', description: 'Notes/body text (optional)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'apple_reminders_complete',
    description: 'Mark a reminder as complete, by name or by id (from list/search results). Optionally narrow a name search to a specific list.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Reminder name to mark complete' },
        id: { type: 'string', description: 'Reminder id from list/search results — unambiguous, unlike a name' },
        list_name: { type: 'string', description: 'List name to narrow search (optional)' },
      },
    },
  },
];

/** Handle a Reminders tool call. Returns null if tool name not recognized. */
export function handleRemindersTool(name: string, args: Record<string, unknown>): ToolResult | null {
  return guard(log, () => {
    switch (name) {
      case 'apple_reminders_lists':
        return handleLists();
      case 'apple_reminders_list':
        return handleList(args);
      case 'apple_reminders_due':
        return handleDue(args);
      case 'apple_reminders_search':
        return handleSearch(args);
      case 'apple_reminders_create':
        return handleCreate(args);
      case 'apple_reminders_complete':
        return handleComplete(args);
      default:
        return null;
    }
  });
}

const JXA = { app: 'Reminders', helpers: [jxaCollectReminders] };

// --- Tool handlers ---

function handleLists() {
  return ok(runJXA(jxaReminderLists, null, JXA));
}

function handleList(args: Record<string, unknown>) {
  const list = requireStr(args, 'list_name');
  const includeCompleted = boolArg(args, 'include_completed');

  const result = runJXA(jxaRemindersInList, { list, includeCompleted }, JXA);
  if ('error' in result) return err(result.error);
  return ok(result.items);
}

function handleDue(args: Record<string, unknown>) {
  const range = strArg(args, 'range') ?? 'today';
  if (!isDueRange(range)) {
    throw new UserError('Invalid range. Must be "today", "week", or "overdue".');
  }

  const all = runJXA(jxaAllReminders, { includeCompleted: false }, JXA);
  return ok(filterDue(all, range, new Date()));
}

function handleSearch(args: Record<string, unknown>) {
  const query = requireStr(args, 'query');
  const includeCompleted = boolArg(args, 'include_completed');

  const all = runJXA(jxaAllReminders, { includeCompleted }, JXA);
  return ok(filterByName(all, query));
}

/**
 * Turn create arguments into what the script needs. Split out from the
 * handler so the date and priority handling can be tested without the app.
 */
export function createReminderParams(args: Record<string, unknown>) {
  const name = requireStr(args, 'name');
  const list = strArg(args, 'list_name');
  const body = strArg(args, 'body');
  const dueArg = strArg(args, 'due_date');
  const priority = strArg(args, 'priority') ?? 'none';

  const priorityMap: Record<string, number> = { high: 1, medium: 5, low: 9, none: 0 };
  if (!Object.hasOwn(priorityMap, priority)) {
    throw new UserError('Invalid priority. Must be "high", "medium", "low", or "none".');
  }

  // Resolve the date here rather than in the script: a plain "2026-03-01"
  // must mean that day locally, not UTC midnight (the previous day in the
  // Americas).
  const due = dueArg !== undefined ? parseDateArg(dueArg) : null;
  if (dueArg !== undefined && !due) {
    throw new UserError('Invalid due_date — use ISO 8601 format (e.g. 2026-03-01 or 2026-03-01T09:00)');
  }

  return {
    params: {
      name,
      list: list ?? null,
      body: body ?? null,
      priority: priorityMap[priority],
      dueMs: due ? due.date.getTime() : null,
      allDay: due ? due.dateOnly : false,
    },
    priority,
    // An all-day reminder is a calendar day, not an instant: report the date.
    allDayDate: due?.dateOnly ? localDateString(due.date) : null,
  };
}

function handleCreate(args: Record<string, unknown>) {
  const { params, priority, allDayDate } = createReminderParams(args);
  const result = runJXA(jxaCreateReminder, params, JXA);
  if ('error' in result) return err(result.error);
  return ok({ ...result, ...(allDayDate ? { due_date: allDayDate, all_day: true } : {}), priority });
}

function handleComplete(args: Record<string, unknown>) {
  const name = strArg(args, 'name');
  const id = strArg(args, 'id');
  const list = strArg(args, 'list_name');
  if (name === undefined && id === undefined) {
    throw new UserError('Missing required parameter: name (or id)');
  }

  const result = runJXA(jxaCompleteReminder, { name: name ?? null, id: id ?? null, list: list ?? null }, JXA);
  if ('error' in result) return err(result.error);
  return ok(result);
}

// --- Filtering (plain functions, run in Node) ---

export interface ReminderItem {
  id: string | null;
  name: string;
  list: string;
  completed: boolean;
  due_date: string | null;
  priority: string;
  body: string | null;
}

export type DueRange = 'today' | 'week' | 'overdue';

function isDueRange(value: string): value is DueRange {
  return value === 'today' || value === 'week' || value === 'overdue';
}

/** Keep the incomplete reminders whose due date falls in the given range. */
export function filterDue(items: ReminderItem[], range: DueRange, now: Date): ReminderItem[] {
  const todayStart = startOfLocalDay(now).getTime();
  const tomorrowStart = startOfLocalDay(now, 1).getTime();
  const weekEnd = startOfLocalDay(now, 7).getTime();

  return items
    .filter(item => {
      if (item.completed || !item.due_date) return false;
      const due = new Date(item.due_date).getTime();
      if (range === 'today') return due >= todayStart && due < tomorrowStart;
      if (range === 'week') return due >= todayStart && due < weekEnd;
      return due < todayStart;
    })
    .sort((a, b) => new Date(a.due_date!).getTime() - new Date(b.due_date!).getTime());
}

/** Case-insensitive substring match on the reminder name. */
export function filterByName(items: ReminderItem[], query: string): ReminderItem[] {
  const needle = query.toLowerCase();
  return items.filter(item => item.name && item.name.toLowerCase().includes(needle));
}

// --- JXA scripts (run inside osascript; must be self-contained) ---
//
// These are ordinary functions whose source is shipped to osascript. Inside
// them `Application` is JXA's, element collections such as `list.reminders`
// are object specifiers, and calling a property on a collection
// (`coll.name()`) fetches it for every element in one Apple event.

/**
 * Read the reminders of one list as plain objects.
 *
 * Asks for each property once for the whole list — a handful of Apple events
 * however long the list is. Reading reminder by reminder costs several events
 * each and times out on lists with a long completed history. If the bulk
 * read is refused, falls back to that slower walk.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function jxaCollectReminders(list: any, listName: string, includeCompleted: boolean): ReminderItem[] {
  function label(n: number) { return !n ? 'none' : n <= 4 ? 'high' : n === 5 ? 'medium' : 'low'; }
  function iso(d: Date | null | undefined) { return d ? d.toISOString() : null; }

  var out: ReminderItem[] = [];
  var i;
  try {
    var coll = includeCompleted ? list.reminders : list.reminders.whose({ completed: false });
    var names = coll.name();
    if (names.length === 0) return out;
    var ids = coll.id();
    var done = includeCompleted ? coll.completed() : null;
    var dues = coll.dueDate();
    var pris = coll.priority();
    var bodies = coll.body();
    if (ids.length !== names.length || dues.length !== names.length ||
        pris.length !== names.length || bodies.length !== names.length ||
        (done && done.length !== names.length)) {
      throw new Error('bulk read returned uneven columns');
    }
    for (i = 0; i < names.length; i++) {
      out.push({
        id: ids[i],
        name: names[i],
        list: listName,
        completed: done ? !!done[i] : false,
        due_date: iso(dues[i]),
        priority: label(pris[i]),
        body: bodies[i] || null,
      });
    }
    return out;
  } catch (e) {
    out = [];
  }

  var items = list.reminders();
  for (i = 0; i < items.length; i++) {
    var r = items[i];
    var isDone = !!r.completed();
    if (isDone && !includeCompleted) continue;
    out.push({
      id: r.id(),
      name: r.name(),
      list: listName,
      completed: isDone,
      due_date: iso(r.dueDate()),
      priority: label(r.priority()),
      body: r.body() || null,
    });
  }
  return out;
}

export function jxaReminderLists(): Array<{ name: string; count: number; incomplete: number | null }> {
  var app = Application('Reminders');
  var lists = app.lists();
  var out = [];
  for (var i = 0; i < lists.length; i++) {
    var incomplete = null;
    try { incomplete = lists[i].reminders.whose({ completed: false }).length; } catch (e) { incomplete = null; }
    out.push({ name: lists[i].name(), count: lists[i].reminders.length, incomplete: incomplete });
  }
  return out;
}

export function jxaRemindersInList(p: { list: string; includeCompleted: boolean }): { items: ReminderItem[] } | { error: string } {
  var app = Application('Reminders');
  var matches = app.lists.whose({ name: p.list });
  if (matches.length === 0) return { error: 'List not found: ' + p.list };
  var list = matches[0];
  return { items: jxaCollectReminders(list, list.name(), p.includeCompleted) };
}

export function jxaAllReminders(p: { includeCompleted: boolean }): ReminderItem[] {
  var app = Application('Reminders');
  var lists = app.lists();
  var out: ReminderItem[] = [];
  for (var i = 0; i < lists.length; i++) {
    out = out.concat(jxaCollectReminders(lists[i], lists[i].name(), p.includeCompleted));
  }
  return out;
}

export function jxaCreateReminder(p: {
  name: string;
  list: string | null;
  body: string | null;
  priority: number;
  dueMs: number | null;
  allDay: boolean;
}): { success: true; name: string; list: string; due_date: string | null } | { error: string } {
  var app = Application('Reminders');
  var target;
  if (p.list) {
    var matches = app.lists.whose({ name: p.list });
    if (matches.length === 0) return { error: 'List not found: ' + p.list };
    target = matches[0];
  } else {
    target = app.defaultList();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  var props: any = { name: p.name, priority: p.priority };
  if (p.body) props.body = p.body;
  var r = app.Reminder(props);
  target.reminders.push(r);

  var due = null;
  if (p.dueMs !== null) {
    var when = new Date(p.dueMs);
    if (p.allDay) {
      try { r.alldayDueDate = when; } catch (e) { r.dueDate = when; }
    } else {
      r.dueDate = when;
    }
    due = when.toISOString();
  }
  return { success: true, name: p.name, list: target.name(), due_date: due };
}

export function jxaCompleteReminder(p: { name: string | null; id: string | null; list: string | null }):
  { success: true; name: string; list: string | null; remaining_matches?: number } | { error: string } {
  var app = Application('Reminders');

  if (p.id) {
    var target;
    var targetName;
    try {
      target = app.reminders.byId(p.id);
      targetName = target.name(); // throws if the id does not resolve
    } catch (e) {
      return { error: 'Reminder not found: ' + p.id };
    }
    if (target.completed()) return { error: 'Reminder is already completed: ' + targetName };
    var targetList = null;
    try { targetList = target.container().name(); } catch (e) { targetList = null; }
    target.completed = true;
    return { success: true, name: targetName, list: targetList };
  }

  var lists;
  if (p.list) {
    lists = app.lists.whose({ name: p.list })();
    if (lists.length === 0) return { error: 'List not found: ' + p.list };
  } else {
    lists = app.lists();
  }

  // Look in every list before acting, so the count of other open reminders
  // with this name covers all of them, not just the list of the first hit.
  var wanted = String(p.name).toLowerCase();
  var firstList = null;
  var firstId = null;
  var total = 0;
  for (var li = 0; li < lists.length; li++) {
    var list = lists[li];
    var ids = null;
    try {
      ids = list.reminders.whose({ name: p.name, completed: false }).id();
    } catch (e) {
      ids = null;
    }

    if (ids === null) {
      // Filtered read refused — walk the list instead. The filter above
      // ignores case, so this does too.
      ids = [];
      var items = list.reminders();
      for (var ri = 0; ri < items.length; ri++) {
        if (String(items[ri].name()).toLowerCase() === wanted && !items[ri].completed()) ids.push(items[ri].id());
      }
    }

    total += ids.length;
    if (firstId === null && ids.length > 0) {
      firstList = list;
      firstId = ids[0];
    }
  }
  if (firstId === null || firstList === null) return { error: 'Reminder not found: ' + p.name };

  var match = firstList.reminders.byId(firstId);
  var matchName = match.name();
  match.completed = true;
  var result: { success: true; name: string; list: string | null; remaining_matches?: number } =
    { success: true, name: matchName, list: firstList.name() };
  if (total > 1) result.remaining_matches = total - 1;
  return result;
}
