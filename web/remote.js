// Browser remote: Web Bluetooth + UI. Protocol and safety logic live in ftms.js.
import { NAME_PREFIX, UUID, cmd, Remote, SimTreadmill, SIM_PROFILES, SIM_PAUSE, parseSpeedRange, fmtMph, fmtSpeed, fmtTime, fmtDistance, speedIn, hex } from './ftms.js';
import { HistoryStore, HistoryView, WalkRecorder, STORAGE_KEY } from './history.js';
import { Settings, SETTINGS_KEY } from './settings.js';
import { readPresets, presetRaw, presetValue, weightKg, estimateKcal, WEIGHT_LIMITS, WalkTimer, timerGoal, TIMER_LIMITS, EXTEND_S, COOLDOWN_S, WARN_S, M_PER } from './walk.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[L400]', ...a);

let remote = null, sim = null, device = null, cp = null, mode = null, manualDisconnect = false, wakeLock = null, demoProfile = 'l400';
// remote.html?demo&fast: the simulated treadmill's time and distance count 10x faster (for trying the timer, and the e2e test).
const demoTimeScale = new URLSearchParams(location.search).has('fast') ? 10 : 1;
// What the simulated treadmill does with PAUSE: 'supported' or 'ignored' (Simulate: pause ignored), or ?demo&pause=rejected.
let demoPause = (p => (SIM_PAUSE.includes(p) ? p : 'supported'))(new URLSearchParams(location.search).get('pause'));
const hooked = new WeakSet();

// ---------------- Settings (this device only) ----------------
const settings = new Settings();                  // localStorage, or memory if the browser blocks it
let presets = readPresets(settings.get('presets'));
window.addEventListener('storage', e => {         // another tab changed a setting
  if (e.key !== SETTINGS_KEY && e.key !== null) return;
  settings.reload();
  presets = readPresets(settings.get('presets'));
});

// ---------------- Units: mph or km/h, remembered on this device ----------------
const UNITS = ['mph', 'km/h'];
/** The unit picked with the toggle, or null to show the treadmill's own. */
const unitChoice = () => { const u = settings.get('units'); return UNITS.includes(u) ? u : null; };
/** The unit speeds are shown in. The treadmill keeps its own: only the display converts. */
const displayUnit = () => unitChoice() ?? remote?.speedRange.unit ?? 'mph';
const unitButtons = [...document.querySelectorAll('.units button')];
function chooseUnit(u) {
  settings.set('units', u);
  if ($('settings').open) fillPresetForm();
  render();
}
function renderUnits() {
  const du = displayUnit();
  for (const b of unitButtons) b.setAttribute('aria-pressed', String(b.dataset.unit === du));
  historyView.setUnit(du === 'km/h' ? 'km' : 'mi');
}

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
  const r = remote;   // the walk's totals, which keep counting across a pause
  recorder.observe({ connected: r.connected, running: r.running, lost: r.lost, paused: r.paused, distanceM: r.walkM, elapsedS: r.walkS });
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
  timer.reset();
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

// How each treadmill pauses ('pause': 08 02 works, 'stop': it needs STOP), by Bluetooth name, so PAUSE
// on a treadmill that ignores 08 02 doesn't wait 3 s every time.
const PAUSE_PATHS = ['pause', 'stop'];
function pausePathFor(name) {
  const v = settings.get('pausePath');
  return v && typeof v === 'object' && PAUSE_PATHS.includes(v[name]) ? v[name] : null;
}
function savePausePath(name, path) {
  const v = settings.get('pausePath');
  settings.set('pausePath', { ...(v && typeof v === 'object' ? v : {}), [name]: path });
}

