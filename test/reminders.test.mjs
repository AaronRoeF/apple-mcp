// Reminders logic, exercised against a stand-in for JXA's Application object.
// The script functions are the same source that is shipped to osascript.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  jxaCollectReminders, jxaReminderLists, jxaRemindersInList, jxaAllReminders,
  jxaCreateReminder, jxaCompleteReminder, filterDue, filterByName, createReminderParams,
} from '../dist/reminders.js';

// --- A minimal fake of the Reminders scripting interface ---

let nextId = 1;

function makeReminder(data, list) {
  const state = { id: `x-apple-reminder://${nextId++}`, completed: false, dueDate: null, alldayDueDate: null, priority: 0, body: null, ...data };
  const item = { _state: state, _list: list };
  for (const key of Object.keys(state)) {
    Object.defineProperty(item, key, {
      enumerable: true,
      get: () => () => (key === 'dueDate' ? state.dueDate ?? state.alldayDueDate : state[key]),
      set: value => { state[key] = value; },
    });
  }
  item.container = () => list;
  return item;
}

/** An element collection: callable, indexable, filterable, with bulk property reads. */
function collection(getItems, { bulk = true, owner = null } = {}) {
  const coll = () => getItems();
  Object.defineProperty(coll, 'length', { configurable: true, get: () => getItems().length });
  coll.whose = filter => {
    if (!bulk) throw new Error('whose not supported');
    return collection(() => getItems().filter(it => Object.entries(filter).every(([k, v]) => it[k]() === v)), { bulk, owner });
  };
  coll.byId = id => {
    const found = getItems().find(it => it.id() === id);
    if (!found) return { name() { throw new Error("Can't get object."); } };
    return found;
  };
  coll.push = item => { owner.push(item); item._list = owner._listRef; return owner.length; };
  for (const prop of ['name', 'id', 'completed', 'dueDate', 'priority', 'body']) {
    // defineProperty, because a function's own `name` is not writable.
    Object.defineProperty(coll, prop, {
      configurable: true,
      value: () => {
        if (!bulk) throw new Error('bulk read not supported');
        return getItems().map(it => it[prop]());
      },
    });
  }
  return new Proxy(coll, {
    get: (target, key) => (typeof key === 'string' && /^\d+$/.test(key) ? getItems()[Number(key)] : target[key]),
  });
}

function makeApp(listsData, options = {}) {
  const lists = listsData.map(({ name, reminders }) => {
    const store = [];
    const list = { name: () => name };
    store._listRef = list;
    for (const r of reminders) store.push(makeReminder(r, list));
    list.reminders = collection(() => store, { ...options, owner: store });
    list._store = store;
    return list;
  });
  const app = {
    lists: collection(() => lists, { bulk: true }),
    reminders: collection(() => lists.flatMap(l => l._store), options),
    defaultList: () => lists[0],
    Reminder: props => makeReminder(props, null),
    _lists: lists,
  };
  return app;
}

function install(app) {
  globalThis.Application = name => {
    assert.equal(name, 'Reminders');
    return app;
  };
}

const due = new Date(2026, 5, 15, 9, 0, 0);

function sampleApp(options) {
  return makeApp([
    { name: 'Inbox', reminders: [
      { name: 'Buy milk', priority: 1, dueDate: due, body: 'two\nlines' },
      { name: 'Done thing', completed: true },
      { name: 'Call Sam', priority: 9 },
    ] },
    { name: 'Work', reminders: [
      { name: 'Ship it', priority: 5 },
      { name: 'Call Sam' },
      { name: 'Call Sam' },
    ] },
  ], options);
}

beforeEach(() => { nextId = 1; });

