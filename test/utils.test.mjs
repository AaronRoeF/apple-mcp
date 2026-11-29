import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import { intArg, strArg, requireStr, boolArg, likePattern } from '../dist/utils/args.js';
import { parseDateArg, localISOString, localDateString, addLocalDays, startOfLocalDay, coreDataToISO, dateToCoreData } from '../dist/utils/dates.js';
import { pathState } from '../dist/utils/paths.js';
import { chmodSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseBinaryPlist } from '../dist/utils/bplist.js';
import { buildJXAScript, runJXA, describeJXAError } from '../dist/utils/jxa.js';
import { UserError } from '../dist/utils/result.js';

// --- arguments ---

test('intArg truncates fractions, clamps, and accepts numeric strings', () => {
  assert.equal(intArg({}, 'limit', 20), 20);
  assert.equal(intArg({ limit: 2.9 }, 'limit', 20), 2); // SQLite rejects LIMIT 2.9
  assert.equal(intArg({ limit: -1 }, 'limit', 20), 1); // LIMIT -1 means "no limit" in SQLite
  assert.equal(intArg({ limit: 0 }, 'limit', 20), 1);
  assert.equal(intArg({ limit: '7' }, 'limit', 20), 7);
  assert.equal(intArg({ limit: 1e9 }, 'limit', 20), 500);
  assert.equal(intArg({ offset: 0 }, 'offset', 0, { min: 0 }), 0);
  assert.throws(() => intArg({ limit: 'abc' }, 'limit', 20), UserError);
});

test('string and boolean arguments', () => {
  assert.equal(strArg({ a: '' }, 'a'), undefined);
  assert.equal(strArg({ a: 5 }, 'a'), '5');
  assert.throws(() => strArg({ a: {} }, 'a'), UserError);
  assert.throws(() => requireStr({}, 'query'), /Missing required parameter: query/);
  assert.equal(boolArg({ x: 'true' }, 'x'), true);
  assert.equal(boolArg({}, 'x'), false);
  assert.equal(boolArg({ x: '' }, 'x', true), true);
  assert.throws(() => boolArg({ x: 'yes' }, 'x'), UserError);
});

test('likePattern escapes LIKE wildcards', () => {
  assert.equal(likePattern('100%_a\\b'), '%100\\%\\_a\\\\b%');
});

// --- dates ---

test('a plain date is that day in local time, not UTC midnight', () => {
  const parsed = parseDateArg('2026-12-01');
  assert.equal(parsed.dateOnly, true);
  assert.equal(parsed.date.getFullYear(), 2026);
  assert.equal(parsed.date.getMonth(), 11);
  assert.equal(parsed.date.getDate(), 1);
  assert.equal(parsed.date.getHours(), 0);
});

test('date-times and bad dates', () => {
  const local = parseDateArg('2026-12-01T09:30');
  assert.equal(local.dateOnly, false);
  assert.equal(local.date.getHours(), 9);
  assert.equal(parseDateArg('2026-12-01T09:30:00Z').date.toISOString(), '2026-12-01T09:30:00.000Z');
  assert.equal(parseDateArg('garbage'), null);
  assert.equal(parseDateArg('2026-02-31'), null);
});

test('other ways of naming a day are whole days too; a bare year or month is refused', () => {
  for (const text of ['2026-3-1', '2026/03/01', ' 2026-03-01 ', 'March 1, 2026']) {
    const parsed = parseDateArg(text);
    assert.equal(parsed.dateOnly, true, text);
    assert.deepEqual([parsed.date.getFullYear(), parsed.date.getMonth(), parsed.date.getDate(), parsed.date.getHours()], [2026, 2, 1, 0], text);
  }
  assert.equal(parseDateArg('2026-03-01t09:30').dateOnly, false);
  // Date would read each of these as UTC, landing on the previous local day west of Greenwich.
  for (const text of ['2026', '2026-12', '2026-12-01Z', '2026-12-01+00:00']) assert.equal(parseDateArg(text), null, text);
});