async function connectBle() {
  try {
    device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: NAME_PREFIX }], optionalServices: [UUID.service] });
  } catch (e) { log('chooser closed', e.message); return; }
  stopDemo();
  mode = 'ble'; manualDisconnect = false;
  newRemote(bleWrite);
  const name = device.name || 'treadmill';
  remote.pausePath = pausePathFor(name);
  remote.onPausePath = path => savePausePath(name, path);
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
  if (mode === 'ble' && (remote?.running || remote?.paused)) await remote.stop();   // never leave the belt running (or paused) unattended
  if (mode === 'ble' && device?.gatt.connected) device.gatt.disconnect();
  stopDemo();
  recorder.finish();                              // save the walk now: the remote is going away
  timer.reset();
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
  const s = sim = new SimTreadmill({ onCp: b => remote.onCp(b), onStatus: b => remote.onStatus(b), onData: b => remote.onData(b), profile: SIM_PROFILES[demoProfile], timeScale: demoTimeScale, pause: demoPause });
  newRemote(async b => { if (!remote.connected) return false; s.write(b); return true; });
  s.write(cmd.requestControl());
  setTimeout(() => { if (sim === s) demoConnect(); }, 300);
  showButtons();
  render();
}
function switchDemoTreadmill() {
  if (mode !== 'demo') return;
  demoProfile = demoProfile === 'kmh' ? 'l400' : 'kmh';
  startDemo();
}
function switchDemoPause() {
  if (mode !== 'demo') return;
  demoPause = demoPause === 'supported' ? 'ignored' : 'supported';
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

// A header button whose label switches: keep it as wide as its widest label, so switching never re-wraps the
// header and moves STOP (desktop STOP sits right under the header).
function setSwapLabel(el, labels, i) {
  if (!el.style.minWidth && el.offsetParent) {   // measure once it's on screen; in em, so it fits any layout's font
    const cs = getComputedStyle(el), fs = parseFloat(cs.fontSize);
    const extra = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((t, k) => t + parseFloat(cs[k]), 0);
    let w = 0;
    for (const l of labels) { el.textContent = l; w = Math.max(w, el.getBoundingClientRect().width - extra); }
    el.style.minWidth = `${(w / fs + 0.05).toFixed(3)}em`;   // content width: these buttons are content-box (remote.css)
  }
  el.textContent = labels[i];
}
function showButtons() {
  $('connect').hidden = mode === 'ble';
  $('demo').hidden = !!mode;
  $('disconnect').hidden = !mode;
  $('disconnect').textContent = mode === 'demo' ? 'Exit demo' : 'Disconnect';
  $('nobt').classList.toggle('on', !navigator.bluetooth && mode !== 'demo');
  $('demoTools').classList.toggle('on', mode === 'demo');
  setSwapLabel($('demoUnit'), ['the L400 (mph)', 'km/h treadmill'], demoProfile === 'kmh' ? 0 : 1);
  setSwapLabel($('demoPause'), ['pause ignored', 'pause supported'], demoPause === 'supported' ? 0 : 1);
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

// ---------------- Calories (optional, off by default) ----------------
// "Show calories" asks for the user's weight once and keeps it in the settings on this device only.
// Turning it off deletes the weight.
/** The saved weight ({ value, unit } as typed) in kg, or null. */
function savedKg() {
  const w = settings.get('weight');
  return w && typeof w === 'object' ? weightKg(w.value, w.unit) : null;
}
const caloriesWanted = () => settings.get('calories') === true;
/** The weight to estimate with, or null while calories are off (or no weight is saved yet). */
const caloriesKg = () => (caloriesWanted() ? savedKg() : null);

/** The calorie settings (checkbox, weight form, note). Not on every tick, so typing isn't disturbed. */
function renderCalorieSettings(askWeight = false) {
  const want = caloriesWanted(), kg = savedKg(), w = settings.get('weight');
  $('kcalOn').checked = want;
  const ask = want && (askWeight || kg === null);
  $('weightForm').hidden = !ask;
  $('weightChange').hidden = !want || ask;
  if (ask && !$('weight').value) {
    $('weightUnit').value = kg !== null ? w.unit : displayUnit() === 'km/h' ? 'kg' : 'lb';
    if (kg !== null) $('weight').value = String(w.value);
  }
  setKcalNote(!want ? 'Off. When on, the readout estimates calories from your weight, speed and time (ACSM walking equation). Turning it off deletes your weight.'
    : ask ? 'Enter your weight once. It stays on this device.'
      : `Estimated for ${w.value} ${w.unit}. Your weight stays on this device.`);
}
function setKcalNote(text, bad = false) { $('kcalNote').textContent = text; $('kcalNote').classList.toggle('bad', bad); }
function toggleCalories() {
  const on = $('kcalOn').checked;
  settings.set('calories', on || undefined);
  if (!on) { settings.set('weight', undefined); $('weight').value = ''; }
  renderCalorieSettings();
  if (!$('weightForm').hidden) $('weight').focus();
  render();
}
function saveWeight(e) {
  e.preventDefault();
  const unit = $('weightUnit').value, value = Number($('weight').value);
  if (weightKg(value, unit) === null) {
    const lim = WEIGHT_LIMITS[unit];
    setKcalNote(`Enter a weight from ${lim.lo} to ${lim.hi} ${unit}.`, true);
    return;
  }
  const kept = settings.set('weight', { value, unit });
  renderCalorieSettings();
  if (!kept) setKcalNote("Saved for this visit only: this browser won't let the page store settings.");
  render();
}

function renderCalories() {
  const kg = caloriesKg();
  recorder.kg = kg;                                 // saved walks get an estimate while it's on
  $('stats').classList.toggle('kcal-on', kg !== null);
  $('kcalCell').hidden = kg === null;
  if (kg !== null) $('kcal').textContent = remote ? String(Math.round(estimateKcal({ distanceM: remote.walkM, durationS: remote.walkS, kg }))) : '0';
}

// ---------------- Walk timer ----------------
let audio = null, timerDone = '', timerError = '';
/** Sound needs a user gesture first: called when the timer is set. */
function unlockAudio() {
  try { audio ??= new AudioContext(); audio.resume().catch(() => {}); } catch { audio = null; }
}
/** Three short beeps for the warning, if the browser allows sound. The banner shows either way. */
function beep() {
  if (!audio) return;
  try {
    const t0 = audio.currentTime;
    for (let i = 0; i < 3; i++) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = 880; g.gain.value = 0.2;
      o.connect(g).connect(audio.destination);
      o.start(t0 + i * 0.3); o.stop(t0 + i * 0.3 + 0.15);
    }
  } catch { /* no sound */ }
}
const timer = new WalkTimer({ onWarn: beep, onDone: () => { timerDone = `The walk timer stopped the belt at ${fmtTime(remote.walkS)}.`; } });
/** The open walk, as the timer counts it: belt time and distance, across pauses. */
const walkNow = () => ({ s: remote.walkS, m: remote.walkM, running: remote.running, paused: remote.paused, speedRaw: remote.speedRaw });
const distUnit = () => (displayUnit() === 'km/h' ? 'km' : 'mi');
const DIST_NAME = { mi: 'miles', km: 'km' };

function setTimer(e) {
  e.preventDefault();
  unlockAudio();
  const unit = $('timerUnit').value === 'min' ? 'min' : distUnit();
  const goal = timerGoal($('timerN').value, unit);
  if (!goal) {
    const lim = TIMER_LIMITS[unit];
    timerError = `Enter ${lim.lo} to ${lim.hi} ${unit === 'min' ? 'minutes' : DIST_NAME[unit]}.`;
    renderTimer();
    return;
  }
  timerDone = timerError = '';
  timer.set(goal, remote ? walkNow() : { s: 0, m: 0, running: false, paused: false });
  settings.set('timer', { n: Number($('timerN').value), unit: $('timerUnit').value });
  renderTimer();
}
const extendBy = () => (timer.goal?.kind === 'distance' ? 0.5 * M_PER[distUnit()] : EXTEND_S);
function extendTimer() { if (remote) timer.extend(extendBy(), remote); renderTimer(); }
function cancelTimer() { if (remote) timer.cancel(remote); else timer.reset(); renderTimer(); }

function renderTimer() {
  const on = timer.on, w = remote ? walkNow() : null, range = remote?.speedRange;
  $('timerForm').hidden = on;
  $('timerOn').hidden = !on;
  $('timerUnit').options[1].textContent = DIST_NAME[distUnit()];
  const note = $('timerNote');
  note.classList.toggle('bad', !on && !!timerError);   // a refused entry stays up until the next try
  note.textContent = on ? 'Cancel it any time. STOP always works.'
    : timerError || timerDone || `Warns ${WARN_S} s ahead, then slows to the lowest speed for ${COOLDOWN_S / 60} minute before STOP.`;
  const left = on && w ? timer.left(w) : null;
  if (on) {
    const g = timer.goal, du = displayUnit();
    $('timerText').textContent = !left
      ? `Stops ${g.kind === 'time' ? `${g.s / 60} min` : fmtDistance(g.m, du)} after START`
      : g.kind === 'time' ? `Stops at ${fmtTime(timer.end)} · ${fmtTime(left.s)} left`
        : `Stops at ${fmtDistance(timer.end, du)} · ${fmtDistance(left.m, du)} left`;
  }
  const phase = timer.state, banner = phase === 'warning' || phase === 'cooldown';
  $('timerBanner').classList.toggle('on', banner);
  if (banner) {
    const secs = timer.secondsLeft(w, range), when = secs === null ? 'soon' : `in ${fmtTime(Math.ceil(secs))}`;
    const title = phase === 'warning' ? 'Cool-down soon.' : 'Cooling down.';
    if ($('timerBannerTitle').textContent !== title) $('timerBannerTitle').textContent = title;
    $('timerBannerLeft').textContent = phase === 'warning'
      ? `Slowing to ${fmtSpeed(range.min, range.unit, displayUnit())} ${displayUnit()} ${when}, then STOP.`
      : `The belt stops ${when}.`;
    $('timerExtend').textContent = timer.goal.kind === 'distance' ? `+0.5 ${distUnit()}` : '+5 min';
  }
}
{
  const last = settings.get('timer');                // the last timer the user set, for convenience
  if (last && Number.isFinite(last.n) && (last.unit === 'min' || last.unit === 'dist')) { $('timerN').value = String(last.n); $('timerUnit').value = last.unit; }
}

// ---------------- S = START from the keyboard ----------------
// The first time per visit it asks: press S again within 10 s (or Start) to confirm. After that, S starts.
let keyStartOk = false, keyConfirmUntil = 0;
const canStart = () => !!remote?.connected && !remote.running;
function keyStart() {
  if (!canStart()) return;
  if (keyStartOk || Date.now() < keyConfirmUntil) { confirmKeyStart(); return; }
  keyConfirmUntil = Date.now() + 10000;
  $('keyConfirm').classList.add('on');
}
function confirmKeyStart() {
  const ok = canStart();
  hideKeyConfirm();
  if (!ok) return;
  keyStartOk = true;
  remote.start();
}
function hideKeyConfirm() { keyConfirmUntil = 0; $('keyConfirm').classList.remove('on'); }

const START_LABEL = { start: 'START', pause: 'PAUSE', pausing: 'PAUSING…', resume: 'RESUME' };
/** What the START button does now. */
function startState(r) {
  if (!r.connected) return 'start';
  if (r.pausing) return 'pausing';
  if (r.paused) return 'resume';
  return r.running ? 'pause' : 'start';
}

function render() {
  if (keyConfirmUntil && (Date.now() > keyConfirmUntil || !canStart())) hideKeyConfirm();
  renderUnits();
  renderPresets();
  renderTimer();
  renderCalories();
  const du = displayUnit();
  for (const el of document.querySelectorAll('.unit')) el.textContent = du;
  if (!remote) return;
  const r = remote;
  const txt = mode === 'demo' ? `Demo · ${r.statusText()}` : r.statusText();
  if (mode) setStatus(txt, !r.connected ? (r.lost ? 'bad' : '') : txt.includes('refused') ? '' : 'ok');
  const range = r.speedRange, nu = range.unit;
  $('speed').textContent = r.connected ? fmtSpeed(r.speedRaw, nu, du) : '--';
  $('target').textContent = fmtSpeed(r.target, nu, du);
  $('time').textContent = fmtTime(r.walkS);
  $('dist').textContent = fmtDistance(r.walkM, du);
  for (const el of document.querySelectorAll('.rangeText')) el.textContent = `${fmtSpeed(range.min, nu, du)}–${fmtSpeed(range.max, nu, du)}`;
  for (const el of document.querySelectorAll('.nativeRange')) el.textContent = `${fmtMph(range.min)}–${fmtMph(range.max)}`;
  $('rangeWarn').classList.toggle('on', !!mode && range.unusual);
  // START turns into PAUSE while the belt runs, and RESUME while paused. STOP never moves.
  const b = $('start'), state = startState(r);
  b.dataset.state = state;
  b.textContent = START_LABEL[state];
  b.disabled = !r.connected || state === 'pausing' || (state === 'resume' && r.running);
  $('lost').classList.toggle('on', r.lost && !r.connected);
}

let ticking = false;
setInterval(async () => {
  if (!remote || ticking) return;
  ticking = true;
  try { await remote.tick(); } finally { ticking = false; }
  timer.update(walkNow(), remote);
  render();
  recordWalk();
}, 80);

// ---------------- Input ----------------
function doStop() { hideKeyConfirm(); if (remote) remote.stop(); }
$('stop').addEventListener('pointerdown', doStop);                // fires on touch-down: fastest
$('stop').addEventListener('keydown', e => { if (e.key === 'Enter') doStop(); });
$('start').addEventListener('click', () => {                      // needs a full tap
  if (!remote) return;
  if (startState(remote) === 'pause') remote.pause(); else remote.start();
});

for (const [i, b] of presetButtons.entries()) b.addEventListener('click', () => remote?.setTarget(presetTarget(i)));
for (const b of unitButtons) b.addEventListener('click', () => chooseUnit(b.dataset.unit));
$('presetEdit').addEventListener('click', editPresets);
$('timerForm').addEventListener('submit', setTimer);
$('timerForm').addEventListener('input', () => { timerError = ''; });
$('keyConfirmYes').addEventListener('click', confirmKeyStart);
$('kcalOn').addEventListener('change', toggleCalories);
$('weightForm').addEventListener('submit', saveWeight);
$('weightChange').addEventListener('click', () => { renderCalorieSettings(true); $('weight').focus(); });
$('keyConfirmNo').addEventListener('click', hideKeyConfirm);
$('timerExtend').addEventListener('click', extendTimer);
for (const id of ['timerCancel', 'timerBannerCancel']) $(id).addEventListener('click', cancelTimer);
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
    // S = START (not with Ctrl/Cmd/Alt, which are browser shortcuts, and not while typing in a field).
    if (type === 'keydown' && (e.key === 's' || e.key === 'S') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !inField(e.target)) { e.preventDefault(); keyStart(); }
  }, true);
}

