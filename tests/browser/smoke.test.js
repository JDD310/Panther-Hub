/* =====================================================================
   smoke.test.js — loads each page in headless Chrome and checks that it
   renders with no JavaScript errors and no broken same-site requests.
   Talks to Chrome over the DevTools protocol using Node's built-in
   WebSocket, so no npm packages are needed.

   Run: node --test "tests/browser/*.test.js"
   Needs Google Chrome or Chromium. Set CHROME_PATH to point at it if it
   isn't found. Outside CI the test is skipped when Chrome is missing;
   in CI (CI=true) a missing Chrome is a failure.
   Needs network access for the Bootstrap/Leaflet CDN files.
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { ROOT, readJSON } = require('../helpers');

const SETTLE_MS = 1500; // time after "load" for fetches and renders to finish

/** Resolve after `ms`. unref() so a pending fallback timer never keeps the test process alive. */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/* ---------- Finding and starting Chrome ---------- */

/** Locate a Chrome/Chromium binary, or return null. */
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) return found;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch { /* not on PATH */ }
  }
  return null;
}

/** Start headless Chrome and resolve with its DevTools WebSocket URL. */
function launchChrome(binary) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-chrome-'));
  const args = [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
  ];
  if (process.env.CI) args.push('--no-sandbox'); // CI runners restrict Chrome's sandbox
  const proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsUrl = new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start:\n${stderr}`)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}):\n${stderr}`)); });
  });

  // Wait for Chrome to exit before deleting its profile, or the delete races its last writes.
  const close = async () => {
    if (proc.exitCode === null) {
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.kill();
      await exited;
    }
    proc.stderr.destroy(); // Chrome's helper processes can hold this pipe open after it exits
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { wsUrl, close };
}

/* ---------- A tiny DevTools-protocol client ---------- */

/** Connect to Chrome; returns send(method, params, sessionId) and an event listener hook. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else {
      listeners.forEach((fn) => fn(msg));
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  // Ask Chrome to quit, then wait for the socket to close so nothing keeps Node running.
  const close = async () => {
    const closed = new Promise((resolve) => { ws.onclose = resolve; });
    send('Browser.close').catch(() => {});
    await Promise.race([closed, wait(5000)]);
  };
  return { send, onEvent: (fn) => listeners.add(fn), close };
}

/* ---------- A static file server for the site ---------- */

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

/** Serve the repo root on a random local port, like `python3 -m http.server`. */
function startServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* ---------- Loading one page ---------- */

/**
 * Open a page in a new tab, wait for it to settle, and collect problems.
 * @returns {Promise<{errors: string[], evaluate: (expr: string) => Promise<any>, close: Function}>}
 */
async function openPage(cdp, origin, page) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  const requestUrls = new Map(); // loadingFailed events carry only a requestId, so remember URLs
  let loaded;
  const loadedPromise = new Promise((resolve) => { loaded = resolve; });

  // Only problems with our own code and files count. A blocked map tile or a failed
  // weather call is an outside service, and the pages already show an error state for those.
  cdp.onEvent((msg) => {
    if (msg.sessionId !== sessionId) return;
    const p = msg.params;
    switch (msg.method) {
      case 'Runtime.exceptionThrown':
        errors.push(`Uncaught: ${p.exceptionDetails.exception?.description || p.exceptionDetails.text}`);
        break;
      case 'Network.requestWillBeSent':
        requestUrls.set(p.requestId, p.request.url);
        break;
      case 'Network.responseReceived':
        // Browsers request /favicon.ico on their own; the site doesn't reference one, so its 404 isn't a bug.
        if (p.response.url.startsWith(origin) && p.response.status >= 400 && !p.response.url.endsWith('/favicon.ico')) {
          errors.push(`HTTP ${p.response.status} for ${p.response.url}`);
        }
        break;
      case 'Network.loadingFailed': {
        const url = requestUrls.get(p.requestId) || '';
        if (url.startsWith(origin)) errors.push(`Request failed (${p.errorText}) for ${url}`);
        break;
      }
      case 'Page.loadEventFired':
        loaded();
        break;
      default:
    }
  });

  await Promise.all(['Runtime.enable', 'Network.enable', 'Page.enable'].map((m) => cdp.send(m, {}, sessionId)));
  await cdp.send('Page.navigate', { url: `${origin}/${page}` }, sessionId);
  await Promise.race([loadedPromise, wait(20000)]); // fall back if "load" never fires
  await wait(SETTLE_MS);

  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
      { expression, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(`evaluate failed: ${exceptionDetails.text}`);
    return result.value;
  };
  return { errors, evaluate, close: () => cdp.send('Target.closeTarget', { targetId }) };
}

/* ---------- The tests ---------- */

const chromePath = findChrome();
const skip = !chromePath && !process.env.CI
  ? 'Chrome not found (set CHROME_PATH to run the browser smoke test)'
  : false;

test('pages render in headless Chrome without errors', { skip, timeout: 120000 }, async (t) => {
  assert.ok(chromePath, 'Chrome is required in CI; set CHROME_PATH');
  const server = await startServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const chrome = launchChrome(chromePath);
  const cdp = await connect(await chrome.wsUrl);

  const dining = readJSON('data/dining.json');
  const places = readJSON('data/locations.json').places;

  try {
    await t.test('index.html: clock, dining-now list', async () => {
      const page = await openPage(cdp, origin, 'index.html');
      assert.deepEqual(page.errors, []);
      assert.notEqual(await page.evaluate("document.getElementById('clock').textContent"), '--:--:--',
        'the clock should be ticking');
      const diningItems = await page.evaluate("document.querySelectorAll('#diningNow li').length");
      assert.equal(diningItems, dining.locations.length, 'one "Dining right now" row per location');
      await page.close();
    });

    await t.test('dining.html: one card per location, weekly table filled', async () => {
      const page = await openPage(cdp, origin, 'dining.html');
      assert.deepEqual(page.errors, []);
      assert.equal(await page.evaluate("document.querySelectorAll('#diningCards article').length"),
        dining.locations.length, 'one card per location in dining.json');
      assert.ok(await page.evaluate("document.querySelectorAll('#hoursBody tr').length") > 0,
        'weekly hours table should have rows');
      assert.equal(await page.evaluate("document.querySelectorAll('#diningCards .status-pill').length"),
        dining.locations.length, 'every card shows an OPEN/CLOSED pill');
      await page.close();
    });

    await t.test('map.html: map, one pin and one list entry per place', async () => {
      const page = await openPage(cdp, origin, 'map.html');
      assert.deepEqual(page.errors, []);
      assert.equal(await page.evaluate("document.querySelectorAll('#placeList .place-btn').length"),
        places.length, 'one result button per place');
      assert.equal(await page.evaluate("document.querySelectorAll('#map .leaflet-marker-icon').length"),
        places.length, 'one map pin per place');
      assert.equal(await page.evaluate("document.getElementById('resultCount').textContent"), String(places.length));
      await page.close();
    });
  } finally {
    // Close everything that keeps Node's event loop alive, or the test process never exits.
    await cdp.close();
    await chrome.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
