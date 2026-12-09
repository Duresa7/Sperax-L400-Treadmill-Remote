// End-to-end smoke test: serve web/, open remote.html?demo in headless Chrome/Edge,
// and drive the simulated treadmill through start, speed, link loss and auto-STOP.
// Fails on any JavaScript error. Run: npm run e2e   (set CHROME=path if not auto-detected)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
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

const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
  const file = join(root, path || 'index.html');
  if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), 'l400-e2e-'));
const port = 9400 + Math.floor(Math.random() * 400);
const browser = spawn(findBrowser(), ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, '--window-size=1280,800', 'about:blank'], { stdio: 'ignore' });

const errors = [];
let ws;
try {
  let targets;
  for (let i = 0; i < 100 && !targets; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { await sleep(100); }
  }
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' '));
  });
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result.result.value;
  const ui = async () => JSON.parse(await evaluate(`JSON.stringify({
    status: document.getElementById('status').textContent,
    speed: Number(document.getElementById('speed').textContent) || 0,
    target: document.getElementById('target').textContent,
    running: document.getElementById('start').textContent === 'RUNNING',
    lost: document.getElementById('lost').classList.contains('on') })`));
  const tap = sel => evaluate(`(() => { const b = document.querySelector('${sel}'); const o = { bubbles: true, pointerId: 1 };
    b.dispatchEvent(new PointerEvent('pointerdown', o)); b.dispatchEvent(new PointerEvent('pointerup', o)); b.click(); })()`);
  const waitFor = async (what, pred, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const s = await ui(); if (pred(s)) return s; }
    throw new Error(`timed out waiting for: ${what} (last: ${JSON.stringify(await ui())})`);
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${base}/remote.html?demo` });
  await waitFor('demo connected', s => s.status === 'Demo · Connected', 5000);
  assert.equal(await evaluate(`getComputedStyle(document.getElementById('stop')).backgroundColor`), 'rgb(220, 38, 38)',
    'remote.css did not load: STOP should be red');

  for (let i = 0; i < 8; i++) await tap('#plus');            // preset 1.4 mph before starting
  await waitFor('preset shows 1.4', s => s.target === '1.4', 2000);
  await tap('#start');
  await waitFor('belt running at the preset', s => s.running && s.speed >= 1.4, 12000);

  await tap('#dropLink');
  await waitFor('LINK LOST warning', s => s.lost && s.status.includes('LINK LOST'), 2000);
  await waitFor('auto-STOP after reconnect', s => !s.lost && !s.running, 6000);
  await waitFor('belt slowing down', s => s.speed < 1.4, 4000);

  await tap('#start');
  await waitFor('running again', s => s.running && s.speed > 0, 12000);
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))`);   // Space = STOP
  await waitFor('stopped by the Space key', s => !s.running, 3000);

  assert.deepEqual(errors, [], 'page threw JavaScript errors');
  console.log('e2e demo: ok');
} finally {
  ws?.close();
  browser.kill();
  server.close();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* browser may still hold files */ }
}