test('day boundaries where daylight saving starts at midnight', { skip: process.platform === 'win32' }, () => {
  // In Beirut, 29 March 2026 has no 00:00: the day starts at 01:00. The next
  // day must still start at 00:00, not inherit the 01:00.
  const dates = fileURLToPath(new URL('../dist/utils/dates.js', import.meta.url));
  const script = `
    const { startOfLocalDay, localISOString } = await import(${JSON.stringify('file://' + dates)});
    const noon = new Date(2026, 2, 29, 12);
    console.log(JSON.stringify([0, 1, 7].map(n => localISOString(startOfLocalDay(noon, n)))));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: 'Asia/Beirut' }, encoding: 'utf-8' });
  assert.deepEqual(JSON.parse(out), ['2026-03-29T01:00:00+03:00', '2026-03-30T00:00:00+03:00', '2026-04-05T00:00:00+03:00']);
  assert.equal(startOfLocalDay(new Date(2026, 5, 15, 14), 1).getDate(), 16);
});

test('pathState tells a missing path from one that cannot be examined', { skip: process.getuid?.() === 0 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'apple-mcp-perm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'locked'));
  writeFileSync(join(dir, 'locked', 'file'), 'x');
  assert.equal(pathState(join(dir, 'locked', 'file')), 'present');
  assert.equal(pathState(join(dir, 'nope')), 'missing');
  chmodSync(join(dir, 'locked'), 0o000);
  try {
    assert.equal(pathState(join(dir, 'locked', 'file')), 'denied');
  } finally {
    chmodSync(join(dir, 'locked'), 0o700);
  }
});

test('local formatting round-trips and day arithmetic keeps wall-clock time', () => {
  const date = new Date(2026, 2, 8, 9, 30, 0); // 8 March: a US DST-change day
  assert.equal(new Date(localISOString(date)).getTime(), date.getTime());
  assert.match(localISOString(date), /^2026-03-08T09:30:00[+-]\d\d:\d\d$/);
  assert.equal(localDateString(date), '2026-03-08');
  assert.equal(addLocalDays(date, 1).getHours(), 9);
  assert.equal(coreDataToISO(dateToCoreData(date)), date.toISOString());
});

// --- binary plist ---

test('parseBinaryPlist reads every value type plutil can write', { skip: process.platform !== 'darwin' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'apple-mcp-plist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.plist');
  writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>ascii</key><string>hello</string>
  <key>unicode</key><string>caf\u00e9 \u65e5\u672c\u8a9e \ud83d\udcd3</string>
  <key>long</key><string>${'x'.repeat(300)}</string>
  <key>int</key><integer>42</integer>
  <key>big</key><integer>5000000000</integer>
  <key>negative</key><integer>-7</integer>
  <key>real</key><real>1.5</real>
  <key>yes</key><true/>
  <key>no</key><false/>
  <key>when</key><date>2026-08-15T12:34:56Z</date>
  <key>blob</key><data>AAECAwQ=</data>
  <key>list</key><array><string>a</string><integer>2</integer><dict><key>deep</key><string>z</string></dict></array>
  <key>many</key><array>${'<integer>1</integer>'.repeat(20)}</array>
</dict></plist>`);
  execFileSync('/usr/bin/plutil', ['-convert', 'binary1', file]);

  const parsed = parseBinaryPlist(readFileSync(file));
  assert.equal(parsed.ascii, 'hello');
  assert.equal(parsed.unicode, 'caf\u00e9 \u65e5\u672c\u8a9e \ud83d\udcd3');
  assert.equal(parsed.long.length, 300);
  assert.equal(parsed.int, 42);
  assert.equal(parsed.big, 5000000000);
  assert.equal(parsed.negative, -7);
  assert.equal(parsed.real, 1.5);
  assert.equal(parsed.yes, true);
  assert.equal(parsed.no, false);
  assert.equal(parsed.when.toISOString(), '2026-08-15T12:34:56.000Z');
  assert.deepEqual([...parsed.blob], [0, 1, 2, 3, 4]);
  assert.deepEqual(parsed.list, ['a', 2, { deep: 'z' }]);
  assert.equal(parsed.many.length, 20);
});

test('parseBinaryPlist rejects other input', () => {
  assert.throws(() => parseBinaryPlist(Buffer.from('<?xml version="1.0"?><plist/>'.padEnd(64))), /Not a binary property list/);
});

// --- JXA runner ---

const tricky = { text: 'quote \' double " backslash \\ newline\nline2 \u2028 sep', n: 3, nested: { list: [1, null, true] } };

test('buildJXAScript carries parameters intact and returns through run()', () => {
  const script = buildJXAScript(p => ({ echo: p }), tricky);
  const output = vm.runInNewContext(`${script}\nrun();`);
  assert.deepEqual(JSON.parse(output), { value: { echo: tricky } });
});

test('buildJXAScript ships helper functions', () => {
  function double(n) { return n * 2; }
  const script = buildJXAScript(p => double(p.n), { n: 21 }, [double]);
  assert.deepEqual(JSON.parse(vm.runInNewContext(`${script}\nrun();`)), { value: 42 });
});

test('runJXA round-trips through real osascript', { skip: process.platform !== 'darwin' }, () => {
  // No application is addressed, so this needs no automation permission.
  assert.deepEqual(runJXA(p => ({ echo: p, sum: p.n + 1 }), tricky), { echo: tricky, sum: 4 });
  // A script that falls through an if/loop still returns a value (undefined), not a parse failure.
  assert.equal(runJXA(p => { if (p.n > 100) return 'big'; }, tricky), undefined);
  assert.throws(() => runJXA(() => { throw new Error('boom'); }, null), /JXA execution failed: .*boom/);
});

test('describeJXAError explains timeouts and permission failures', () => {
  assert.match(describeJXAError({ code: 'ETIMEDOUT' }, 'Reminders', 30000), /Reminders did not respond within 30s.*click Allow/);
  assert.match(describeJXAError({ stderr: 'execution error: Error: Not authorized to send Apple events to Reminders. (-1743)' }, 'Reminders', 1), /Not authorized to control Reminders/);
  assert.equal(describeJXAError({ stderr: '12:34: execution error: Error: Can\'t get object. (-1728)' }, 'Notes', 1), "JXA execution failed: Error: Can't get object. (-1728)");
});
