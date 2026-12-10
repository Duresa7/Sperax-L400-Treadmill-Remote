// L400 walking pad: FTMS protocol + remote logic for the browser remote.
//
// Mirrors firmware/waveshare-remote/src/main.cpp (verified on the real belt 2026-12-07):
//   Request Control 00 once after connecting (the L400 answers "failed" but needs it),
//   START 07, STOP 08 01, SET SPEED 02 <u16 LE, 0.01 mph>.
// PAUSE 08 02 is the FTMS spec's and NOT yet verified on the L400: Remote.pause() falls back to STOP.
// Nothing in here touches Bluetooth directly, so it runs unchanged in tests and demo mode.

export const NAME_PREFIX = 'SPERAX_L400';
export const UUID = { service: 0x1826, data: 0x2acd, trainingStatus: 0x2ad3, speedRange: 0x2ad4, controlPoint: 0x2ad9, machineStatus: 0x2ada };

// Fallback speed range: what the L400 reports in Supported Speed Range (0x2AD4).
// Used when the read fails or returns nonsense.
export const RAW_MIN = 60;   // 0.6 mph
export const RAW_MAX = 380;  // 3.8 mph
export const RAW_STEP = 10;  // 0.1 mph
export const DEFAULT_RANGE = Object.freeze({ min: RAW_MIN, max: RAW_MAX, step: RAW_STEP });

export const OP = { REQUEST_CONTROL: 0x00, SET_SPEED: 0x02, START: 0x07, STOP_PAUSE: 0x08 };
export const STOP_PARAM = { STOP: 0x01, PAUSE: 0x02 };   // the byte after 08
/** How long PAUSE (08 02) gets to slow the belt before the remote sends STOP instead. */
export const PAUSE_CONFIRM_MS = 3000;
export const OP_NAME = { 0x00: 'REQUEST CONTROL', 0x02: 'SPEED', 0x07: 'START', 0x08: 'STOP' };
export const RESULT = { 1: 'success', 2: 'not supported', 3: 'invalid parameter', 4: 'operation failed', 5: 'control not permitted' };

export const cmd = {
  requestControl: () => Uint8Array.of(OP.REQUEST_CONTROL),
  start: () => Uint8Array.of(OP.START),
  stop: () => Uint8Array.of(OP.STOP_PAUSE, STOP_PARAM.STOP),
  pause: () => Uint8Array.of(OP.STOP_PAUSE, STOP_PARAM.PAUSE),
  speed: raw => Uint8Array.of(OP.SET_SPEED, raw & 0xff, (raw >> 8) & 0xff),
};

export const clampRaw = (raw, range = DEFAULT_RANGE) => Math.min(range.max, Math.max(range.min, raw));
/** The nearest speed the treadmill takes: on its step grid from the minimum, inside its range. */
export const snapRaw = (raw, range = DEFAULT_RANGE) => clampRaw(range.min + Math.round((raw - range.min) / range.step) * range.step, range);

// Raw speeds are 0.01 of the treadmill's own unit ('mph' or 'km/h', from describeSpeedRange()).
export const KM_PER_MI = 1.609344;
/** A raw speed in `from` units as a number in `to` units: speedIn(150, 'mph', 'km/h') = 2.414. */
export const speedIn = (raw, from, to = from) => (raw / 100) * (from === to ? 1 : from === 'mph' ? KM_PER_MI : 1 / KM_PER_MI);
/** A speed in `unit` as a raw speed in `native` units, not clamped: rawFrom(1.5, 'mph', 'km/h') = 241. */
export const rawFrom = (value, unit, native = unit) => Math.round(speedIn(value * 100, unit, native) * 100);
export const fmtMph = raw => `${Math.floor(raw / 100)}.${Math.floor((raw % 100) / 10)}`;
/** "2.4": a raw speed in `from` units shown in `to` units. Unconverted it's cut to 0.1 like fmtMph; converted it's rounded. */
export const fmtSpeed = (raw, from, to = from) => (from === to ? fmtMph(raw) : speedIn(raw, from, to).toFixed(1));
export const fmtTime = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
export const fmtMiles = m => { const h = Math.floor(m * 100 / 1609); return `${Math.floor(h / 100)}.${String(h % 100).padStart(2, '0')}`; };
export const fmtKm = m => { const h = Math.floor(m / 10); return `${Math.floor(h / 100)}.${String(h % 100).padStart(2, '0')}`; };
/** Distance in the unit the speeds are in: "1.00 mi" or "1.61 km". */
export const fmtDistance = (m, unit) => (unit === 'km/h' ? `${fmtKm(m)} km` : `${fmtMiles(m)} mi`);
export const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join(' ');

