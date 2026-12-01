import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { join } from 'node:path';

import { handleContactsTool, resolveContactSources, formatBirthday } from '../dist/contacts.js';
import { makeHome, makeDB, call, cd } from './helpers.mjs';

const AB = 'Library/Application Support/AddressBook';
const ACCOUNTS = 'Library/Accounts/Accounts4.sqlite';
const at = (y, m, d) => cd(new Date(Date.UTC(y, m - 1, d, 12)));

function buildStore(home, relative, people, padding = 0) {
  return makeDB(home, join(AB, relative, 'AddressBook-v22.abcddb'), db => {
    db.exec(`
      CREATE TABLE ZABCDRECORD (
        Z_PK INTEGER PRIMARY KEY, ZUNIQUEID TEXT, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT,
        ZJOBTITLE TEXT, ZDEPARTMENT TEXT, ZNICKNAME TEXT, ZTITLE TEXT, ZSUFFIX TEXT, ZNAME TEXT,
        ZBIRTHDAY INTEGER, ZCREATIONDATE REAL, ZMODIFICATIONDATE REAL,
        ZSORTINGFIRSTNAME TEXT, ZSORTINGLASTNAME TEXT, ZPAD BLOB);
      CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT, ZLABEL TEXT, ZORDERINGINDEX INTEGER);
      CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT, ZLABEL TEXT, ZORDERINGINDEX INTEGER);
      INSERT INTO ZABCDRECORD (Z_PK, ZUNIQUEID, ZNAME) VALUES (1, 'G1:ABGroup', 'A group');
    `);
    const insert = db.prepare(`INSERT INTO ZABCDRECORD
      (Z_PK, ZUNIQUEID, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZJOBTITLE, ZBIRTHDAY, ZCREATIONDATE, ZMODIFICATIONDATE, ZSORTINGFIRSTNAME, ZSORTINGLASTNAME, ZPAD)
      VALUES (@pk, @uid, @first, @last, @org, @job, @birthday, @created, @modified, @sf, @sl, @pad)`);
    for (const p of people) {
      insert.run({
        org: null, job: null, birthday: null, created: at(2024, 1, 1), modified: at(2025, 1, 1),
        sf: `${(p.first ?? '').toLowerCase()} ${(p.last ?? '').toLowerCase()}`, sl: `${(p.last ?? '').toLowerCase()} ${(p.first ?? '').toLowerCase()}`,
        pad: padding ? Buffer.alloc(padding, 1) : null,
        first: null, last: null, ...p,
      });
      for (const [i, address] of (p.emails ?? []).entries()) {
        db.prepare(`INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS, ZLABEL, ZORDERINGINDEX) VALUES (?, ?, '_$!<Work>!$_', ?)`).run(p.pk, address, i);
      }
      for (const [i, number] of (p.phones ?? []).entries()) {
        db.prepare(`INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER, ZLABEL, ZORDERINGINDEX) VALUES (?, ?, '_$!<Mobile>!$_', ?)`).run(p.pk, number, i);
      }
    }
  });
}

// The stores below strip these fields before insert.
const person = ({ emails, phones, ...row }) => ({ ...row, emails, phones });

/**
 * An address book like a real one: an empty On My Mac store, a live iCloud
 * account, a small live work account, and the leftover store of an account
 * whose Contacts sync was switched off — larger on disk than the live ones.
 */
