// Walk tools for the browser remote: speed presets, the walk timer and the calorie estimate.
//
// Plain logic: no DOM, no storage, no Bluetooth. remote.js wires it to the page and the settings, and
// the timer acts on the belt only through the Remote's own setTarget() and stop(), so every speed it
// asks for is clamped to the range the treadmill reports.
import { KM_PER_MI, rawFrom, snapRaw, speedIn } from './ftms.js';

// ---------------- Presets ----------------

export const DEFAULT_PRESETS = Object.freeze({ unit: 'mph', values: Object.freeze([1.5, 2.5, 3.0]) });
export const PRESET_MAX = 30;   // a sanity bound for what can be saved; the treadmill's range still applies

/** A saved preset value: a number above 0 and up to PRESET_MAX, to 0.1. Returns null if it isn't one. */
export function presetValue(x) {
  const v = typeof x === 'string' ? Number(x.trim() || NaN) : x;
  if (!Number.isFinite(v)) return null;
  const r = Math.round(v * 10) / 10;
  return r > 0 && r <= PRESET_MAX ? r : null;
}

/** The presets from settings: { unit, values: [3 numbers] }, or the defaults if missing or broken. */
export function readPresets(v) {
  const ok = v && typeof v === 'object' && (v.unit === 'mph' || v.unit === 'km/h') && Array.isArray(v.values) &&
    v.values.length === DEFAULT_PRESETS.values.length && v.values.every(x => presetValue(x) === x);
  return ok ? { unit: v.unit, values: [...v.values] } : { unit: DEFAULT_PRESETS.unit, values: [...DEFAULT_PRESETS.values] };
}

/** The target a preset sets on this treadmill: in its unit, on its step grid, inside its range. */
export const presetRaw = (value, unit, range) => snapRaw(rawFrom(value, unit, range.unit), range);

// ---------------- Calorie estimate ----------------

export const KG_PER_LB = 0.45359237;
export const WEIGHT_LIMITS = Object.freeze({ kg: { lo: 25, hi: 300 }, lb: { lo: 55, hi: 660 } });

/** Body weight from what the user typed, in kg; null if it isn't a number in WEIGHT_LIMITS for its unit. */
export function weightKg(value, unit) {
  const v = typeof value === 'string' ? Number(value.trim() || NaN) : value;
  const lim = WEIGHT_LIMITS[unit];
  if (!lim || !Number.isFinite(v) || v < lim.lo || v > lim.hi) return null;
  return unit === 'lb' ? v * KG_PER_LB : v;
}

/**
 * Estimated kcal for a walk: the ACSM walking equation, with no incline.
 *   VO2 (ml/kg/min) = 0.1 x speed (m/min) + 3.5,   kcal/min = VO2 x kg / 200
 * Speed is linear in it, so over a walk it adds up exactly to
 *   kcal = kg / 200 x (0.1 x metres + 3.5 x minutes)
 * using the belt's distance and belt time (pauses excluded). Only an estimate: it's shown as one.
 */
export function estimateKcal({ distanceM, durationS, kg }) {
  if (!(kg > 0) || !(durationS > 0)) return 0;
  return kg / 200 * (0.1 * Math.max(0, distanceM) + 3.5 * durationS / 60);
}

// ---------------- Walk timer ----------------

export const WARN_S = 30;       // the warning comes this long before the cool-down
export const COOLDOWN_S = 60;   // the belt runs at its minimum speed this long before STOP
export const EXTEND_S = 5 * 60; // "+5 min"
export const M_PER = { mi: KM_PER_MI * 1000, km: 1000 };
export const TIMER_LIMITS = Object.freeze({ min: { lo: 2, hi: 600 }, mi: { lo: 0.1, hi: 50 }, km: { lo: 0.1, hi: 80 } });

/**
 * A timer goal from what the user typed: N minutes, miles or km. Returns { kind: 'time', s } or
 * { kind: 'distance', m }, or null if N is out of TIMER_LIMITS (the cool-down and the warning need
 * at least 2 minutes).
 */
export function timerGoal(n, unit) {
  const v = typeof n === 'string' ? Number(n.trim() || NaN) : n;
  const lim = TIMER_LIMITS[unit];
  if (!lim || !Number.isFinite(v) || v < lim.lo || v > lim.hi) return null;
  return unit === 'min' ? { kind: 'time', s: Math.round(v * 60) } : { kind: 'distance', m: v * M_PER[unit] };
}

const mps = (raw, unit) => speedIn(raw, unit, 'km/h') / 3.6;   // raw speed -> metres per second
const PHASES = ['set', 'warning', 'cooldown'];

