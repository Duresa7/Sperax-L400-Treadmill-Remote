// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Settings, SETTINGS_KEY } from '../settings.js';
import { fakeStorage } from './fake-storage.mjs';

test('settings are saved on the device and read back', () => {
  const st = fakeStorage();
  const s = new Settings(st);
  assert.equal(s.get('units', 'auto'), 'auto', 'missing: the fallback');
  assert.equal(s.set('units', 'km/h'), true);
  assert.equal(s.set('presets', { unit: 'mph', values: [1, 2, 3] }), true);
  const again = new Settings(st);
  assert.equal(again.get('units'), 'km/h');
  assert.deepEqual(again.get('presets'), { unit: 'mph', values: [1, 2, 3] });
  again.set('units', undefined);
  assert.equal(new Settings(st).get('units', 'auto'), 'auto', 'undefined removes a setting');
});

test('saving one setting keeps what another tab saved', () => {
  const st = fakeStorage();
  const a = new Settings(st), b = new Settings(st);
  a.set('units', 'km/h');
  b.set('weightKg', 70);
  assert.deepEqual(JSON.parse(st.data.get(SETTINGS_KEY)), { units: 'km/h', weightKg: 70 });
  assert.equal(b.get('units'), 'km/h');
  a.reload();
  assert.equal(a.get('weightKg'), 70);
});

test('junk in storage reads as no settings', () => {
  for (const bad of ['{not json', '[1,2]', 'null', '"x"']) {
    assert.deepEqual(new Settings(fakeStorage({ [SETTINGS_KEY]: bad })).values, {});
  }
});

test('without storage, settings live in memory and nothing throws', () => {
  for (const make of [() => null, () => Object.assign(fakeStorage(), { failGet: true, failSet: true })]) {
    const s = new Settings(make());
    assert.equal(s.set('units', 'mph'), false);
    assert.equal(s.persistent, false);
    assert.equal(s.get('units'), 'mph');
    s.reload();
    assert.equal(s.get('units'), 'mph', 'a failed reload keeps the memory copy');
  }
});

test('a full storage keeps the setting in memory until there is space again', () => {
  const st = fakeStorage();
  const s = new Settings(st);
  s.set('a', 1);
  st.failSet = true;
  assert.equal(s.set('b', 2), false);
  assert.equal(s.persistent, false);
  assert.equal(s.get('b'), 2);
  st.failSet = false;
  assert.equal(s.set('c', 3), true);
  assert.deepEqual(new Settings(st).values, { a: 1, b: 2, c: 3 });
});