const u8 = b => (b instanceof DataView ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : Uint8Array.from(b));

/** FTMS Treadmill Data (0x2ACD). Returns only the fields the remote shows; null if too short. */
export function parseTreadmillData(bytes) {
  const d = u8(bytes);
  if (d.length < 2) return null;
  const flags = d[0] | (d[1] << 8);
  const out = {};
  let i = 2;
  const has = k => i + k <= d.length;
  if (!(flags & 0x0001)) { if (!has(2)) return out; out.speedRaw = d[i] | (d[i + 1] << 8); i += 2; }
  if (flags & 0x0002) i += 2;                     // average speed
  if (flags & 0x0004) { if (!has(3)) return out; out.distanceM = d[i] | (d[i + 1] << 8) | (d[i + 2] << 16); i += 3; }
  if (flags & 0x0008) i += 4;                     // incline + ramp angle
  if (flags & 0x0010) i += 4;                     // elevation gain
  if (flags & 0x0020) i += 1;                     // instantaneous pace
  if (flags & 0x0040) i += 1;                     // average pace
  if (flags & 0x0080) i += 5;                     // energy
  if (flags & 0x0100) i += 1;                     // heart rate
  if (flags & 0x0200) i += 1;                     // METs
  if (flags & 0x0400) { if (!has(2)) return out; out.elapsedS = d[i] | (d[i + 1] << 8); }
  return out;
}

/**
 * Supported Speed Range (0x2AD4): min, max, step as u16 LE (nominally 0.01 km/h).
 * Returns { min, max, step }, or null if the value is too short or makes no sense
 * (zero minimum, max not above min, zero step).
 */
export function parseSpeedRange(bytes) {
  const d = u8(bytes);
  if (d.length < 6) return null;
  const min = d[0] | (d[1] << 8), max = d[2] | (d[3] << 8), step = d[4] | (d[5] << 8);
  if (min === 0 || max <= min || step === 0) return null;
  return { min, max, step };
}

/**
 * Decide how to use a parsed speed range (or null when the read failed).
 * The L400 reports 60-380, which only makes sense as 0.6-3.8 mph (its manual), so that
 * range means mph. Anything else is taken as km/h, as the FTMS spec says, and flagged as
 * unusual so the user checks it against the treadmill's own display.
 * The step is at least 0.1 (10 raw), the smallest change the remotes can show.
 */
export function describeSpeedRange(range) {
  if (!range) return { ...DEFAULT_RANGE, unit: 'mph', unusual: false, source: 'fallback' };
  const l400 = range.min === RAW_MIN && range.max === RAW_MAX;
  return { min: range.min, max: range.max, step: Math.max(range.step, 10), unit: l400 ? 'mph' : 'km/h', unusual: !l400, source: 'device' };
}

/** Control Point indication: 80 <op> <result>. */
export function parseCpReply(bytes) {
  const d = u8(bytes);
  return d.length >= 3 && d[0] === 0x80 ? { op: d[1], result: d[2] } : null;
}

/**
 * The remote's state machine, identical in behaviour to the ESP32 firmware.
 * `write(bytes, label)` sends to the Control Point and resolves true/false.
 * Call tick() regularly (every ~50-100 ms).
 * `onPausePath(path)` is called when PAUSE finds out how this treadmill pauses ('pause' or 'stop'),
 * so the page can remember it; set `pausePath` from that memory after connecting.
 */
export class Remote {
  constructor({ write, now = () => Date.now(), log = () => {}, onPausePath = () => {} }) {
    this.write = write;
    this.now = now;
    this.log = log;
    this.onPausePath = onPausePath;
    this.connected = false;
    this.running = false;          // belt started (confirmed by the treadmill)
    this.lost = false;             // link dropped while the belt was running
    this.speedRaw = 0;
    this.distanceM = 0;
    this.elapsedS = 0;
    this.speedRange = describeSpeedRange(null);   // replaced by setSpeedRange() on connect
    this.target = this.speedRange.min;
    this.dirty = false;            // target changed, needs sending
    this.applyOnRun = false;       // preset chosen before the belt moved
    this.lastUser = -1e9;
    this.lastSend = -1e9;
    this.devTarget = null;         // target reported by the treadmill (status 0x05)
    this.refused = null;           // { op, code, at } last command the treadmill refused
    this.paused = false;           // PAUSE: the belt is stopped but the walk stays open for RESUME
    this.pausing = null;           // { at, speed, target } while waiting for 08 02 to slow the belt
    this.pausePath = null;         // how this treadmill pauses: 'pause' (08 02) or 'stop' (08 01); null = not tried
    this.baseS = 0;                // belt seconds and metres from before the treadmill restarted
    this.baseM = 0;                //   its counters (a pause done with STOP)
    this.spansPause = false;       // this walk has been paused: counters that restart are added up
    this.resuming = false;         // RESUME sent: paused until the belt is confirmed back
    this.sent08 = [];              // STOP / PAUSE sent and not yet answered, oldest first: { param, at }
  }

