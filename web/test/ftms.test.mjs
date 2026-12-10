// Run: node --test web/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAUSE_CONFIRM_MS, SIM_PAUSE, hex, cmd, parseTreadmillData, parseCpReply, parseSpeedRange, describeSpeedRange, fmtMph, fmtMiles, fmtKm, fmtDistance, fmtTime, fmtSpeed, speedIn, rawFrom, snapRaw, Remote, SimTreadmill, SIM_PROFILES, RAW_MAX } from '../ftms.js';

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
  assert.deepEqual([...cmd.pause()], [0x08, 0x02]);   // FTMS spec; not yet verified on the L400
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
  assert.equal(r.speedRaw, 0, 'a last packet at 0 before going idle, as in the L400 log');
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

// ---------------- PAUSE / RESUME ----------------

// Connected, belt running at 2.5 mph, 100 s and 500 m into the walk.
async function walking() {
  const h = harness();
  h.learned = [];
  h.r.onPausePath = p => h.learned.push(p);
  await h.r.onConnected(false);
  h.r.target = 250;
  h.r.onData(bytes('86 04 fa 00 fa 00 f4 01 00 00 00 ff ff ff 64 00'));
  return h;
}

test('PAUSE sends 08 02, and a "paused" status confirms it', async () => {
  const { r, sent, learned } = await walking();
  assert.equal(await r.pause(), true);
  assert.deepEqual(sent, ['PAUSE']);
  assert.ok(r.pausing);
  assert.equal(r.statusText(), 'Connected - pausing');
  r.onCp(bytes('80 08 01'));
  assert.ok(r.pausing, 'accepted, but not paused until the belt stops');
  r.onStatus(bytes('02 02'));
  assert.equal(r.paused, true);
  assert.equal(r.running, false);
  assert.equal(r.pausing, null);
  assert.equal(r.statusText(), 'Connected - paused');
  assert.deepEqual(learned, ['pause']);
  assert.deepEqual(sent, ['PAUSE'], 'no STOP');
});

test('the belt slowing down also confirms a PAUSE', async () => {
  const { r, sent, learned } = await walking();
  await r.pause();
  r.onCp(bytes('80 08 01'));
  r.onData(bytes('86 04 f5 00'));          // 2.45: within a step of 2.5, could be noise
  assert.ok(r.pausing);
  r.onData(bytes('86 04 dc 00'));          // 2.2: slowing
  assert.equal(r.paused, true);
  assert.deepEqual(learned, ['pause']);
  assert.deepEqual(sent, ['PAUSE']);
});

test('a refused PAUSE sends STOP instead and keeps the walk open', async () => {
  const { r, sent, learned } = await walking();
  await r.pause();
  r.onCp(bytes('80 08 02'));               // not supported
  await r.tick();
  assert.deepEqual(sent, ['PAUSE', 'STOP (pause)']);
  assert.equal(r.paused, true);
  assert.deepEqual(learned, ['stop']);
  assert.equal(r.refused, null, 'no "refused" message: the fallback handled it');
  r.onCp(bytes('80 08 01'));
  r.onStatus(bytes('02 01'));
  assert.equal(r.running, false);
  assert.equal(r.paused, true, 'the walk stays open');
  assert.equal(r.statusText(), 'Connected - paused');
});

test('a PAUSE the belt ignores falls back to STOP after PAUSE_CONFIRM_MS', async () => {
  const { r, sent, learned, advance } = await walking();
  await r.pause();
  r.onCp(bytes('80 08 01'));               // "ok", but...
  r.onData(bytes('86 04 fa 00'));          // ...still at 2.5
  advance(PAUSE_CONFIRM_MS - 100); await r.tick();
  assert.deepEqual(sent, ['PAUSE']);
  advance(200); await r.tick();
  assert.deepEqual(sent, ['PAUSE', 'STOP (pause)']);
  assert.equal(r.paused, true);
  assert.deepEqual(learned, ['stop']);
});

test('once a treadmill is known to need STOP, PAUSE sends it at once', async () => {
  const { r, sent, learned } = await walking();
  r.pausePath = 'stop';
  await r.pause();
  assert.deepEqual(sent, ['STOP (pause)']);
  assert.equal(r.paused, true);
  assert.deepEqual(learned, [], 'nothing new learned');
});

