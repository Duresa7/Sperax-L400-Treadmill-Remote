// Browser remote: Web Bluetooth + UI. Protocol and safety logic live in ftms.js.
import { NAME_PREFIX, UUID, cmd, Remote, SimTreadmill, SIM_PROFILES, parseSpeedRange, fmtMph, fmtSpeed, fmtTime, fmtDistance, speedIn, hex } from './ftms.js';
import { HistoryStore, HistoryView, WalkRecorder, STORAGE_KEY } from './history.js';
import { Settings, SETTINGS_KEY } from './settings.js';
import { readPresets, presetRaw, presetValue } from './walk.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[L400]', ...a);

let remote = null, sim = null, device = null, cp = null, mode = null, manualDisconnect = false, wakeLock = null, demoProfile = 'l400';
// remote.html?demo&fast: the simulated treadmill's time and distance count 10x faster (for trying the timer, and the e2e test).
const demoTimeScale = new URLSearchParams(location.search).has('fast') ? 10 : 1;
const hooked = new WeakSet();

// ---------------- Settings (this device only) ----------------
const settings = new Settings();                  // localStorage, or memory if the browser blocks it
let presets = readPresets(settings.get('presets'));
window.addEventListener('storage', e => {         // another tab changed a setting
  if (e.key !== SETTINGS_KEY && e.key !== null) return;
  settings.reload();
  presets = readPresets(settings.get('presets'));
});

/** The unit speeds are shown in. */
const displayUnit = () => remote?.speedRange.unit ?? 'mph';

// ---------------- Session history (this device only) ----------------
const walks = new HistoryStore();                 // localStorage, or memory if the browser blocks it
const demoWalks = new HistoryStore(null);         // demo walks: memory only, never saved
const historyView = new HistoryView({
  store: walks,
  els: { count: $('historyCount'), list: $('historyList'), empty: $('historyEmpty'), note: $('historyNote'), csv: $('historyCsv'), clear: $('historyClear') },
});
let walkMode = null;                              // mode the open walk started in: picks its store
const recorder = new WalkRecorder({
  onSave: rec => {
    const store = walkMode === 'demo' ? demoWalks : walks;
    if (!store.save(rec) && store === walks) log('walk kept in memory only: storage unavailable');
    historyView.render();
  },
});
function recordWalk() {
  if (!mode || !remote) return;
  if (!recorder.open) walkMode = mode;
  recorder.unit = remote.speedRange.unit === 'km/h' ? 'km' : 'mi';   // record in the treadmill's own unit
  recorder.observe(remote);
}
// Hidden pages may never come back (closed tab, killed app): save the open walk now, keep it open.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') recorder.checkpoint(); });
window.addEventListener('pagehide', () => recorder.checkpoint());
// Another tab saved or deleted walks.
window.addEventListener('storage', e => { if (e.key === STORAGE_KEY || e.key === null) historyView.render(); });

// Serialize Control Point writes: Web Bluetooth rejects overlapping GATT operations.
let queue = Promise.resolve();
function bleWrite(bytes, label) {
  const job = queue.then(async () => {
    if (!cp) return false;
    try { await cp.writeValueWithResponse(bytes); log('->', label, hex(bytes)); return true; }
    catch (e) { log('write failed', label, e.message); return false; }
  });
  queue = job.catch(() => false);
  return job;
}

function newRemote(write) {
  recorder.finish();                              // a walk never spans two remotes
  remote = new Remote({ write, log });
  return remote;
}

// ---------------- Bluetooth ----------------
function listen(ch, fn) {
  if (hooked.has(ch)) return;
  hooked.add(ch);
  ch.addEventListener('characteristicvaluechanged', e => fn(e.target.value));
}

async function openGatt() {
  const server = await device.gatt.connect();
  const svc = await server.getPrimaryService(UUID.service);
  const c = await svc.getCharacteristic(UUID.controlPoint);
  listen(c, v => remote.onCp(v));
  await c.startNotifications();                         // indications on before any CP write
  for (const [uuid, fn] of [[UUID.data, v => remote.onData(v)], [UUID.machineStatus, v => remote.onStatus(v)]]) {
    try { const ch = await svc.getCharacteristic(uuid); listen(ch, fn); await ch.startNotifications(); } catch (e) { log('optional characteristic missing', uuid, e.message); }
  }
  let idle = true;
  try { const v = await (await svc.getCharacteristic(UUID.trainingStatus)).readValue(); if (v.byteLength >= 2) idle = v.getUint8(1) === 0x01; } catch { /* not critical */ }
  // Supported Speed Range: read only. If it fails, the remote keeps the L400's 0.6-3.8 mph.
  let range = null;
  try {
    const v = await (await svc.getCharacteristic(UUID.speedRange)).readValue();
    range = parseSpeedRange(v);
    if (!range) log('speed range unreadable:', hex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
  } catch (e) { log('speed range not available', e.message); }
  remote.setSpeedRange(range);
  cp = c;
  await bleWrite(cmd.requestControl(), 'REQUEST CONTROL');   // required by the L400 before START
  await sleep(100);
  await remote.onConnected(idle);
  keepAwake(true);
}

async function onGattDisconnected() {
  cp = null;
  remote.onDisconnected();
  keepAwake(false);
  log('disconnected', manualDisconnect ? '(by user)' : '- reconnecting');
  while (!manualDisconnect && mode === 'ble' && !remote.connected) {
    try { await openGatt(); log('reconnected'); }
    catch { await sleep(1000); }
  }
}

async function connectBle() {
  try {
    device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: NAME_PREFIX }], optionalServices: [UUID.service] });
  } catch (e) { log('chooser closed', e.message); return; }
  stopDemo();
  mode = 'ble'; manualDisconnect = false;
  newRemote(bleWrite);
  device.addEventListener('gattserverdisconnected', onGattDisconnected);
  setStatus('Connecting…', '');
  try { await openGatt(); }
  catch (e) {
    log('connect failed', e);
    setStatus('Could not connect. Is the treadmill on, and not connected to a phone?', 'bad');
    mode = null;
  }
  showButtons();
}

