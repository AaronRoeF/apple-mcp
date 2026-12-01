import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

import { handleSafariTool } from '../dist/safari.js';
import { makeHome, makeDB, call, cd } from './helpers.mjs';

const daysAgo = n => cd(new Date(Date.now() - n * 86400_000));

function buildHistory(home) {
  return makeDB(home, 'Library/Safari/History.db', db => {
    db.exec(`
      CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, domain_expansion TEXT, visit_count INTEGER);
      CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT);
      INSERT INTO history_items VALUES
        (1, 'https://www.example.com/docs', 'example', 3),
        (2, 'https://news.example.org/a_b', 'news.example', 1),
        (3, 'https://old.example.net/', 'old.example', 1);
    `);
    const visit = db.prepare(`INSERT INTO history_visits (history_item, visit_time, title) VALUES (?, ?, ?)`);
    visit.run(1, daysAgo(3), 'Docs (old title)');
    visit.run(1, daysAgo(2), 'Docs');
    visit.run(1, daysAgo(1), 'Docs — latest');
    visit.run(2, daysAgo(0.5), 'News 100%');
    visit.run(3, daysAgo(40), 'Old page');
  });
}

test('history: recent visits, newest first, with a real domain', t => {
  buildHistory(makeHome(t));
  const recent = call(handleSafariTool, 'apple_safari_history');
  assert.deepEqual(recent.map(h => h.title), ['News 100%', 'Docs — latest', 'Docs', 'Docs (old title)']);
  assert.deepEqual(recent[1], {
    url: 'https://www.example.com/docs', domain: 'example.com', title: 'Docs — latest', visit_count: 3,
    visited_at: recent[1].visited_at,
  });
  assert.equal(call(handleSafariTool, 'apple_safari_history', { days: 60 }).length, 5);
  assert.equal(call(handleSafariTool, 'apple_safari_history', { days: 60, limit: 2.5 }).length, 2);
  assert.equal(call(handleSafariTool, 'apple_safari_history', { days: 0.75 }).length, 1);
});

test('search history: one row per page with its latest visit; wildcards are literal', t => {
  buildHistory(makeHome(t));
  const search = query => call(handleSafariTool, 'apple_safari_search_history', { query });

  // Three visits to the same page used to come back as three results.
  assert.deepEqual(search('docs').map(h => [h.url, h.title]), [['https://www.example.com/docs', 'Docs — latest']]);
  // Matching only an older visit's title still reports the page's most recent visit.
  const viaOldTitle = search('old title');
  assert.equal(viaOldTitle.length, 1);
  assert.equal(viaOldTitle[0].visited_at, search('docs')[0].visited_at);
  assert.deepEqual(search('example').map(h => h.domain), ['news.example.org', 'example.com', 'old.example.net']);
  assert.deepEqual(search('100%').map(h => h.title), ['News 100%']);
  assert.deepEqual(search('a_b').map(h => h.domain), ['news.example.org']);
  assert.deepEqual(search('%'), [search('100%')[0]]);
});

test('history without the database explains itself', t => {
  makeHome(t);
  assert.match(call(handleSafariTool, 'apple_safari_history').error, /Database not found: ~\/Library\/Safari\/History.db/);
});

