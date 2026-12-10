// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PRESETS, presetValue, readPresets, presetRaw, WalkTimer, timerGoal, M_PER, WARN_S, COOLDOWN_S, estimateKcal, weightKg, KG_PER_LB } from '../walk.js';
import { describeSpeedRange, Remote, SimTreadmill, cmd } from '../ftms.js';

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

// ---------------- Walk timer ----------------

// Just what the timer uses of a Remote: the range, the target, setTarget() (clamped) and stop().
function fakeRemote(range = L400, target = 250) {
  const r = {
    speedRange: range, target, stops: 0,
    setTarget(v) { const t = Math.min(range.max, Math.max(range.min, v)); if (t === r.target) return false; r.target = t; return true; },
    stop() { r.stops++; return Promise.resolve(true); },
  };
  return r;
}
const walk = (s, m = 0, extra = {}) => ({ s, m, running: true, paused: false, speedRaw: 250, ...extra });
function timer() {
  const calls = { warn: 0, done: 0 };
  const t = new WalkTimer({ onWarn: () => calls.warn++, onDone: () => calls.done++ });
  return { t, calls };
}

test('timer goals: N minutes from 2, or N miles / km from 0.1', () => {
  assert.equal(WARN_S, 30);
  assert.equal(COOLDOWN_S, 60);
  assert.deepEqual(timerGoal('30', 'min'), { kind: 'time', s: 1800 });
  assert.deepEqual(timerGoal(2, 'min'), { kind: 'time', s: 120 });
  assert.deepEqual(timerGoal('2.5', 'mi'), { kind: 'distance', m: 2.5 * M_PER.mi });
  assert.deepEqual(timerGoal('1', 'km'), { kind: 'distance', m: 1000 });
  for (const [n, u] of [['1', 'min'], ['601', 'min'], ['', 'min'], ['abc', 'mi'], ['0.05', 'km'], ['-1', 'mi'], ['3', 'furlongs']]) {
    assert.equal(timerGoal(n, u), null, `${n} ${u}`);
  }
});

test('a time goal warns 30 s before the cool-down, cools down at the minimum for 60 s, then STOPs', () => {
  const { t, calls } = timer(), r = fakeRemote();
  t.set(timerGoal(5, 'min'), walk(100));           // set mid-walk: counts from now, stops at 400 s
  assert.deepEqual(t.left(walk(100)), { s: 300 });
  assert.equal(t.update(walk(200), r), 'set');
  assert.equal(t.secondsLeft(walk(200), r.speedRange), 140, 'until the cool-down');
  assert.equal(t.update(walk(310), r), 'warning');
  assert.equal(calls.warn, 1);
  assert.equal(r.target, 250, 'the warning changes nothing on the belt');
  assert.equal(t.update(walk(320), r), 'warning');
  assert.equal(calls.warn, 1, 'warns once');
  assert.equal(t.update(walk(340), r), 'cooldown');
  assert.equal(r.target, 60, 'cool-down at the minimum speed');
  assert.equal(t.secondsLeft(walk(345), r.speedRange), 55, 'until STOP');
  assert.equal(t.update(walk(399), r), 'cooldown');
  assert.equal(r.stops, 0);
  assert.equal(t.update(walk(400), r), 'off');
  assert.equal(r.stops, 1);
  assert.equal(calls.done, 1);
  assert.equal(t.update(walk(410), r), 'off');
  assert.equal(r.stops, 1, 'STOP is sent once');
});

test('cancelling or extending during the cool-down puts the speed back', () => {
  const { t } = timer(), r = fakeRemote();
  t.set(timerGoal(2, 'min'), walk(0));
  t.update(walk(70), r);
  assert.equal(t.state, 'cooldown');
  assert.equal(r.target, 60);
  t.cancel(r);
  assert.equal(r.target, 250);
  assert.equal(t.state, 'off');
  assert.equal(t.update(walk(200), r), 'off');
  assert.equal(r.stops, 0, 'a cancelled timer never stops the belt');

  t.set(timerGoal(2, 'min'), walk(200));          // stops at 320
  t.update(walk(270), r);
  assert.equal(t.state, 'cooldown');
  t.extend(300, r);                               // +5 min: stops at 620
  assert.equal(r.target, 250);
  assert.equal(t.state, 'set');
  assert.deepEqual(t.left(walk(270)), { s: 350 });
  assert.equal(t.update(walk(300), r), 'set');
  assert.equal(t.update(walk(531), r), 'warning');
  assert.equal(t.update(walk(620), r), 'off');
  assert.equal(r.stops, 1);
});