async function disconnect() {
  manualDisconnect = true;
  if (mode === 'ble' && remote?.running) await remote.stop();   // never leave the belt running unattended
  if (mode === 'ble' && device?.gatt.connected) device.gatt.disconnect();
  stopDemo();
  recorder.finish();                              // save the walk now: the remote is going away
  mode = null; cp = null; keepAwake(false);
  showButtons();
}

// ---------------- Demo (simulated treadmill) ----------------
function demoConnect() {
  remote.setSpeedRange(parseSpeedRange(sim.readSpeedRange()));
  return remote.onConnected(sim.trainingIdle());
}
function startDemo() {
  if (mode === 'ble') return;
  stopDemo();
  mode = 'demo';
  historyView.use(demoWalks, { demo: true });
  const s = sim = new SimTreadmill({ onCp: b => remote.onCp(b), onStatus: b => remote.onStatus(b), onData: b => remote.onData(b), profile: SIM_PROFILES[demoProfile], timeScale: demoTimeScale });
  newRemote(async b => { if (!remote.connected) return false; s.write(b); return true; });
  s.write(cmd.requestControl());
  setTimeout(() => { if (sim === s) demoConnect(); }, 300);
  showButtons();
}
function switchDemoTreadmill() {
  if (mode !== 'demo') return;
  demoProfile = demoProfile === 'kmh' ? 'l400' : 'kmh';
  startDemo();
}
function stopDemo() {
  if (sim) { sim.close(); sim = null; }
  if (mode === 'demo') { recorder.finish(); mode = null; historyView.use(walks); }
}
function dropLink() {
  if (mode !== 'demo' || !remote?.connected) return;
  remote.onDisconnected();
  setTimeout(() => { if (mode === 'demo') demoConnect(); }, 3000);
}

// ---------------- Screen ----------------
async function keepAwake(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not supported or not allowed */ }
}

function setStatus(text, cls) { const s = $('status'); s.textContent = text; s.className = cls; }

function showButtons() {
  $('connect').hidden = mode === 'ble';
  $('demo').hidden = !!mode;
  $('disconnect').hidden = !mode;
  $('disconnect').textContent = mode === 'demo' ? 'Exit demo' : 'Disconnect';
  $('demoTools').classList.toggle('on', mode === 'demo');
  $('demoUnit').textContent = demoProfile === 'kmh' ? 'Simulate the L400 (mph)' : 'Simulate a km/h treadmill';
}

// ---------------- Presets ----------------
const presetButtons = [...document.querySelectorAll('.preset[data-preset]')];
const presetInputs = [0, 1, 2].map(i => $(`preset${i}`));
/** The target preset `i` sets on the connected treadmill (clamped to its range). */
const presetTarget = i => presetRaw(presets.values[i], presets.unit, remote.speedRange);

/** Fill the editor with the presets, in the unit speeds are shown in. */
function fillPresetForm(note = '') {
  const unit = displayUnit();
  presetInputs.forEach((el, i) => {
    const v = presets.values[i];
    el.value = (presets.unit === unit ? v : speedIn(v * 100, presets.unit, unit)).toFixed(1);
  });
  setPresetNote(note);
}
function setPresetNote(text, bad = false) {
  const range = remote?.speedRange;
  const n = $('presetNote');
  n.textContent = text || (range
    ? `The belt goes to the nearest speed it offers, within ${fmtSpeed(range.min, range.unit, displayUnit())}–${fmtSpeed(range.max, range.unit, displayUnit())} ${displayUnit()}.`
    : 'Kept in this browser. The belt goes to the nearest speed it offers.');
  n.classList.toggle('bad', bad);
}
function savePresets(e) {
  e.preventDefault();
  const values = presetInputs.map(el => presetValue(el.value));
  if (values.includes(null)) { setPresetNote('Enter three speeds above 0, like 2.5.', true); return; }
  presets = { unit: displayUnit(), values };
  const kept = settings.set('presets', presets);
  fillPresetForm(kept ? 'Saved.' : "Saved for this visit only: this browser won't let the page store settings.");
  renderPresets();
}
function resetPresets() {
  settings.set('presets', undefined);
  presets = readPresets(undefined);
  fillPresetForm('Back to 1.5 / 2.5 / 3.0 mph.');
  renderPresets();
}
function editPresets() {
  $('settings').open = true;
  fillPresetForm();
  presetInputs[0].focus();
  $('settings').scrollIntoView({ block: 'nearest' });
}

