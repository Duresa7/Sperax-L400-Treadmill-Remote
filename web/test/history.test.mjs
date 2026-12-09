// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord, isRecord, newId, toCsv, CSV_COLUMNS, SCHEMA_VERSION, HistoryStore, STORAGE_KEY, MAX_RECORDS, defaultStorage } from '../history.js';

const T0 = Date.UTC(2026, 11, 9, 7, 30, 0);   // 2026-12-09T07:30:00Z
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('a walk record has the sync-ready fields', () => {
  const r = makeRecord({ startedAt: T0, endedAt: T0 + 31 * 60e3, durationS: 1800, distanceM: 1609.344, id: 'abc' });
  assert.deepEqual(r, {
    id: 'abc', schemaVersion: SCHEMA_VERSION,
    startedAt: '2026-12-09T07:30:00.000Z', endedAt: '2026-12-09T08:01:00.000Z',
    durationS: 1800, distance: 1, avgSpeed: 2, unit: 'mi', source: 'browser',
  });
  assert.ok(isRecord(r));
});

test('records in km, with a program id', () => {
  const r = makeRecord({ startedAt: T0, endedAt: T0 + 600e3, durationS: 600, distanceM: 500, unit: 'km', programId: 'hills' });
  assert.equal(r.distance, 0.5);
  assert.equal(r.avgSpeed, 3);
  assert.equal(r.unit, 'km');
  assert.equal(r.programId, 'hills');
  assert.throws(() => makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1, unit: 'furlong' }));
});

test('a walk with no belt time has an average speed of 0, not NaN', () => {
  const r = makeRecord({ startedAt: T0, endedAt: T0, durationS: 0, distanceM: 0 });
  assert.equal(r.avgSpeed, 0);
  assert.ok(isRecord(r));
});

test('ids are v4 uuids, with or without crypto.randomUUID', () => {
  assert.match(newId(), UUID_RE);
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  try {
    const a = newId(), b = newId();
    assert.match(a, UUID_RE);
    assert.notEqual(a, b);
  } finally {
    delete globalThis.crypto.randomUUID;   // back to the prototype's
  }
  assert.equal(typeof globalThis.crypto.randomUUID, 'function');
});

test('isRecord rejects junk and other schema versions', () => {
  for (const x of [null, 1, 'x', {}, { ...makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1 }), schemaVersion: 2 }]) {
    assert.equal(isRecord(x), false);
  }
});

test('CSV has a header row and one row per walk, oldest first', () => {
  const late = makeRecord({ startedAt: T0 + 86400e3, endedAt: T0 + 86400e3 + 60e3, durationS: 60, distanceM: 30, id: 'b' });
  const early = makeRecord({ startedAt: T0, endedAt: T0 + 60e3, durationS: 60, distanceM: 40, id: 'a', programId: 'p1' });
  const lines = toCsv([late, early]).split('\r\n');
  assert.equal(lines[0], CSV_COLUMNS.join(','));
  assert.equal(lines[1], 'a,1,2026-12-09T07:30:00.000Z,2026-12-09T07:31:00.000Z,60,0.025,1.49,mi,browser,p1');
  assert.equal(lines[2], 'b,1,2026-12-10T07:30:00.000Z,2026-12-10T07:31:00.000Z,60,0.019,1.12,mi,browser,');
  assert.equal(lines[3], '');   // ends with a newline
  assert.equal(toCsv([]), `${CSV_COLUMNS.join(',')}\r\n`);
});

test('CSV quotes commas and quotes, and defuses spreadsheet formulas', () => {
  const r = makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1, id: 'x', programId: 'say "hi", ok' });
  assert.ok(toCsv([r]).includes(',"say ""hi"", ok"\r\n'));
  const f = makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1, id: 'y', programId: '=HYPERLINK("x")' });
  assert.ok(toCsv([f]).includes(`,"'=HYPERLINK(""x"")"\r\n`));
});