test('extending during the warning moves the end and goes back to waiting', () => {
  const { t, calls } = timer(), r = fakeRemote();
  t.set(timerGoal(2, 'min'), walk(0));
  t.update(walk(40), r);
  assert.equal(t.state, 'warning');
  t.extend(300, r);
  assert.equal(t.state, 'set');
  assert.equal(r.target, 250);
  assert.equal(t.update(walk(60), r), 'set');
  assert.equal(t.update(walk(330), r), 'warning');
  assert.equal(calls.warn, 2, 'warns again before the new end');
});

test('a timer set before START counts from the start of the next walk', () => {
  const { t } = timer(), r = fakeRemote();
  t.set(timerGoal(10, 'min'), walk(999, 999, { running: false }));   // the readout still shows the last walk
  assert.equal(t.state, 'set');
  assert.equal(t.left(walk(999)), null);
  t.extend(300, r);                                                   // +5 min before the walk: 15 min
  assert.equal(t.update(walk(999, 999, { running: false }), r), 'set');
  assert.equal(t.update(walk(0), r), 'set');                          // START confirmed
  assert.deepEqual(t.left(walk(60)), { s: 840 });
});

test('a walk that ends some other way turns the timer off; a pause keeps it', () => {
  const { t } = timer(), r = fakeRemote();
  t.set(timerGoal(5, 'min'), walk(0));
  assert.equal(t.update(walk(100, 0, { running: false, paused: true }), r), 'set', 'paused: kept');
  assert.equal(t.update(walk(100), r), 'set');
  assert.equal(t.update(walk(120, 0, { running: false }), r), 'off', 'STOP pressed: off');
  assert.equal(r.stops, 0);
});

test('a big jump straight into the cool-down still warns', () => {
  const { t, calls } = timer(), r = fakeRemote();
  t.set(timerGoal(2, 'min'), walk(0));
  assert.equal(t.update(walk(70), r), 'cooldown');
  assert.equal(calls.warn, 1);
});

test('a distance goal warns 30 s ahead at the current speed and cools down for the distance 60 s takes at the minimum', () => {
  const { t, calls } = timer(), r = fakeRemote(L400, 300);
  const at = (m, speedRaw = 300) => walk(0, m, { speedRaw });
  t.set(timerGoal(0.5, 'mi'), at(0));                 // 804.7 m
  const coolM = 0.6 * M_PER.mi / 3600 * 60;          // 16.1 m at 0.6 mph
  assert.equal(t.update(at(700), r), 'set');
  assert.equal(Math.round(t.secondsLeft(at(700), r.speedRange)), Math.round((804.672 - 700 - coolM) / (3 * M_PER.mi / 3600)));
  assert.equal(t.update(at(750), r), 'warning');      // 54.7 m left: 28.8 s at 3.0 mph before the cool-down
  assert.equal(calls.warn, 1);
  assert.equal(t.update(at(760, 60), r), 'warning', 'slowing down never goes back a phase');
  assert.equal(t.update(at(790), r), 'cooldown');
  assert.equal(r.target, 60);
  assert.deepEqual(t.left(at(800)), { m: 804.672 - 800 });
  assert.equal(t.update(at(805), r), 'off');
  assert.equal(r.stops, 1);
});

test('the cool-down uses the minimum the treadmill reports', () => {
  const { t } = timer(), r = fakeRemote(KMH, 400);
  t.set(timerGoal(2, 'min'), walk(0));
  t.update(walk(70), r);
  assert.equal(r.target, 100);
});

test('a belt that is not moving makes no progress on a distance goal', () => {
  const { t } = timer(), r = fakeRemote();
  t.set(timerGoal(0.1, 'mi'), walk(0, 0));
  assert.equal(t.update(walk(0, 0, { speedRaw: 0 }), r), 'set');
  assert.equal(t.secondsLeft(walk(0, 0, { speedRaw: 0 }), r.speedRange), null, 'unknown while the belt is still');
});