test('RESUME continues the walk, adding up counters the treadmill restarts', async () => {
  const { r, sent, advance } = await walking();
  r.pausePath = 'stop';
  await r.pause();
  r.onCp(bytes('80 08 01')); r.onStatus(bytes('02 01'));
  r.onData(bytes('86 04 00 00 00 00 f8 01 00 00 00 ff ff ff 64 00'));   // ramped down: 504 m, 100 s
  assert.equal(await r.start(), true);
  assert.equal(sent.at(-1), 'START (resume)');
  assert.equal(r.walkS, 100, 'not reset by RESUME');
  r.onData(bytes('86 04 00 00 00 00 f8 01 00 00 00 ff ff ff 64 00'));   // late packet from before
  r.onCp(bytes('80 07 01')); r.onStatus(bytes('04'));
  assert.equal(r.running, true);
  assert.equal(r.paused, false);
  r.onData(bytes('86 04 00 00 00 00 00 00 00 00 00 ff ff ff 00 00'));   // the treadmill counts from 0 again
  assert.deepEqual([r.walkS, r.walkM], [100, 504]);
  r.onData(bytes('86 04 3c 00 3c 00 0a 00 00 00 00 ff ff ff 05 00'));   // 0.6 mph, 10 m, 5 s
  assert.deepEqual([r.walkS, r.walkM], [105, 514]);
  advance(1000); await r.tick();
  assert.equal(sent.at(-1), 'SPEED 2.5', 'back to the walking speed once the belt moves');
});

test('a late "stopped" status after RESUME does not end the paused walk', async () => {
  const { r } = await walking();
  r.pausePath = 'stop';
  await r.pause();
  r.onCp(bytes('80 08 01')); r.onStatus(bytes('02 01'));
  await r.start();
  r.onCp(bytes('80 07 01'));               // START confirmed...
  assert.equal(r.running, true);
  assert.equal(r.paused, true, '...but paused until the belt is confirmed back');
  r.onStatus(bytes('01'));                 // the idle status from the pause's STOP, arriving late
  assert.equal(r.running, false);
  assert.equal(r.paused, true, 'the walk is still open');
  r.onStatus(bytes('04'));
  assert.deepEqual([r.running, r.paused], [true, false]);
});

test('without a "started" status, the belt back at walking speed ends the pause', async () => {
  const { r } = await walking();
  await r.pause();
  r.onStatus(bytes('02 02'));
  r.onData(bytes('86 04 1e 00'));          // still slowing down from the pause: stays paused
  assert.equal(r.paused, true);
  await r.start();
  r.onCp(bytes('80 07 01'));
  r.onData(bytes('86 04 0a 00'));          // the last of the slow-down, or the countdown: still paused
  assert.equal(r.paused, true);
  r.onData(bytes('86 04 3c 00'));          // 0.6 mph: walking again
  assert.equal(r.paused, false);
});

test('the slow-down after a fallback STOP does not end the pause', async () => {
  const { r } = await walking();
  r.pausePath = 'stop';
  await r.pause();
  r.onData(bytes('86 04 c8 00'));          // 2.0 mph, ramping down, still "running" until the status
  assert.equal(r.paused, true);
});

test('a treadmill that keeps its counters through a pause is not double-counted', async () => {
  const { r } = await walking();
  await r.pause();
  r.onStatus(bytes('02 02'));
  await r.start();
  r.onCp(bytes('80 07 01'));
  r.onData(bytes('86 04 3c 00 3c 00 fa 01 00 00 00 ff ff ff 65 00'));   // 506 m, 101 s: carried on
  assert.deepEqual([r.walkS, r.walkM], [101, 506]);
});

test('a START after STOP is a new walk', async () => {
  const { r } = await walking();
  await r.pause();
  r.onStatus(bytes('02 02'));
  await r.stop();
  assert.equal(r.paused, false, 'STOP ends a paused walk');
  r.onCp(bytes('80 08 01')); r.onStatus(bytes('01'));
  await r.start();
  assert.deepEqual([r.walkS, r.walkM], [0, 0]);
  assert.equal(r.spansPause, false);
});

