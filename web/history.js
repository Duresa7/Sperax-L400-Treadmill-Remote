// Session history for the browser remote: one record per walk, kept on this device only.
//
// Records are "sync-ready": a stable uuid, a schema version and ISO 8601 times, so a later
// version can merge them with other devices without guessing. Nothing here makes network calls.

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
 */
export function makeRecord({ startedAt, endedAt, durationS, distanceM, unit = 'mi', programId, id = newId() }) {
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
  return rec;
}

/** True if `r` looks like a record this version can show and export. */
export function isRecord(r) {
  return !!r && typeof r === 'object' && typeof r.id === 'string' && r.schemaVersion === SCHEMA_VERSION &&
    typeof r.startedAt === 'string' && typeof r.endedAt === 'string' &&
    Number.isFinite(r.durationS) && Number.isFinite(r.distance) && Number.isFinite(r.avgSpeed) && r.unit in M_PER;
}

export const CSV_COLUMNS = ['id', 'schemaVersion', 'startedAt', 'endedAt', 'durationS', 'distance', 'avgSpeed', 'unit', 'source', 'programId'];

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