for (const [label, options] of [['bulk reads', { bulk: true }], ['per-reminder fallback', { bulk: false }]]) {
  test(`collects reminders (${label})`, () => {
    const app = sampleApp(options);
    install(app);

    const open = jxaCollectReminders(app._lists[0], 'Inbox', false);
    assert.deepEqual(open.map(r => r.name), ['Buy milk', 'Call Sam']);
    assert.deepEqual(open[0], {
      id: 'x-apple-reminder://1', name: 'Buy milk', list: 'Inbox', completed: false,
      due_date: due.toISOString(), priority: 'high', body: 'two\nlines',
    });
    assert.equal(open[1].priority, 'low');
    assert.equal(open[1].due_date, null);

    const all = jxaCollectReminders(app._lists[0], 'Inbox', true);
    assert.deepEqual(all.map(r => [r.name, r.completed]), [['Buy milk', false], ['Done thing', true], ['Call Sam', false]]);
  });

  test(`completes by name and reports what happened (${label})`, () => {
    const app = sampleApp(options);
    install(app);

    // Regression: success used to come back as empty output and surface as a JSON error.
    assert.deepEqual(jxaCompleteReminder({ name: 'Buy milk', id: null, list: null }), { success: true, name: 'Buy milk', list: 'Inbox' });
    assert.equal(app._lists[0]._store[0].completed(), true);

    // Already complete -> no longer matches.
    assert.deepEqual(jxaCompleteReminder({ name: 'Buy milk', id: null, list: null }), { error: 'Reminder not found: Buy milk' });

    // Narrowed to a list, with duplicates left over.
    assert.deepEqual(jxaCompleteReminder({ name: 'Call Sam', id: null, list: 'Work' }), { success: true, name: 'Call Sam', list: 'Work', remaining_matches: 1 });
    assert.equal(app._lists[0]._store[2].completed(), false);

    assert.deepEqual(jxaCompleteReminder({ name: 'x', id: null, list: 'Nope' }), { error: 'List not found: Nope' });
  });
}

test('an empty list yields no reminders', () => {
  const app = makeApp([{ name: 'Empty', reminders: [] }]);
  install(app);
  assert.deepEqual(jxaCollectReminders(app._lists[0], 'Empty', false), []);
  assert.deepEqual(jxaAllReminders({ includeCompleted: true }), []);
});

test('lists report total and incomplete counts', () => {
  install(sampleApp());
  assert.deepEqual(jxaReminderLists(), [
    { name: 'Inbox', count: 3, incomplete: 2 },
    { name: 'Work', count: 3, incomplete: 3 },
  ]);
});

test('reading one list, and a list that does not exist', () => {
  install(sampleApp());
  assert.equal(jxaRemindersInList({ list: 'Work', includeCompleted: false }).items.length, 3);
  assert.deepEqual(jxaRemindersInList({ list: 'Nope', includeCompleted: false }), { error: 'List not found: Nope' });
});

test('create: default list, named list, missing list', () => {
  const app = sampleApp();
  install(app);

  const base = { body: null, priority: 0, dueMs: null, allDay: false };
  assert.deepEqual(jxaCreateReminder({ ...base, name: 'New one', list: null }), { success: true, name: 'New one', list: 'Inbox', due_date: null });
  assert.equal(app._lists[0]._store.at(-1).name(), 'New one');

  const withBody = jxaCreateReminder({ ...base, name: 'It\'s "quoted"', list: 'Work', body: 'line one\nline two', priority: 1 });
  assert.equal(withBody.list, 'Work');
  const created = app._lists[1]._store.at(-1);
  assert.equal(created.name(), 'It\'s "quoted"');
  assert.equal(created.body(), 'line one\nline two');
  assert.equal(created.priority(), 1);

  // Regression: this used to print nothing and surface as "Unexpected end of JSON input".
  assert.deepEqual(jxaCreateReminder({ ...base, name: 'x', list: 'Nope' }), { error: 'List not found: Nope' });
});

test('create: timed and all-day due dates', () => {
  const app = sampleApp();
  install(app);
  const base = { list: null, body: null, priority: 0 };

  const timed = new Date(2026, 11, 1, 9, 30, 0);
  assert.equal(jxaCreateReminder({ ...base, name: 'Timed', dueMs: timed.getTime(), allDay: false }).due_date, timed.toISOString());
  assert.equal(app._lists[0]._store.at(-1)._state.dueDate.getTime(), timed.getTime());
  assert.equal(app._lists[0]._store.at(-1)._state.alldayDueDate, null);

  const allDay = new Date(2026, 11, 1);
  jxaCreateReminder({ ...base, name: 'All day', dueMs: allDay.getTime(), allDay: true });
  const stored = app._lists[0]._store.at(-1)._state;
  assert.equal(stored.alldayDueDate.getDate(), 1); // 1 December locally, not 30 November
  assert.equal(stored.dueDate, null);
});

