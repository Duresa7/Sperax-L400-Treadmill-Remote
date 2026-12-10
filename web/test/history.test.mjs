// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord, isRecord, newId, toCsv, CSV_COLUMNS, SCHEMA_VERSION, HistoryStore, STORAGE_KEY, MAX_RECORDS, defaultStorage, WalkRecorder, fmtDuration, csvFileName, walkLine } from '../history.js';
import { Remote, SimTreadmill, cmd } from '../ftms.js';
import { fakeStorage } from './fake-storage.mjs';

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
  const ok = makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1 });
  for (const x of [null, 1, 'x', {}, { ...ok, schemaVersion: 2 }, { ...ok, unit: 'toString' }, { ...ok, durationS: NaN }]) {
    assert.equal(isRecord(x), false);
  }
});

test('CSV has a header row and one row per walk, oldest first', () => {
  const late = makeRecord({ startedAt: T0 + 86400e3, endedAt: T0 + 86400e3 + 60e3, durationS: 60, distanceM: 30, id: 'b' });
  const early = makeRecord({ startedAt: T0, endedAt: T0 + 60e3, durationS: 60, distanceM: 40, id: 'a', programId: 'p1' });
  const lines = toCsv([late, early]).split('\r\n');
  assert.equal(lines[0], CSV_COLUMNS.join(','));
  assert.equal(lines[1], 'a,1,2026-12-09T07:30:00.000Z,2026-12-09T07:31:00.000Z,60,0.025,1.49,mi,browser,p1,');
  assert.equal(lines[2], 'b,1,2026-12-10T07:30:00.000Z,2026-12-10T07:31:00.000Z,60,0.019,1.12,mi,browser,,');
  assert.equal(lines[3], '');   // ends with a newline
  assert.equal(toCsv([]), `${CSV_COLUMNS.join(',')}\r\n`);
});

test('a calorie estimate is kept, rounded, only when there is one', () => {
  const plain = makeRecord({ startedAt: T0, endedAt: T0 + 60e3, durationS: 60, distanceM: 40, id: 'a' });
  assert.equal(Object.hasOwn(plain, 'calories'), false);
  const kcal = makeRecord({ startedAt: T0, endedAt: T0 + 60e3, durationS: 60, distanceM: 40, id: 'a', calories: 121.24 });
  assert.equal(kcal.calories, 121);
  assert.equal(Object.hasOwn(makeRecord({ startedAt: T0, endedAt: T0, durationS: 0, distanceM: 0, calories: NaN }), 'calories'), false);
  assert.ok(isRecord(kcal));
  assert.equal(isRecord({ ...kcal, calories: 'lots' }), false);
  assert.equal(toCsv([kcal]).split('\r\n')[1].split(',').at(-1), '121');
  assert.equal(CSV_COLUMNS.at(-1), 'calories');
});

test('CSV quotes commas and quotes, and defuses spreadsheet formulas', () => {
  const r = makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1, id: 'x', programId: 'say "hi", ok' });
  assert.ok(toCsv([r]).includes(',"say ""hi"", ok",\r\n'));
  const f = makeRecord({ startedAt: T0, endedAt: T0, durationS: 1, distanceM: 1, id: 'y', programId: '=HYPERLINK("x")' });
  assert.ok(toCsv([f]).includes(`,"'=HYPERLINK(""x"")",\r\n`));
});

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

function recorder(start = T0) {
  let t = start;
  const saved = [];
  const rec = new WalkRecorder({ onSave: r => saved.push(r), now: () => t });
  return { rec, saved, advance: ms => { t += ms; } };
}
const IDLE = { connected: true, running: false, distanceM: 0, elapsedS: 0 };

test('a walk is recorded from confirmed START to STOP', () => {
  const { rec, saved, advance } = recorder();
  rec.observe(IDLE);
  assert.equal(rec.open, false);
  rec.observe({ ...IDLE, running: true });
  assert.equal(rec.open, true);
  advance(600e3);
  rec.observe({ connected: true, running: true, distanceM: 400, elapsedS: 596 });
  advance(5e3);
  rec.observe({ connected: true, running: false, distanceM: 402, elapsedS: 600 });   // STOP confirmed
  assert.equal(rec.open, false);
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0], id: 'x' }, makeRecord({ id: 'x', startedAt: T0, endedAt: T0 + 605e3, durationS: 600, distanceM: 402 }));
  rec.observe({ connected: true, running: false, distanceM: 402, elapsedS: 600 });
  assert.equal(saved.length, 1);   // nothing more while idle
});

