// Walk tools for the browser remote: speed presets.
//
// Plain logic: no DOM, no storage, no Bluetooth. remote.js wires it to the page and the settings.
import { rawFrom, snapRaw } from './ftms.js';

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
