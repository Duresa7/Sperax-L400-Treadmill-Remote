// Settings for the browser remote (presets, units, ...), kept on this device only.
//
// One JSON object in localStorage. Like the walk history, every access is in try/catch: storage can be
// missing, blocked or full, and then settings live in memory until the page closes. Values are stored
// as given; the code that reads a setting checks it and falls back to its default.
import { defaultStorage } from './history.js';

export const SETTINGS_KEY = 'l400.settings.v1';

export class Settings {
  constructor(storage = defaultStorage()) {
    this.storage = storage;
    this.persistent = !!storage;   // false once a read or write has failed
    this.values = this.read() ?? {};
  }

  /** The stored object, or null if storage is missing, blocked or holds junk. */
  read() {
    if (!this.storage) return null;
    try {
      const v = JSON.parse(this.storage.getItem(SETTINGS_KEY) ?? '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      this.persistent = false;
      return null;
    }
  }

  /** Re-read storage (another tab changed a setting). */
  reload() { this.values = this.read() ?? this.values; }

  get(key, fallback) { return Object.hasOwn(this.values, key) ? this.values[key] : fallback; }

  /** Set (or with `undefined`, remove) one setting. Returns true if it reached storage. */
  set(key, value) {
    const fresh = this.persistent ? this.read() : null;   // keep what other tabs saved meanwhile
    const next = { ...(fresh ?? this.values) };
    if (value === undefined) delete next[key]; else next[key] = value;
    this.values = next;
    if (!this.storage) return false;
    try {
      this.storage.setItem(SETTINGS_KEY, JSON.stringify(next));
      this.persistent = true;
      return true;
    } catch {
      this.persistent = false;
      return false;
    }
  }
}