test('a folder macOS will not let us read is reported as blocked, not as missing', { skip: process.getuid?.() === 0 }, t => {
  const home = makeHome(t);
  buildHistory(home);
  buildBookmarks(home);
  const dir = join(home, 'Library/Safari');
  chmodSync(dir, 0o000);
  try {
    assert.match(call(handleSafariTool, 'apple_safari_history').error, /Cannot open .*History\.db.*Full Disk Access/);
    assert.match(call(handleSafariTool, 'apple_safari_bookmarks').error, /Cannot read Safari's Bookmarks\.plist.*Full Disk Access/);
  } finally {
    chmodSync(dir, 0o700); // so the temp home can be removed
  }
});

const BOOKMARKS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>WebBookmarkType</key><string>WebBookmarkTypeList</string>
  <key>Title</key><string></string>
  <key>Sync</key><dict><key>ServerData</key><data>AAECAwQFBgc=</data></dict>
  <key>Children</key><array>
    <dict><key>WebBookmarkType</key><string>WebBookmarkTypeProxy</string><key>Title</key><string>History</string></dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Title</key><string>BookmarksBar</string>
      <key>Children</key><array>
        <dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>URLString</key><string>https://example.com/</string>
          <key>URIDictionary</key><dict><key>title</key><string>Example</string></dict></dict>
        <dict><key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Title</key><string>Recipes</string>
          <key>Children</key><array>
            <dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>URLString</key><string>https://bread.example/</string>
              <key>URIDictionary</key><dict><key>title</key><string>Bread</string></dict></dict>
          </array></dict>
      </array>
    </dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Title</key><string>BookmarksMenu</string>
      <key>Children</key><array>
        <dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>URLString</key><string>https://untitled.example/</string></dict>
      </array>
    </dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Title</key><string>com.apple.ReadingList</string>
      <key>Children</key><array>
        <dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>URLString</key><string>https://older.example/post</string>
          <key>URIDictionary</key><dict><key>title</key><string>Older post</string></dict>
          <key>ReadingList</key><dict><key>DateAdded</key><date>2024-05-01T10:00:00Z</date><key>PreviewText</key><string>An older preview</string></dict></dict>
        <dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>URLString</key><string>https://newer.example/post</string>
          <key>URIDictionary</key><dict><key>title</key><string>Newer post</string></dict>
          <key>ReadingList</key><dict><key>DateAdded</key><date>2026-05-01T10:00:00Z</date></dict></dict>
      </array>
    </dict>
  </array>
</dict></plist>`;

/** Write a Bookmarks.plist with the dates and raw data the real one has. */
function buildBookmarks(home, { binary = true } = {}) {
  const dir = join(home, 'Library/Safari');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'Bookmarks.plist');
  writeFileSync(file, BOOKMARKS_XML);
  if (binary) execFileSync('/usr/bin/plutil', ['-convert', 'binary1', file]);
  return file;
}

const EXPECTED_BOOKMARKS = [
  { title: 'Example', url: 'https://example.com/', folder: 'Favorites' },
  { title: 'Bread', url: 'https://bread.example/', folder: 'Favorites > Recipes' },
  { title: 'https://untitled.example/', url: 'https://untitled.example/', folder: 'Bookmarks Menu' },
];
const EXPECTED_READING_LIST = [
  { title: 'Newer post', url: 'https://newer.example/post', date_added: '2026-05-01T10:00:00.000Z', preview: null },
  { title: 'Older post', url: 'https://older.example/post', date_added: '2024-05-01T10:00:00.000Z', preview: 'An older preview' },
];

for (const binary of [true, false]) {
  const label = binary ? 'binary plist' : 'XML plist';

  test(`bookmarks from a ${label} holding dates and data`, { skip: process.platform !== 'darwin' }, t => {
    const file = buildBookmarks(makeHome(t), { binary });
    // The reason the old implementation failed: this file cannot be converted to JSON.
    assert.throws(() => execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { stdio: 'pipe' }));

    assert.deepEqual(call(handleSafariTool, 'apple_safari_bookmarks'), EXPECTED_BOOKMARKS);
    assert.deepEqual(call(handleSafariTool, 'apple_safari_bookmarks', { folder: 'recipes' }).map(b => b.title), ['Bread']);
    assert.deepEqual(call(handleSafariTool, 'apple_safari_bookmarks', { folder: 'Favorites' }).map(b => b.title), ['Example', 'Bread']);
    assert.deepEqual(call(handleSafariTool, 'apple_safari_bookmarks', { folder: 'BookmarksBar' }).map(b => b.title), ['Example', 'Bread']);
  });

  test(`reading list from a ${label}, newest first`, { skip: process.platform !== 'darwin' }, t => {
    buildBookmarks(makeHome(t), { binary });
    assert.deepEqual(call(handleSafariTool, 'apple_safari_reading_list'), EXPECTED_READING_LIST);
  });
}

test('bookmarks without the file', t => {
  makeHome(t);
  assert.match(call(handleSafariTool, 'apple_safari_bookmarks').error, /Bookmarks.plist not found/);
  assert.match(call(handleSafariTool, 'apple_safari_reading_list').error, /Bookmarks.plist not found/);
});
