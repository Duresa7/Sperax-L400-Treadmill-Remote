// Browser remote: Web Bluetooth + UI. Protocol and safety logic live in ftms.js.
import { NAME_PREFIX, UUID, cmd, Remote, SimTreadmill, SIM_PROFILES, parseSpeedRange, fmtMph, fmtTime, fmtDistance, hex } from './ftms.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[L400]', ...a);

let remote = null, sim = null, device = null, cp = null, mode = null, manualDisconnect = false, wakeLock = null, demoProfile = 'l400';
const hooked = new WeakSet();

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
  const s = sim = new SimTreadmill({ onCp: b => remote.onCp(b), onStatus: b => remote.onStatus(b), onData: b => remote.onData(b), profile: SIM_PROFILES[demoProfile] });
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
function stopDemo() { if (sim) { sim.close(); sim = null; } if (mode === 'demo') mode = null; }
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

function render() {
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
}, 80);

// ---------------- Input ----------------
function doStop() { if (remote) remote.stop(); }
$('stop').addEventListener('pointerdown', doStop);                // fires on touch-down: fastest
$('stop').addEventListener('keydown', e => { if (e.key === 'Enter') doStop(); });
$('start').addEventListener('click', () => remote?.start());      // needs a full tap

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

// Space / Esc always STOP, even when another button has focus (Space would otherwise "click" it).
for (const type of ['keydown', 'keyup']) {
  window.addEventListener(type, e => {
    if (e.key === ' ' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (type === 'keydown' && !e.repeat) doStop(); }
    if (type === 'keydown' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); remote?.adjust(e.key === 'ArrowUp' ? 1 : -1); }
  }, true);
}

$('connect').onclick = connectBle;
$('demo').onclick = startDemo;
$('disconnect').onclick = disconnect;
$('dropLink').onclick = dropLink;
$('demoUnit').onclick = switchDemoTreadmill;

if (!navigator.bluetooth) { $('nobt').classList.add('on'); $('connect').disabled = true; }
showButtons();
const demoParam = new URLSearchParams(location.search).get('demo');
if (demoParam !== null) {                                       // remote.html?demo, or ?demo=kmh
  if (demoParam in SIM_PROFILES) demoProfile = demoParam;
  startDemo();
}
