// Session history for the browser remote: one record per walk, kept on this device only.
//
// Records are "sync-ready": a stable uuid, a schema version and ISO 8601 times, so a later
// version can merge them with other devices without guessing. Nothing here makes network calls.
import { estimateKcal } from './walk.js';

export const SCHEMA_VERSION = 1;
const M_PER = { mi: 1609.344, km: 1000 };   // distance unit -> metres

/** A random v4 uuid. crypto.randomUUID needs a secure context, so fall back to getRandomValues. */
export function newId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const round = (x, places) => { const f = 10 ** places; return Math.round(x * f) / f; };

/**
 * Build one walk record.
 * `unit` is 'mi' (distance in miles, avgSpeed in mph) or 'km' (km and km/h).
 * Times are epoch milliseconds; `durationS` is belt time (pauses excluded).
 * `calories` (an estimate, in kcal) is only included when the user turned it on.
 */
export function makeRecord({ startedAt, endedAt, durationS, distanceM, unit = 'mi', programId, calories, id = newId() }) {
  const perUnit = M_PER[unit];
  if (!perUnit) throw new Error(`unknown unit: ${unit}`);
  const dur = Math.max(0, Math.round(durationS));
  const dist = Math.max(0, distanceM) / perUnit;
  const rec = {
    id,
    schemaVersion: SCHEMA_VERSION,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    durationS: dur,
    distance: round(dist, 3),
    avgSpeed: dur > 0 ? round(dist / (dur / 3600), 2) : 0,
    unit,
    source: 'browser',
  };
  if (programId !== undefined && programId !== null) rec.programId = String(programId);
  if (Number.isFinite(calories)) rec.calories = Math.max(0, Math.round(calories));
  return rec;
}

/** True if `r` looks like a record this version can show and export. */
export function isRecord(r) {
  return !!r && typeof r === 'object' && typeof r.id === 'string' && r.schemaVersion === SCHEMA_VERSION &&
    typeof r.startedAt === 'string' && typeof r.endedAt === 'string' &&
    Number.isFinite(r.durationS) && Number.isFinite(r.distance) && Number.isFinite(r.avgSpeed) && Object.hasOwn(M_PER, r.unit) &&
    (r.calories === undefined || Number.isFinite(r.calories));
}

export const CSV_COLUMNS = ['id', 'schemaVersion', 'startedAt', 'endedAt', 'durationS', 'distance', 'avgSpeed', 'unit', 'source', 'programId', 'calories'];

