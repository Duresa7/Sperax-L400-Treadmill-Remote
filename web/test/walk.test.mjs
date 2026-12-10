// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PRESETS, presetValue, readPresets, presetRaw } from '../walk.js';
import { describeSpeedRange } from '../ftms.js';

const L400 = describeSpeedRange({ min: 60, max: 380, step: 10 });   // 0.6-3.8 mph
const KMH = describeSpeedRange({ min: 100, max: 600, step: 10 });   // 1.0-6.0 km/h

test('presets default to 1.5 / 2.5 / 3.0 mph', () => {
  assert.deepEqual(readPresets(undefined), { unit: 'mph', values: [1.5, 2.5, 3.0] });
  assert.deepEqual(DEFAULT_PRESETS.values, [1.5, 2.5, 3.0]);
});

test('saved presets are read back, and broken ones fall back to the defaults', () => {
  assert.deepEqual(readPresets({ unit: 'km/h', values: [2, 3.5, 5] }), { unit: 'km/h', values: [2, 3.5, 5] });
  for (const bad of [null, 'x', [], { unit: 'mph' }, { unit: 'knots', values: [1, 2, 3] }, { unit: 'mph', values: [1, 2] },
    { unit: 'mph', values: [1, 2, -3] }, { unit: 'mph', values: [1, 2, 'x'] }, { unit: 'mph', values: [1, 2, 1.25] }, { unit: 'mph', values: [1, 2, 99] }]) {
    assert.deepEqual(readPresets(bad), { unit: 'mph', values: [1.5, 2.5, 3.0] }, JSON.stringify(bad));
  }
});

test('a preset value is a number above 0, to 0.1', () => {
  assert.equal(presetValue('2.5'), 2.5);
  assert.equal(presetValue(' 1.26 '), 1.3);
  assert.equal(presetValue(3), 3);
  for (const bad of ['', ' ', 'abc', '0', '-1', '31', NaN, Infinity, null, undefined]) assert.equal(presetValue(bad), null, String(bad));
});

test('presets are clamped to the range the treadmill reports', () => {
  assert.equal(presetRaw(2.5, 'mph', L400), 250);
  assert.equal(presetRaw(0.3, 'mph', L400), 60, 'below the minimum: the minimum');
  assert.equal(presetRaw(5.0, 'mph', L400), 380, 'above the maximum: the maximum');
});

test('presets convert to a km/h treadmill and land on its steps', () => {
  assert.deepEqual(DEFAULT_PRESETS.values.map(v => presetRaw(v, 'mph', KMH)), [240, 400, 480]);
  assert.equal(presetRaw(4.0, 'km/h', L400), 250, '4.0 km/h is 2.49 mph: 2.5 on the L400');
  assert.equal(presetRaw(10, 'km/h', KMH), 600);
  assert.equal(presetRaw(2.4, 'mph', describeSpeedRange({ min: 100, max: 1600, step: 50 })), 400, '3.86 km/h on a 0.5 km/h grid');
});