function renderPresets() {
  const r = remote, unit = displayUnit();
  presetButtons.forEach((b, i) => {
    const raw = r ? presetTarget(i) : null;
    const label = r ? fmtSpeed(raw, r.speedRange.unit, unit) : fmtSpeed(Math.round(presets.values[i] * 100), presets.unit, unit);
    if (b.textContent !== label) b.textContent = label;
    b.setAttribute('aria-pressed', String(!!r && r.target === raw));
    b.setAttribute('aria-label', `Preset ${label} ${unit}`);
  });
  for (const el of document.querySelectorAll('.dunit')) el.textContent = unit;
}

function render() {
  renderPresets();
  if (!remote) return;
  const r = remote;
  const txt = mode === 'demo' ? `Demo · ${r.statusText()}` : r.statusText();
  if (mode) setStatus(txt, !r.connected ? (r.lost ? 'bad' : '') : txt.includes('refused') ? '' : 'ok');
  const range = r.speedRange;
  $('speed').textContent = r.connected ? fmtMph(r.speedRaw) : '--';
  $('target').textContent = fmtMph(r.target);
  $('time').textContent = fmtTime(r.elapsedS);
  $('dist').textContent = fmtDistance(r.distanceM, range.unit);
  for (const el of document.querySelectorAll('.unit')) el.textContent = range.unit;
  for (const el of document.querySelectorAll('.rangeText')) el.textContent = `${fmtMph(range.min)}–${fmtMph(range.max)}`;
  $('rangeWarn').classList.toggle('on', !!mode && range.unusual);
  $('start').disabled = !r.connected || r.running;
  $('start').textContent = r.running ? 'RUNNING' : 'START';
  $('lost').classList.toggle('on', r.lost && !r.connected);
}

let ticking = false;
setInterval(async () => {
  if (!remote || ticking) return;
  ticking = true;
  try { await remote.tick(); } finally { ticking = false; }
  render();
  recordWalk();
}, 80);

// ---------------- Input ----------------
function doStop() { if (remote) remote.stop(); }
$('stop').addEventListener('pointerdown', doStop);                // fires on touch-down: fastest
$('stop').addEventListener('keydown', e => { if (e.key === 'Enter') doStop(); });
$('start').addEventListener('click', () => remote?.start());      // needs a full tap

for (const [i, b] of presetButtons.entries()) b.addEventListener('click', () => remote?.setTarget(presetTarget(i)));
$('presetEdit').addEventListener('click', editPresets);
$('presetForm').addEventListener('submit', savePresets);
$('presetReset').addEventListener('click', resetPresets);
$('settings').addEventListener('toggle', () => { if ($('settings').open) fillPresetForm(); });

for (const [id, dir] of [['plus', 1], ['minus', -1]]) {           // tap = one step, hold = repeat
  const b = $(id); let hold = null;
  const end = () => { clearTimeout(hold); clearInterval(hold); hold = null; };
  b.addEventListener('pointerdown', e => {
    e.preventDefault(); end();
    remote?.adjust(dir);
    hold = setTimeout(() => { hold = setInterval(() => remote?.adjust(dir), 120); }, 450);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, end);
}

/** Focus is in a field that uses the arrow keys itself (a number box, a list). */
const inField = el => !!el?.closest?.('input, select, textarea');

// Space / Esc always STOP, even when another control has focus (Space would otherwise "click" it).
// The arrow keys change the speed, except in a field, which keeps them.
for (const type of ['keydown', 'keyup']) {
  window.addEventListener(type, e => {
    if (e.key === ' ' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (type === 'keydown' && !e.repeat) doStop(); }
    if (type === 'keydown' && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !inField(e.target)) { e.preventDefault(); remote?.adjust(e.key === 'ArrowUp' ? 1 : -1); }
  }, true);
}

$('connect').onclick = connectBle;
$('demo').onclick = startDemo;
$('disconnect').onclick = disconnect;
$('dropLink').onclick = dropLink;
$('demoUnit').onclick = switchDemoTreadmill;

if (!navigator.bluetooth) { $('nobt').classList.add('on'); $('connect').disabled = true; }
showButtons();
renderPresets();
const demoParam = new URLSearchParams(location.search).get('demo');
if (demoParam !== null) {                                       // remote.html?demo, or ?demo=kmh
  if (demoParam in SIM_PROFILES) demoProfile = demoParam;
  startDemo();
}