  /** The walk's belt seconds and metres. They keep counting across a pause, even if the treadmill restarts its own. */
  get walkS() { return this.baseS + this.elapsedS; }
  get walkM() { return this.baseM + this.distanceM; }

  /**
   * Use the range the treadmill reports (parseSpeedRange() of 0x2AD4, or null if the read
   * failed). Call it on every connect, before onConnected(). An untouched target follows the
   * new minimum; any other target is clamped into the new range.
   */
  setSpeedRange(range) {
    const old = this.speedRange;
    this.speedRange = describeSpeedRange(range);
    this.target = this.target === old.min ? this.speedRange.min : this.clamp(this.target);
    const { min, max, step, unit, unusual, source } = this.speedRange;
    this.log(`speed range ${min}-${max} step ${step} (${source}): ${unit}${unusual ? ', looks unusual' : ''}`);
  }

  clamp(raw) { return clampRaw(raw, this.speedRange); }

  /** After subscribing + Request Control. `trainingIdle`: Training Status byte 1 === 0x01. */
  async onConnected(trainingIdle) {
    this.connected = true;
    this.sent08 = [];
    this.running = !trainingIdle;
    if (this.running) this.paused = false;   // can't tell a paused belt from a moving one: assume it moves
    if (this.lost) {
      this.log('reconnected after losing the link mid-run: sending STOP');
      this.lost = false;
      await this.stop();
    }
  }

  onDisconnected() {
    if (!this.connected) return;
    this.connected = false;
    this.pausing = null;           // a pause in flight: the belt may still run, so it counts as running
    this.sent08 = [];
    if (this.running) this.lost = true;
  }

  onCp(bytes) {
    const r = parseCpReply(bytes);
    if (!r) return;
    if (r.op === OP.STOP_PAUSE) {
      // Replies come in order: match this one to the oldest STOP / PAUSE still waiting (5 s at most).
      while (this.sent08.length && this.now() - this.sent08[0].at > 5000) this.sent08.shift();
      if (this.sent08.shift()?.param === STOP_PARAM.PAUSE) { this.onPauseReply(r.result); return; }
      if (r.result === 4) this.running = false;                           // STOP rejected = already stopped
      else if (r.result !== 1) this.refused = { op: r.op, code: r.result, at: this.now() };
      return;
    }
    // START confirmed (or refused). A paused walk stays paused until the belt is confirmed back
    // (status 04, or moving at walking speed): a late "stopped" status from the pause mustn't end it.
    if (r.op === OP.START) {
      this.running = r.result === 1;
      if (!this.running) this.resuming = false;
    }
    if (r.result !== 1 && r.op !== OP.REQUEST_CONTROL) {
      this.refused = { op: r.op, code: r.result, at: this.now() };
    }
  }

  onStatus(bytes) {
    const d = u8(bytes);
    if (!d.length) return;
    if (d[0] === 0x02 && this.pausing) this.confirmPause();               // stopped or paused: PAUSE worked
    else if (d[0] === 0x02 && d[1] === 0x02 && this.running && !this.paused) {
      this.paused = this.spansPause = true;                               // paused on the treadmill itself: keep the walk
    }
    if (d[0] === 0x04) { this.running = true; this.paused = this.resuming = false; }
    if (d[0] === 0x01 || d[0] === 0x02 || d[0] === 0x03) this.running = false;
    if (d[0] === 0x05 && d.length >= 3) this.devTarget = d[1] | (d[2] << 8);
  }

