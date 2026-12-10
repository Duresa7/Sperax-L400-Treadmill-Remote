// Run: node --test web/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmd, parseTreadmillData, parseCpReply, parseSpeedRange, describeSpeedRange, fmtMph, fmtMiles, fmtKm, fmtDistance, fmtTime, fmtSpeed, speedIn, rawFrom, snapRaw, Remote, SimTreadmill, SIM_PROFILES, RAW_MAX } from '../ftms.js';

const bytes = s => Uint8Array.from(s.trim().split(/\s+/).map(x => parseInt(x, 16)));

function harness(start = 0) {
  let t = start;
  const sent = [];
  const r = new Remote({ write: async (b, label) => { sent.push(label); return true; }, now: () => t });
  return { r, sent, advance: ms => { t += ms; } };
}

test('command bytes match the verified L400 sequence', () => {
  assert.deepEqual([...cmd.requestControl()], [0x00]);
  assert.deepEqual([...cmd.start()], [0x07]);
  assert.deepEqual([...cmd.stop()], [0x08, 0x01]);
  assert.deepEqual([...cmd.speed(300)], [0x02, 0x2c, 0x01]);
});

test('parses a real Treadmill Data packet from the L400 log', () => {
  // recon/test_start_stop_20261207.log: 0.6 mph, 4 s elapsed
  assert.deepEqual(parseTreadmillData(bytes('86 04 3c 00 3c 00 00 00 00 00 00 ff ff ff 04 00')), { speedRaw: 60, distanceM: 0, elapsedS: 4 });
  assert.deepEqual(parseTreadmillData(bytes('86 04 1e 00')), { speedRaw: 30 });   // truncated: keeps what it has
  assert.equal(parseTreadmillData(bytes('86')), null);
});

test('parses control point replies', () => {
  assert.deepEqual(parseCpReply(bytes('80 07 01')), { op: 7, result: 1 });
  assert.equal(parseCpReply(bytes('12 34')), null);
});

test('parses the Supported Speed Range the L400 reports', () => {
  // recon/gatt_notes.md: 0x2AD4 = 3c 00 7c 01 0a 00
  assert.deepEqual(parseSpeedRange(bytes('3c 00 7c 01 0a 00')), { min: 60, max: 380, step: 10 });
  assert.deepEqual(parseSpeedRange(new DataView(bytes('ff 3c 00 7c 01 0a 00').buffer, 1)), { min: 60, max: 380, step: 10 });
  assert.deepEqual(parseSpeedRange(bytes('64 00 58 02 0a 00')), { min: 100, max: 600, step: 10 });   // 1.0-6.0 km/h
});

test('rejects speed ranges that are short or make no sense', () => {
  assert.equal(parseSpeedRange(bytes('3c 00 7c 01 0a')), null);      // truncated
  assert.equal(parseSpeedRange(bytes('')), null);
  assert.equal(parseSpeedRange(bytes('00 00 7c 01 0a 00')), null);   // zero minimum
  assert.equal(parseSpeedRange(bytes('7c 01 3c 00 0a 00')), null);   // max below min
  assert.equal(parseSpeedRange(bytes('3c 00 3c 00 0a 00')), null);   // max equals min
  assert.equal(parseSpeedRange(bytes('3c 00 7c 01 00 00')), null);   // zero step
});

test('60-380 is the L400 in mph; anything else is km/h and flagged as unusual', () => {
  assert.deepEqual(describeSpeedRange({ min: 60, max: 380, step: 10 }),
    { min: 60, max: 380, step: 10, unit: 'mph', unusual: false, source: 'device' });
  assert.deepEqual(describeSpeedRange({ min: 100, max: 600, step: 10 }),
    { min: 100, max: 600, step: 10, unit: 'km/h', unusual: true, source: 'device' });
  assert.equal(describeSpeedRange({ min: 50, max: 380, step: 10 }).unusual, true);
  assert.equal(describeSpeedRange({ min: 100, max: 600, step: 1 }).step, 10, 'steps below 0.1 are rounded up to 0.1');
  assert.equal(describeSpeedRange({ min: 100, max: 1600, step: 50 }).step, 50);
});

