// End-to-end smoke test: serve web/, open remote.html?demo in headless Chrome/Edge,
// and drive the simulated treadmill through start, speed, link loss and auto-STOP,
// then check a simulated km/h treadmill (remote.html?demo=kmh) gets the unusual-range warning,
// then check the walk history (list, CSV, delete) and that the page works without storage.
// Fails on any JavaScript error. Run: npm run e2e   (set CHROME=path if not auto-detected)
//
// --bundle (npm run e2e:bundle): build L400-Remote-web.zip with tools/package_web.py, unzip it, and serve
// it from /l400/ with the headers from its HEADERS.md, as a host would. Then it also fails on any request
// outside /l400/, any missing file and any CSP violation. Needs Python (set PYTHON=path if not found).
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const bundle = process.argv.includes('--bundle');
const PREFIX = bundle ? '/l400/' : '/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

function findBrowser() {
  const c = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const found = c.find(p => p && existsSync(p));
  if (!found) throw new Error('No Chrome/Edge found: set CHROME=/path/to/browser');
  return found;
}

// The Cloudflare `_headers` snippet in HEADERS.md, as { name: value }.
function documentedHeaders(md) {
  const block = md.match(/```\r?\n\/l400\/\*\r?\n([\s\S]*?)```/);
  if (!block) throw new Error('HEADERS.md has no Cloudflare _headers snippet');
  return Object.fromEntries(block[1].split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => l.split(/: (.*)/s).slice(0, 2)));
}

function unpackBundle() {
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
  const dir = mkdtempSync(join(tmpdir(), 'l400-bundle-'));
  const zip = join(dir, 'L400-Remote-web.zip');
  execFileSync(python, [join(repo, 'tools', 'package_web.py'), zip], { stdio: ['ignore', 'ignore', 'inherit'] });
  execFileSync(python, ['-m', 'zipfile', '-e', zip, dir], { stdio: ['ignore', 'ignore', 'inherit'] });
  const top = join(dir, 'L400-Remote-web');
  return { dir, root: join(top, 'l400') + sep, headers: documentedHeaders(readFileSync(join(top, 'HEADERS.md'), 'utf8')) };
}

const site = bundle ? unpackBundle() : { root: fileURLToPath(new URL('..', import.meta.url)), headers: {} };
const notFound = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith(PREFIX)) { notFound.push(url.pathname); res.writeHead(404).end(); return; }
  const path = normalize(decodeURIComponent(url.pathname.slice(PREFIX.length - 1))).replace(/^([/\\])+/, '');
  const file = join(site.root, path || 'index.html');
  if (!file.startsWith(site.root) || !existsSync(file)) { notFound.push(url.pathname); res.writeHead(404).end(); return; }
  res.writeHead(200, { ...site.headers, 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), 'l400-e2e-'));