test('speed changes while paused wait for RESUME', async () => {
  const { r, sent, advance } = await walking();
  await r.pause();
  r.onStatus(bytes('02 02'));
  r.onData(bytes('86 04 00 00'));
  r.adjust(+1);
  advance(1000); await r.tick();
  assert.deepEqual(sent, ['PAUSE']);
  assert.equal(r.target, 260);
  await r.start();
  r.onCp(bytes('80 07 01'));
  r.onData(bytes('86 04 3c 00'));
  advance(1000); await r.tick();
  assert.equal(sent.at(-1), 'SPEED 2.6');
});

test('nothing is sent while a PAUSE is in flight', async () => {
  const { r, sent, advance } = await walking();
  await r.pause();
  r.adjust(+1);
  advance(500); await r.tick();
  assert.deepEqual(sent, ['PAUSE']);
  assert.equal(await r.pause(), false, 'a second PAUSE is ignored');
  assert.equal(await r.start(), false, 'START waits for the pause to finish');
});

test('replies are matched to what they answer: STOP during a PAUSE wins', async () => {
  const { r, sent, advance } = await walking();
  await r.pause();
  await r.stop();                          // pressed straight after
  r.onCp(bytes('80 08 04'));               // the PAUSE's reply: "failed"
  assert.equal(r.running, true, 'not taken as "STOP: already stopped"');
  assert.equal(r.paused, false);
  advance(PAUSE_CONFIRM_MS + 100); await r.tick();
  assert.deepEqual(sent, ['PAUSE', 'STOP'], 'no fallback STOP: the walk was ended');
  r.onCp(bytes('80 08 01'));               // the STOP's reply
  r.onStatus(bytes('02 01'));
  assert.equal(r.running, false);
  assert.equal(r.refused, null);
});

test('losing the link during a PAUSE sends STOP on reconnect and ends the walk', async () => {
  const { r, sent } = await walking();
  await r.pause();
  r.onDisconnected();
  assert.equal(r.lost, true, 'the belt may still be running');
  await r.onConnected(false);
  assert.deepEqual(sent, ['PAUSE', 'STOP']);
  assert.equal(r.paused, false);
});

test('a pause made on the treadmill itself keeps the walk open', async () => {
  const { r } = await walking();
  r.onStatus(bytes('02 02'));
  assert.equal(r.paused, true);
  assert.equal(r.running, false);
  r.onStatus(bytes('02 01'));              // a later STOP status doesn't end it either: only our STOP does
  assert.equal(r.paused, true);
});

// A Remote driving a simulated treadmill with the given pause behaviour, already walking at 2.0 mph.
async function simWalk(t, pause) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let sim;
  const sent = [], learned = [];
  const r = new Remote({ write: async (b, label) => { sent.push(label); sim.write(b); return true; }, onPausePath: p => learned.push(p) });
  sim = new SimTreadmill({ onCp: b => r.onCp(b), onStatus: b => r.onStatus(b), onData: b => r.onData(b), pause });
  const run = async ms => { for (let i = 0; i < ms / 50; i++) { t.mock.timers.tick(50); await r.tick(); } };
  sim.write(cmd.requestControl());
  await r.onConnected(sim.trainingIdle());
  r.setTarget(200);
  await r.start();
  await run(10000);
  assert.equal(r.speedRaw, 200);
  return { r, sim, sent, learned, run };
}

test('the simulator models every way a treadmill may answer PAUSE', () => {
  assert.deepEqual(SIM_PAUSE, ['supported', 'ignored', 'rejected']);
});

test('PAUSE and RESUME against a simulated treadmill that supports pause', async t => {
  const { r, sim, sent, learned, run } = await simWalk(t, 'supported');
  const s0 = r.walkS, m0 = r.walkM;
  await r.pause();
  await run(500);
  assert.equal(r.paused, true);
  assert.deepEqual(learned, ['pause']);
  await run(6000);
  assert.equal(r.speedRaw, 0);
  assert.equal(sim.state, 'paused');
  assert.equal(sim.trainingIdle(), false);
  assert.ok(r.walkS >= s0 && r.walkS <= s0 + 1, 'belt time stops while paused');
  await r.start();
  await run(10000);
  assert.equal(r.running, true);
  assert.equal(r.speedRaw, 200, 'back to the walking speed');
  assert.ok(r.walkS > s0 + 4 && r.walkM > m0, `the walk carried on: ${r.walkS} s, ${r.walkM} m`);
  assert.ok(!sent.includes('STOP (pause)'));
  sim.close();
});