test('falls back to the L400 range when the read fails', () => {
  assert.deepEqual(describeSpeedRange(null), { min: 60, max: 380, step: 10, unit: 'mph', unusual: false, source: 'fallback' });
  assert.deepEqual(describeSpeedRange(parseSpeedRange(bytes('3c 00'))), describeSpeedRange(null));
});

test('formatting', () => {
  assert.equal(fmtMph(380), '3.8');
  assert.equal(fmtMph(65), '0.6');
  assert.equal(fmtTime(125), '2:05');
  assert.equal(fmtMiles(1609), '1.00');
  assert.equal(fmtKm(1609), '1.60');
  assert.equal(fmtDistance(1609, 'mph'), '1.00 mi');
  assert.equal(fmtDistance(2500, 'km/h'), '2.50 km');
});

test('speeds convert between mph and km/h', () => {
  assert.equal(speedIn(150, 'mph'), 1.5);
  assert.equal(speedIn(150, 'mph', 'km/h').toFixed(3), '2.414');
  assert.equal(speedIn(600, 'km/h', 'mph').toFixed(3), '3.728');
  assert.equal(rawFrom(1.5, 'mph'), 150);
  assert.equal(rawFrom(1.5, 'mph', 'km/h'), 241);
  assert.equal(rawFrom(4.0, 'km/h', 'mph'), 249);
  assert.equal(fmtSpeed(65, 'mph'), '0.6', 'in its own unit a speed is cut to 0.1, like fmtMph');
  assert.equal(fmtSpeed(60, 'mph', 'km/h'), '1.0', 'converted speeds are rounded');
  assert.equal(fmtSpeed(380, 'mph', 'km/h'), '6.1');
  assert.equal(fmtSpeed(100, 'km/h', 'mph'), '0.6');
});

test('snapRaw puts a speed on the treadmill step grid, inside its range', () => {
  assert.equal(snapRaw(241, { min: 100, max: 600, step: 10 }), 240);
  assert.equal(snapRaw(246, { min: 100, max: 600, step: 10 }), 250);
  assert.equal(snapRaw(241, { min: 100, max: 1600, step: 50 }), 250);
  assert.equal(snapRaw(20), 60);
  assert.equal(snapRaw(500), 380);
  assert.equal(snapRaw(147), 150);
});

test('setTarget clamps, and sends only while the belt moves', async () => {
  const { r, sent, advance } = harness();
  assert.equal(r.setTarget(250), true, 'offline: sets the target for START');
  assert.equal(r.target, 250);
  assert.equal(r.setTarget(250), false, 'no change');
  r.setTarget(9999);
  assert.equal(r.target, RAW_MAX);
  await r.onConnected(false);
  r.onData(bytes('86 04 64 00'));            // running at 1.0
  r.setTarget(10);
  assert.equal(r.target, 60, 'clamped to the minimum');
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['SPEED 0.6']);
});

test('START only counts as running once the treadmill confirms it', async () => {
  const { r } = harness();
  await r.onConnected(true);
  await r.start();
  assert.equal(r.running, false);
  r.onCp(bytes('80 07 05'));                 // refused (e.g. no Request Control)
  assert.equal(r.running, false);
  assert.match(r.statusText(), /refused START/);
  r.onCp(bytes('80 07 01'));
  assert.equal(r.running, true);
});

test('a preset chosen while stopped is sent once the belt moves', async () => {
  const { r, sent, advance } = harness();
  await r.onConnected(true);
  for (let i = 0; i < 24; i++) r.adjust(+1);  // 0.6 -> 3.0
  assert.equal(r.target, 300);
  await r.start();
  r.onCp(bytes('80 07 01')); r.onStatus(bytes('04'));
  r.onData(bytes('86 04 00 00 00 00 00 00 00 00 00 ff ff ff 00 00'));   // countdown: belt still
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['START']);
  r.onData(bytes('86 04 3c 00 3c 00 00 00 00 00 00 ff ff ff 01 00'));   // moving at 0.6
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['START', 'SPEED 3.0']);
});