$('connect').onclick = connectBle;
$('demo').onclick = startDemo;
$('disconnect').onclick = disconnect;
$('dropLink').onclick = dropLink;
$('demoUnit').onclick = switchDemoTreadmill;
$('demoPause').onclick = switchDemoPause;

// Desktop: STOP must end above the bottom of the window without scrolling. Its top depends on the header,
// which wraps onto more rows in narrow windows or with wider fonts, so measure where STOP starts and let the
// CSS size it from that (--stop-top). Only the header, the window and START decide it, never the readout.
function fitStop() {
  const main = document.querySelector('main');
  const top = main.getBoundingClientRect().top + scrollY + parseFloat(getComputedStyle(main).paddingTop) + $('stop').offsetTop;
  document.documentElement.style.setProperty('--stop-top', `${Math.round(top)}px`);
}
new ResizeObserver(fitStop).observe(document.querySelector('header'));
addEventListener('resize', fitStop);

if (!navigator.bluetooth) $('connect').disabled = true;
showButtons();
renderCalorieSettings();
render();
const demoParam = new URLSearchParams(location.search).get('demo');
if (demoParam !== null) {                                       // remote.html?demo, or ?demo=kmh
  if (demoParam in SIM_PROFILES) demoProfile = demoParam;
  startDemo();
}