for (const mode of ['ignored', 'rejected']) {
  test(`PAUSE against a simulated treadmill that ${mode === 'ignored' ? 'ignores' : 'rejects'} it: STOP, then RESUME continues`, async t => {
    const { r, sim, sent, learned, run } = await simWalk(t, mode);
    const s0 = r.walkS;
    await r.pause();
    await run(PAUSE_CONFIRM_MS + 500);
    assert.equal(r.paused, true);
    assert.deepEqual(learned, ['stop']);
    assert.deepEqual(sent.slice(-2), ['PAUSE', 'STOP (pause)']);
    await run(6000);
    assert.equal(sim.state, 'idle', 'the treadmill really stopped');
    assert.equal(r.running, false);
    const s1 = r.walkS;
    assert.ok(s1 >= s0);
    await r.start();
    await run(10000);
    assert.equal(sent.at(-2), 'START (resume)');
    assert.equal(r.running, true);
    assert.equal(r.speedRaw, 200);
    assert.equal(r.baseS, s1, 'the treadmill restarted its own counters, and the walk kept what came before');
    assert.ok(r.walkS > s1 + 4, `the walk carried on: ${s1} -> ${r.walkS}`);
    // The next PAUSE goes straight to STOP: no 3 s wait.
    await r.pause();
    assert.equal(sent.at(-1), 'STOP (pause)');
    assert.equal(r.paused, true);
    await r.stop();
    await run(6000);
    assert.equal(r.paused, false);
    assert.equal(sim.state, 'idle');
    sim.close();
  });
}

test('the simulator sends replies and statuses in the order it made them', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const events = [];
  const sim = new SimTreadmill({ onCp: b => events.push(`cp ${hex(b)}`), onStatus: b => events.push(`status ${hex(b)}`), onData: () => {} });
  sim.write(cmd.requestControl());
  sim.write(cmd.start());
  t.mock.timers.tick(4000);
  sim.write(cmd.stop());
  for (let i = 0; i < 1000 && sim.state !== 'idle'; i++) t.mock.timers.tick(10);
  assert.equal(sim.state, 'idle');
  sim.write(cmd.start());                  // the moment it goes idle, with its status 01 still on the way
  t.mock.timers.tick(200);
  const i01 = events.lastIndexOf('status 01'), iStart = events.lastIndexOf('cp 80 07 01');
  assert.ok(i01 >= 0 && i01 < iStart, `the idle status comes before the reply to the later START: ${events.join(' | ')}`);
  sim.close();
});

test('closing the simulator cancels replies and statuses still in flight', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const events = [];
  const sim = new SimTreadmill({ onCp: b => events.push(hex(b)), onStatus: b => events.push(hex(b)), onData: () => {} });
  sim.write(cmd.requestControl());
  sim.write(cmd.start());
  sim.close();
  t.mock.timers.tick(200);
  assert.deepEqual(events, []);
});

test('START while slowing down begins its countdown at speed 0', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const speeds = [];
  const sim = new SimTreadmill({ onCp: () => {}, onStatus: () => {}, onData: b => speeds.push(parseTreadmillData(b).speedRaw) });
  sim.write(cmd.requestControl());
  sim.write(cmd.start());
  t.mock.timers.tick(5000);                // running at 0.6
  sim.write(cmd.speed(200));
  t.mock.timers.tick(4000);                // ramped up to 2.0
  sim.write(cmd.stop());
  t.mock.timers.tick(1000);                // still slowing down (~1.5 mph)
  speeds.length = 0;
  sim.write(cmd.start());
  t.mock.timers.tick(2500);                // mid-countdown
  assert.ok(speeds.length > 0 && speeds.every(s => s === 0), `expected speed 0 during countdown, got ${speeds}`);
  sim.close();
});