function buildAddressBook(home, { accounts = true } = {}) {
  buildStore(home, '', []);
  buildStore(home, 'Sources/ICLOUD', [
    person({ pk: 10, uid: 'A1:ABPerson', first: 'Ada', last: 'Lovelace', org: 'Analytical Engines', job: 'Mathematician', birthday: at(1815, 12, 10), modified: at(2026, 3, 1), emails: ['ada@example.com', 'countess@example.org'], phones: ['+1 555 0100'] }),
    person({ pk: 11, uid: 'A2:ABPerson', first: 'Grace', last: 'Hopper', org: 'Navy', modified: at(2026, 1, 1), birthday: at(1604, 12, 9) }),
    person({ pk: 12, uid: 'A3:ABPerson', org: '100% Pure Co', modified: at(2025, 6, 1) }),
  ]);
  buildStore(home, 'Sources/WORK', [
    person({ pk: 10, uid: 'W1:ABPerson', first: 'Alan', last: 'Turing', org: 'Navy', modified: at(2026, 2, 1), emails: ['alan@work.example'] }),
  ]);
  buildStore(home, 'Sources/STALE', [
    person({ pk: 10, uid: 'S1:ABPerson', first: 'Ada', last: 'Lovelace', org: 'Analytical Engines', modified: at(2024, 1, 1) }),
    person({ pk: 11, uid: 'S2:ABPerson', first: 'Stale', last: 'Copy', org: 'Navy', modified: at(2024, 1, 1) }),
  ], 400_000);

  if (!accounts) return;
  makeDB(home, ACCOUNTS, db => {
    db.exec(`
      CREATE TABLE ZACCOUNTTYPE (Z_PK INTEGER PRIMARY KEY, ZACCOUNTTYPEDESCRIPTION TEXT);
      CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZACCOUNTTYPE INTEGER, ZPARENTACCOUNT INTEGER);
      CREATE TABLE ZDATACLASS (Z_PK INTEGER PRIMARY KEY, ZNAME BLOB);
      CREATE TABLE Z_2ENABLEDDATACLASSES (Z_2ENABLEDACCOUNTS INTEGER, Z_7ENABLEDDATACLASSES INTEGER);
      INSERT INTO ZACCOUNTTYPE VALUES (1, 'iCloud'), (2, 'CardDAV'), (3, 'Gmail'), (4, 'Exchange');
      -- parents (the logins), then the child accounts that own each contacts store
      INSERT INTO ZACCOUNT VALUES (1, 'P-ICLOUD', 1, NULL), (2, 'P-WORK', 4, NULL), (3, 'P-GMAIL', 3, NULL);
      INSERT INTO ZACCOUNT VALUES (11, 'ICLOUD', 2, 1), (12, 'WORK', 2, 2), (13, 'STALE', 2, 3);
    `);
    // Names are stored as archived strings; the class name is embedded in the bytes.
    const archived = name => Buffer.concat([Buffer.from('bplist00\x01\x02'), Buffer.from(name), Buffer.from([0x12, 0x00])]);
    const cls = db.prepare(`INSERT INTO ZDATACLASS VALUES (?, ?)`);
    cls.run(1, archived('com.apple.Dataclass.Contacts'));
    cls.run(2, archived('com.apple.Dataclass.Mail'));
    cls.run(3, archived('com.apple.Dataclass.ContactsSearch'));
    // iCloud and Work have Contacts on. Gmail has only Mail and contact *search*.
    db.exec(`INSERT INTO Z_2ENABLEDDATACLASSES VALUES (1, 1), (1, 2), (2, 1), (3, 2), (3, 3), (11, 1), (12, 1), (13, 1)`);
  });
}

test('reads every account with Contacts enabled and skips the leftover store', t => {
  const home = makeHome(t);
  buildAddressBook(home);

  assert.deepEqual(resolveContactSources().map(s => [s.id, s.kind]), [['ICLOUD', 'iCloud'], ['WORK', 'Exchange'], ['local', 'On My Mac']]);

  const stats = call(handleContactsTool, 'apple_contacts_stats');
  assert.equal(stats.total_contacts, 4);
  assert.deepEqual(stats.sources, [
    { source: 'iCloud', contacts: 3 }, { source: 'Exchange', contacts: 1 }, { source: 'On My Mac', contacts: 0 },
  ]);
  // "Navy" is counted across both live accounts; the stale copy adds nothing.
  assert.deepEqual(stats.top_companies[0], { company: 'Navy', count: 2 });
});

test('search spans accounts, tags the source, and returns ids unique across accounts', t => {
  buildAddressBook(makeHome(t));
  const search = (query, extra = {}) => call(handleContactsTool, 'apple_contacts_search', { query, ...extra });

  assert.deepEqual(search('navy').map(c => [c.id, c.name, c.source]), [
    ['W1:ABPerson', 'Alan Turing', 'Exchange'],
    ['A2:ABPerson', 'Grace Hopper', 'iCloud'],
  ]);
  assert.deepEqual(search('ada lovelace').map(c => c.id), ['A1:ABPerson']); // full name; one hit, not a stale twin
  assert.deepEqual(search('alan@work').map(c => c.id), ['W1:ABPerson']);
  assert.deepEqual(search('100%').map(c => c.name), ['100% Pure Co']);
  assert.deepEqual(search('%').map(c => c.name), ['100% Pure Co']); // literal, not a wildcard
  assert.equal(search('a', { limit: 1 }).length, 1);
  assert.deepEqual(search('a group'), []); // groups are not contacts
});

test('get: by id from any account; a bare row number still works', t => {
  buildAddressBook(makeHome(t));

  const ada = call(handleContactsTool, 'apple_contacts_get', { id: 'A1:ABPerson' });
  assert.equal(ada.first_name, 'Ada');
  assert.equal(ada.birthday, '1815-12-10');
  assert.equal(ada.source, 'iCloud');
  assert.deepEqual(ada.emails, [{ address: 'ada@example.com', label: 'work' }, { address: 'countess@example.org', label: 'work' }]);
  assert.deepEqual(ada.phones, [{ number: '+1 555 0100', label: 'mobile' }]);

  const alan = call(handleContactsTool, 'apple_contacts_get', { id: 'W1:ABPerson' });
  assert.equal(alan.last_name, 'Turing');
  assert.deepEqual(alan.emails.map(e => e.address), ['alan@work.example']);

  assert.equal(call(handleContactsTool, 'apple_contacts_get', { id: 'A2:ABPerson' }).birthday, '--12-09'); // no year on file
  assert.equal(call(handleContactsTool, 'apple_contacts_get', { id: 11 }).first_name, 'Grace'); // row number in the main store
  assert.match(call(handleContactsTool, 'apple_contacts_get', { id: 'S2:ABPerson' }).error, /Contact not found/);
  assert.match(call(handleContactsTool, 'apple_contacts_get', {}).error, /Missing required parameter: id/);
});

