import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleNotesTool, resolveNote, textToNoteHTML, jxaReadNote, jxaCreateNote } from '../dist/notes.js';
import { makeHome, makeDB, call, cd } from './helpers.mjs';

const NOTES_PATH = 'Library/Group Containers/group.com.apple.notes/NoteStore.sqlite';
const STORE_UUID = '11111111-2222-3333-4444-555555555555';
const at = (y, m, d) => cd(new Date(Date.UTC(y, m - 1, d, 12)));

/** A Notes store in the current layout: notes and folders share one table. */
function buildNotes(home) {
  return makeDB(home, NOTES_PATH, db => {
    db.exec(`
      CREATE TABLE Z_METADATA (Z_VERSION INTEGER, Z_UUID TEXT);
      CREATE TABLE ZICCLOUDSYNCINGOBJECT (
        Z_PK INTEGER PRIMARY KEY, ZTITLE1 TEXT, ZTITLE2 TEXT, ZSNIPPET TEXT, ZFOLDER INTEGER,
        ZFOLDERTYPE INTEGER, ZMARKEDFORDELETION INTEGER,
        ZCREATIONDATE1 REAL, ZCREATIONDATE3 REAL, ZMODIFICATIONDATE1 REAL);
    `);
    db.prepare(`INSERT INTO Z_METADATA VALUES (1, ?)`).run(STORE_UUID);

    const folder = db.prepare(`INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZTITLE2, ZFOLDERTYPE, ZMARKEDFORDELETION) VALUES (?, ?, ?, ?)`);
    folder.run(1, 'Notes', 0, 0);
    folder.run(2, 'Recipes', 0, 0);
    folder.run(3, 'Recently Deleted', 1, 0);
    folder.run(4, 'Old folder', 0, 1);

    const note = db.prepare(`INSERT INTO ZICCLOUDSYNCINGOBJECT
      (Z_PK, ZTITLE1, ZSNIPPET, ZFOLDER, ZMARKEDFORDELETION, ZCREATIONDATE3, ZMODIFICATIONDATE1) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    note.run(10, 'Shopping', 'milk, eggs', 1, 0, at(2024, 1, 1), at(2026, 3, 1));
    note.run(11, 'Pancakes', 'flour 100% wholemeal', 2, 0, at(2024, 2, 1), at(2026, 2, 1));
    note.run(12, 'Meeting notes', 'first draft', 1, 0, at(2024, 3, 1), at(2026, 1, 1));
    note.run(13, 'Meeting notes', 'second draft', 2, 0, at(2025, 3, 1), at(2026, 4, 1));
    note.run(14, 'Thrown away', 'in the trash', 3, 0, at(2025, 1, 1), at(2026, 5, 1));
    note.run(15, 'Sync-deleted', 'flagged for deletion', 1, 1, at(2025, 1, 1), at(2026, 6, 1));
    note.run(16, 'Budget_2026', 'numbers', 1, 0, at(2025, 5, 1), at(2025, 12, 1));
  });
}

test('list: newest first, without trashed or deleted notes', t => {
  buildNotes(makeHome(t));
  const notes = call(handleNotesTool, 'apple_notes_list');
  assert.deepEqual(notes.map(n => n.id), [13, 10, 11, 12, 16]);
  assert.deepEqual(notes[0], {
    id: 13, title: 'Meeting notes', snippet: 'second draft', folder: 'Recipes',
    modified: '2026-04-01T12:00:00.000Z', created: '2025-03-01T12:00:00.000Z',
  });
});

test('list: limit and offset are coerced instead of breaking the query', t => {
  buildNotes(makeHome(t));
  const ids = args => call(handleNotesTool, 'apple_notes_list', args).map(n => n.id);
  assert.deepEqual(ids({ limit: 2 }), [13, 10]);
  assert.deepEqual(ids({ limit: 2.9 }), [13, 10]); // was: "datatype mismatch"
  assert.deepEqual(ids({ limit: -1 }), [13]); // was: every note in the library
  assert.deepEqual(ids({ limit: '2', offset: '1' }), [10, 11]);
  assert.match(call(handleNotesTool, 'apple_notes_list', { limit: 'lots' }).error, /Invalid limit/);
  assert.deepEqual(call(handleNotesTool, 'apple_notes_recent', { count: 1 }).map(n => n.id), [13]);
});

test('search: title or snippet, wildcards taken literally, trash excluded', t => {
  buildNotes(makeHome(t));
  const ids = query => call(handleNotesTool, 'apple_notes_search', { query }).map(n => n.id);
  assert.deepEqual(ids('meeting'), [13, 12]);
  assert.deepEqual(ids('eggs'), [10]);
  assert.deepEqual(ids('100%'), [11]);
  assert.deepEqual(ids('%'), [11]); // not "everything"
  assert.deepEqual(ids('budget_'), [16]);
  assert.deepEqual(ids('trash'), []);
  assert.match(call(handleNotesTool, 'apple_notes_search', {}).error, /Missing required parameter: query/);
});

test('folders, by_folder and stats agree and leave out Recently Deleted', t => {
  buildNotes(makeHome(t));
  assert.deepEqual(call(handleNotesTool, 'apple_notes_folders'), [
    { id: 1, name: 'Notes', note_count: 3 },
    { id: 2, name: 'Recipes', note_count: 2 },
  ]);
  assert.deepEqual(call(handleNotesTool, 'apple_notes_by_folder', { folder: 'recipes' }).map(n => n.id), [13, 11]);
  assert.deepEqual(call(handleNotesTool, 'apple_notes_by_folder', { folder: 'Recently Deleted' }), []);
  assert.deepEqual(call(handleNotesTool, 'apple_notes_stats'), {
    total_notes: 5,
    notes_per_folder: [{ folder: 'Notes', count: 3 }, { folder: 'Recipes', count: 2 }],
    date_range: { earliest_created: '2024-01-01T12:00:00.000Z', latest_modified: '2026-04-01T12:00:00.000Z' },
  });
});

test('resolveNote: by id, by title, duplicates, folder, and the id Notes itself uses', t => {
  buildNotes(makeHome(t));

  const byId = resolveNote({ id: 12 });
  assert.equal(byId.note.snippet, 'first draft');
  assert.equal(byId.matches, 1);
  assert.equal(byId.scriptingId, `x-coredata://${STORE_UUID}/ICNote/p12`);

  // Two notes share the title: the most recently modified wins, and the count is reported.
  const byTitle = resolveNote({ title: 'Meeting notes' });
  assert.equal(byTitle.note.id, 13);
  assert.equal(byTitle.matches, 2);

  assert.equal(resolveNote({ title: 'Meeting notes', folder: 'notes' }).note.id, 12);
  assert.equal(resolveNote({ id: '10' }).note.title, 'Shopping');
  assert.equal(resolveNote({ title: 'Thrown away' }), null);
  assert.equal(resolveNote({ id: 14 }), null);
  assert.equal(resolveNote({ title: 'No such note' }), null);
  assert.throws(() => resolveNote({}), /Missing required parameter: title \(or id\)/);
  assert.throws(() => resolveNote({ id: 'abc' }), /Invalid id/);
});

test('get reports a missing note without calling the Notes app', t => {
  buildNotes(makeHome(t));
  assert.equal(call(handleNotesTool, 'apple_notes_get', { title: 'No such note' }).error, 'No note found with that title');
  assert.equal(call(handleNotesTool, 'apple_notes_get', { id: 999 }).error, 'No note found with id: 999');
});

test('older layout: creation date in ZCREATIONDATE1, no folder types', t => {
  makeDB(makeHome(t), NOTES_PATH, db => {
    db.exec(`
      CREATE TABLE Z_METADATA (Z_VERSION INTEGER, Z_UUID TEXT);
      CREATE TABLE ZICCLOUDSYNCINGOBJECT (
        Z_PK INTEGER PRIMARY KEY, ZTITLE1 TEXT, ZTITLE2 TEXT, ZSNIPPET TEXT, ZFOLDER INTEGER,
        ZMARKEDFORDELETION INTEGER, ZCREATIONDATE1 REAL, ZMODIFICATIONDATE1 REAL);
      INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZTITLE2) VALUES (1, 'Notes');
    `);
    db.prepare(`INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZTITLE1, ZSNIPPET, ZFOLDER, ZCREATIONDATE1, ZMODIFICATIONDATE1) VALUES (10, 'Old note', 's', 1, ?, ?)`)
      .run(at(2020, 1, 1), at(2021, 1, 1));
  });
  assert.deepEqual(call(handleNotesTool, 'apple_notes_list'), [{
    id: 10, title: 'Old note', snippet: 's', folder: 'Notes',
    modified: '2021-01-01T12:00:00.000Z', created: '2020-01-01T12:00:00.000Z',
  }]);
});

test('textToNoteHTML keeps line breaks and literal angle brackets', () => {
  assert.equal(textToNoteHTML('one\ntwo'), '<div>one</div><div>two</div>');
  assert.equal(textToNoteHTML('one\ntwo\n'), '<div>one</div><div>two</div>'); // a final newline is not an empty paragraph
  assert.equal(textToNoteHTML('one\n\n'), '<div>one</div><div><br></div>');
  assert.equal(textToNoteHTML('a\r\n\r\nb'), '<div>a</div><div><br></div><div>b</div>');
  assert.equal(textToNoteHTML('if a < b && b > c'), '<div>if a &lt; b &amp;&amp; b &gt; c</div>');
  assert.equal(textToNoteHTML('<script>x</script>'), '<div>&lt;script&gt;x&lt;/script&gt;</div>');
});

// --- The scripts shipped to osascript, run against a stand-in for Notes ---

function fakeNotes({ notes = [], folders = ['Notes', 'Recipes'], defaultFolder = 'Notes' } = {}) {
  const created = [];
  const folderObjects = folders.map(name => ({
    name: () => name,
    notes: { push: note => created.push({ folder: name, ...note }) },
  }));
  const list = items => {
    const coll = { byId: id => { const n = items.find(x => x.id === id); if (!n) throw new Error("Can't get object."); return n; }, id: () => items.map(x => x.id) };
    coll.whose = ({ name }) => { const hits = items.filter(x => x.name().toLowerCase() === name.toLowerCase()); return Object.assign(list(hits), { length: hits.length, 0: hits[0] }); };
    return coll;
  };
  const noteObjects = notes.map(n => ({ id: n.id, name: () => n.name, properties: () => n }));
  globalThis.Application = () => ({
    notes: list(noteObjects),
    folders: list(folderObjects),
    defaultAccount: () => ({ defaultFolder: () => folderObjects.find(f => f.name() === defaultFolder) }),
    Note: props => props,
  });
  return created;
}

test('jxaReadNote: by id, falling back to title, locked and missing notes', () => {
  const when = new Date('2026-01-02T03:04:05Z');
  const note = { id: 'x-coredata://S/ICNote/p1', name: 'Plan', plaintext: 'Plan\nstep one', passwordProtected: false, creationDate: when, modificationDate: when };
  fakeNotes({ notes: [note, { ...note, id: 'x-coredata://S/ICNote/p2', name: 'Secret', passwordProtected: true }] });

  const expected = { title: 'Plan', body: 'Plan\nstep one', creationDate: when.toISOString(), modificationDate: when.toISOString() };
  assert.deepEqual(jxaReadNote({ id: 'x-coredata://S/ICNote/p1', title: 'Plan' }), expected);
  assert.deepEqual(jxaReadNote({ id: 'x-coredata://S/ICNote/p999', title: 'Plan' }), expected);
  assert.match(jxaReadNote({ id: 'x-coredata://S/ICNote/p2', title: 'Secret' }).error, /locked/);
  assert.match(jxaReadNote({ id: 'x-coredata://S/ICNote/p999', title: 'Nope' }).error, /could not find/);
});

test('jxaReadNote: the title fallback refuses to guess between different notes', () => {
  const when = new Date('2026-01-02T03:04:05Z');
  const base = { name: 'Plan', passwordProtected: false, creationDate: when, modificationDate: when };
  const a = { ...base, id: 'x-coredata://S/ICNote/p1', plaintext: 'the right one' };
  const b = { ...base, id: 'x-coredata://S/ICNote/p2', plaintext: 'A DIFFERENT NOTE' };

  // Two notes share the title and the id did not resolve: say so, don't return one of them.
  fakeNotes({ notes: [a, b] });
  assert.match(jxaReadNote({ id: 'x-coredata://S/ICNote/p999', title: 'Plan' }).error, /2 notes with that title/);

  // The Notes app can list one note more than once; that is still one note.
  fakeNotes({ notes: [a, a, a] });
  assert.equal(jxaReadNote({ id: 'x-coredata://S/ICNote/p999', title: 'Plan' }).body, 'the right one');
});

test('jxaCreateNote: default folder, named folder, missing folder', () => {
  const created = fakeNotes();
  assert.deepEqual(jxaCreateNote({ title: 'T', html: '<div>b</div>', folder: null }), { success: true, title: 'T', folder: 'Notes' });
  assert.deepEqual(jxaCreateNote({ title: 'It\'s "x"', html: '<div>b</div>', folder: 'recipes' }), { success: true, title: 'It\'s "x"', folder: 'Recipes' });
  assert.deepEqual(jxaCreateNote({ title: 'T', html: '', folder: 'Nope' }), { error: 'Folder not found: Nope' });
  assert.deepEqual(created, [
    { folder: 'Notes', name: 'T', body: '<div>b</div>' },
    { folder: 'Recipes', name: 'It\'s "x"', body: '<div>b</div>' },
  ]);
});