test('complete by id', () => {
  const app = sampleApp();
  install(app);
  const target = app._lists[1]._store[2];
  assert.deepEqual(jxaCompleteReminder({ name: null, id: target.id(), list: null }), { success: true, name: 'Call Sam', list: 'Work' });
  assert.equal(target.completed(), true);
  assert.equal(app._lists[1]._store[1].completed(), false);
  assert.match(jxaCompleteReminder({ name: null, id: target.id(), list: null }).error, /already completed/);
  assert.match(jxaCompleteReminder({ name: null, id: 'x-apple-reminder://999', list: null }).error, /Reminder not found/);
});

test('filterDue buckets by local day', () => {
  const now = new Date(2026, 5, 15, 14, 0, 0);
  const item = (name, date, completed = false) => ({ id: name, name, list: 'L', completed, due_date: date ? date.toISOString() : null, priority: 'none', body: null });
  const items = [
    item('yesterday', new Date(2026, 5, 14, 23, 59)),
    item('this morning', new Date(2026, 5, 15, 8, 0)),
    item('tonight', new Date(2026, 5, 15, 23, 0)),
    item('in 3 days', new Date(2026, 5, 18, 9, 0)),
    item('in 8 days', new Date(2026, 5, 23, 9, 0)),
    item('no date', null),
    item('done', new Date(2026, 5, 15, 9, 0), true),
  ];
  assert.deepEqual(filterDue(items, 'today', now).map(i => i.name), ['this morning', 'tonight']);
  assert.deepEqual(filterDue(items, 'week', now).map(i => i.name), ['this morning', 'tonight', 'in 3 days']);
  assert.deepEqual(filterDue(items, 'overdue', now).map(i => i.name), ['yesterday']);
});

test('filterByName is a case-insensitive substring match', () => {
  const items = [{ name: 'Call Sam' }, { name: 'email SAMANTHA' }, { name: 'Other' }];
  assert.deepEqual(filterByName(items, 'sam').map(i => i.name), ['Call Sam', 'email SAMANTHA']);
});

for (const [label, options] of [['bulk reads', { bulk: true }], ['per-reminder fallback', { bulk: false }]]) {
  test(`complete by name counts the other matches in every list (${label})`, () => {
    const app = sampleApp(options);
    install(app);
    // Three open "Call Sam": one in Inbox, two in Work. No list given.
    assert.deepEqual(jxaCompleteReminder({ name: 'Call Sam', id: null, list: null }), { success: true, name: 'Call Sam', list: 'Inbox', remaining_matches: 2 });
    assert.equal(app._lists[0]._store[2].completed(), true);
    assert.equal(app._lists[1]._store[1].completed(), false);
  });
}

test('the fallback walk matches names without regard to case, as the filter does', () => {
  const app = sampleApp({ bulk: false });
  install(app);
  assert.equal(jxaCompleteReminder({ name: 'buy MILK', id: null, list: null }).success, true);
});

test('createReminderParams: a plain date is all-day on that local day; a date-time is timed', () => {
  // Regression for "due 1 December created a reminder on 30 November".
  const allDay = createReminderParams({ name: 'Pay rent', due_date: '2026-12-01', priority: 'high', list_name: 'Home' });
  assert.deepEqual(allDay.params, {
    name: 'Pay rent', list: 'Home', body: null, priority: 1,
    dueMs: new Date(2026, 11, 1).getTime(), allDay: true,
  });
  assert.equal(allDay.allDayDate, '2026-12-01');

  const timed = createReminderParams({ name: 'Call', due_date: '2026-12-01T09:30' });
  assert.equal(timed.params.dueMs, new Date(2026, 11, 1, 9, 30).getTime());
  assert.equal(timed.params.allDay, false);
  assert.equal(timed.allDayDate, null);
  assert.equal(timed.params.priority, 0);

  assert.equal(createReminderParams({ name: 'No date' }).params.dueMs, null);
  assert.deepEqual([1, 5, 9].map((n, i) => createReminderParams({ name: 'x', priority: ['high', 'medium', 'low'][i] }).params.priority), [1, 5, 9]);
  assert.throws(() => createReminderParams({ name: 'x', priority: 'urgent' }), /Invalid priority/);
  assert.throws(() => createReminderParams({ name: 'x', due_date: 'soon' }), /Invalid due_date/);
  assert.throws(() => createReminderParams({ name: 'x', due_date: '2026-12' }), /Invalid due_date/);
  assert.throws(() => createReminderParams({}), /Missing required parameter: name/);
});