test('recent and company merge accounts in order', t => {
  buildAddressBook(makeHome(t));
  assert.deepEqual(call(handleContactsTool, 'apple_contacts_recent', { count: 3 }).map(c => c.name), ['Ada Lovelace', 'Alan Turing', 'Grace Hopper']);
  assert.deepEqual(call(handleContactsTool, 'apple_contacts_company', { company: 'navy' }).map(c => c.name), ['Alan Turing', 'Grace Hopper']);
});

test('without account information, falls back to the single largest store', t => {
  const home = makeHome(t);
  buildAddressBook(home, { accounts: false });
  assert.deepEqual(resolveContactSources().map(s => s.id), ['STALE']);
  // Still answers rather than failing.
  assert.equal(call(handleContactsTool, 'apple_contacts_stats').total_contacts, 2);
});

test('only an On My Mac store', t => {
  const home = makeHome(t);
  buildStore(home, '', [person({ pk: 5, uid: 'L1:ABPerson', first: 'Local', last: 'Person' })]);
  const found = call(handleContactsTool, 'apple_contacts_search', { query: 'local' });
  assert.deepEqual(found, [{ id: 'L1:ABPerson', name: 'Local Person', organization: null, job_title: null, modified: '2025-01-01T12:00:00.000Z' }]);
});

test('no address book at all', t => {
  makeHome(t);
  assert.match(call(handleContactsTool, 'apple_contacts_stats').error, /Apple Contacts directory not found/);
});

test('formatBirthday', () => {
  assert.equal(formatBirthday(at(1990, 7, 4)), '1990-07-04');
  assert.equal(formatBirthday(at(1604, 2, 29)), '--02-29');
});

test('with Contacts off for every account, the leftover store is still not chosen', t => {
  // Everything lives in On My Mac; the iCloud store on disk is a leftover and is the larger file.
  const home = makeHome(t);
  buildStore(home, '', [person({ pk: 5, uid: 'L1:ABPerson', first: 'Live', last: 'Local' })]);
  buildStore(home, 'Sources/ICLOUD', [person({ pk: 6, uid: 'S1:ABPerson', first: 'Stale', last: 'Leftover' })], 400_000);
  makeDB(home, ACCOUNTS, db => {
    db.exec(`
      CREATE TABLE ZACCOUNTTYPE (Z_PK INTEGER PRIMARY KEY, ZACCOUNTTYPEDESCRIPTION TEXT);
      CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZACCOUNTTYPE INTEGER, ZPARENTACCOUNT INTEGER);
      CREATE TABLE ZDATACLASS (Z_PK INTEGER PRIMARY KEY, ZNAME BLOB);
      CREATE TABLE Z_2ENABLEDDATACLASSES (Z_2ENABLEDACCOUNTS INTEGER, Z_7ENABLEDDATACLASSES INTEGER);
      INSERT INTO ZACCOUNTTYPE VALUES (1, 'iCloud'), (2, 'CardDAV');
      INSERT INTO ZACCOUNT VALUES (1, 'P-ICLOUD', 1, NULL), (11, 'ICLOUD', 2, 1);
    `);
    db.prepare(`INSERT INTO ZDATACLASS VALUES (1, ?)`).run(Buffer.from('com.apple.Dataclass.Mail'));
    db.exec(`INSERT INTO Z_2ENABLEDDATACLASSES VALUES (1, 1)`);
  });

  assert.deepEqual(resolveContactSources().map(s => s.id), ['local']);
  assert.deepEqual(call(handleContactsTool, 'apple_contacts_search', { query: 'l' }).map(c => c.name), ['Live Local']);
});

test('a record without its own identifier gets an id that still finds it; groups are not contacts', t => {
  const home = makeHome(t);
  buildAddressBook(home);
  // Strip the identifier from the work-account contact, which shares row number 10 with an iCloud contact.
  const db = new Database(join(home, AB, 'Sources/WORK', 'AddressBook-v22.abcddb'));
  db.prepare(`UPDATE ZABCDRECORD SET ZUNIQUEID = NULL WHERE Z_PK = 10`).run();
  db.close();

  const [alan] = call(handleContactsTool, 'apple_contacts_search', { query: 'turing' });
  assert.equal(alan.id, '10@WORK');
  const got = call(handleContactsTool, 'apple_contacts_get', { id: alan.id });
  assert.equal(got.last_name, 'Turing'); // not Ada Lovelace, row 10 of the first store
  assert.equal(got.id, '10@WORK');

  assert.match(call(handleContactsTool, 'apple_contacts_get', { id: 'G1:ABGroup' }).error, /Contact not found/);
  assert.match(call(handleContactsTool, 'apple_contacts_get', { id: 1 }).error, /Contact not found/);
});