test('the walk timer stops a simulated treadmill after the cool-down', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let sim;
  const r = new Remote({ write: async b => { sim.write(b); return true; } });
  sim = new SimTreadmill({ onCp: b => r.onCp(b), onStatus: b => r.onStatus(b), onData: b => r.onData(b), timeScale: 10 });
  const events = [];
  const timer = new WalkTimer({ onWarn: () => events.push(`warn@${r.elapsedS}`), onDone: () => events.push(`done@${r.elapsedS}`) });
  const snap = () => ({ s: r.elapsedS, m: r.distanceM, running: r.running, paused: false, speedRaw: r.speedRaw });
  let coolSpeed = Infinity;                          // lowest belt speed seen during the cool-down
  const run = async ms => {
    for (let i = 0; i < ms / 50; i++) {
      t.mock.timers.tick(50); await r.tick(); timer.update(snap(), r);
      if (timer.state === 'cooldown') coolSpeed = Math.min(coolSpeed, r.speedRaw);
    }
  };

  sim.write(cmd.requestControl());
  await r.onConnected(sim.trainingIdle());
  r.setTarget(250);
  timer.set(timerGoal(2, 'min'), snap());            // before START: counts from the start
  await r.start();
  await run(8000);                                   // countdown, then ~4 s at 10x: 40 belt seconds
  assert.equal(timer.state, 'warning');
  assert.equal(r.target, 250);
  await run(4000);
  assert.equal(timer.state, 'cooldown');
  assert.equal(r.target, 60);
  await run(8000);                                   // the 60 s cool-down is 6 s at 10x
  assert.equal(coolSpeed, 60, 'the belt slowed to the minimum before STOP');
  assert.equal(timer.state, 'off');
  assert.equal(r.running, false);
  assert.ok(r.elapsedS >= 120 && r.elapsedS <= 130, `stopped at ${r.elapsedS} s`);
  assert.match(events.join(), /^warn@(3\d),done@12\d$/);
  await run(8000);
  assert.equal(sim.state, 'idle');
  sim.close();
});

// ---------------- Calorie estimate ----------------

test('calories follow the ACSM walking equation', () => {
  // 3.0 mph for 30 minutes at 70 kg: 80.4672 m/min, VO2 = 0.1 x 80.4672 + 3.5 = 11.54672 ml/kg/min,
  // 11.54672 x 70 / 200 = 4.041352 kcal/min, x 30 min = 121.24056 kcal.
  const kcal = estimateKcal({ distanceM: 1.5 * M_PER.mi, durationS: 1800, kg: 70 });
  assert.ok(Math.abs(kcal - 121.24056) < 1e-9, String(kcal));
  // Speed is linear in it, so a walk at changing speeds adds up the same as minute by minute.
  const split = estimateKcal({ distanceM: 600, durationS: 600, kg: 80 }) + estimateKcal({ distanceM: 1200, durationS: 900, kg: 80 });
  assert.ok(Math.abs(estimateKcal({ distanceM: 1800, durationS: 1500, kg: 80 }) - split) < 1e-9);
  // Standing still still burns the resting 3.5 ml/kg/min.
  assert.ok(Math.abs(estimateKcal({ distanceM: 0, durationS: 60, kg: 100 }) - 1.75) < 1e-9);
});

test('no weight or no belt time estimates nothing', () => {
  assert.equal(estimateKcal({ distanceM: 500, durationS: 300, kg: null }), 0);
  assert.equal(estimateKcal({ distanceM: 500, durationS: 300, kg: 0 }), 0);
  assert.equal(estimateKcal({ distanceM: 500, durationS: 0, kg: 70 }), 0);
  assert.ok(estimateKcal({ distanceM: -5, durationS: 60, kg: 70 }) > 0, 'a negative distance counts as none');
});

test('weight is entered in lb or kg and kept in a sane range', () => {
  assert.equal(weightKg(70, 'kg'), 70);
  assert.equal(weightKg(' 70 ', 'kg'), 70);
  assert.ok(Math.abs(weightKg(154, 'lb') - 154 * KG_PER_LB) < 1e-12);
  assert.ok(Math.abs(weightKg(154, 'lb') - 69.853) < 1e-3);
  for (const [v, u] of [[20, 'kg'], [301, 'kg'], [54, 'lb'], [661, 'lb'], ['', 'kg'], ['abc', 'kg'], [NaN, 'kg'], [Infinity, 'lb'], [70, 'stone'], [70, undefined]]) {
    assert.equal(weightKg(v, u), null, `${v} ${u}`);
  }
});
