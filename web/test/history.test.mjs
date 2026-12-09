// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord, isRecord, newId, toCsv, CSV_COLUMNS, SCHEMA_VERSION } from '../history.js';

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