  onData(bytes) {
    const p = parseTreadmillData(bytes);
    if (!p) return;
    // After a pause the treadmill may count from 0 again (it does after a STOP): add up what came before.
    if (this.spansPause && p.elapsedS !== undefined && p.elapsedS < this.elapsedS) this.baseS += this.elapsedS;
    if (this.spansPause && p.distanceM !== undefined && p.distanceM < this.distanceM) this.baseM += this.distanceM;
    if (p.speedRaw !== undefined) this.speedRaw = p.speedRaw;
    if (p.distanceM !== undefined) this.distanceM = p.distanceM;
    if (p.elapsedS !== undefined) this.elapsedS = p.elapsedS;
    if (this.resuming && this.running && this.speedRaw >= this.speedRange.min) this.paused = this.resuming = false;   // back at walking speed
    // PAUSE worked if the belt slows below what it was doing (or heading for) by more than a step.
    if (this.pausing && p.speedRaw !== undefined && p.speedRaw < Math.min(this.pausing.speed, this.pausing.target) - this.speedRange.step) {
      this.confirmPause();
    }
  }

  /** START, or RESUME after a pause: the walk then carries on with its time and distance. */
  async start() {
    if (!this.connected || this.running) return false;
    const resume = this.paused;
    const ok = await this.write(cmd.start(), resume ? 'START (resume)' : 'START');
    if (ok) {                       // running is set when the treadmill confirms
      if (!resume) {
        this.speedRaw = 0; this.elapsedS = 0; this.distanceM = 0;
        this.baseS = 0; this.baseM = 0; this.spansPause = false;
      }
      this.resuming = resume;
      this.applyOnRun = this.target !== this.speedRange.min;   // back to the walking speed once the belt moves
    }
    return ok;
  }

  /** STOP always ends the walk, paused or not. */
  async stop() {
    this.dirty = this.applyOnRun = false;
    this.paused = this.resuming = false;
    this.pausing = null;
    if (!this.connected) return false;
    return this.send08(STOP_PARAM.STOP, 'STOP');
  }

  /**
   * PAUSE: stop the belt but keep the walk open, so START (RESUME) continues it.
   * Sends 08 02. If the treadmill refuses it, or the belt hasn't slowed within PAUSE_CONFIRM_MS
   * (per Treadmill Data or a "stopped/paused" status), it sends STOP 08 01 instead and still keeps
   * the walk. Once a way has worked (pausePath), it's used straight away.
   */
  async pause() {
    if (!this.connected || !this.running || this.paused || this.pausing) return false;
    this.dirty = this.applyOnRun = false;
    this.spansPause = true;
    if (this.pausePath === 'stop') return this.pauseByStop();
    this.pausing = { at: this.now(), speed: this.speedRaw, target: this.target };
    const ok = await this.send08(STOP_PARAM.PAUSE, 'PAUSE');
    if (!ok && this.pausing) this.pausing = null;   // not sent: still running, PAUSE can be pressed again
    return ok;
  }

  async send08(param, label) {
    const e = { param, at: this.now() };
    this.sent08.push(e);
    const ok = await this.write(param === STOP_PARAM.PAUSE ? cmd.pause() : cmd.stop(), label);
    if (!ok) this.sent08 = this.sent08.filter(x => x !== e);   // no reply will come
    return ok;
  }

  onPauseReply(result) {
    if (!this.pausing) return;                     // STOP was pressed meanwhile
    if (result !== 1) {
      this.log(`PAUSE refused (0x${result.toString(16).padStart(2, '0')}): sending STOP instead, the walk stays open`);
      this.pauseByStop();
    }                                              // accepted: wait for the belt to slow (onData / onStatus / tick)
  }

  confirmPause() {
    this.pausing = null;
    this.paused = true;
    this.learn('pause');
  }

  /** The fallback: STOP, keeping the walk open. */
  pauseByStop() {
    this.pausing = null;
    this.paused = true;
    this.learn('stop');
    return this.send08(STOP_PARAM.STOP, 'STOP (pause)');
  }

  learn(path) {
    if (this.pausePath === path) return;
    this.pausePath = path;
    this.log(`pause: this treadmill ${path === 'pause' ? 'pauses with 08 02' : 'needs STOP (08 01)'}`);
    this.onPausePath(path);
  }

  /**
   * Set the target (raw, the treadmill's unit), clamped to its range. Works offline too: a target set
   * before START is sent once the belt moves. Returns false if nothing changed.
   */
  setTarget(raw) {
    const t = this.clamp(raw);
    if (t === this.target) return false;   // already there (or at the limit): nothing to send
    this.target = t;
    this.lastUser = this.now();
    if (!this.running || this.paused || this.pausing) return true;      // sent on START / RESUME
    if (this.speedRaw >= this.speedRange.min) this.dirty = true;        // belt moving: send
    else this.applyOnRun = true;                                        // countdown: apply once it moves
    return true;
  }