const port = await new Promise((res, rej) => {
  const s = createTcpServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => res(p)); });
});
const browser = spawn(findBrowser(), ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, '--window-size=1280,800', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
// Keep the end of the browser's stderr, so a browser that never opens DevTools says why.
let browserLog = '';
browser.stderr.on('data', d => { browserLog = (browserLog + d).slice(-4000); });
let browserExit = null;
browser.on('exit', (code, signal) => { browserExit = signal ?? code; });

const errors = [];
let ws, id = 0;
try {
  let page;
  // A cold CI runner can take well over 10 s to start Chrome, so allow 60 s. Don't stop when the spawned
  // process exits: on Windows msedge.exe hands off to another process and exits 0 straight away.
  const deadline = Date.now() + 60000;
  while (!page && Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const targets = res.ok ? await res.json() : null;
      page = Array.isArray(targets) ? targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) : null;
    } catch { /* DevTools not ready yet */ }
    if (!page) await sleep(200);
  }
  if (!page) {
    throw new Error(`the browser didn't open DevTools on port ${port}` +
      ` within 60 s (spawned process ${browserExit === null ? 'still running' : `exited: ${browserExit}`})` + `\n--- browser stderr ---\n${browserLog}`);
  }
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  const pending = new Map();
  ws.addEventListener('close', () => {
    for (const [, rej] of pending.values()) rej(new Error('DevTools connection closed'));
    pending.clear();
  });
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const [res, rej] = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) rej(new Error(`DevTools ${m.error.message}`)); else res(m);
    }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' '));
  });
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, [res, rej]); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.result.value;
  const ui = async () => JSON.parse(await evaluate(`JSON.stringify({
    status: document.getElementById('status').textContent,
    speed: Number(document.getElementById('speed').textContent) || 0,
    target: document.getElementById('target').textContent,
    running: ['pause', 'pausing'].includes(document.getElementById('start').dataset.state),   // START shows PAUSE while the belt runs
    paused: document.getElementById('start').dataset.state === 'resume',
    button: document.getElementById('start').textContent,
    time: document.getElementById('time').textContent,
    lost: document.getElementById('lost').classList.contains('on'),
    unit: document.querySelector('.unit').textContent,
    dist: document.getElementById('dist').textContent,
    rangeWarn: document.getElementById('rangeWarn').classList.contains('on') })`) ?? 'null');   // null while the page is still loading
  const tap = sel => evaluate(`(() => { const b = document.querySelector('${sel}'); const o = { bubbles: true, pointerId: 1 };
    b.dispatchEvent(new PointerEvent('pointerdown', o)); b.dispatchEvent(new PointerEvent('pointerup', o)); b.click(); })()`);
  const waitFor = async (what, pred, ms, read = ui) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const s = await read(); if (s && pred(s)) return s; }
    throw new Error(`timed out waiting for: ${what} (last: ${JSON.stringify(await read())})`);
  };
  const history = async () => JSON.parse(await evaluate(`JSON.stringify({
    count: document.querySelectorAll('#historyList li').length,
    first: document.querySelector('#historyList li')?.textContent ?? '',
    durations: [...document.querySelectorAll('#historyList li')].map(li => li.textContent.split(' · ')[1]),
    note: document.getElementById('historyNote').textContent,
    csvDisabled: document.getElementById('historyCsv').disabled,
    saved: (() => { try { return localStorage.getItem('l400.history.v1'); } catch { return 'blocked'; } })() })`));
  const rect = sel => evaluate(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect();
    return { top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height }; })()`);
  const presets = async () => JSON.parse(await evaluate(`JSON.stringify({
    labels: [...document.querySelectorAll('.preset[data-preset]')].map(b => b.textContent),
    pressed: [...document.querySelectorAll('.preset[data-preset]')].map(b => b.getAttribute('aria-pressed') === 'true'),
    note: document.getElementById('presetNote').textContent,
    saved: (() => { try { return JSON.parse(localStorage.getItem('l400.settings.v1'))?.presets ?? null; } catch { return 'blocked'; } })() })`));
  const savePresets = values => evaluate(`(() => { ${JSON.stringify(values)}.forEach((v, i) => { document.getElementById('preset' + i).value = v; });
    document.getElementById('presetForm').requestSubmit(); })()`);
  const timerUi = async () => JSON.parse(await evaluate(`JSON.stringify({
    banner: document.getElementById('timerBanner').classList.contains('on'),
    title: document.getElementById('timerBannerTitle').textContent,
    left: document.getElementById('timerBannerLeft').textContent,
    extend: document.getElementById('timerExtend').textContent,
    on: !document.getElementById('timerOn').hidden,
    text: document.getElementById('timerText').textContent,
    note: document.getElementById('timerNote').textContent,
    distUnit: document.querySelector('#timerUnit option[value=dist]').textContent })`));
  const setTimer = (n, unit = 'min') => evaluate(`(() => { document.getElementById('timerN').value = '${n}';
    document.getElementById('timerUnit').value = '${unit}'; document.getElementById('timerForm').requestSubmit(); })()`);
  // Real key presses (DevTools Input), delivered to whatever has focus. modifiers: 2 = Ctrl.
  const KEYS = { ' ': ['Space', 32], Escape: ['Escape', 27], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], s: ['KeyS', 83] };
  const press = async (key, modifiers = 0) => {
    const [code, windowsVirtualKeyCode] = KEYS[key];
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, modifiers, text: key.length === 1 && !modifiers ? key : undefined });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
  };
  const focus = sel => evaluate(`(() => { const el = document.querySelector('${sel}'); el.focus({ preventScroll: true }); return document.activeElement === el; })()`);
  const keyPrompt = () => evaluate(`document.getElementById('keyConfirm').classList.contains('on')`);
  const unitPressed = () => evaluate(`document.querySelector('.units [aria-pressed=true]').dataset.unit`);
  const forgetUnitChoice = () => evaluate(`(() => { const s = JSON.parse(localStorage.getItem('l400.settings.v1') || '{}'); delete s.units;
    localStorage.setItem('l400.settings.v1', JSON.stringify(s)); })()`);
  const secs = t => { const [m, sec] = t.split(':').map(Number); return m * 60 + sec; };   // "12:34" -> 754
  const kcalUi = async () => JSON.parse(await evaluate(`JSON.stringify({
    shown: !document.getElementById('kcalCell').hidden,
    kcal: Number(document.getElementById('kcal').textContent),
    label: [...document.getElementById('kcalCell').children].map(c => c.textContent).join(' '),
    on: document.getElementById('kcalOn').checked,
    ask: !document.getElementById('weightForm').hidden,
    change: !document.getElementById('weightChange').hidden,
    note: document.getElementById('kcalNote').textContent,
    noteBad: document.getElementById('kcalNote').classList.contains('bad'),
    saved: (() => { try { const s = JSON.parse(localStorage.getItem('l400.settings.v1')); return { calories: s?.calories, weight: s?.weight }; }
      catch { return 'blocked'; } })() })`));
  const saveWeight = (value, unit) => evaluate(`(() => { document.getElementById('weight').value = '${value}';
    document.getElementById('weightUnit').value = '${unit}'; document.getElementById('weightForm').requestSubmit(); })()`);
  // Explicit viewports so desktop checks run at a short laptop height (1280x660) on every machine,
  // regardless of the host browser's default window chrome. Headless Chrome marks the page hidden when
  // device metrics change, throttling its timers to ~1 Hz, so bring it to the front every time.
  const DESKTOP = { width: 1280, height: 660, deviceScaleFactor: 1, mobile: false };
  const PHONE = { width: 390, height: 844, deviceScaleFactor: 1, mobile: true };
  const setViewport = async metrics => {
    await send('Emulation.setDeviceMetricsOverride', metrics);
    await send('Page.bringToFront');
    await sleep(150);
    assert.equal(await evaluate('document.hidden'), false, 'the page must stay visible, or its timers are throttled');
  };
  const phoneSize = on => setViewport(on ? PHONE : DESKTOP);
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  // STOP is where it was (`ref`), fully on screen, and on top: nothing covers its centre or its corners.
  const stopClear = async (label, ref) => {
    const r = await rect('#stop');
    if (ref) assert.deepEqual(r, ref, `STOP moved: ${label}`);
    const view = await evaluate('({ w: innerWidth, h: innerHeight })');
    assert.ok(r.top >= 0 && r.left >= 0 && r.bottom <= view.h && r.right <= view.w, `STOP off screen: ${label} ${JSON.stringify(r)} in ${JSON.stringify(view)}`);
    const hidden = await evaluate(`(() => { const r = document.getElementById('stop').getBoundingClientRect(), i = 20;
      return [[r.left + r.width / 2, r.top + r.height / 2], [r.left + i, r.top + i], [r.right - i, r.top + i], [r.left + i, r.bottom - i], [r.right - i, r.bottom - i]]
        .filter(([x, y]) => !document.elementFromPoint(x, y)?.closest('#stop')).length; })()`);
    assert.equal(hidden, 0, `STOP covered: ${label}`);
    return r;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await setViewport(DESKTOP);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `document.addEventListener('securitypolicyviolation',
    e => console.error('CSP blocked', e.violatedDirective, e.blockedURI))` });
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo` : `${base}/remote.html?demo` });
  const l400 = await waitFor('demo connected', s => s.status === 'Demo · Connected', 5000);
  assert.equal(await evaluate(`getComputedStyle(document.getElementById('stop')).backgroundColor`), 'rgb(220, 38, 38)',
    'remote.css did not load: STOP should be red');
  assert.equal(l400.unit, 'mph', 'the L400 range means mph');
  assert.equal(l400.rangeWarn, false, 'no range warning for the L400');
  const stopHome = await stopClear('demo connected');
  // Narrow short desktop (header wraps onto two rows): STOP still fits without scrolling.
  await setViewport({ width: 850, height: 600, deviceScaleFactor: 1, mobile: false });
  await stopClear('narrow short desktop');
  await setViewport(DESKTOP);
  await stopClear('back to desktop', stopHome);

  for (let i = 0; i < 8; i++) await tap('#plus');            // preset 1.4 mph before starting
  await waitFor('preset shows 1.4', s => s.target === '1.4', 2000);
  await tap('#start');
  await waitFor('belt running at the preset', s => s.running && s.speed >= 1.4, 12000);
  await stopClear('belt running (longer status)', stopHome);

  await tap('#dropLink');
  await waitFor('LINK LOST warning', s => s.lost && s.status.includes('LINK LOST'), 2000);
  await stopClear('LINK LOST warning', stopHome);
  await waitFor('auto-STOP after reconnect', s => !s.lost && !s.running, 6000);
  await waitFor('belt slowing down', s => s.speed < 1.4, 4000);

  await tap('#start');
  await waitFor('running again', s => s.running && s.speed > 0, 12000);
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))`);   // Space = STOP
  await waitFor('stopped by the Space key', s => !s.running, 3000);

  // ---- Presets: 1.5 / 2.5 / 3.0 mph by default; a tap sets the target; edited presets are saved and clamped ----
  let p = await presets();
  assert.deepEqual(p.labels, ['1.5', '2.5', '3.0']);
  assert.equal(p.saved, null, 'nothing saved until the presets are edited');
  await tap('.preset[data-preset="1"]');
  await waitFor('target from the 2.5 preset', s => s.target === '2.5', 2000);
  assert.deepEqual((await presets()).pressed, [false, true, false]);
  await tap('#presetEdit');
  assert.equal(await evaluate(`document.getElementById('settings').open && document.activeElement.id`), 'preset0', 'Edit opens Settings at the presets');
  await stopClear('settings open and scrolled into view');
  await savePresets(['1.2', '2', '5']);
  // 5.0 is above the L400 range: the button shows the 3.8 it will set.
  p = await waitFor('edited presets on the buttons', x => x.labels.join() === '1.2,2.0,3.8', 2000, presets);
  assert.deepEqual(p.saved, { unit: 'mph', values: [1.2, 2, 5] });
  assert.match(p.note, /Saved/);
  await tap('.preset[data-preset="2"]');
  await waitFor('target clamped to 3.8', s => s.target === '3.8', 2000);
  await savePresets(['1.2', '', '3']);
  assert.match((await presets()).note, /Enter three speeds/);
  assert.deepEqual((await presets()).saved.values, [1.2, 2, 5], 'a bad entry saves nothing');
  await evaluate(`document.getElementById('settings').open = false; window.scrollTo(0, 0)`);
  await sleep(200);
  await stopClear('presets edited, back at the top', stopHome);

  // ---- Keyboard: Space / Esc STOP from any control, arrows step the speed (not in a field), S starts after a confirmation ----
  assert.equal(await evaluate(`(() => { const h = document.querySelector('#stop .khint'); return getComputedStyle(h).display !== 'none' && h.textContent; })()`),
    'Keyboard: Space = STOP', 'the keyboard hint is visible');
  await evaluate('document.activeElement.blur()');
  await press('ArrowDown');
  await waitFor('Down steps the speed', s => s.target === '3.7', 2000);
  await press('ArrowUp');
  await waitFor('Up steps the speed', s => s.target === '3.8', 2000);
  assert.ok(await focus('#timerN'));
  await press('ArrowUp');
  await sleep(200);
  assert.equal((await ui()).target, '3.8', 'in a number field the arrows belong to the field');
  await press('s');
  await sleep(300);
  assert.equal(await keyPrompt(), false, 'S while typing in a field does nothing');
  await stopClear('typing in the timer field (the browser scrolls it into view)');
  await evaluate('window.scrollTo(0, 0)');
  await sleep(100);
  assert.ok(await focus('.preset[data-preset="0"]'));
  await press('s', 2);
  await sleep(300);
  assert.equal(await keyPrompt(), false, 'Ctrl+S is the browser\'s, not START');
  await press('s');
  assert.equal(await keyPrompt(), true, 'the first S asks first');
  await stopClear('S prompt shown', stopHome);
  await sleep(1000);
  assert.equal((await ui()).running, false, 'nothing starts until it is confirmed');
  await press('s');
  await waitFor('second S starts the belt', s => s.running, 3000);
  assert.equal(await keyPrompt(), false);
  assert.ok(await focus('.preset[data-preset="0"]'));
  await press(' ');
  await waitFor('Space on a focused preset stops the belt', s => !s.running, 3000);
  assert.equal((await ui()).target, '3.8', 'Space did not press the focused preset');
  await press('s');
  await waitFor('S starts at once after the first time', s => s.running, 3000);
  assert.equal(await keyPrompt(), false, 'no second confirmation in the same visit');
  assert.ok(await focus('#timerN'));
  await press('Escape');
  await waitFor('Esc while typing in a field stops the belt', s => !s.running, 3000);
  await evaluate('document.activeElement.blur()');

  // ---- Units: km/h converts what's shown, the treadmill keeps its mph steps; the choice is saved ----
  await tap('.units [data-unit="km/h"]');
  let u = await waitFor('km/h shown', s => s.unit === 'km/h', 2000);
  assert.equal(u.target, '6.1', '3.8 mph');
  assert.match(u.dist, / km$/);
  await waitFor('presets in km/h', x => x.labels.join() === '1.9,3.2,6.1', 2000, presets);
  assert.equal(await evaluate(`JSON.parse(localStorage.getItem('l400.settings.v1')).units`), 'km/h');
  await stopClear('km/h shown', stopHome);
  await press('ArrowDown');
  await waitFor('one L400 step down, shown in km/h', s => s.target === '6.0', 2000);   // 3.7 mph
  await press('ArrowUp');
  await tap('.units [data-unit="mph"]');
  u = await waitFor('mph again', s => s.unit === 'mph', 2000);
  assert.equal(u.target, '3.8');

  // ---- History: the first walk (closed by the auto-STOP) is listed, but demo walks are never saved ----
  let h = await waitFor('demo walk in the history', x => x.count >= 1, 3000, history);
  assert.match(h.first, /\d+:\d\d · \d+\.\d\d mi · \d+\.\d mph$/);
  assert.match(h.note, /Demo walks/);
  assert.equal(h.saved, null, 'demo walks must not reach localStorage');

  // Opening the panel must not move or cover STOP.
  await evaluate(`document.getElementById('history').open = true`);
  await stopClear('history open', stopHome);
  assert.ok(!overlaps(await rect('#stop'), await rect('#history')), 'history covers STOP');
  // Desktop: STOP's column sticks to the top of the screen, so scrolling down to the panels keeps it in view.
  await evaluate(`document.getElementById('settings').open = true; window.scrollTo(0, document.documentElement.scrollHeight)`);
  await sleep(200);
  assert.ok(await evaluate('scrollY') > 100, 'the page should scroll here');
  await stopClear('desktop, panels open and scrolled to the bottom');
  await evaluate(`document.getElementById('settings').open = false; window.scrollTo(0, 0)`);
  await sleep(200);
  await stopClear('desktop, back at the top', stopHome);

  // Download CSV: capture the blob instead of saving a file.
  const csv = await evaluate(`new Promise(res => {
    const orig = URL.createObjectURL;
    URL.createObjectURL = b => { URL.createObjectURL = orig; b.text().then(res); return orig.call(URL, b); };
    document.getElementById('historyCsv').click(); })`);
  const rows = csv.trimEnd().split('\r\n');
  assert.equal(rows[0], 'id,schemaVersion,startedAt,endedAt,durationS,distance,avgSpeed,unit,source,programId,calories');
  assert.equal(rows.length, h.count + 1);
  assert.match(rows[1], /^[0-9a-f-]{36},1,\d{4}-\d\d-\d\dT[\d:.]+Z,\d{4}-\d\d-\d\dT[\d:.]+Z,\d+,[\d.]+,[\d.]+,mi,browser,,$/, 'no calories while they are off');

  await evaluate(`window.confirm = () => true; document.getElementById('historyClear').click()`);
  h = await history();
  assert.equal(h.count, 0);
  assert.ok(h.csvDisabled);

  // Phone width: STOP is pinned to the bottom of the screen. It's in the same place, on screen and on top
  // at the top of the page and with the history open and the page scrolled to the bottom.
  await phoneSize(true);
  await evaluate(`window.scrollTo(0, 0)`);
  await sleep(200);
  const phoneStop = await stopClear('phone width, top of the page');
  assert.ok(phoneStop.bottom > 844 - 40 && phoneStop.height >= 120, `STOP not pinned to the bottom: ${JSON.stringify(phoneStop)}`);
  await evaluate(`window.scrollTo(0, document.documentElement.scrollHeight)`);
  await sleep(200);
  await stopClear('phone width, scrolled to the bottom', phoneStop);
  // The last panel can still be scrolled clear of STOP.
  assert.ok((await rect('#history')).bottom <= phoneStop.top, 'the history stays hidden under STOP');
  await phoneSize(false);

  await tap('#disconnect');                                     // Exit demo: back to the real (empty) history
  h = await history();
  assert.match(h.note, /Kept in this browser only/);
  assert.equal(h.count, 0);
  await stopClear('after exit demo');

  await forgetUnitChoice();                                  // pages below start in each treadmill's own unit
  // ---- Walk timer, on a demo whose clock runs 10x: warning, +5 min, cancel, then cool-down at the minimum and STOP ----
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo&fast` : `${base}/remote.html?demo&fast` });
  await waitFor('fast demo connected', s => s.status === 'Demo · Connected', 5000);
  const stopFast = await stopClear('fast demo connected');
  let tm = await timerUi();
  assert.equal(tm.distUnit, 'miles');
  await setTimer('1');
  assert.match((await timerUi()).note, /Enter 2 to 600 minutes/, 'under 2 minutes is refused');
  // 3 min (180 belt s = 18 s at 10x): the belt reaches 2.0 mph well before the 30 s warning window at 9 s.
  await setTimer('3');
  assert.match((await timerUi()).text, /^Stops 3 min after START$/);
  await tap('.preset[data-preset="1"]');                         // 2.0 (the presets edited above)
  await waitFor('preset target', s => s.target === '2.0', 2000);
  await tap('#start');
  await waitFor('running at the preset', s => s.running && s.speed >= 2, 12000);
  tm = await waitFor('timer warning', x => x.banner, 10000, timerUi);
  assert.match(tm.title, /Cool-down soon/);
  assert.match(tm.left, /Slowing to 0\.6 mph in \d:\d\d, then STOP/);
  assert.equal((await ui()).target, '2.0', 'the warning changes nothing on the belt');
  await stopClear('timer warning shown', stopFast);
  await evaluate(`document.getElementById('timerExtend').click()`);   // +5 min
  tm = await timerUi();
  assert.equal(tm.banner, false, '+5 min hides the warning');
  assert.match(tm.text, /^Stops at (\d+):\d\d · ([5-6]):\d\d left$/);
  await evaluate(`document.getElementById('timerCancel').click()`);
  assert.equal((await timerUi()).on, false, 'Cancel timer turns it off');

  await setTimer('2');                                           // counts from now
  tm = await waitFor('timer warning again', x => x.banner && /soon/.test(x.title), 8000, timerUi);
  tm = await waitFor('cool-down', x => /Cooling down/.test(x.title), 8000, timerUi);
  assert.match(tm.left, /^The belt stops in \d:\d\d\.$/);
  await waitFor('target drops to the minimum', s => s.target === '0.6' && s.running, 2000);
  await stopClear('cool-down', stopFast);
  // Phone width with the banner up: STOP pinned, uncovered, and the banner on screen.
  await phoneSize(true);
  await stopClear('phone width, cool-down banner');
  const banner = await rect('#timerBanner');
  assert.ok(banner.top >= 0 && banner.bottom <= (await rect('#stop')).top, `banner off screen or under STOP at phone width: ${JSON.stringify(banner)}`);
  await phoneSize(false);
  await waitFor('belt at the minimum for the cool-down', s => s.speed <= 0.6 && s.running, 6000);
  await waitFor('timer sent STOP', s => !s.running, 9000);
  tm = await timerUi();
  assert.equal(tm.on, false);
  assert.equal(tm.banner, false);
  assert.match(tm.note, /The walk timer stopped the belt at \d+:\d\d\./);
  await tap('#disconnect');

  // ---- PAUSE / RESUME (demo clock 10x): a treadmill that pauses, then one that ignores PAUSE. Each walk is one record. ----
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo&fast` : `${base}/remote.html?demo&fast` });
  await waitFor('pause demo connected', s => s.status === 'Demo · Connected', 5000);
  const stopP = await stopClear('pause demo connected');
  assert.equal(await evaluate(`document.getElementById('demoPause').textContent`), 'pause ignored', 'the demo starts with a treadmill that pauses');
  await tap('#start');
  let ps = await waitFor('running', s => s.running && s.speed > 0, 12000);
  assert.equal(ps.button, 'PAUSE', 'START becomes PAUSE while the belt runs');
  await stopClear('START shows PAUSE', stopP);
  await tap('#start');                                           // PAUSE
  ps = await waitFor('paused', s => s.paused, 3000);
  assert.equal(ps.button, 'RESUME');
  assert.equal(ps.status, 'Demo · Connected - paused');
  ps = await waitFor('belt stopped while paused', s => s.speed === 0, 6000);
  const pausedAt = secs(ps.time);
  await sleep(1500);
  assert.equal(secs((await ui()).time), pausedAt, 'belt time stops while paused');
  assert.equal((await history()).count, 0, 'the walk stays open while paused');
  await stopClear('paused', stopP);
  await phoneSize(true);
  await stopClear('phone width, paused');
  await phoneSize(false);
  await tap('#start');                                           // RESUME
  ps = await waitFor('resumed', s => s.running && s.speed > 0 && s.button === 'PAUSE', 12000);
  assert.ok(secs(ps.time) >= pausedAt, `time carries on after RESUME: ${pausedAt} -> ${ps.time}`);
  await waitFor('time counting again', s => secs(s.time) > pausedAt + 5, 5000);
  await tap('#stop');
  await waitFor('stopped', s => !s.running && !s.paused, 4000);
  let ph = await waitFor('one record for the paused walk', x => x.count === 1, 3000, history);
  assert.ok(secs(ph.durations[0]) > pausedAt, `the paused walk's record covers all of it (paused at ${pausedAt} s): ${ph.first}`);

  // A treadmill that says "ok" to PAUSE but keeps going: after 3 s the remote sends STOP and keeps the walk open.
  await tap('#demoPause');
  await sleep(600);                                              // the demo restarts and connects after 300 ms
  await waitFor('ignoring demo connected', s => s.status === 'Demo · Connected', 5000);
  assert.equal(await evaluate(`document.getElementById('demoPause').textContent`), 'pause supported');
  await tap('#start');
  await waitFor('running', s => s.running && s.speed > 0, 12000);
  await tap('#start');                                           // PAUSE
  ps = await waitFor('waiting for the belt to slow', s => s.button === 'PAUSING…', 1000);
  assert.ok(ps.running, 'still counts as running: the belt is moving');
  await stopClear('pausing', stopP);
  await sleep(1000);
  assert.equal((await ui()).paused, false, 'not paused before the 3 s are up');
  ps = await waitFor('fell back to STOP, walk kept', s => s.paused && s.button === 'RESUME', 4000);
  ps = await waitFor('belt stopped by the fallback', s => s.speed === 0, 6000);
  const fallbackAt = secs(ps.time);
  assert.equal((await history()).count, 1, 'the walk stays open after the fallback STOP');
  await tap('#start');                                           // RESUME: START again, the treadmill counts from 0
  await waitFor('resumed after the fallback', s => s.running && s.speed > 0, 12000);
  await waitFor('time carries on from before', s => secs(s.time) > fallbackAt + 5, 5000);
  const before = Date.now();
  await tap('#start');                                           // PAUSE again: remembered, so STOP at once
  await waitFor('paused at once the second time', s => s.paused, 1500);
  assert.ok(Date.now() - before < 1500);
  await tap('#stop');
  await waitFor('stopped', s => !s.running && !s.paused, 6000);
  ph = await waitFor('one more record', x => x.count === 2, 3000, history);
  // (At 10x the belt time runs ahead of the clock, so this walk may be dated before the first one: look at both.)
  assert.ok(ph.durations.some(d => secs(d) > fallbackAt), `the fallback walk's record covers all of it (stopped at ${fallbackAt} s): ${ph.durations}`);
  await stopClear('after the pause tests', stopP);
  await tap('#disconnect');

  // ---- Calories: off by default; turning them on asks for a weight once; walks then carry an estimate ----
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo&fast` : `${base}/remote.html?demo&fast` });
  await waitFor('calorie demo connected', s => s.status === 'Demo · Connected', 5000);
  const stopK = await stopClear('calorie demo connected');
  let k = await kcalUi();
  assert.deepEqual([k.shown, k.on, k.ask, k.change], [false, false, false, false], 'calories are off by default');
  assert.deepEqual(k.saved, {}, 'nothing saved until the user turns calories on');
  const readoutH = (await rect('.readout')).height;
  await evaluate(`document.getElementById('settings').open = true; document.getElementById('kcalOn').click()`);
  k = await kcalUi();
  assert.ok(k.on && k.ask && !k.shown, 'turning calories on asks for a weight first');
  assert.equal(await evaluate(`document.activeElement.id`), 'weight');
  await saveWeight('10', 'kg');
  k = await kcalUi();
  assert.ok(k.noteBad && /from 25 to 300 kg/.test(k.note) && !k.shown, `a silly weight is refused: ${k.note}`);
  await saveWeight('154', 'lb');
  k = await kcalUi();
  assert.ok(!k.ask && k.change && k.shown, 'the weight is asked for once');
  assert.deepEqual(k.saved, { calories: true, weight: { value: 154, unit: 'lb' } });
  assert.match(k.note, /154 lb.*this device/);
  assert.equal(k.label, 'Calories 0 kcal estimate', 'always labelled an estimate');
  const readoutOn = await rect('.readout');
  assert.equal(readoutOn.height, readoutH, `the readout keeps its height with calories on: ${readoutH} -> ${JSON.stringify(readoutOn)}`);
  await evaluate(`document.getElementById('settings').open = false; window.scrollTo(0, 0)`);
  await sleep(200);
  await stopClear('calories shown', stopK);
  await phoneSize(true);
  await evaluate(`window.scrollTo(0, 0)`);
  await sleep(200);
  await stopClear('phone width, calories shown');
  const cells = await evaluate(`[...document.querySelectorAll('#stats > div')].map(d => d.scrollWidth <= d.clientWidth + 1)`);
  assert.deepEqual(cells, [true, true, true], 'time, distance and calories fit side by side at phone width');
  await phoneSize(false);
  await tap('#start');
  await waitFor('running', s => s.running && s.speed > 0, 12000);
  k = await waitFor('calories counting', x => x.kcal >= 2, 15000, kcalUi);
  await stopClear('walking with calories', stopK);
  await tap('#stop');
  await waitFor('stopped', s => !s.running, 6000);
  h = await waitFor('walk with calories in the history', x => x.count === 1, 3000, history);
  assert.match(h.first, / · \d+ kcal \(estimate\)$/);
  const kcalCsv = (await evaluate(`new Promise(res => {
    const orig = URL.createObjectURL;
    URL.createObjectURL = b => { URL.createObjectURL = orig; b.text().then(res); return orig.call(URL, b); };
    document.getElementById('historyCsv').click(); })`)).trimEnd().split('\r\n');
  assert.match(kcalCsv[1], /,mi,browser,,\d+$/);
  assert.ok(Number(kcalCsv[1].split(',').at(-1)) >= k.kcal, `the record keeps the estimate: ${kcalCsv[1]}`);
  // Remembered on this device: a new visit shows calories without asking again. Turning them off deletes the weight.
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo` : `${base}/remote.html?demo` });
  await waitFor('demo connected again', s => s.status === 'Demo · Connected', 5000);
  k = await kcalUi();
  assert.ok(k.on && k.shown && !k.ask, 'calories and the weight are remembered');
  await evaluate(`document.getElementById('kcalOn').click()`);
  k = await kcalUi();
  assert.ok(!k.on && !k.shown && !k.change, 'calories off again');
  assert.deepEqual(k.saved, {}, 'turning calories off deletes the weight');
  await stopClear('calories turned off');
  await tap('#disconnect');

  // A treadmill reporting 1.0-6.0: km/h, a visible warning, and + stops at 6.0.
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo=kmh` : `${base}/remote.html?demo=kmh` });
  const kmh = await waitFor('km/h demo connected', s => s.status === 'Demo · Connected', 5000);
  assert.equal(kmh.unit, 'km/h');
  assert.equal(kmh.target, '1.0', 'target starts at the reported minimum');
  assert.match(kmh.dist, / km$/);
  assert.equal(kmh.rangeWarn, true, 'unusual range warning is shown');
  await stopClear('km/h demo with range warning');
  assert.equal((await timerUi()).distUnit, 'km', 'a km/h treadmill times distance in km');
  assert.equal(await unitPressed(), 'km/h', 'with no unit chosen, the treadmill\'s own unit is shown');
  // The presets saved on the L400 page carry over, converted to km/h and clamped to 1.0-6.0.
  await waitFor('saved presets in km/h', x => x.labels.join() === '1.9,3.2,6.0', 2000, presets);
  await evaluate(`document.getElementById('presetReset').click()`);
  p = await waitFor('default presets in km/h', x => x.labels.join() === '2.4,4.0,4.8', 2000, presets);
  assert.equal(p.saved, null, 'Use defaults removes the saved presets');
  await tap('.preset[data-preset="0"]');
  await waitFor('km/h preset target', s => s.target === '2.4', 2000);
  for (let i = 0; i < 60; i++) await tap('#plus');
  await waitFor('target clamped to 6.0', s => s.target === '6.0', 2000);
  await tap('#plus');
  assert.equal((await ui()).target, '6.0');
  // Shown in mph, the km/h treadmill keeps its own range in the warning. The choice survives a reload.
  await tap('.units [data-unit="mph"]');
  u = await waitFor('km/h treadmill shown in mph', s => s.unit === 'mph', 2000);
  assert.equal(u.target, '3.7', '6.0 km/h');
  assert.match(u.dist, / mi$/);
  assert.equal(await evaluate(`document.querySelector('.nativeRange').textContent`), '1.0–6.0');
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo=kmh` : `${base}/remote.html?demo=kmh` });
  u = await waitFor('reloaded, still in mph', s => s.status === 'Demo · Connected' && s.unit === 'mph', 5000);
  assert.equal(u.target, '0.6', '1.0 km/h');
  assert.equal(await unitPressed(), 'mph');
  await tap('.units [data-unit="km/h"]');
  await waitFor('back to km/h', s => s.unit === 'km/h' && s.target === '1.0', 2000);
  await tap('.units [data-unit="mph"]');                     // so the L400 below shows mph
  await tap('#demoUnit');                                    // back to the L400 from the demo tools
  await waitFor('switched to the L400', s => s.status === 'Demo · Connected' && s.unit === 'mph' && !s.rangeWarn && s.target === '0.6', 5000);

  // ---- Storage blocked (private mode, site data off): the page still works and says so ----
  await send('Page.addScriptToEvaluateOnNewDocument', { source:
    `Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });` });
  await send('Page.navigate', { url: bundle ? `${base}${PREFIX}?demo` : `${base}/remote.html?demo` });
  await waitFor('demo connected without storage', s => s.status === 'Demo · Connected', 5000);
  await savePresets(['1', '2', '3']);
  p = await waitFor('presets saved in memory', x => x.labels.join() === '1.0,2.0,3.0', 2000, presets);
  assert.equal(p.saved, 'blocked');
  assert.match(p.note, /this visit only/);
  await tap('#start');
  await waitFor('running without storage', s => s.running && s.speed > 0, 12000);
  await sleep(1500);
  await tap('#stop');
  await waitFor('walk listed without storage', x => x.count === 1 && x.saved === 'blocked', 5000, history);
  await tap('#disconnect');
  assert.match((await history()).note, /won't let the page save/);

  assert.deepEqual(errors, [], 'page threw JavaScript errors');
  assert.deepEqual(notFound, [], 'page asked for files that are not there (absolute URLs?)');
  if (bundle) {   // prove the CSP was really enforced: an inline script must be refused
    assert.equal(await evaluate(`(() => { const s = document.createElement('script'); s.textContent = 'window.inlineRan = true';
      document.head.append(s); return window.inlineRan === true; })()`), false, 'inline script ran: CSP not applied');
    await sleep(200);
    assert.ok(errors.some(e => e.startsWith('CSP blocked script-src')), `no CSP violation reported: ${errors}`);
  }
  console.log(bundle ? 'e2e demo (web bundle under /l400/ with the CSP): ok' : 'e2e demo: ok');
} finally {
  // Quit over DevTools. Edge on Windows hands off to another process at launch, so kill() alone
  // would leave a headless browser running after every run.
  if (ws?.readyState === WebSocket.OPEN) {
    const gone = new Promise(r => ws.addEventListener('close', r, { once: true }));
    ws.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
    await Promise.race([gone, sleep(3000)]);
  }
  ws?.close();
  browser.kill();
  server.close();
  for (let i = 0; i < 5; i++) {
    await sleep(200);
    try { rmSync(profile, { recursive: true, force: true }); break; } catch { /* browser may still hold files */ }
  }
  if (site.dir) rmSync(site.dir, { recursive: true, force: true });
}