// RFC 4180 quoting, plus a leading ' on text that a spreadsheet would run as a formula.
function csvCell(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number') return String(v);
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV with a header row, oldest walk first, CRLF line endings. */
export function toCsv(records) {
  const rows = [...records].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return [CSV_COLUMNS, ...rows.map(r => CSV_COLUMNS.map(k => r[k]))]
    .map(row => row.map(csvCell).join(','))
    .join('\r\n') + '\r\n';
}

// ---------------- Storage ----------------
// localStorage, with every access in try/catch: it can be missing, blocked (private mode,
// sandboxed frames, site data off) or full. Walks are then kept in memory until the page closes.

export const STORAGE_KEY = 'l400.history.v1';
export const MAX_RECORDS = 1000;   // about 250 KB; the oldest walks drop off first

/** window.localStorage, or null if the browser refuses access. */
export function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export class HistoryStore {
  constructor(storage = defaultStorage()) {
    this.storage = storage;
    this.mem = [];               // last known list: the fallback when storage fails
    this.persistent = !!storage; // false once a read or write has failed
    this.mem = this.readRaw();
  }

  // Raw entries, including ones from a newer schema, so saving never drops them.
  // After a failed write, memory holds walks storage doesn't have, so it wins until a write succeeds.
  readRaw() {
    if (!this.storage || !this.persistent) return this.mem;
    try {
      const v = JSON.parse(this.storage.getItem(STORAGE_KEY) ?? '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      this.persistent = false;
      return this.mem;
    }
  }

  writeRaw(list) {
    this.mem = list;
    if (!this.storage) return false;
    try {
      if (list.length) this.storage.setItem(STORAGE_KEY, JSON.stringify(list));
      else this.storage.removeItem(STORAGE_KEY);
      this.persistent = true;
      return true;
    } catch {
      this.persistent = false;
      return false;
    }
  }

  /** Walks this version understands, newest first. */
  list() {
    return this.readRaw().filter(isRecord).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Add or update (same id) a walk. Returns true if it reached storage. */
  save(record) {
    const list = this.readRaw().filter(r => r?.id !== record.id);
    list.push(record);
    list.sort((a, b) => String(a?.startedAt).localeCompare(String(b?.startedAt)));
    return this.writeRaw(list.slice(-MAX_RECORDS));
  }

  clear() { return this.writeRaw([]); }
}

// ---------------- Recorder ----------------

/**
 * Turns the remote's state into walk records. Call observe() on every UI tick with
 * { connected, running, lost, paused, distanceM, elapsedS } (a Remote has all but `paused`).
 *
 * - A walk opens when the belt is confirmed running, and closes when it stops while connected
 *   (STOP or timer end). Starts that never moved the belt (no time, no distance) are not saved.
 * - Link lost: the walk is saved at once and kept open. After reconnecting, the auto-STOP closes
 *   it with the final numbers. Saves reuse the walk's id, so the record is updated, not duplicated.
 * - While `paused` is true the walk stays open. Treadmill counters that restart from 0 in between
 *   are added to what came before, so a paused walk is one record.
 * - checkpoint() saves without closing (page hidden); finish() closes (leaving the remote).
 * - With `kg` set (the user's weight, when "Show calories" is on), records get an estimated `calories`.
 */
export class WalkRecorder {
  constructor({ onSave, now = () => Date.now(), unit = 'mi', kg = null }) {
    Object.assign(this, { onSave, now, unit, kg });
    this.walk = null;
  }

  get open() { return this.walk !== null; }

  observe({ connected, running, lost = false, paused = false, distanceM = 0, elapsedS = 0 }) {
    const w = this.walk;
    if (!w) {
      if (connected && running) {
        this.walk = { id: newId(), startedAt: this.now(), baseS: 0, baseM: 0, lastS: elapsedS, lastM: distanceM, savedLost: false };
      }
      return;
    }
    if (connected) {
      if (elapsedS < w.lastS || distanceM < w.lastM) { w.baseS += w.lastS; w.baseM += w.lastM; }   // counters restarted
      w.lastS = elapsedS; w.lastM = distanceM;
      w.savedLost = false;
      if (!running && !paused) this.finish();
    } else if (lost && !w.savedLost) {
      w.savedLost = true;
      this.checkpoint();
    }
  }

  /** The open walk as a record (null if none, or nothing worth saving yet). */
  current() {
    const w = this.walk;
    if (!w) return null;
    const t = this.now(), s = w.baseS + w.lastS, m = w.baseM + w.lastM;
    if (s <= 0 && m <= 0) return null;
    // No elapsed time from the treadmill but some distance: fall back to the wall clock.
    const durationS = s > 0 ? s : (t - w.startedAt) / 1000;
    // Joined a belt that was already running: it started at least durationS ago.
    const startedAt = Math.min(w.startedAt, t - durationS * 1000);
    const calories = this.kg ? estimateKcal({ distanceM: m, durationS, kg: this.kg }) : undefined;
    return makeRecord({ id: w.id, startedAt, endedAt: t, durationS, distanceM: m, unit: this.unit, calories });
  }

  checkpoint() {
    const r = this.current();
    if (r) this.onSave(r);
    return r;
  }

  finish() {
    const r = this.checkpoint();
    this.walk = null;
    return r;
  }
}

// ---------------- View ----------------

const pad2 = n => String(n).padStart(2, '0');
export const fmtDuration = s => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${pad2(m)}:${pad2(sec)}` : `${m}:${pad2(sec)}`;
};
const SPEED_UNIT = { mi: 'mph', km: 'km/h' };
export const SHOW_MAX = 50;   // the list shows the latest walks; the CSV has all of them

/**
 * One line of the Past walks list: "Wed 9 Dec, 07:30 · 30:00 · 1.00 mi · 2.0 mph".
 * `unit` ('mi' or 'km') converts the distance and speed; by default the walk's own unit is used.
 */
export function walkLine(w, unit = w.unit, locale = undefined) {
  const u = Object.hasOwn(M_PER, unit) ? unit : w.unit, f = M_PER[w.unit] / M_PER[u];
  const when = new Date(w.startedAt).toLocaleString(locale, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const kcal = Number.isFinite(w.calories) ? ` · ${w.calories} kcal (estimate)` : '';
  return `${when} · ${fmtDuration(w.durationS)} · ${(w.distance * f).toFixed(2)} ${u} · ${(w.avgSpeed * f).toFixed(1)} ${SPEED_UNIT[u]}${kcal}`;
}

/** File name for the CSV, dated in local time: l400-walks-2026-12-09.csv */
export const csvFileName = (d = new Date()) => `l400-walks-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}.csv`;

/**
 * The "Past walks" panel in remote.html. Uses textContent only: nothing in a record becomes markup.
 * `els`: { count, list, empty, note, csv, clear }. Walks are listed in `unit` ('mi' or 'km', or null
 * for each walk's own unit); the CSV always has the records as saved.
 */
export class HistoryView {
  constructor({ els, store, doc = document }) {
    Object.assign(this, { els, store, doc, demo: false, unit: null });
    els.csv.addEventListener('click', () => this.download());
    els.clear.addEventListener('click', () => this.clearAll());
    this.render();
  }

  /** Show another store: demo walks go to a memory-only one so they never mix with real walks. */
  use(store, { demo = false } = {}) {
    this.store = store; this.demo = demo;
    this.render();
  }

  /** List walks in 'mi' or 'km' (null: each in its own unit). */
  setUnit(unit) {
    if (unit === this.unit) return;
    this.unit = unit;
    this.render();
  }

  render() {
    const { els } = this, walks = this.store.list();
    els.count.textContent = walks.length ? `(${walks.length})` : '';
    els.empty.hidden = walks.length > 0;
    els.csv.disabled = els.clear.disabled = walks.length === 0;
    els.note.textContent = this.demo ? 'Demo walks are shown here but not saved.'
      : this.store.persistent ? `Kept in this browser only. Nothing is uploaded.${walks.length > SHOW_MAX ? ` Showing the latest ${SHOW_MAX} of ${walks.length}; the CSV has all of them.` : ''}`
        : "This browser won't let the page save walks (storage is blocked or full). Walks from this visit are kept until you close the page: download the CSV to keep them.";
    els.list.replaceChildren(...walks.slice(0, SHOW_MAX).map(w => {
      const li = this.doc.createElement('li');
      li.textContent = walkLine(w, this.unit ?? w.unit);
      return li;
    }));
  }

  download() {
    const walks = this.store.list();
    if (!walks.length) return;
    const url = URL.createObjectURL(new Blob([toCsv(walks)], { type: 'text/csv;charset=utf-8' }));
    const a = this.doc.createElement('a');
    a.href = url; a.download = csvFileName();
    this.doc.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  clearAll() {
    const n = this.store.list().length;
    if (!n) return;
    const what = this.demo ? `the ${n} demo walk${n === 1 ? '' : 's'}` : `all ${n} saved walk${n === 1 ? '' : 's'} from this device`;
    if (!confirm(`Delete ${what}? This can't be undone.`)) return;
    this.store.clear();
    this.render();
  }
}