// A localStorage stand-in that can be told to fail.
function fakeStorage(init = {}) {
  const data = new Map(Object.entries(init));
  const s = {
    failGet: false, failSet: false, data,
    getItem(k) { if (s.failGet) throw new Error('SecurityError'); return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { if (s.failSet) throw new Error('QuotaExceededError'); data.set(k, String(v)); },
    removeItem(k) { if (s.failSet) throw new Error('SecurityError'); data.delete(k); },
  };
  return s;
}
const walk = (i, extra = {}) => makeRecord({ startedAt: T0 + i * 3600e3, endedAt: T0 + i * 3600e3 + 60e3, durationS: 60, distanceM: 50, id: `w${i}`, ...extra });

test('the store saves, updates by id, lists newest first and clears', () => {
  const st = fakeStorage();
  const h = new HistoryStore(st);
  assert.deepEqual(h.list(), []);
  assert.equal(h.save(walk(1)), true);
  assert.equal(h.save(walk(2)), true);
  assert.equal(h.save(walk(1, { distanceM: 99 })), true);   // same id: replaced, not added
  assert.deepEqual(h.list().map(r => r.id), ['w2', 'w1']);
  assert.equal(h.list()[1].distance, 0.062);
  assert.deepEqual(new HistoryStore(st).list().map(r => r.id), ['w2', 'w1']);   // survives a reload
  assert.equal(h.clear(), true);
  assert.equal(st.data.has(STORAGE_KEY), false);
  assert.deepEqual(h.list(), []);
});

test('the store keeps entries it does not understand, but does not list them', () => {
  const future = { id: 'f', schemaVersion: 2, startedAt: '2027-01-01T00:00:00.000Z' };
  const st = fakeStorage({ [STORAGE_KEY]: JSON.stringify([future]) });
  const h = new HistoryStore(st);
  h.save(walk(1));
  assert.deepEqual(h.list().map(r => r.id), ['w1']);
  assert.deepEqual(JSON.parse(st.data.get(STORAGE_KEY)).map(r => r.id), ['w1', 'f']);
});

test('the store drops the oldest walks past the cap', () => {
  const h = new HistoryStore(fakeStorage());
  for (let i = 0; i < MAX_RECORDS + 3; i++) h.save(walk(i));
  const ids = h.list().map(r => r.id);
  assert.equal(ids.length, MAX_RECORDS);
  assert.equal(ids[0], `w${MAX_RECORDS + 2}`);
  assert.equal(ids.at(-1), 'w3');
});

test('corrupt storage reads as empty', () => {
  for (const bad of ['{not json', '{"a":1}', 'null']) {
    assert.deepEqual(new HistoryStore(fakeStorage({ [STORAGE_KEY]: bad })).list(), []);
  }
});

test('without storage, walks are kept in memory and nothing throws', () => {
  for (const make of [() => null, () => Object.assign(fakeStorage(), { failGet: true, failSet: true })]) {
    const h = new HistoryStore(make());
    assert.equal(h.save(walk(1)), false);
    assert.equal(h.persistent, false);
    assert.deepEqual(h.list().map(r => r.id), ['w1']);
    assert.equal(h.clear(), false);
    assert.deepEqual(h.list(), []);
  }
});

test('a full storage keeps the walk in memory and reports it', () => {
  const st = fakeStorage();
  const h = new HistoryStore(st);
  h.save(walk(1));
  st.failSet = true;
  assert.equal(h.save(walk(2)), false);
  assert.equal(h.persistent, false);
  assert.deepEqual(h.list().map(r => r.id), ['w2', 'w1']);   // not lost on the next read
  st.failSet = false;
  assert.equal(h.save(walk(3)), true);                       // space again: everything is written
  assert.deepEqual(new HistoryStore(st).list().map(r => r.id), ['w3', 'w2', 'w1']);
});

test('defaultStorage returns null when the browser refuses access', () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('SecurityError'); }, configurable: true });
  try { assert.equal(defaultStorage(), null); }
  finally { if (desc) Object.defineProperty(globalThis, 'localStorage', desc); else delete globalThis.localStorage; }
});