  /** +1 / -1 step. */
  adjust(dir) { return this.setTarget(this.target + dir * this.speedRange.step); }

  async tick() {
    if (!this.connected) return;
    const t = this.now();
    if (this.pausing && t - this.pausing.at > PAUSE_CONFIRM_MS) {
      this.log('PAUSE: the belt kept moving: sending STOP instead, the walk stays open');
      await this.pauseByStop();
    }
    // Adopt the treadmill's own target, but never while our own change is in flight.
    if (this.devTarget !== null) {
      const v = this.devTarget; this.devTarget = null;
      const inRange = v >= this.speedRange.min && v <= this.speedRange.max;
      if (!this.dirty && !this.applyOnRun && t - this.lastUser > 1500 && t - this.lastSend > 1500 && inRange) this.target = v;
    }
    if (this.running && this.applyOnRun && this.speedRaw >= this.speedRange.min) {
      this.applyOnRun = false;
      this.dirty = this.target !== this.speedRaw;
    }
    if (this.dirty && t - this.lastSend > 250) {   // at most one speed write every 250 ms
      this.dirty = false;
      this.lastSend = t;
      const v = this.clamp(this.target);           // never send outside the reported range
      await this.write(cmd.speed(v), `SPEED ${fmtMph(v)}`);
    }
  }

  /** Text for the status line. */
  statusText() {
    if (!this.connected) return this.lost ? 'LINK LOST' : 'Not connected';
    if (this.refused && this.now() - this.refused.at < 6000) {
      return `Treadmill refused ${OP_NAME[this.refused.op] || 'command'} (0x${this.refused.code.toString(16).padStart(2, '0')})`;
    }
    if (this.pausing) return 'Connected - pausing';
    if (this.paused) return 'Connected - paused';
    return this.running ? 'Connected - running' : 'Connected';
  }
}

/**
 * Treadmills the demo can simulate. `metres`: distance covered per raw speed unit per hour.
 * `l400` is the real one (0x2AD4 = 3c 00 7c 01 0a 00, speeds in 0.01 mph). `kmh` is a
 * hypothetical walking pad that follows the FTMS spec: 1.0-6.0 km/h in 0.01 km/h.
 */
export const SIM_PROFILES = Object.freeze({
  l400: Object.freeze({ name: 'L400 (mph)', range: DEFAULT_RANGE, metres: 16.09344 }),
  kmh: Object.freeze({ name: 'km/h walking pad', range: Object.freeze({ min: 100, max: 600, step: 10 }), metres: 10 }),
});

/**
 * What a simulated treadmill does with PAUSE (08 02), which isn't verified on the L400 yet:
 * 'supported' pauses (status 02 02, belt ramps to 0, counters kept, START resumes),
 * 'ignored' answers "success" but keeps the belt running, 'rejected' answers "not supported".
 */
export const SIM_PAUSE = Object.freeze(['supported', 'ignored', 'rejected']);

/**
 * A simulated L400 for demo mode, behaving like the real one in our logs:
 * START needs Request Control first, ~3.5 s countdown, belt starts at its minimum speed,
 * ramps 0.5 units/s, Treadmill Data once a second, STOP ramps down to idle.
 * Pass `profile: SIM_PROFILES.kmh` to simulate a treadmill that reports a km/h range, and
 * `timeScale: 10` to make its elapsed time and distance count 10x faster (the countdown and the speed
 * ramps stay real-time), so a walk timer can be seen to the end in seconds. `pause` is one of SIM_PAUSE.
 */
export class SimTreadmill {
  // Timers are wrapped: browsers throw "Illegal invocation" if setInterval is called as a method of another object.
  constructor({ onCp, onStatus, onData, profile = SIM_PROFILES.l400, timeScale = 1, pause = 'supported', now = () => Date.now(), timers = {
    setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: t => clearTimeout(t),
    setInterval: (f, ms) => setInterval(f, ms), clearInterval: t => clearInterval(t),
  } }) {
    Object.assign(this, { onCp, onStatus, onData, profile, timeScale, pause, now, timers });
    this.state = 'idle';            // idle | countdown | running | paused | stopping
    this.control = false;
    this.speed = 0;                 // raw: 0.01 mph on the L400
    this.setpoint = 0;
    this.dist = 0;
    this.elapsed = 0;
    this.last = now();
    this.closed = false;
    this.pending = new Set();
    this.iv = timers.setInterval(() => this.step(), 100);
    this.secAcc = 0;
  }