test('rapid presses are coalesced into one write per 250 ms', async () => {
  const { r, sent, advance } = harness();
  await r.onConnected(false);
  r.onData(bytes('86 04 64 00'));            // running at 1.0
  r.target = 100;
  r.adjust(+1); r.adjust(+1); r.adjust(+1);
  advance(300); await r.tick();
  r.adjust(+1);
  advance(100); await r.tick();              // too soon: held back
  advance(200); await r.tick();
  assert.deepEqual(sent, ['SPEED 1.3', 'SPEED 1.4']);
});

test('nothing is sent when + is pressed at the 3.8 mph limit', async () => {
  const { r, sent, advance } = harness();
  await r.onConnected(false);
  r.onData(bytes('86 04 7c 01'));
  r.target = RAW_MAX;
  r.adjust(+1);
  advance(1000); await r.tick();
  assert.equal(r.target, RAW_MAX);
  assert.deepEqual(sent, []);
});

test('+ and - stop at the range a km/h treadmill reports', async () => {
  const { r, sent, advance } = harness();
  r.setSpeedRange(parseSpeedRange(bytes('64 00 58 02 0a 00')));   // 1.0-6.0
  assert.equal(r.target, 100, 'an untouched target moves to the new minimum');
  assert.equal(r.speedRange.unit, 'km/h');
  assert.equal(r.speedRange.unusual, true);
  await r.onConnected(false);
  r.onData(bytes('86 04 64 00'));
  r.adjust(-1);
  assert.equal(r.target, 100);
  for (let i = 0; i < 80; i++) r.adjust(+1);
  assert.equal(r.target, 600);
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['SPEED 6.0']);
  r.adjust(+1);
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['SPEED 6.0'], 'nothing more is sent at the limit');
});

test('a target outside a new range is clamped, and never sent unclamped', async () => {
  const { r, sent, advance } = harness();
  for (let i = 0; i < 30; i++) r.adjust(+1);   // offline preset 3.6
  assert.equal(r.target, 360);
  r.setSpeedRange({ min: 50, max: 250, step: 10 });
  assert.equal(r.target, 250);
  await r.onConnected(false);
  r.onData(bytes('86 04 64 00'));
  r.target = 999; r.dirty = true;              // even if something sets it out of range
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['SPEED 2.5']);
});

test("a treadmill target outside the reported range is ignored", async () => {
  const { r, advance } = harness();
  r.setSpeedRange({ min: 100, max: 600, step: 10 });
  await r.onConnected(false);
  advance(2000);
  r.onStatus(bytes('05 3c 00'));               // 60: below this unit's minimum
  await r.tick();
  assert.equal(r.target, 100);
  r.onStatus(bytes('05 f4 01'));               // 500
  await r.tick();
  assert.equal(r.target, 500);
});

test('the speed step comes from the treadmill', async () => {
  const { r } = harness();
  r.setSpeedRange({ min: 100, max: 1600, step: 50 });
  r.adjust(+1); r.adjust(+1);
  assert.equal(r.target, 200);
});

test('a failed range read keeps the L400 limits', async () => {
  const { r } = harness();
  r.setSpeedRange(null);
  assert.deepEqual(r.speedRange, { min: 60, max: 380, step: 10, unit: 'mph', unusual: false, source: 'fallback' });
  for (let i = 0; i < 40; i++) r.adjust(+1);
  assert.equal(r.target, RAW_MAX);
});

test('losing the link mid-run sends STOP as soon as it reconnects', async () => {
  const { r, sent } = harness();
  await r.onConnected(false);                // belt already running
  r.onDisconnected();
  assert.equal(r.lost, true);
  assert.equal(r.statusText(), 'LINK LOST');
  await r.onConnected(false);
  assert.deepEqual(sent, ['STOP']);
  assert.equal(r.lost, false);
});

test("the treadmill's own target is adopted only when we are not changing it", async () => {
  const { r, advance } = harness();
  await r.onConnected(false);
  r.onData(bytes('86 04 64 00'));
  r.adjust(+1);                               // our change in flight
  r.onStatus(bytes('05 c8 00'));              // treadmill says 2.0
  await r.tick();
  assert.equal(r.target, 70);
  advance(2000); await r.tick();
  r.onStatus(bytes('05 c8 00'));
  await r.tick();
  assert.equal(r.target, 200);
});