test('a START that never moved the belt is not saved', () => {
  const { rec, saved, advance } = recorder();
  rec.observe({ ...IDLE, running: true });
  advance(2e3);
  rec.observe(IDLE);
  assert.equal(rec.open, false);
  assert.deepEqual(saved, []);
});

test('link lost: the walk is saved at once, then updated (same id) after the auto-STOP', () => {
  const { rec, saved, advance } = recorder();
  rec.observe({ ...IDLE, running: true });
  advance(60e3);
  rec.observe({ connected: true, running: true, distanceM: 50, elapsedS: 60 });
  rec.observe({ connected: false, running: true, lost: true, distanceM: 50, elapsedS: 60 });
  rec.observe({ connected: false, running: true, lost: true, distanceM: 50, elapsedS: 60 });
  assert.equal(saved.length, 1);   // once per loss, not every tick
  assert.equal(rec.open, true);
  advance(5e3);
  rec.observe({ connected: true, running: true, distanceM: 55, elapsedS: 65 });    // reconnected, STOP sent
  rec.observe({ connected: true, running: false, distanceM: 56, elapsedS: 66 });
  assert.equal(saved.length, 2);
  assert.equal(saved[1].id, saved[0].id);
  assert.equal(saved[1].durationS, 66);
  assert.equal(rec.open, false);
});

test('a paused walk stays one record, adding up counters that restart', () => {
  const { rec, saved, advance } = recorder();
  rec.observe({ ...IDLE, running: true });
  advance(300e3);
  rec.observe({ connected: true, running: true, distanceM: 200, elapsedS: 300 });
  rec.observe({ connected: true, running: false, paused: true, distanceM: 200, elapsedS: 300 });
  advance(120e3);
  rec.observe({ connected: true, running: false, paused: true, distanceM: 0, elapsedS: 0 });   // START resets the counters
  rec.observe({ connected: true, running: true, distanceM: 0, elapsedS: 0 });
  advance(100e3);
  rec.observe({ connected: true, running: true, distanceM: 70, elapsedS: 100 });
  rec.observe({ connected: true, running: false, distanceM: 70, elapsedS: 100 });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].durationS, 400);
  assert.equal(saved[0].distance, round3(270 / 1609.344));
  assert.equal(saved[0].endedAt, new Date(T0 + 520e3).toISOString());
});
const round3 = x => Math.round(x * 1000) / 1000;

test('with a weight set, saved walks carry a calorie estimate', () => {
  const { rec, saved, advance } = recorder();
  rec.kg = 70;
  rec.observe({ ...IDLE, running: true });
  advance(1800e3);
  rec.observe({ connected: true, running: true, distanceM: 2414.016, elapsedS: 1800 });   // 1.5 mi in 30 min
  rec.observe({ connected: true, running: false, distanceM: 2414.016, elapsedS: 1800 });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].calories, 121);
  rec.kg = null;
  rec.observe({ ...IDLE, running: true });
  advance(60e3);
  rec.observe({ connected: true, running: true, distanceM: 50, elapsedS: 60 });
  rec.observe({ connected: true, running: false, distanceM: 50, elapsedS: 60 });
  assert.equal(Object.hasOwn(saved[1], 'calories'), false, 'calories off: no estimate');
});

test('checkpoint saves without closing; finish closes', () => {
  const { rec, saved, advance } = recorder();
  assert.equal(rec.finish(), null);
  rec.observe({ ...IDLE, running: true });
  advance(30e3);
  rec.observe({ connected: true, running: true, distanceM: 20, elapsedS: 30 });
  rec.checkpoint();
  assert.equal(rec.open, true);
  advance(30e3);
  rec.observe({ connected: true, running: true, distanceM: 40, elapsedS: 60 });
  const r = rec.finish();
  assert.equal(rec.open, false);
  assert.deepEqual(saved.map(x => x.id), [r.id, r.id]);
  assert.equal(r.durationS, 60);
});