  close() {
    this.closed = true;
    this.timers.clearInterval(this.iv);
    for (const t of this.pending) this.timers.clearTimeout(t);
    this.pending.clear();
  }
  trainingIdle() { return this.state === 'idle'; }
  /** Supported Speed Range (0x2AD4) as the treadmill would answer a read. */
  readSpeedRange() {
    const { min, max, step } = this.profile.range;
    return Uint8Array.of(min & 0xff, min >> 8, max & 0xff, max >> 8, step & 0xff, step >> 8);
  }

  later(ms, fn) {
    if (this.closed) return;
    const t = this.timers.setTimeout(() => { this.pending.delete(t); if (!this.closed) fn(); }, ms);
    this.pending.add(t);
  }
  // Replies and statuses share one delay, so they arrive in the order the treadmill made them, as they
  // do over Bluetooth. (A status scheduled later used to be able to overtake a reply.)
  reply(op, r) { this.later(40, () => this.onCp(Uint8Array.of(0x80, op, r))); }
  status(...b) { this.later(40, () => this.onStatus(Uint8Array.from(b))); }

  write(bytes) {
    const d = u8(bytes);
    const op = d[0];
    if (op === OP.REQUEST_CONTROL) { this.control = true; this.reply(op, 4); return; }   // the L400 says "failed"
    if (!this.control) { this.reply(op, 5); return; }
    if (op === OP.START) {
      this.reply(op, 1); this.status(0x04);
      if (this.state === 'idle' || this.state === 'stopping') {
        this.state = 'countdown'; this.cdUntil = this.now() + 3500; this.speed = 0; this.elapsed = 0; this.dist = 0;
      } else if (this.state === 'paused') {                    // resume: same countdown, counters kept
        this.state = 'countdown'; this.cdUntil = this.now() + 3500; this.speed = 0;
      }
    } else if (op === OP.STOP_PAUSE && d[1] === STOP_PARAM.PAUSE) {
      if (this.pause === 'rejected') { this.reply(op, 2); return; }
      if (this.state !== 'running' && this.state !== 'countdown') { this.reply(op, 4); return; }
      this.reply(op, 1);
      if (this.pause === 'ignored') return;                    // says yes, keeps going
      this.status(0x02, 0x02); this.state = 'paused'; this.setpoint = 0;
    } else if (op === OP.STOP_PAUSE) {
      if (this.state === 'idle') { this.reply(op, 4); return; }
      this.reply(op, 1); this.status(0x02, 0x01); this.state = 'stopping'; this.setpoint = 0;
    } else if (op === OP.SET_SPEED) {
      const v = d[1] | (d[2] << 8);
      if (v < this.profile.range.min || v > this.profile.range.max) { this.reply(op, 3); return; }
      this.reply(op, 1);
      if (this.state === 'running') { this.setpoint = v; this.status(0x05, v & 0xff, v >> 8); }
    } else {
      this.reply(op, 2);
    }
  }

  step() {
    const t = this.now(), dt = (t - this.last) / 1000;
    this.last = t;
    if (this.state === 'countdown' && t >= this.cdUntil) {
      const min = this.profile.range.min;
      this.state = 'running'; this.speed = min; this.setpoint = min; this.status(0x05, min & 0xff, min >> 8);
    }
    if (this.state === 'running' || this.state === 'stopping' || this.state === 'paused') {
      const d = this.setpoint - this.speed, max = 50 * dt;
      this.speed += Math.max(-max, Math.min(max, d));
      if (this.state === 'stopping' && this.speed <= 0) {   // like the L400: a last packet at 0, then idle
        this.speed = 0; this.state = 'idle'; this.data(); this.status(0x01);
      }
      this.dist += this.speed * this.profile.metres / 3600 * dt * this.timeScale;
    }
    this.secAcc += dt;
    if (this.secAcc >= 1) {
      this.secAcc -= 1;
      if (this.state === 'running') this.elapsed += this.timeScale;
      if (this.state !== 'idle' || this.speed > 0) this.data();
    }
  }

  /** Treadmill Data (0x2ACD) with flags 0x0486, as the L400 sends it. */
  data() {
    const s = Math.round(this.speed), m = Math.floor(this.dist), e = this.elapsed;
    this.onData(Uint8Array.of(0x86, 0x04, s & 0xff, s >> 8, s & 0xff, s >> 8, m & 0xff, (m >> 8) & 0xff, m >> 16, 0, 0, 0xff, 0xff, 0xff, e & 0xff, e >> 8));
  }
}