test('end to end against the simulated treadmill', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let sim;
  const r = new Remote({ write: async b => { sim.write(b); return true; } });
  sim = new SimTreadmill({ onCp: b => r.onCp(b), onStatus: b => r.onStatus(b), onData: b => r.onData(b) });
  const run = async ms => { for (let i = 0; i < ms / 50; i++) { t.mock.timers.tick(50); await r.tick(); } };

  await r.onConnected(sim.trainingIdle());
  await r.start();                            // no Request Control yet: refused, like the real L400
  await run(200);
  assert.equal(r.running, false);

  sim.write(cmd.requestControl());
  await run(200);
  await r.start();
  await run(5000);
  assert.equal(r.running, true);
  assert.ok(r.speedRaw >= 60, `belt should be moving, got ${r.speedRaw}`);

  for (let i = 0; i < 4; i++) r.adjust(+1);  // 1.0 mph
  await run(3000);
  assert.equal(r.speedRaw, 100);

  await r.stop();
  await run(4000);
  assert.equal(r.running, false);
  assert.equal(sim.state, 'idle');
  sim.close();
});

test('the simulated treadmills report their speed ranges like the real L400 does', () => {
  const noop = () => {};
  const l400 = new SimTreadmill({ onCp: noop, onStatus: noop, onData: noop });
  assert.deepEqual([...l400.readSpeedRange()], [...bytes('3c 00 7c 01 0a 00')]);   // recon/gatt_notes.md
  l400.close();
  const kmh = new SimTreadmill({ onCp: noop, onStatus: noop, onData: noop, profile: SIM_PROFILES.kmh });
  assert.deepEqual(parseSpeedRange(kmh.readSpeedRange()), { min: 100, max: 600, step: 10 });
  kmh.close();
});

test('end to end against a simulated km/h treadmill', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let sim;
  const r = new Remote({ write: async b => { sim.write(b); return true; } });
  sim = new SimTreadmill({ onCp: b => r.onCp(b), onStatus: b => r.onStatus(b), onData: b => r.onData(b), profile: SIM_PROFILES.kmh });
  const run = async ms => { for (let i = 0; i < ms / 50; i++) { t.mock.timers.tick(50); await r.tick(); } };

  r.setSpeedRange(parseSpeedRange(sim.readSpeedRange()));
  sim.write(cmd.requestControl());
  await r.onConnected(sim.trainingIdle());
  assert.equal(r.speedRange.unit, 'km/h');
  assert.equal(r.speedRange.unusual, true);
  await r.start();
  await run(5000);
  assert.equal(r.running, true);
  assert.equal(r.speedRaw, 100, 'belt starts at the km/h minimum');

  for (let i = 0; i < 80; i++) r.adjust(+1);   // far past the top: clamped to 6.0
  await run(15000);
  assert.equal(r.target, 600);
  assert.equal(r.speedRaw, 600);
  assert.equal(r.refused, null, 'the treadmill never saw an out-of-range speed');

  await r.stop();
  await run(15000);
  assert.equal(sim.state, 'idle');
  sim.close();
});

test('timeScale makes the simulated time and distance count faster', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let sim;
  const r = new Remote({ write: async b => { sim.write(b); return true; } });
  sim = new SimTreadmill({ onCp: b => r.onCp(b), onStatus: b => r.onStatus(b), onData: b => r.onData(b), timeScale: 10 });
  const run = async ms => { for (let i = 0; i < ms / 50; i++) { t.mock.timers.tick(50); await r.tick(); } };
  sim.write(cmd.requestControl());
  await r.onConnected(sim.trainingIdle());
  await r.start();
  await run(3600);                            // countdown
  const s0 = r.elapsedS;
  await run(5000);
  assert.ok(r.elapsedS - s0 >= 40 && r.elapsedS - s0 <= 60, `5 s at 10x: ${r.elapsedS - s0} belt seconds`);
  assert.ok(r.distanceM >= 10, `distance counts 10x too: ${r.distanceM} m`);   // 0.6 mph for ~50 s
  sim.close();
});