/**
 * Stops the walk after N minutes or N miles/km of belt time or distance, counted from when it's set
 * (from START if it's set before the walk starts):
 *
 *   'set'      waiting; nothing changes on the belt
 *   'warning'  WARN_S before the cool-down: onWarn() fires once, the speed stays, the user can cancel or extend
 *   'cooldown' the last COOLDOWN_S (or the distance that takes at the minimum speed): the target drops to
 *              the minimum; cancelling or extending puts back the speed from before
 *   then STOP, onDone() and 'off'.
 *
 * Call update(walk, remote) every tick with walk = { s, m, running, paused, speedRaw } (the walk's belt
 * seconds and metres, which keep counting across a pause) and remote = { speedRange, target, setTarget(),
 * stop() }. A walk that ends some other way (STOP, link loss) turns the timer off.
 */
export class WalkTimer {
  constructor({ onWarn = () => {}, onDone = () => {}, warnS = WARN_S, coolS = COOLDOWN_S } = {}) {
    Object.assign(this, { onWarn, onDone, warnS, coolS });
    this.reset();
  }

  reset() {
    this.state = 'off';
    this.goal = null;      // { kind, s | m } as set
    this.end = null;       // belt seconds or metres at which the belt stops; null until the walk runs
    this.started = false;  // the walk has been seen running since the timer was set
    this.saved = null;     // the target from before the cool-down
  }

  get on() { return this.state !== 'off'; }

  /** Start the timer. `walk`: the current walk ({ s, m, running, paused }). */
  set(goal, walk) {
    this.reset();
    this.goal = goal;
    this.state = 'set';
    if (walk.running || walk.paused) this.begin(walk);
  }

  begin(walk) {
    this.started = true;
    this.end = this.goal.kind === 'time' ? walk.s + this.goal.s : walk.m + this.goal.m;
  }

  /** Put back the speed from before the cool-down. */
  restore(remote) {
    if (this.state === 'cooldown' && this.saved !== null) remote.setTarget(this.saved);
    this.saved = null;
  }

  cancel(remote) {
    this.restore(remote);
    this.reset();
  }

  /** Add seconds (time goal) or metres (distance goal), and go back to waiting. */
  extend(amount, remote) {
    if (!this.on) return;
    this.restore(remote);
    if (this.end !== null) this.end += amount;
    else if (this.goal.kind === 'time') this.goal = { ...this.goal, s: this.goal.s + amount };
    else this.goal = { ...this.goal, m: this.goal.m + amount };
    this.state = 'set';
  }

  /** What is left before STOP: { s } for a time goal, { m } for a distance goal. null before the walk runs. */
  left(walk) {
    if (this.end === null) return null;
    return this.goal.kind === 'time' ? { s: Math.max(0, this.end - walk.s) } : { m: Math.max(0, this.end - walk.m) };
  }

  /**
   * Seconds until the next step: the cool-down while 'set' or 'warning', STOP during the cool-down.
   * Distance goals are estimated at the current speed (the minimum during the cool-down). null if unknown.
   */
  secondsLeft(walk, range) {
    const left = this.left(walk);
    if (!left) return null;
    const toStop = this.state === 'cooldown';
    if (this.goal.kind === 'time') return Math.max(0, left.s - (toStop ? 0 : this.coolS));
    const vMin = mps(range.min, range.unit), coolM = vMin * this.coolS;
    if (toStop) return Math.max(0, left.m / Math.max(mps(walk.speedRaw, range.unit), vMin));
    const v = mps(walk.speedRaw, range.unit);
    return v > 0 ? Math.max(0, (left.m - coolM) / v) : null;
  }

  /** Phase from the goal alone ('set', 'warning', 'cooldown' or 'stop'). */
  phase(walk, range) {
    if (this.goal.kind === 'time') {
      const left = this.end - walk.s;
      return left <= 0 ? 'stop' : left <= this.coolS ? 'cooldown' : left <= this.coolS + this.warnS ? 'warning' : 'set';
    }
    const left = this.end - walk.m, v = mps(walk.speedRaw, range.unit), coolM = mps(range.min, range.unit) * this.coolS;
    if (left <= 0) return 'stop';
    if (left <= coolM) return 'cooldown';
    return v > 0 && (left - coolM) / v <= this.warnS ? 'warning' : 'set';
  }

  /** Move the timer on. Returns its state. */
  update(walk, remote) {
    if (!this.on) return this.state;
    if (!this.started) {
      if (walk.running) this.begin(walk); else return this.state;
    }
    if (!walk.running && !walk.paused) { this.reset(); return this.state; }   // the walk ended without us
    if (!walk.running) return this.state;                                     // paused: nothing moves
    const next = this.phase(walk, remote.speedRange);
    if (next === 'stop') {
      this.reset();
      Promise.resolve(remote.stop()).catch(() => {});
      this.onDone();
      return this.state;
    }
    if (PHASES.indexOf(next) <= PHASES.indexOf(this.state)) return this.state;   // phases never go back
    if (next === 'warning' || (next === 'cooldown' && this.state === 'set')) this.onWarn();
    if (next === 'cooldown') {
      this.saved = remote.target;
      remote.setTarget(remote.speedRange.min);
    }
    this.state = next;
    return this.state;
  }
}