test('joining a belt that is already running dates the walk from its belt time', () => {
  const { rec, saved, advance } = recorder();
  rec.observe({ connected: true, running: true, distanceM: 0, elapsedS: 0 });   // connected mid-walk, no data yet
  advance(1e3);
  rec.observe({ connected: true, running: true, distanceM: 300, elapsedS: 500 });
  advance(10e3);
  rec.observe({ connected: true, running: false, distanceM: 306, elapsedS: 510 });
  assert.equal(saved[0].durationS, 510);
  assert.equal(saved[0].startedAt, new Date(T0 + 11e3 - 510e3).toISOString());
  assert.equal(saved[0].endedAt, new Date(T0 + 11e3).toISOString());
});

test('distance without elapsed time falls back to the wall clock', () => {
  const { rec, saved, advance } = recorder();
  rec.observe({ ...IDLE, running: true });
  advance(90e3);
  rec.observe({ connected: true, running: true, distanceM: 60, elapsedS: 0 });
  rec.observe({ connected: true, running: false, distanceM: 60, elapsedS: 0 });
  assert.equal(saved[0].durationS, 90);
});

test('the recorder works against the simulated treadmill', async () => {
  let t = T0;
  const timers = [];
  const sim = new SimTreadmill({
    onCp: b => r.onCp(b), onStatus: b => r.onStatus(b), onData: b => r.onData(b), now: () => t,
    timers: { setTimeout: (f, ms) => timers.push({ at: t + ms, f }), clearTimeout() {}, setInterval() {}, clearInterval() {} },
  });
  const r = new Remote({ write: async b => { sim.write(b); return true; }, now: () => t });
  const saved = [];
  const rec = new WalkRecorder({ onSave: x => saved.push(x), now: () => t });
  const run = ms => {
    for (const end = t + ms; t < end;) {
      t += 100; sim.step();
      for (const x of timers.splice(0).sort((a, b) => a.at - b.at)) { if (x.at <= t) x.f(); else timers.push(x); }
      rec.observe(r);
    }
  };
  await r.write(cmd.requestControl());
  await r.onConnected(true);
  await r.start();
  run(64e3);                       // 3.5 s countdown, then about a minute at 0.6 mph
  await r.stop();
  run(3e3);
  assert.equal(saved.length, 1);
  assert.ok(saved[0].durationS >= 59 && saved[0].durationS <= 61, `durationS ${saved[0].durationS}`);
  assert.ok(saved[0].avgSpeed > 0.5 && saved[0].avgSpeed < 0.7, `avgSpeed ${saved[0].avgSpeed}`);
});

test('durations and CSV file names', () => {
  assert.equal(fmtDuration(0), '0:00');
  assert.equal(fmtDuration(605), '10:05');
  assert.equal(fmtDuration(3725), '1:02:05');
  assert.equal(csvFileName(new Date(2026, 0, 5, 23, 59)), 'l400-walks-2026-01-05.csv');
});

test('a walk is listed in its own unit, or converted to the one shown', () => {
  const mi = makeRecord({ startedAt: T0, endedAt: T0 + 1800e3, durationS: 1800, distanceM: 1609.344 });   // 1 mi in 30 min
  const km = makeRecord({ startedAt: T0, endedAt: T0 + 3600e3, durationS: 3600, distanceM: 5000, unit: 'km' });
  assert.match(walkLine(mi, undefined, 'en-GB'), / · 30:00 · 1\.00 mi · 2\.0 mph$/);
  assert.match(walkLine(mi, 'km', 'en-GB'), / · 30:00 · 1\.61 km · 3\.2 km\/h$/);
  assert.match(walkLine(km, 'mi', 'en-GB'), / · 1:00:00 · 3\.11 mi · 3\.1 mph$/);
  assert.match(walkLine(km, 'furlong', 'en-GB'), / · 5\.00 km · 5\.0 km\/h$/, 'an unknown unit keeps the walk\'s own');
  assert.match(walkLine({ ...mi, calories: 121 }, 'mi', 'en-GB'), / · 2\.0 mph · 121 kcal \(estimate\)$/);
});
