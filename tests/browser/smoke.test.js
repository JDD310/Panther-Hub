/* =====================================================================
   smoke.test.js — loads each page in headless Chrome and checks that it
   renders with no JavaScript errors and no broken same-site requests,
   then exercises the dining filters (search, meal, open now, Clear) and
   the map filters (search + category chips on the list and pins, Clear,
   and quick back-to-back changes keeping every listed pin in view and
   the map still fitting later filters), the desktop results list
   scrolling on its own to a selected pin's place (in view in the window
   at 900, 768 and 600px tall), Save spot, the Dashboard's
   "My saved spots" card linking back to map.html?spot=<id>, the layout
   at phone, tablet and desktop widths (no sideways scroll, header in
   line, card columns, phone menu, hours table, map above or beside the
   list), and the dark-mode toggle (saved across pages, buttons still
   readable).
   Talks to Chrome over the DevTools protocol using Node's built-in
   WebSocket (Node 22.4+), so no npm packages are needed.

   Run: node --test "tests/browser/*.test.js"

   Accessibility (PH-27): the skip link and focus ring with the keyboard,
   44px touch targets on phone and desktop widths, map pins and list
   buttons with Enter/Space, focus after the weather Retry, and the map
   jumping instead of gliding when the OS asks for reduced motion.

   Needs Google Chrome or Chromium. Set CHROME_PATH to point at it if it
   isn't found. Outside CI the test is skipped when Chrome is missing;
   in CI (CI=true) a missing Chrome is a failure.
   Needs network access for the Bootstrap/Leaflet CDN files. If a CDN
   script or stylesheet fails to load, the page is reloaded and checked
   again (up to CDN_RETRIES more times) before the check fails.
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { isDeepStrictEqual } = require('node:util');
const { spawn, execFileSync } = require('node:child_process');
const { ROOT, readJSON, loadBrowserScripts, normalizeSpaces } = require('../helpers');

const CHROME_START_MS = 15000; // how long Chrome gets to print its DevTools URL
const LOAD_TIMEOUT_MS = 20000; // how long a page gets to fire "load"
const POLL_TIMEOUT_MS = 10000; // how long a check waits for the page to reach the expected state
const POLL_INTERVAL_MS = 100;
const SETTLE_SAMPLE_MS = 250; // the map counts as settled after 3 identical views this far apart
const COMMAND_TIMEOUT_MS = 30000; // one DevTools command, so a hung Chrome can't hang the test
const CDN_RETRIES = 2; // extra page loads allowed when a CDN file fails to load

/** Resolve after `ms`. unref() so a pending timer never keeps the test process alive. */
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

/**
 * Start headless Chrome with a throwaway profile.
 * @returns {{wsUrl: Promise<string>, close: () => Promise<void>}}
 *   wsUrl resolves with the DevTools WebSocket URL, or rejects if Chrome exits,
 *   can't be started, or doesn't print the URL in time. close() is always safe
 *   to call, even after a failed start: it stops Chrome, frees its stderr pipe,
 *   and deletes the profile.
 */
function launchChrome(binary) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-chrome-'));
  const removeProfile = () => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const args = [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
  ];
  if (process.env.CI) args.push('--no-sandbox'); // CI runners restrict Chrome's sandbox

  let proc;
  try {
    proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    removeProfile();
    throw err;
  }

  // Resolves once the process is gone: it exited, or it never started (e.g. ENOENT/EACCES).
  let running = true;
  const gone = new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.once('error', resolve);
  }).then(() => { running = false; });

  let startTimer;
  const wsUrl = new Promise((resolve, reject) => {
    let stderr = '';
    startTimer = setTimeout(() => reject(new Error(
      `Chrome did not print its DevTools URL within ${CHROME_START_MS / 1000}s:\n${stderr}`)), CHROME_START_MS);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(startTimer); resolve(match[1]); }
    });
    proc.once('error', (err) => {
      clearTimeout(startTimer);
      reject(new Error(`Chrome could not start: ${err.message}`));
    });
    proc.once('exit', (code, signal) => {
      clearTimeout(startTimer);
      reject(new Error(`Chrome exited (${code ?? signal}) before it was ready:\n${stderr}`));
    });
  });
  wsUrl.catch(() => {}); // the caller awaits it; this just stops a late rejection being "unhandled"

  // Stop Chrome (SIGTERM, then SIGKILL if it ignores that), then delete the profile.
  // Wait for the exit first, or the delete races Chrome's last writes.
  const close = async () => {
    clearTimeout(startTimer);
    if (running) {
      proc.kill();
      await Promise.race([gone, wait(5000)]);
      if (running) {
        proc.kill('SIGKILL');
        await Promise.race([gone, wait(5000)]);
      }
    }
    // Chrome's helper processes (or a wrapper script's children) can hold this pipe
    // open after the main process exits, which would keep Node running.
    proc.stderr.destroy();
    removeProfile();
  };
  return { wsUrl, close };
}

/* ---------- A tiny DevTools-protocol client ---------- */

/** Connect to Chrome; returns send(method, params, sessionId), an event listener hook, and close(). */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`Could not connect to Chrome at ${wsUrl}`));
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  let closed = false;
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
  // If Chrome dies mid-test, fail the waiting commands instead of leaving them hanging.
  const socketClosed = new Promise((resolve) => {
    ws.onclose = () => {
      closed = true;
      pending.forEach(({ reject }) => reject(new Error('Chrome connection closed')));
      pending.clear();
      resolve();
    };
  });

  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('Chrome connection closed')); return; }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} got no reply within ${COMMAND_TIMEOUT_MS / 1000}s`));
    }, COMMAND_TIMEOUT_MS);
    timer.unref();
    const done = (fn) => (value) => { clearTimeout(timer); fn(value); };
    pending.set(id, { resolve: done(resolve), reject: done(reject) });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

  /** Subscribe to protocol events; returns an unsubscribe function. */
  const onEvent = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  // Ask Chrome to quit, then wait for the socket to close so nothing keeps Node running.
  const close = async () => {
    if (closed) return;
    send('Browser.close').catch(() => {});
    await Promise.race([socketClosed, wait(5000)]);
  };
  return { send, onEvent, close };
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
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** Close the server and any keep-alive connections Chrome still holds open. */
async function stopServer(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/* ---------- Loading one page ---------- */

// Third-party files the pages can't work without (Bootstrap, Leaflet). A failure here is
// the CDN's fault, not the site's, so the page gets reloaded instead of failing at once.
const CDN_TYPES = new Set(['Script', 'Stylesheet']);

/**
 * Open a page in a new tab and wait for its "load" event, collecting problems as they happen.
 * @param {object} [options]
 * @param {boolean} [options.reducedMotion] - emulate prefers-reduced-motion: reduce
 * @param {string} [options.initScript] - JavaScript that runs in the page before any of its own scripts
 * @param {Object<string, *>} [options.intercept] - URL part → how to answer matching requests instead
 *   of the network (see answerRequest); page.route() changes it, page.answerStalled() answers held ones
 * @returns {Promise<{
 *   errors: string[], cdnFailures: string[], loadTimedOut: boolean,
 *   evaluate: (expr: string) => Promise<any>,
 *   waitFor: (expr: string, done: (value: any) => boolean) => Promise<any>,
 *   insertText: (text: string) => Promise<void>,
 *   close: () => Promise<void>,
 * }>}
 */
async function openPage(cdp, origin, file, { reducedMotion = false, initScript = null, intercept = null } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const page = {
    errors: [], // uncaught JS errors + failed same-site requests: always real failures
    cdnFailures: [], // failed third-party scripts/stylesheets: worth a reload
    loadTimedOut: false,
  };
  const requests = new Map(); // loadingFailed events carry only a requestId, so remember URL + type
  let loaded;
  const loadedPromise = new Promise((resolve) => { loaded = resolve; });
  let sessionId;

  // Intercepted requests (PH-29): URL part → 'fail', 'stall' or a JSON value; held ones wait in `stalled`
  const routes = new Map(Object.entries(intercept || {}));
  const stalled = [];
  /**
   * Answer one paused request: 'fail' fails it as if offline, 'stall' holds it with no answer
   * (a very slow network) until page.answerStalled(), 'continue' lets it go to the network,
   * and any other value is sent back as a 200 JSON response.
   */
  const answerRequest = (requestId, mode) => {
    if (mode === 'stall') { stalled.push(requestId); return Promise.resolve(); }
    const reply = mode === 'continue' ? ['Fetch.continueRequest', { requestId }]
      : mode === 'fail' ? ['Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' }]
        : ['Fetch.fulfillRequest', { requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
          body: Buffer.from(JSON.stringify(mode)).toString('base64') }];
    return cdp.send(reply[0], reply[1], sessionId).catch(() => {}); // the tab may be closing
  };

  // Only problems with our own code and files count as site bugs. A blocked map tile or a
  // failed weather call is an outside service, and the pages already show an error state for those.
  const unsubscribe = cdp.onEvent((msg) => {
    if (!sessionId || msg.sessionId !== sessionId) return;
    const p = msg.params;
    const noteThirdParty = (url, type, problem) => {
      if (CDN_TYPES.has(type)) page.cdnFailures.push(`${problem} for ${url}`);
    };
    switch (msg.method) {
      case 'Runtime.exceptionThrown':
        page.errors.push(`Uncaught: ${p.exceptionDetails.exception?.description || p.exceptionDetails.text}`);
        break;
      case 'Network.requestWillBeSent':
        requests.set(p.requestId, { url: p.request.url, type: p.type });
        break;
      case 'Network.responseReceived': {
        const { url, status } = p.response;
        if (status < 400) break;
        if (!url.startsWith(origin)) noteThirdParty(url, p.type, `HTTP ${status}`);
        // The pages link their favicon (img/logo.svg), but a browser may still ask for /favicon.ico
        // on its own; the site has no file there, and that 404 isn't a bug.
        else if (!url.endsWith('/favicon.ico')) page.errors.push(`HTTP ${status} for ${url}`);
        break;
      }
      case 'Network.loadingFailed': {
        const { url = '', type = p.type } = requests.get(p.requestId) || {};
        if (url.startsWith(origin)) page.errors.push(`Request failed (${p.errorText || p.blockedReason}) for ${url}`);
        else noteThirdParty(url, type, `Request failed (${p.errorText || p.blockedReason})`);
        break;
      }
      case 'Page.loadEventFired':
        loaded();
        break;
      case 'Fetch.requestPaused': {
        const route = [...routes].find(([part]) => p.request.url.includes(part));
        answerRequest(p.requestId, route ? route[1] : 'continue');
        break;
      }
      default:
    }
  });

  page.close = async () => {
    unsubscribe();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {}); // Chrome may already be gone
  };

  try {
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    await Promise.all(['Runtime.enable', 'Network.enable', 'Page.enable'].map((m) => cdp.send(m, {}, sessionId)));
    // Headless Chrome follows the host's light/dark setting, which decides the theme on a first
    // visit (common.js). Pin it to light so the run is the same on a dark-mode laptop and in CI.
    // Reduced motion is pinned the same way: off unless a check asks for it.
    await cdp.send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' },
    ] }, sessionId);
    // Before navigating too, so the page's load-time requests are caught
    if (routes.size > 0) {
      await cdp.send('Fetch.enable', { patterns: [...routes.keys()].map((part) => ({ urlPattern: `*${part}*` })) }, sessionId);
    }
    // Added before navigating, so it is in place for the page's own load-time code (e.g. FAKE_WEATHER)
    if (initScript) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript }, sessionId);
    await cdp.send('Page.navigate', { url: `${origin}/${file}` }, sessionId);
    // A hung CDN file can stop "load" from ever firing; note it and let the checks (and retry logic) decide.
    page.loadTimedOut = await Promise.race([loadedPromise.then(() => false), wait(LOAD_TIMEOUT_MS).then(() => true)]);
  } catch (err) {
    await page.close();
    throw err;
  }

  // awaitPromise: an expression that returns a promise resolves to its value (others are unaffected)
  page.evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (exceptionDetails) {
      throw new Error(`evaluate failed: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
    }
    return result.value;
  };

  // Re-evaluate until done(value) is true or POLL_TIMEOUT_MS passes, then return the last value
  // so the caller's assert shows what the page actually had. Faster than a fixed sleep, and
  // patient on a slow runner.
  page.waitFor = async (expression, done) => {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    for (;;) {
      const value = await page.evaluate(expression);
      if (done(value) || Date.now() >= deadline) return value;
      await wait(POLL_INTERVAL_MS);
    }
  };

  // Change how later requests to an intercepted URL part are answered (see answerRequest).
  // Only for parts given in `intercept` when the page opened: Fetch.enable pauses just those
  // URLs, so a new part would never be caught
  page.route = (part, mode) => { routes.set(part, mode); };
  // Answer every held ('stall') request now, e.g. with a JSON value
  page.answerStalled = (mode) => Promise.all(stalled.splice(0).map((id) => answerRequest(id, mode)));
  page.stalledCount = () => stalled.length;

  // Type into the focused element the way a keyboard would, so the page's "input" listener fires.
  page.insertText = (text) => cdp.send('Input.insertText', { text }, sessionId).then(() => {});

  // Press and release one key on the focused element, like a keyboard ('Tab', 'Enter' or ' ')
  const KEYS = { Tab: ['Tab', 9], Enter: ['Enter', 13], ' ': ['Space', 32] };
  page.press = async (key) => {
    const [code, keyCode] = KEYS[key];
    const event = { key, code, windowsVirtualKeyCode: keyCode, ...(key === 'Enter' ? { text: '\r' } : {}), ...(key === ' ' ? { text: ' ' } : {}) };
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode }, sessionId);
  };

  // Resize the page's window (the viewport: innerWidth/innerHeight and 100vh) without restarting Chrome
  page.setWindowSize = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false }, sessionId).then(() => {});

  return page;
}

/**
 * Why a failed check is worth another page load, or null if it's a real failure.
 * Same-site errors never are. Uncaught JS errors only are when a CDN file also failed
 * (e.g. Leaflet didn't load, so map.js throws "L is not defined").
 */
function retryReason(page) {
  if (page.errors.some((e) => !e.startsWith('Uncaught:'))) return null;
  if (page.cdnFailures.length > 0) return `third-party load failure: ${page.cdnFailures.join('; ')}`;
  if (page.loadTimedOut) return `page "load" did not fire within ${LOAD_TIMEOUT_MS / 1000}s`;
  return null;
}

/**
 * Open `file`, run `checks(page)`, then require that no errors were collected.
 * Reloads up to CDN_RETRIES times when the failure is down to a CDN (see retryReason).
 * The tab is closed after every attempt, pass or fail.
 */
async function checkPage(t, cdp, origin, file, checks, options) {
  for (let attempt = 1; ; attempt += 1) {
    const page = await openPage(cdp, origin, file, options);
    try {
      let failure = null;
      try {
        await checks(page);
      } catch (err) {
        failure = err;
      }
      // Errors first: "Uncaught: …" explains a wrong count better than the count does.
      if (page.errors.length > 0) {
        assert.deepEqual(page.errors, [], `${file} had errors${failure ? ` (and then: ${failure.message.split('\n')[0]})` : ''}`);
      }
      if (failure) throw failure;
      return;
    } catch (err) {
      const reason = retryReason(page);
      if (!reason) throw err;
      if (attempt > CDN_RETRIES) {
        t.diagnostic(`${file}: still failing after ${attempt} attempts, last one after a ${reason}`);
        throw err;
      }
      t.diagnostic(`${file}: attempt ${attempt} failed after a ${reason}; reloading`);
    } finally {
      await page.close();
    }
  }
}

/**
 * Wait until `expression` evaluates to `expected` (deep equality), then assert it.
 * @param {object} page - from openPage()
 */
async function expectEventually(page, expression, expected, message) {
  const actual = await page.waitFor(expression, (value) => isDeepStrictEqual(value, expected));
  assert.deepEqual(actual, expected, message);
}

/* ---------- Dining-filter helpers ---------- */

// Ids of the cards on screen, in order
const CARD_IDS = "[...document.querySelectorAll('#diningCards article[data-id]')].map((a) => a.dataset.id)";
const FILTER_NOTE = "document.getElementById('filterNote').textContent";

/** The #filterNote text dining.js writes for `shown` of `total` matches. */
const noteFor = (shown, total) => (shown === total && total > 0
  ? `Showing all ${total} dining spots.`
  : `Showing ${shown} of ${total} dining spots.`);

/** Replace the search box's text by typing, so its "input" listener runs like it would for a user. */
async function typeSearch(page, text) {
  await page.evaluate("(() => { const s = document.getElementById('diningSearch'); s.focus(); s.value = ''; })()");
  await page.insertText(text);
}

/**
 * Choose a meal in the <select> and fire "change". Returns the browser's day key
 * (e.g. 'mon') read in the same step, since "serves this meal" means "today".
 */
function chooseMeal(page, meal) {
  return page.evaluate(`(() => {
    const select = document.getElementById('mealFilter');
    select.value = ${JSON.stringify(meal)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return DAY_KEYS[new Date().getDay()];
  })()`);
}

/**
 * Pick a search word from one field ('name' or 'kind') of the data, with the ids it
 * should leave. The word matches some locations but not all (so the list must
 * narrow) and appears in no location's other field (so it proves `field` is searched).
 */
function pickSearchWord(locations, field) {
  const other = field === 'name' ? 'kind' : 'name';
  const has = (text, word) => text.toLowerCase().includes(word.toLowerCase());
  const words = [...new Set(locations.flatMap((l) => l[field].split(/[^A-Za-z]+/)))]
    .filter((w) => w.length >= 4 && !locations.some((l) => has(l[other], w)));
  for (const word of words) {
    const ids = locations.filter((l) => has(`${l.name} ${l.kind}`, word)).map((l) => l.id);
    if (ids.length > 0 && ids.length < locations.length) return { word, ids };
  }
  return null;
}

/* ---------- Map-filter helpers ---------- */

// Ids of the result buttons, in list order
const LIST_IDS = "[...document.querySelectorAll('#placeList .place-btn')].map((b) => b.dataset.id)";
// Titles (place names) of the pins on the map; markers have no id, so the test maps names back to ids
const PIN_TITLES = "[...document.querySelectorAll('#map .leaflet-marker-icon')].map((e) => e.title)";
// Categories of the pressed chips (exactly one should be pressed)
const PRESSED_CHIPS = "[...document.querySelectorAll('#categoryChips .chip[aria-pressed=\"true\"]')].map((c) => c.dataset.category)";
const MAP_NOTE = "document.getElementById('filterNote').textContent";

/** The #filterNote text map.js writes for `shown` of `total` places. */
const mapNoteFor = (shown, total) => (shown === total
  ? `Showing all ${total} places.`
  : `Showing ${shown} of ${total} places.`);

/**
 * Ids of the places a search + category should show, worked out here from the data
 * (name, category, area, description; case-insensitive), independently of map.js.
 */
function expectedPlaces(places, query, category) {
  const q = query.trim().toLowerCase();
  return places
    .filter((p) => category === 'All' || p.category === category)
    .filter((p) => !q || `${p.name} ${p.category} ${p.area} ${p.description}`.toLowerCase().includes(q))
    .map((p) => p.id);
}

/** Replace the map search box's text by typing, so its "input" listener runs. */
async function typePlaceSearch(page, text) {
  await page.evaluate("(() => { const s = document.getElementById('placeSearch'); s.focus(); s.value = ''; })()");
  // insertText('') would type nothing and fire no "input", so fire it by hand for an empty search
  if (text) await page.insertText(text);
  else await page.evaluate("document.getElementById('placeSearch').dispatchEvent(new Event('input', { bubbles: true }))");
}

/** Click the chip for a category. */
const clickChip = (page, category) =>
  page.evaluate(`document.querySelector('#categoryChips .chip[data-category=${JSON.stringify(category)}]').click()`);

/* ---------- Images and branding (PH-26) ---------- */

// The header logo (loaded, not a broken image; decorative alt="") and the favicon link
const LOGO_STATE = `(() => {
  const img = document.querySelector('.navbar-brand img.logo-mark');
  return {
    loaded: !!img && img.complete && img.naturalWidth > 0,
    alt: img ? img.getAttribute('alt') : null,
    favicons: [...document.querySelectorAll('link[rel="icon"]')].map((link) => link.getAttribute('href')),
  };
})()`;
// PNG first for browsers without SVG favicons; browsers that support SVG prefer the SVG
const LOGO_OK = { loaded: true, alt: '', favicons: ['img/favicon-32.png', 'img/logo.svg'] };

// Dining cards that show a photo frame, with the photo's alt text (null: an empty frame)
const CARD_PHOTOS = `[...document.querySelectorAll('#diningCards article[data-id]')]
  .filter((card) => card.querySelector('.card-photo'))
  .map((card) => {
    const img = card.querySelector('.card-photo img');
    return { id: card.dataset.id, alt: img ? img.getAttribute('alt') : null };
  })`;

// Whether the map's detail panel shows its photo frame, the photo's alt text, and the
// photo's credit line (its text and link targets; null when hidden)
const DETAIL_PHOTO = `(() => {
  const frame = document.getElementById('detailPhoto');
  const img = frame.querySelector('img');
  const credit = document.getElementById('detailCredit');
  const creditShown = getComputedStyle(credit).display !== 'none';
  return {
    shown: getComputedStyle(frame).display !== 'none',
    alt: img ? img.getAttribute('alt') : null,
    credit: creditShown ? credit.textContent : null,
    creditLinks: creditShown ? [...credit.querySelectorAll('a')].map((a) => a.getAttribute('href')) : [],
  };
})()`;

// Which parts of the detail panel are inside its aria-live region: the text should be, the
// photo should not (or its alt text would be read before the place's name)
const DETAIL_LIVE = `({
  photo: !!document.getElementById('detailPhoto').closest('[aria-live]'),
  credit: !!document.getElementById('detailCredit').closest('[aria-live]'),
  name: !!document.getElementById('detailName').closest('[aria-live]'),
  saveSpot: !!document.getElementById('saveSpot').closest('[aria-live]'),
})`;

// The selected place's photo: loaded, beside the text column (not above it), its height
// next to the text column's, and its credit line below both (not squeezed under the photo)
const DETAIL_LAYOUT = `(() => {
  const photo = document.getElementById('detailPhoto').getBoundingClientRect();
  const text = document.querySelector('#detailPanel .detail-text').getBoundingClientRect();
  const credit = document.getElementById('detailCredit').getBoundingClientRect();
  const img = document.querySelector('#detailPhoto img');
  return {
    loaded: !!img && img.complete && img.naturalWidth > 0,
    besideText: text.left >= photo.right && Math.abs(text.top - photo.top) < 1,
    notTallerThanText: photo.height <= text.height,
    creditBelowRow: credit.top >= Math.max(photo.bottom, text.bottom) && Math.abs(credit.left - photo.left) < 1
      && credit.width > photo.width,
  };
})()`;

/**
 * Click a place's list button and report how far that button moved on screen, right away and
 * after the next frames (so a late scroll-anchoring adjustment would show). The button is
 * first scrolled to 300px from the top of the window.
 */
const clickAndMeasureMove = (page, id) => page.evaluate(`(async () => {
  const button = [...document.querySelectorAll('#placeList .place-btn')].find((b) => b.dataset.id === ${JSON.stringify(id)});
  window.scrollBy({ top: button.getBoundingClientRect().top - 300, behavior: 'instant' });
  const before = button.getBoundingClientRect().top;
  button.click();
  const now = button.getBoundingClientRect().top - before;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return { now: Math.round(now), later: Math.round(button.getBoundingClientRect().top - before) };
})()`);

/**
 * What DETAIL_PHOTO should be for a place: its photo and credit line, or neither when it has
 * no photo. The credit text is checked for its parts (photoCreditHTML in common.test.js
 * covers the exact wording).
 */
function expectDetailPhoto(actual, place, message) {
  if (!place || !place.image) {
    assert.deepEqual(actual, { shown: false, alt: null, credit: null, creditLinks: [] }, `${message}: no photo, no credit`);
    return;
  }
  assert.equal(actual.shown, true, `${message}: photo shown`);
  assert.equal(actual.alt, place.alt, `${message}: alt text`);
  const { title, url, author, license, licenseUrl } = place.credit;
  [title, author, license].filter(Boolean).forEach((part) => {
    assert.ok(actual.credit && actual.credit.includes(part), `${message}: credit line names "${part}"`);
  });
  assert.deepEqual(actual.creditLinks, [url, licenseUrl].filter(Boolean), `${message}: credit links the photo page and the license`);
}

/** Click a place's result button (selects it and fills the detail panel). */
const clickPlace = (page, id) =>
  page.evaluate(`[...document.querySelectorAll('#placeList .place-btn')].find((b) => b.dataset.id === ${JSON.stringify(id)}).click()`);

/**
 * A search word (4+ letters) from the data, so the queries keep working when locations.json
 * changes. Looks in `fields` in order of preference, across every place (starting at place
 * `start`, so different queries can come from different places). Fails with a clear message,
 * not a TypeError, if no place has such a word in any of the fields.
 * @param {object[]} places
 * @param {string[]} fields - e.g. ['area', 'name', 'description']
 * @param {number} [start]
 */
function searchWord(places, fields, start = 0) {
  const rotated = [...places.slice(start % places.length), ...places.slice(0, start % places.length)];
  for (const field of fields) {
    for (const place of rotated) {
      const word = String(place[field] ?? '').split(/[^A-Za-z]+/).find((w) => w.length >= 4);
      if (word) return word;
    }
  }
  return assert.fail(`locations.json needs a place with a word of 4 or more letters in ${fields.join(', ')}`);
}

/**
 * Run filter steps inside the page with real gaps between them (page timers, so the gaps
 * don't include DevTools round trips). Each step is [delayMs, kind, arg]: 'chip' clicks a
 * category chip, 'type' sets the search text and fires "input", 'place' clicks a result,
 * 'pin' clicks the map pin whose title (place name) is `arg`.
 * A delay of 0 runs the step in the same task as the one before it.
 * Resolves once the last step has run (the map may still be moving).
 */
function runSteps(page, steps) {
  return page.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const [delay, kind, arg] of ${JSON.stringify(steps)}) {
      if (delay > 0) await sleep(delay);
      if (kind === 'chip') {
        document.querySelector('#categoryChips .chip[data-category="' + CSS.escape(arg) + '"]').click();
      } else if (kind === 'type') {
        const search = document.getElementById('placeSearch');
        search.value = arg;
        search.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (kind === 'pin') {
        [...document.querySelectorAll('#map .leaflet-marker-icon')].find((e) => e.title === arg).click();
      } else {
        [...document.querySelectorAll('#placeList .place-btn')].find((b) => b.dataset.id === arg).click();
      }
    }
  })()`);
}

// The map's view, and whether a zoom animation is running (Leaflet puts .leaflet-zoom-anim on
// the map pane meanwhile). `map` is map.js's top-level Leaflet map: a classic script's `let`,
// which DevTools can read like the dining checks read common.js's DAY_KEYS, so map.js
// doesn't need to add a window global or a test hook for it.
const MAP_VIEW = `(() => {
  const center = map.getCenter();
  return { zoom: map.getZoom(), lat: center.lat, lng: center.lng,
    animating: !!document.querySelector('#map .leaflet-zoom-anim') };
})()`;

/**
 * Wait until the map stops moving: no zoom animation and the same view in 3 samples
 * SETTLE_SAMPLE_MS apart. That outlasts a zoom (250 ms) plus a fit held until it ends,
 * and flyTo/pan animations change the center on every frame, so they can't look settled.
 */
async function waitForMapToSettle(page) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let last = null;
  let same = 0;
  for (;;) {
    const view = await page.evaluate(MAP_VIEW);
    same = !view.animating && isDeepStrictEqual(view, last) ? same + 1 : 0;
    if (same >= 2) return view;
    if (Date.now() >= deadline) return assert.fail(`the map never stopped moving; last view ${JSON.stringify(view)}`);
    last = view;
    await wait(SETTLE_SAMPLE_MS);
  }
}

/**
 * How far the map's view is from a fit to the given places, the way map.js fits them
 * (fitBounds with 40 px padding on each side, capped at zoom 17). A map that skipped the
 * fit can still have those pins in view (e.g. one pin inside the all-places view), so
 * this checks the view itself, not just the pins.
 * @returns {Promise<{zoom: number, expectedZoom: number, metersOff: number}>}
 */
const fitGap = (page, list) => page.evaluate(`(() => {
  const bounds = L.latLngBounds(${JSON.stringify(list.map((p) => [p.lat, p.lng]))});
  return { zoom: map.getZoom(),
    expectedZoom: Math.min(17, map.getBoundsZoom(bounds, false, L.point(80, 80))),
    metersOff: Math.round(map.getCenter().distanceTo(bounds.getCenter())) };
})()`);

/** Ids of the listed places whose pin is outside the map's visible bounds. */
const offScreenIds = (page, places) => page.evaluate(`(() => {
  const bounds = map.getBounds();
  const listed = new Set(${LIST_IDS});
  return ${JSON.stringify(places)}
    .filter((p) => listed.has(p.id) && !bounds.contains([p.lat, p.lng]))
    .map((p) => p.id);
})()`);

// What the detail panel and selection highlights show right now
const DETAIL_STATE = `({
  name: document.getElementById('detailName').textContent,
  directionsDisabled: document.getElementById('directions').getAttribute('aria-disabled') === 'true'
    && document.getElementById('directions').classList.contains('disabled'),
  currentListIds: [...document.querySelectorAll('#placeList .place-btn[aria-current="true"]')].map((b) => b.dataset.id),
  activePins: document.querySelectorAll('#map .map-pin.is-active').length,
})`;

// The Save spot button, the Directions link, and what localStorage holds
const SAVE_STATE = `(() => {
  const button = document.getElementById('saveSpot');
  const link = document.getElementById('directions');
  return {
    disabled: button.disabled,
    pressed: button.getAttribute('aria-pressed'),
    text: button.textContent.trim(),
    stored: JSON.parse(localStorage.getItem('ph-saved-spots') || '[]'),
    href: link.getAttribute('href'),
    newTab: link.target === '_blank' && link.relList.contains('noopener'),
  };
})()`;

/* ---------- Dashboard saved-spots helpers ---------- */

// The "My saved spots" card: its links (href, name, category), or the empty-state text (null when listing)
const SAVED_CARD = `(() => {
  const links = [...document.querySelectorAll('#savedSpots a.saved-spot')].map((a) => {
    const [name, category] = a.querySelectorAll('span > span');
    return { href: a.getAttribute('href'), name: name.textContent, category: category.textContent };
  });
  const empty = document.querySelector('#savedSpots .saved-empty');
  return { links, text: empty ? empty.textContent : null };
})()`;
const SAVED_EMPTY_TEXT = 'No saved spots yet — star a place on the Campus Map.';

/**
 * Navigate the tab with `script` (e.g. "history.back()") and wait until it shows `file`
 * and has finished loading. The navigation starts after evaluate() returns, and checks
 * that land while the old page is going away are retried.
 */
async function navigate(page, script, file) {
  await page.evaluate(`setTimeout(() => { ${script}; }, 0)`);
  const reached = `location.pathname.endsWith(${JSON.stringify(`/${file}`)}) && document.readyState === 'complete'`;
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    try {
      if (await page.evaluate(reached)) return;
    } catch { /* the old page's context was destroyed mid-check */ }
    if (Date.now() >= deadline) return assert.fail(`the tab never finished loading ${file}`);
    await wait(POLL_INTERVAL_MS);
  }
}

/** OpenStreetMap directions to a place's coordinates, built here independently of map.js. */
const osmDirections = (p) => `https://www.openstreetmap.org/directions?to=${p.lat}%2C${p.lng}`;

/* ---------- Dark-mode helpers ---------- */

// The theme on <html>, the toggle's state and icon, and the saved choice
const THEME_STATE = `(() => {
  const button = document.getElementById('themeToggle');
  return {
    theme: document.documentElement.getAttribute('data-bs-theme'),
    pressed: button.getAttribute('aria-pressed'),
    icon: [...button.querySelector('.bi').classList].find((c) => c !== 'bi'),
    stored: localStorage.getItem('ph-theme'),
  };
})()`;
const DARK_STATE = { theme: 'dark', pressed: 'true', icon: 'bi-sun', stored: '"dark"' };

/**
 * WCAG contrast ratio of the text color of every element matching `selector` against the
 * first non-transparent background behind it (the element's own, then its ancestors').
 * @returns {string} an expression giving [{ name, ratio }]
 */
const contrastOf = (selector) => `(() => {
  const rgba = (c) => c.match(/[\\d.]+/g).map(Number);
  const lum = (c) => c.slice(0, 3).map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const background = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const c = rgba(getComputedStyle(e).backgroundColor);
      if (c.length < 4 || c[3] > 0) return c;
    }
    return [255, 255, 255];
  };
  return [...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => {
    const [hi, lo] = [lum(rgba(getComputedStyle(el).color)), lum(background(el))].sort((a, b) => b - a);
    const name = (el.getAttribute('aria-label') || el.textContent).trim().replace(/\\s+/g, ' ').slice(0, 40);
    return { name, ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100 };
  });
})()`;

/**
 * Assert every element matching `selector` is on the page and has at least 4.5:1 text contrast
 * (in whichever theme the page is showing). Polls, because Bootstrap buttons and nav links
 * fade their colors for 150 ms after a theme switch.
 */
async function expectReadable(page, selector, label) {
  const found = await page.waitFor(contrastOf(selector), (list) => list.length > 0 && list.every((f) => f.ratio >= 4.5));
  assert.ok(found.length > 0, `${label}: nothing matches ${selector}`);
  const low = found.filter((f) => f.ratio < 4.5);
  assert.deepEqual(low, [], `${label}: below 4.5:1`);
}

/* ---------- Accessibility helpers (PH-27) ---------- */

// An initScript that stands in for Open-Meteo from the page's first request on: each weather
// request answers with window.weatherReply (an Error fails it, an object is the forecast JSON).
// The Dashboard's own load-time request goes through it too, so no real response can arrive
// mid-check and replace the card. (Patching fetch after "load" raced that request: on a slow
// network it landed after the test's loadWeather() and removed the Retry button.)
const FAKE_WEATHER = `(() => {
  const realFetch = window.fetch;
  window.weatherReply = new Error('offline (test)');
  window.fetch = (url, ...rest) => {
    if (!String(url).includes('open-meteo')) return realFetch(url, ...rest);
    const reply = window.weatherReply;
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(new Response(JSON.stringify(reply)));
  };
})();`;

// The focused element: id (or tag + first class), and whether it shows the site's focus ring
const FOCUSED = `(() => {
  const el = document.activeElement;
  const style = getComputedStyle(el);
  return {
    id: el.id || el.tagName.toLowerCase() + '.' + (el.classList[0] || ''),
    ring: style.outlineStyle === 'solid' && style.outlineWidth === '3px',
    inMain: !!el.closest('main'),
  };
})()`;

// Visible controls smaller than 44×44 px. Left out on purpose: the map pins (drawn at 32px so
// nearby pins don't overlap; every pin has a full-size list button), the map's attribution
// credits (links inside a line of small text), and the "Open now" switch itself, whose label
// is its 44px-tall target (checked separately).
const SMALL_TARGETS = `[...document.querySelectorAll('a[href], button, input, select, [tabindex]:not([tabindex="-1"])')]
  .filter((el) => !el.closest('.leaflet-marker-icon, .leaflet-control-attribution, .visually-hidden-focusable')
    && el.id !== 'openNow' && !el.matches('.leaflet-marker-icon'))
  .map((el) => ({ el, box: el.getBoundingClientRect() }))
  .filter(({ el, box }) => box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden'
    && (box.width < 43.5 || box.height < 43.5))
  .map(({ el, box }) => (el.id || el.className || el.tagName) + ' ' + Math.round(box.width) + 'x' + Math.round(box.height))`;

// Phone and desktop windows for the touch-target check
const TARGET_WINDOWS = [{ width: 375, height: 800 }, { width: 1280, height: 900 }];

/** Assert every visible control on the page is at least 44×44 px, at phone and desktop widths. */
async function expectTouchTargets(page, file) {
  for (const { width, height } of TARGET_WINDOWS) {
    await page.setWindowSize(width, height);
    const small = await page.waitFor(SMALL_TARGETS, (list) => list.length === 0);
    assert.deepEqual(small, [], `${file} at ${width}px: controls under 44×44 px`);
  }
}

/* ---------- Map results-list scrolling (desktop) ---------- */

// Where the results list is scrolled, whether the selected button is fully inside both the
// list's visible box and the window, and whether the page itself is scrolled
const LIST_SCROLL_STATE = `(() => {
  const list = document.getElementById('placeList');
  const selected = list.querySelector('.place-btn[aria-current="true"]');
  const box = list.getBoundingClientRect();
  const sel = selected && selected.getBoundingClientRect();
  return {
    selectedId: selected ? selected.dataset.id : null,
    selectedInView: !!sel && sel.top >= box.top && sel.bottom <= box.bottom
      && sel.top >= 0 && sel.bottom <= window.innerHeight,
    listScrolled: list.scrollTop > 0,
    pageAtTop: window.scrollY === 0,
  };
})()`;

// Desktop window sizes for the list checks. In the taller ones the whole sidebar fits in the
// window with the page at the top; 600px is shorter than the sidebar's floor (styles.css).
const MAP_WINDOWS = [
  { width: 1280, height: 900, sidebarFits: true },
  { width: 1366, height: 768, sidebarFits: true },
  { width: 1280, height: 600, sidebarFits: false },
];

/**
 * Wait until the list state matches `expected`, ignoring pageAtTop when `expected` leaves it out
 * (on a short window the page may scroll a little to show the selected place).
 */
async function expectListState(page, expected, message) {
  const pick = (state) => Object.fromEntries(Object.keys(expected).map((k) => [k, state[k]]));
  const actual = await page.waitFor(LIST_SCROLL_STATE, (state) => isDeepStrictEqual(pick(state), expected));
  assert.deepEqual(pick(actual), expected, message);
}

/* ---------- Responsive layout (PH-28) ---------- */

// The ticket's phone, tablet and desktop widths, plus 320px, the narrowest phone still in use.
// `cols` is how many cards share a row in the Dashboard and Dining grids (1 → 2 → 3).
const LAYOUT_WIDTHS = [
  { width: 320, cols: 1, size: 'phone' },
  { width: 375, cols: 1, size: 'phone' },
  { width: 768, cols: 2, size: 'tablet' },
  { width: 1280, cols: 3, size: 'desktop' },
];
const LAYOUT_HEIGHT = 800;

// Every page: whether the page is wider than the window (it scrolls sideways), and whether the
// header's logo and its right-hand button (the menu toggler on phones, else the theme button)
// line up with the left and right edges of the page content
const PAGE_FIT = `(() => {
  const rect = (el) => el.getBoundingClientRect();
  const content = rect(document.querySelector('main').firstElementChild);
  const button = [...document.querySelectorAll('.navbar-toggler, #themeToggle')].find((el) => rect(el).width > 0);
  return {
    sidewaysScroll: document.documentElement.scrollWidth > window.innerWidth,
    headerLinedUp: Math.abs(rect(document.querySelector('.navbar-brand')).left - content.left) < 1
      && Math.abs(rect(button).right - content.right) < 1,
  };
})()`;

// The phone menu: open (with its animation finished), and every link and the theme button inside the window
const NAV_STATE = `(() => {
  const nav = document.getElementById('mainNav');
  return {
    open: nav.classList.contains('show') && !nav.classList.contains('collapsing'),
    inWindow: [...nav.querySelectorAll('.nav-link, #themeToggle')]
      .every((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; }),
    sidewaysScroll: document.documentElement.scrollWidth > window.innerWidth,
  };
})()`;

/** Expression: how many of the elements matching `selector` sit side by side in the first row. */
const firstRowCount = (selector) => `(() => {
  const items = [...document.querySelectorAll(${JSON.stringify(selector)})];
  const top = items.length ? items[0].getBoundingClientRect().top : 0;
  return items.filter((el) => Math.abs(el.getBoundingClientRect().top - top) < 1).length;
})()`;

// Dashboard: the live clock fits inside the greeting box, its digits not cut off
const CLOCK_FITS = `(() => {
  const clock = document.getElementById('clock');
  const c = clock.getBoundingClientRect();
  const hero = clock.closest('.hero-card').getBoundingClientRect();
  return clock.scrollWidth <= clock.clientWidth && c.left >= hero.left && c.right <= hero.right;
})()`;

// Dining: the filter controls stay inside the filter bar, "Open now only" stays on one line,
// the hours table scrolls sideways inside its box, and the caption fits within the visible box
const DINING_FIT = `(() => {
  const bar = document.getElementById('diningFilters').getBoundingClientRect();
  const label = document.querySelector('label[for="openNow"]');
  const wrap = document.querySelector('.hub-table');
  return {
    filtersInside: [...document.querySelectorAll('#diningFilters input, #diningFilters select, #diningFilters label')]
      .every((el) => { const r = el.getBoundingClientRect(); return r.left >= bar.left && r.right <= bar.right; }),
    switchOneLine: label.getBoundingClientRect().height < 1.5 * parseFloat(getComputedStyle(label).lineHeight),
    tableScrolls: wrap.scrollWidth > wrap.clientWidth,
    captionFits: document.getElementById('hoursCaption').getBoundingClientRect().right
      <= wrap.getBoundingClientRect().right,
  };
})()`;

// Campus Map: the map's height, and where the sidebar (search, chips, list) sits relative to it
const MAP_FIT = `(() => {
  const map = document.getElementById('map').getBoundingClientRect();
  const side = document.querySelector('aside.map-sidebar').getBoundingClientRect();
  return {
    mapHeight: Math.round(map.height),
    mapAboveList: map.bottom <= side.top,
    listBesideMap: side.right <= map.left && Math.abs(side.top - map.top) < 1,
  };
})()`;

/**
 * Resize the window to each of LAYOUT_WIDTHS and run `check(page, layout, label)` there, after
 * checking that the page doesn't scroll sideways and the header lines up with the content.
 * On phones it also opens the collapsed menu and checks it fits, then closes it again.
 */
async function checkEachWidth(page, file, check) {
  for (const layout of LAYOUT_WIDTHS) {
    const label = `${file} at ${layout.width}px (${layout.size})`;
    await page.setWindowSize(layout.width, LAYOUT_HEIGHT);
    await page.waitFor('window.innerWidth', (w) => w === layout.width);
    assert.deepEqual(await page.evaluate(PAGE_FIT), { sidewaysScroll: false, headerLinedUp: true },
      `${label}: no sideways scroll, and the header lines up with the page content`);
    if (layout.size === 'phone') {
      await page.evaluate("document.querySelector('.navbar-toggler').click()");
      await expectEventually(page, NAV_STATE, { open: true, inWindow: true, sidewaysScroll: false },
        `${label}: the opened menu fits the window`);
      await page.evaluate("document.querySelector('.navbar-toggler').click()");
      await expectEventually(page, "['show', 'collapsing'].some((c) => document.getElementById('mainNav').classList.contains(c))",
        false, `${label}: the menu closes again`);
    }
    await check(page, layout, label);
  }
}

/* ---------- Edge cases (PH-29) ---------- */

/**
 * An initScript that sets the page's clock (Date) to a local time and holds it there until the
 * test calls window.fakeClock.start(), so the page is in the same state however long it took to
 * load. fakeClock.jump(ms) moves the clock forward at once. Timers (setTimeout) still run on real
 * time, so the page's minute tick fires when the fake clock reaches the next minute.
 * @param {number[]} parts - new Date() arguments: year, month (0-based), day, hours, minutes, seconds, ms
 */
const fakeClock = (parts) => `(() => {
  const RealDate = Date;
  let base = new RealDate(${parts.join(', ')}).getTime();
  let startedAt = null; // real time the clock started running; null while held
  const now = () => base + (startedAt === null ? 0 : RealDate.now() - startedAt);
  function FakeDate(...args) {
    if (!new.target) return new RealDate(now()).toString();
    return args.length === 0 ? new RealDate(now()) : new RealDate(...args);
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = now;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  window.Date = FakeDate;
  window.fakeClock = {
    start: () => { base = now(); startedAt = RealDate.now(); },
    jump: (ms) => { base += ms; },
  };
})();`;

// Hours logic run here in Node, to work out what the pages should show at a fake time
const hoursLogic = loadBrowserScripts(['js/common.js']);

/**
 * Each dining location's pill and next-change text at a local time, keyed by name.
 * @param {object[]} locations - dining.json "locations"
 * @param {number[]} parts - new Date() arguments, as for fakeClock()
 * @returns {Object<string, string>} e.g. { 'Starbucks': 'CLOSED · Opens Monday at 7:30 AM' }
 */
const statusesAt = (locations, parts) => Object.fromEntries(locations.map((loc) => {
  const change = hoursLogic('nextChange')(loc, new Date(...parts));
  return [loc.name, `${change.open ? 'OPEN' : 'CLOSED'} · ${normalizeSpaces(change.text)}`];
}));

/**
 * The "Today: …" line a dining card should show on a day.
 * @param {object} location
 * @param {string} day - 'mon' … 'sun'
 */
const todayLine = (location, day) => {
  const blocks = location.hours[day] || [];
  return `Today: ${blocks.length === 0 ? 'Closed today'
    : blocks.map((b) => `${b.meal} ${normalizeSpaces(hoursLogic('formatHHMM')(b.open))}–${normalizeSpaces(hoursLogic('formatHHMM')(b.close))}`).join(' · ')}`;
};

// Dining page: each card's pill + countdown, and its "Today:" line, keyed by location name
const CARD_STATUSES = `Object.fromEntries([...document.querySelectorAll('#diningCards article[data-id]')].map((a) => [
  a.querySelector('h2').textContent,
  a.querySelector('.status-pill').textContent + ' · ' + a.querySelector('.js-countdown').textContent.replace(/[\\u202f\\u00a0]/g, ' ')]))`;
const CARD_TODAY = `Object.fromEntries([...document.querySelectorAll('#diningCards article[data-id]')].map((a) => [
  a.querySelector('h2').textContent, [...a.querySelectorAll('p')].map((p) => p.textContent).find((t) => t.startsWith('Today:'))]))`;
// Dashboard: each "Dining right now" row's pill + next change, keyed by location name
const ROW_STATUSES = `Object.fromEntries([...document.querySelectorAll('#diningNow .dining-row')].map((li) => [
  li.querySelector('.fw-semibold').textContent,
  li.querySelector('.status-pill').textContent + ' · ' + li.querySelector('.small').textContent.replace(/[\\u202f\\u00a0]/g, ' ')]))`;

// A made-up Open-Meteo forecast, so weather checks never depend on the real service
const FAKE_FORECAST = {
  current: { temperature_2m: 60, weather_code: 1 },
  daily: {
    time: ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'],
    temperature_2m_max: [65, 65, 65, 65, 65], temperature_2m_min: [45, 45, 45, 45, 45], weather_code: [1, 1, 1, 1, 1],
  },
};

// The weather card: loading spinner, forecast shown, Retry button, and whether it is a live region
const WEATHER_STATE = `({
  loading: !!document.querySelector('#weatherBody .spinner-border') && document.getElementById('weatherBody').textContent.includes('Loading weather'),
  loaded: !!document.querySelector('#weatherBody .weather-now'),
  retry: !!document.getElementById('weatherRetry'),
  live: document.getElementById('weatherBody').getAttribute('aria-live'),
})`;

// Ways localStorage can be broken when a page opens, each as an initScript. The three keys are the
// dining favorites, the map's saved spots and the theme; anything unusable must count as "nothing saved".
const STORAGE_KEYS = ['ph-dining-favorites', 'ph-saved-spots', 'ph-theme'];
const setAll = (values) => `(() => { ${STORAGE_KEYS.map((k, i) => `localStorage.setItem('${k}', ${JSON.stringify(values[i])});`).join(' ')} })();`;
const BROKEN_STORAGE = [
  { name: 'cleared', script: 'localStorage.clear();' },
  { name: 'not valid JSON', script: setAll(['{not json', '[oops', 'dark']) },
  { name: 'wrong types', script: setAll(['{"pitts":true}', '"library"', '42']) },
  { name: 'junk inside the arrays', script: setAll(['[null,7,{"id":"pitts"},"hill-grill","no-such-place"]', '[null,["x"],5,"no-such-place"]', '["dark"]']), favorite: 'hill-grill' },
  // Like Safari with "Block all cookies": every read and write throws
  { name: 'blocked', script: "Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new DOMException('blocked (test)', 'SecurityError'); };", blocked: true },
];

/** Read a localStorage key in the page, or 'blocked' when storage throws. */
const storedValue = (key) => `(() => { try { return localStorage.getItem('${key}'); } catch { return 'blocked'; } })()`;

/* ---------- The tests ---------- */

const chromePath = findChrome();
const skip = !chromePath && !process.env.CI
  ? 'Chrome not found (set CHROME_PATH to run the browser smoke test)'
  : false;

test('pages render in headless Chrome without errors', { skip, timeout: 360000 }, async (t) => {
  assert.ok(chromePath, 'Chrome is required in CI; set CHROME_PATH');
  const dining = readJSON('data/dining.json');
  const places = readJSON('data/locations.json').places;

  // Everything that can keep Node's event loop alive is created inside the try, so the
  // finally always cleans up, even when Chrome fails to start or to connect.
  let server = null;
  let chrome = null;
  let cdp = null;
  try {
    server = await startServer();
    const origin = `http://127.0.0.1:${server.address().port}`;
    chrome = launchChrome(chromePath);
    cdp = await connect(await chrome.wsUrl);

    /** Run one page's checks as a subtest (with CDN retries, see checkPage). */
    const checkSubtest = (name, file, checks, options) => t.test(name, (st) => checkPage(st, cdp, origin, file, checks, options));

    await checkSubtest('index.html: clock, dining-now list, saved spots empty state, logo', 'index.html', async (page) => {
      const clock = await page.waitFor("document.getElementById('clock').textContent", (v) => v !== '--:--:--');
      assert.notEqual(clock, '--:--:--', 'the clock should be ticking');
      await expectEventually(page, "document.querySelectorAll('#diningNow li').length", dining.locations.length,
        'one "Dining right now" row per location');
      // The Chrome profile is new for each run, so nothing is saved yet
      await expectEventually(page, SAVED_CARD, { links: [], text: SAVED_EMPTY_TEXT },
        '"My saved spots" shows the empty state when nothing is saved');
      await expectEventually(page, LOGO_STATE, LOGO_OK, 'the header logo loads (alt="") and the favicon is linked');
    });

    await checkSubtest('dining.html: one card per location, weekly table filled, photos only where there are photos', 'dining.html', async (page) => {
      await expectEventually(page, LOGO_STATE, LOGO_OK, 'the header logo loads (alt="") and the favicon is linked');
      await expectEventually(page, "document.querySelectorAll('#diningCards article').length",
        dining.locations.length, 'one card per location in dining.json');
      // A location without a photo gets no empty placeholder frame; one with a photo shows it with its alt text
      // (a photo file that is missing fails the test as an HTTP 404)
      assert.deepEqual(await page.evaluate(CARD_PHOTOS),
        dining.locations.filter((l) => l.image).map((l) => ({ id: l.id, alt: l.alt })),
        'a photo frame on exactly the cards whose location has a photo, each with its alt text');
      const rows = await page.waitFor("document.querySelectorAll('#hoursBody tr').length", (n) => n > 0);
      assert.ok(rows > 0, 'weekly hours table should have rows');
      await expectEventually(page, "document.querySelectorAll('#diningCards .status-pill').length",
        dining.locations.length, 'every card shows an OPEN/CLOSED pill');
    });

    await checkSubtest('dining.html: search, meal filter, open now, and Clear filters', 'dining.html', async (page) => {
      const { locations } = dining;
      const total = locations.length;
      const allIds = locations.map((l) => l.id);
      await expectEventually(page, CARD_IDS, allIds, 'every card shows before filtering');
      const meals = await page.evaluate(
        "[...document.getElementById('mealFilter').options].map((o) => o.value).filter(Boolean)");
      assert.ok(meals.length > 0, 'the meal <select> has options');

      // Search narrows the cards by name and by kind, ignoring case
      for (const field of ['name', 'kind']) {
        const search = pickSearchWord(locations, field);
        assert.ok(search, `dining.json needs a ${field} word that matches some locations but not all`);
        const typed = search.word.toUpperCase();
        await typeSearch(page, typed);
        await expectEventually(page, CARD_IDS, search.ids,
          `searching "${typed}" (a ${field} word) shows only matching cards`);
        await expectEventually(page, FILTER_NOTE, noteFor(search.ids.length, total), '#filterNote gives the count');
      }

      // A search with no matches shows the empty state with a Clear filters button
      await typeSearch(page, 'zzzz no such place');
      await expectEventually(page, CARD_IDS, [], 'no cards for a search with no matches');
      await expectEventually(page, "!!document.querySelector('#diningCards #clearFilters')", true,
        'the empty state offers Clear filters');
      await expectEventually(page, FILTER_NOTE, noteFor(0, total), '#filterNote says 0 match');

      // Set the other two controls too, so Clear has to reset all three
      await chooseMeal(page, meals[0]);
      await page.evaluate("document.getElementById('openNow').click()");

      // Clear filters brings every card back, resets the controls, and returns focus to Search
      await page.evaluate("document.getElementById('clearFilters').click()");
      await expectEventually(page, CARD_IDS, allIds, 'Clear filters shows every card again');
      assert.deepEqual(await page.evaluate(`({
        search: document.getElementById('diningSearch').value,
        meal: document.getElementById('mealFilter').value,
        openNow: document.getElementById('openNow').checked,
        focus: document.activeElement && document.activeElement.id,
      })`), { search: '', meal: '', openNow: false, focus: 'diningSearch' },
      'Clear filters resets search, meal, and open now, and focuses Search');
      await expectEventually(page, FILTER_NOTE, noteFor(total, total), '#filterNote says all are shown');

      // The meal filter keeps locations that serve that meal today (the browser's today)
      for (const meal of meals) {
        const day = await chooseMeal(page, meal);
        const expected = locations.filter((l) => (l.hours[day] || []).some((b) => b.meal === meal)).map((l) => l.id);
        await expectEventually(page, CARD_IDS, expected, `meal "${meal}" on ${day} shows the places serving it today`);
        await expectEventually(page, FILTER_NOTE, noteFor(expected.length, total), `#filterNote count for "${meal}"`);
      }
      await chooseMeal(page, '');
      await expectEventually(page, CARD_IDS, allIds, '"All meals" shows every card');

      // Open now keeps the places open at this moment. The expected set is worked out in the
      // same step as the click (with the page's isOpenNow, which common.test.js covers), so a
      // place opening or closing while the test runs can't make the two disagree.
      const openIds = await page.evaluate(`(() => {
        document.getElementById('openNow').click();
        const now = new Date();
        return ${JSON.stringify(locations)}.filter((l) => isOpenNow(l, now).open).map((l) => l.id);
      })()`);
      await expectEventually(page, CARD_IDS, openIds, '"Open now only" shows exactly the places open now');
      await expectEventually(page, FILTER_NOTE, noteFor(openIds.length, total), '#filterNote count for open now');
    });

    await checkSubtest('map.html: map, one pin and one list entry per place, detail photo only where there is one', 'map.html', async (page) => {
      await expectEventually(page, LOGO_STATE, LOGO_OK, 'the header logo loads (alt="") and the favicon is linked');
      await expectEventually(page, "document.querySelectorAll('#placeList .place-btn').length",
        places.length, 'one result button per place');
      await expectEventually(page, "document.querySelectorAll('#map .leaflet-marker-icon').length",
        places.length, 'one map pin per place');
      await expectEventually(page, "document.getElementById('resultCount').textContent", String(places.length));

      // The detail panel's photo frame: hidden until a place is picked, then shown only for a
      // place with a photo (with its alt text), never as an empty placeholder box
      expectDetailPhoto(await page.evaluate(DETAIL_PHOTO), null, 'before a place is picked');
      for (const place of places) {
        await clickPlace(page, place.id);
        expectDetailPhoto(await page.evaluate(DETAIL_PHOTO), place, place.name);
      }
    });

    await checkSubtest('map.html: a detail photo loads beside the text and stays out of the live region', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      assert.deepEqual(await page.evaluate(DETAIL_LIVE), { photo: false, credit: false, name: true, saveSpot: true },
        'the name, details and Save spot are announced; the photo and its credit are not (the alt would come first)');
      const withPhoto = places.find((p) => p.image);
      if (!withPhoto) return; // no place has a photo yet, so there is no layout to check
      // Desktop, then a phone, where the panel sits above the results list
      for (const [width, height] of [[1280, 900], [390, 844]]) {
        await page.setWindowSize(width, height);
        await clickPlace(page, withPhoto.id);
        const layout = await page.waitFor(DETAIL_LAYOUT, (l) => l.loaded);
        assert.ok(layout.loaded, `${width}px: the ${withPhoto.name} photo loads`);
        assert.ok(layout.besideText, `${width}px: the photo sits beside the text, not above it`);
        assert.ok(layout.creditBelowRow, `${width}px: the credit line runs below the photo and text, full width`);
        // No taller than the text beside it, so the photo itself adds no height to the panel
        assert.ok(layout.notTallerThanText, `${width}px: the photo is no taller than the text beside it`);
      }
      await expectReadable(page, '#detailCredit, #detailCredit a', 'photo credit and its links (light)');

      // Below lg the detail panel sits above the results list, and its height changes from place
      // to place (photo and credit, longer descriptions). A tapped list button must stay where
      // it was on screen, not move under the user's finger.
      const withoutPhoto = places.filter((p) => !p.image).map((p) => p.id);
      const sequence = [withoutPhoto[0], withPhoto.id, withoutPhoto[1], withPhoto.id, withoutPhoto[2]];
      for (const [width, height] of [[390, 844], [768, 900]]) {
        await page.setWindowSize(width, height);
        for (const id of sequence) {
          const move = await clickAndMeasureMove(page, id);
          assert.deepEqual(move, { now: 0, later: 0 }, `${width}px: tapping ${id} leaves its list button in place`);
        }
      }
      await page.setWindowSize(1280, 900);
    });

    await checkSubtest('map.html: search + category chips filter the list and pins together, Clear filters', 'map.html', async (page) => {
      const total = places.length;
      const allIds = places.map((p) => p.id);
      const idByName = new Map(places.map((p) => [p.name, p.id]));
      const pinIds = async () => (await page.evaluate(PIN_TITLES)).map((t) => idByName.get(t) ?? t).sort();
      await expectEventually(page, LIST_IDS, allIds, 'every place is listed before filtering');
      assert.deepEqual(await page.evaluate(PRESSED_CHIPS), ['All'], '"All" is pressed by default');
      const categories = await page.evaluate("[...document.querySelectorAll('#categoryChips .chip')].map((c) => c.dataset.category)");

      // Searches drawn from each field of the data (so they keep working when locations.json changes),
      // plus no search and a search that matches nothing
      const queries = ['',
        searchWord(places, ['name', 'area', 'description']).toUpperCase(),
        searchWord(places, ['area', 'name', 'description'], 1),
        searchWord(places, ['description', 'name', 'area'], 2),
        'zzzz no such place'];

      // Done when: list and pins always show the same set, for every combination of search + category
      for (const category of categories) {
        await clickChip(page, category);
        for (const query of queries) {
          await typePlaceSearch(page, query);
          const expected = expectedPlaces(places, query, category);
          const label = `"${query}" + ${category}`;
          await expectEventually(page, LIST_IDS, expected, `${label}: the list shows the matching places`);
          assert.deepEqual(await pinIds(), [...expected].sort(), `${label}: the pins match the list`);
          assert.deepEqual(await page.evaluate(PRESSED_CHIPS), [category], `${label}: only the "${category}" chip is pressed`);
          assert.equal(await page.evaluate("document.getElementById('resultCount').textContent"),
            String(expected.length), `${label}: Results (n) count`);
          await expectEventually(page, MAP_NOTE, mapNoteFor(expected.length, total), `${label}: #filterNote count`);
          assert.equal(await page.evaluate("!!document.querySelector('#placeList #clearFilters')"), expected.length === 0,
            `${label}: the empty state (with Clear filters) shows only when nothing matches`);
        }
      }

      // Clear filters resets search + chip, brings every place back, and focuses Search
      await clickChip(page, categories[1]);
      await typePlaceSearch(page, 'zzzz no such place');
      await expectEventually(page, "!!document.querySelector('#placeList #clearFilters')", true, 'empty state shown');
      await page.evaluate("document.getElementById('clearFilters').click()");
      await expectEventually(page, LIST_IDS, allIds, 'Clear filters lists every place again');
      assert.deepEqual(await pinIds(), [...allIds].sort(), 'Clear filters shows every pin again');
      assert.deepEqual(await page.evaluate(`({
        search: document.getElementById('placeSearch').value,
        pressed: ${PRESSED_CHIPS},
        focus: document.activeElement && document.activeElement.id,
      })`), { search: '', pressed: ['All'], focus: 'placeSearch' },
      'Clear filters empties Search, presses "All", and focuses Search');
      await expectEventually(page, MAP_NOTE, mapNoteFor(total, total), '#filterNote says all are shown');

      // A selected place that stays visible stays selected
      const chosen = places[0];
      await clickPlace(page, chosen.id);
      await clickChip(page, chosen.category);
      await expectEventually(page, LIST_IDS, expectedPlaces(places, '', chosen.category), 'filtered to its category');
      assert.deepEqual(await page.evaluate(DETAIL_STATE),
        { name: chosen.name, directionsDisabled: false, currentListIds: [chosen.id], activePins: 1 },
        'a selected place that still matches keeps its detail panel and highlights');

      // A selected place that gets filtered out clears the detail panel
      const other = categories.find((c) => c !== 'All' && c !== chosen.category);
      await clickChip(page, other);
      await expectEventually(page, LIST_IDS, expectedPlaces(places, '', other), `filtered to ${other}`);
      assert.deepEqual(await page.evaluate(DETAIL_STATE),
        { name: 'Select a place', directionsDisabled: true, currentListIds: [], activePins: 0 },
        'filtering out the selected place clears the detail panel and its highlight');

      // ...and it is not still highlighted when it comes back
      await clickChip(page, 'All');
      await expectEventually(page, LIST_IDS, allIds, '"All" lists every place');
      assert.deepEqual((await page.evaluate(DETAIL_STATE)).currentListIds, [], 'no stale highlight after it reappears');
    });

    // Leaflet ignores a new view while a zoom animation (~250 ms) runs, so a filter change
    // during one must be held and applied afterwards, or listed pins end up off screen.
    await checkSubtest('map.html: quick back-to-back filter changes keep every listed pin in view', 'map.html', async (page) => {
      const allIds = places.map((p) => p.id);
      await expectEventually(page, LIST_IDS, allIds, 'every place is listed before filtering');
      const categories = (await page.evaluate("[...document.querySelectorAll('#categoryChips .chip')].map((c) => c.dataset.category)"))
        .filter((c) => c !== 'All');
      const [firstCategory] = categories;
      const word = searchWord(places, ['name', 'area', 'description']).toLowerCase();
      const prefixes = [1, 2, 3, 4].map((n) => word.slice(0, n));
      const first = places[0];
      const elsewhere = categories.find((c) => c !== first.category);

      // Each sequence ends with every place listed, so every pin should end up on the map
      const sequences = [
        ...categories.map((c) => [`${c}, then All 80 ms later`, [[0, 'chip', c], [80, 'chip', 'All']]]),
        [`${firstCategory}, then All in the same task`, [[0, 'chip', firstCategory], [0, 'chip', 'All']]],
        [`${firstCategory}, then All 150 ms later`, [[0, 'chip', firstCategory], [150, 'chip', 'All']]],
        [`type "${prefixes[3]}" a letter at a time, then erase it, 80 ms per step`,
          [...prefixes, ...prefixes.slice(0, -1).reverse(), ''].map((text, i) => [i === 0 ? 0 : 80, 'type', text])],
        [`select ${first.name}, ${elsewhere} 50 ms later, then All 50 ms later`,
          [[0, 'place', first.id], [50, 'chip', elsewhere], [50, 'chip', 'All']]],
      ];
      for (const [label, steps] of sequences) {
        await waitForMapToSettle(page);
        await runSteps(page, steps);
        await expectEventually(page, LIST_IDS, allIds, `${label}: every place is listed`);
        await waitForMapToSettle(page);
        assert.deepEqual(await offScreenIds(page, places), [], `${label}: every listed place's pin is inside map.getBounds()`);
      }

      // A fit still waiting for a zoom to end must not undo a place chosen after it:
      // the map should end up on the chosen place (flyTo), not fitted to the filter
      const chosen = places.find((p) => p.category !== firstCategory) ?? first;
      await waitForMapToSettle(page);
      await runSteps(page, [[0, 'chip', firstCategory], [50, 'chip', 'All'], [50, 'place', chosen.id]]);
      await waitForMapToSettle(page);
      const metersOff = await page.evaluate(`map.getCenter().distanceTo([${chosen.lat}, ${chosen.lng}])`);
      assert.ok(metersOff < 1, `the map stays on ${chosen.name} after it is chosen (center is ${Math.round(metersOff)} m away)`);
      assert.equal((await page.evaluate(DETAIL_STATE)).name, chosen.name, `${chosen.name} is still selected`);

      // The cases below start from the all-places fit (zoom 16 at this window size), so the
      // next chip is a zoom, not a pan. Fitting a smaller set first makes "All" a real refit.
      const target = [...categories].reverse().find((c) => c !== first.category);
      const targetPlaces = places.filter((p) => p.category === target);
      const startFromAllFit = async () => {
        await runSteps(page, [[0, 'chip', target]]);
        await waitForMapToSettle(page);
        await runSteps(page, [[0, 'chip', 'All']]);
        await waitForMapToSettle(page);
      };

      // A pin click doesn't move the map, so it must not drop a fit held for a zoom
      const pinned = places.find((p) => p.category !== firstCategory) ?? first;
      await startFromAllFit();
      await runSteps(page, [[0, 'chip', firstCategory], [50, 'chip', 'All'], [50, 'pin', pinned.name]]);
      await waitForMapToSettle(page);
      assert.deepEqual(await offScreenIds(page, places), [],
        `${firstCategory}, All, then the ${pinned.name} pin within 100 ms: every listed pin is in view`);
      assert.equal((await page.evaluate(DETAIL_STATE)).name, pinned.name, `${pinned.name} is selected after its pin is clicked`);

      // A filter change during a flyTo whose fit equals the view from before the flight:
      // Leaflet ends that zoom inside its own zoomanim handler, so a map.js that tracked
      // zooms with zoomanim/zoomend got stuck "zooming" and never fitted again. Afterwards
      // a chip must still zoom the map to its places.
      const sameViewCases = [
        // The review's case: "ca" matches the places at the edges of the all-places view
        [`select ${first.name}, type "ca" 200 ms later, clear the search`,
          [[[0, 'place', first.id], [200, 'type', 'ca']], [[0, 'type', '']]]],
        // The same thing without depending on the data: the latest fit is to every place
        [`select ${first.name}, then ${firstCategory} and All in one task 200 ms later`,
          [[[0, 'place', first.id], [200, 'chip', firstCategory], [0, 'chip', 'All']]]],
      ];
      for (const [label, batches] of sameViewCases) {
        await startFromAllFit(); // so the fit during the flight equals the view before it
        for (const steps of batches) {
          await runSteps(page, steps);
          await waitForMapToSettle(page);
        }
        await runSteps(page, [[0, 'chip', target]]);
        await expectEventually(page, LIST_IDS, targetPlaces.map((p) => p.id), `${label}, then ${target}: listed`);
        await waitForMapToSettle(page);
        const gap = await fitGap(page, targetPlaces);
        assert.ok(gap.zoom === gap.expectedZoom && gap.metersOff < 5,
          `${label}, then ${target}: the map zooms to ${target} (zoom ${gap.zoom}, expected ${gap.expectedZoom}; `
          + `center ${gap.metersOff} m from its places)`);
      }
    });

    // PH-25: on desktop the sidebar ends inside the window and the results list scrolls inside
    // it, so the map stays in view. Selecting a place by its pin scrolls the list to it, and the
    // entry must be visible in the window too, not just inside the list's box. On a tall window
    // the page never moves; on a short one it may scroll a little to show the entry.
    await checkSubtest('map.html: on desktop the list scrolls on its own; a pin shows its entry in the list and the window', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      const last = places[places.length - 1];
      for (const { width, height, sidebarFits } of MAP_WINDOWS) {
        const size = `${width}×${height}`;
        await page.setWindowSize(width, height);
        // Start each size from the top of the page and the list, with nothing selected in view
        await page.evaluate(`(() => {
          window.scrollTo({ top: 0, behavior: 'instant' });
          document.getElementById('placeList').scrollTop = 0;
        })()`);
        const layout = await page.waitFor(`(() => {
          const list = document.getElementById('placeList');
          return { desktop: window.innerWidth >= 992, height: window.innerHeight,
            sidebarFits: list.closest('aside').getBoundingClientRect().bottom <= window.innerHeight,
            listScrolls: list.scrollHeight > list.clientHeight };
        })()`, (l) => l.height === height);
        assert.deepEqual(layout, { desktop: true, height, sidebarFits, listScrolls: true },
          `${size}: the list scrolls inside the sidebar${sidebarFits ? ', which ends inside the window' : ''}`);

        const pageStays = sidebarFits ? { pageAtTop: true } : {};
        await runSteps(page, [[0, 'pin', last.name]]);
        await expectListState(page,
          { selectedId: last.id, selectedInView: true, listScrolled: true, ...pageStays },
          `${size}: the ${last.name} pin scrolls the list down to its entry, in view in the window`);

        await runSteps(page, [[0, 'pin', places[0].name]]);
        await expectListState(page,
          { selectedId: places[0].id, selectedInView: true, listScrolled: false, ...pageStays },
          `${size}: the ${places[0].name} pin scrolls the list back up to its entry`);
      }
      await page.setWindowSize(1280, 900);

      // The red Save spot button (enabled now) and the red active nav link, in the light theme
      await expectReadable(page, '#saveSpot, .nav-link, .navbar-brand', 'Save spot, nav links and brand name (light)');
    });

    // A ?spot= link to the last place (the Dashboard's saved-spot links) selects it the same way:
    // its entry is in view in the list and in the window, and on a tall window the page stays put
    await checkSubtest('map.html?spot=: a late place is in view in the list and the window', `map.html?spot=${encodeURIComponent(places[places.length - 1].id)}`, async (page) => {
      await expectListState(page,
        { selectedId: places[places.length - 1].id, selectedInView: true, listScrolled: true, pageAtTop: true },
        '?spot= scrolls the list to the place; the page stays at the top');
    });

    // Save spot follows the selected place and saves its id; Directions goes to its lat/lng.
    // The Chrome profile is new for each run, so nothing is saved yet.
    const [spot, other] = places;
    const otherCategory = places.find((p) => p.category !== spot.category).category;
    await checkSubtest('map.html: Save spot toggles and follows the selection; Directions points at the place', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: true, pressed: 'false', text: 'Save spot', stored: [], href: '#', newTab: true },
        'nothing selected: Save spot and Directions are disabled');

      await clickPlace(page, spot.id);
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: false, pressed: 'false', text: 'Save spot', stored: [], href: osmDirections(spot), newTab: true },
        `${spot.name} selected: Save spot is enabled, Directions goes to its coordinates in a new tab`);

      await page.evaluate("document.getElementById('saveSpot').click()");
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: false, pressed: 'true', text: 'Saved', stored: [spot.id], href: osmDirections(spot), newTab: true },
        'Save spot: pressed, says "Saved", and stores the id');

      await clickPlace(page, other.id);
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: false, pressed: 'false', text: 'Save spot', stored: [spot.id], href: osmDirections(other), newTab: true },
        `${other.name} (not saved) selected: the button shows its state, not ${spot.name}'s`);

      await clickPlace(page, spot.id);
      assert.equal((await page.evaluate(SAVE_STATE)).text, 'Saved', `back to ${spot.name}: "Saved" again`);

      // Filtering out the selected place deselects it, so Save spot is disabled again
      await clickChip(page, otherCategory);
      await expectEventually(page, LIST_IDS, expectedPlaces(places, '', otherCategory), `filtered to ${otherCategory}`);
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: true, pressed: 'false', text: 'Save spot', stored: [spot.id], href: '#', newTab: true },
        'the selected place filtered out: Save spot disabled, the saved id is kept');
    });

    // A new tab is a fresh page load on the same origin, i.e. the same localStorage
    await checkSubtest('map.html: a saved spot is still saved after a reload, and can be un-saved', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      await clickPlace(page, spot.id);
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: false, pressed: 'true', text: 'Saved', stored: [spot.id], href: osmDirections(spot), newTab: true },
        `${spot.name} is still saved after a reload`);
      await page.evaluate("document.getElementById('saveSpot').click()");
      assert.deepEqual(await page.evaluate(SAVE_STATE),
        { disabled: false, pressed: 'false', text: 'Save spot', stored: [], href: osmDirections(spot), newTab: true },
        'clicking again un-saves it and removes the id');
    });

    // Done when (PH-23): a spot saved on the map shows on the Dashboard, and its link opens
    // the map on that spot. An id that is no longer in locations.json is left out.
    await checkSubtest('map.html: save a spot for the Dashboard', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      await clickPlace(page, other.id);
      await page.evaluate("document.getElementById('saveSpot').click()");
      assert.deepEqual((await page.evaluate(SAVE_STATE)).stored, [other.id], `${other.name} is saved`);
      // A place that was saved once but has since been removed from locations.json
      await page.evaluate(`localStorage.setItem('ph-saved-spots', JSON.stringify([${JSON.stringify(other.id)}, 'no-such-place']))`);
    });

    await checkSubtest('index.html: "My saved spots" lists the saved place, linking to the map', 'index.html', async (page) => {
      await expectEventually(page, SAVED_CARD,
        { links: [{ href: `map.html?spot=${other.id}`, name: other.name, category: other.category }], text: null },
        `${other.name} is listed with its category and a map link; the unknown id is ignored`);
    });

    await checkSubtest('map.html?spot=: opens the map with that place selected', `map.html?spot=${other.id}`, async (page) => {
      await expectEventually(page, `(${DETAIL_STATE}).name`, other.name, `${other.name} fills the detail panel`);
      assert.deepEqual(await page.evaluate(DETAIL_STATE),
        { name: other.name, directionsDisabled: false, currentListIds: [other.id], activePins: 1 },
        'its list item and pin are highlighted');
      assert.equal((await page.evaluate(SAVE_STATE)).pressed, 'true', 'Save spot shows it is saved');
      await waitForMapToSettle(page);
      const metersOff = await page.evaluate(`map.getCenter().distanceTo([${other.lat}, ${other.lng}])`);
      assert.ok(metersOff < 1, `the map is centered on ${other.name} (${Math.round(metersOff)} m away)`);
    });

    // Back can restore the Dashboard from the back/forward cache without reloading it,
    // so the card must refresh on "pageshow", not only on DOMContentLoaded
    await checkSubtest('index.html: "My saved spots" is up to date after Back from the map', 'index.html', async (page) => {
      await expectEventually(page, `${SAVED_CARD}.links.length`, 1, `${other.name} is listed`);
      await page.evaluate('window.notReloaded = true'); // survives only a bfcache restore
      await navigate(page, "location.href = 'map.html'", 'map.html');
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      await clickPlace(page, other.id);
      await page.evaluate("document.getElementById('saveSpot').click()"); // un-save it
      await navigate(page, 'history.back()', 'index.html');
      if (!(await page.evaluate('window.notReloaded === true'))) {
        t.diagnostic('Back reloaded the Dashboard instead of restoring it from the bfcache');
      }
      await expectEventually(page, SAVED_CARD, { links: [], text: SAVED_EMPTY_TEXT },
        `after un-saving ${other.name} on the map, Back shows the empty state`);
    });

    // Responsive layout (PH-28): at phone, tablet and desktop widths no page scrolls sideways,
    // the header lines up with the content, and each page takes the shape of its wireframe
    await checkSubtest('index.html: phone, tablet and desktop layouts', 'index.html', async (page) => {
      await expectEventually(page, "document.querySelectorAll('#diningNow .dining-row').length",
        dining.locations.length, '"Dining right now" filled');
      await page.waitFor("document.getElementById('clock').textContent", (v) => v !== '--:--:--');
      await checkEachWidth(page, 'index.html', async (p, { cols }, label) => {
        assert.equal(await p.evaluate(firstRowCount('main .row > div')), cols, `${label}: ${cols} card(s) per row`);
        assert.equal(await p.evaluate(CLOCK_FITS), true, `${label}: the clock fits inside the greeting box`);
      });
    });

    await checkSubtest('dining.html: phone, tablet and desktop layouts', 'dining.html', async (page) => {
      await expectEventually(page, "document.querySelectorAll('#diningCards article').length",
        dining.locations.length, 'cards rendered');
      await page.waitFor("document.querySelectorAll('#hoursBody tr').length", (n) => n > 0);
      await checkEachWidth(page, 'dining.html', async (p, { cols, size }, label) => {
        const shown = Math.min(cols, dining.locations.length);
        assert.equal(await p.evaluate(firstRowCount('#diningCards > div')), shown, `${label}: ${shown} card(s) per row`);
        // The table is 560px at least, so it only scrolls when the window is narrower than that
        assert.deepEqual(await p.evaluate(DINING_FIT),
          { filtersInside: true, switchOneLine: true, tableScrolls: size === 'phone', captionFits: true },
          `${label}: the filter bar wraps cleanly${size === 'phone' ? ' and the hours table scrolls sideways inside its box' : ''}`);
      });
    });

    await checkSubtest('map.html: phone, tablet and desktop layouts', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      await checkEachWidth(page, 'map.html', async (p, { size }, label) => {
        const fit = await p.evaluate(MAP_FIT);
        if (size === 'desktop') {
          assert.deepEqual(fit, { mapHeight: 560, mapAboveList: false, listBesideMap: true },
            `${label}: the sidebar sits beside the full-height map`);
        } else if (size === 'tablet') {
          assert.ok(fit.mapAboveList && !fit.listBesideMap && fit.mapHeight >= 300 && fit.mapHeight <= 440,
            `${label}: the map is above the list, between 300 and 440px tall (${JSON.stringify(fit)})`);
        } else {
          assert.deepEqual(fit, { mapHeight: 300, mapAboveList: true, listBesideMap: false },
            `${label}: the map is above the list and 300px tall, as in the mobile wireframe`);
        }
      });
    });
    // Dark mode (PH-24). Runs last, so every check above ran in the default light theme.
    // A fresh Chrome profile has no saved choice, and headless Chrome reports a light OS.
    await checkSubtest('index.html: the dark-mode toggle switches the theme and saves the choice', 'index.html', async (page) => {
      assert.deepEqual(await page.evaluate(THEME_STATE), { theme: 'light', pressed: 'false', icon: 'bi-moon', stored: null },
        'first visit with a light OS: light theme, toggle not pressed, moon icon');
      await page.evaluate("document.getElementById('themeToggle').click()");
      assert.deepEqual(await page.evaluate(THEME_STATE), DARK_STATE, 'after a click: dark, pressed, sun icon, saved');
      await expectEventually(page, "document.querySelectorAll('#diningNow .status-pill').length",
        dining.locations.length, 'one OPEN/CLOSED pill per "Dining right now" row');
      await expectReadable(page, '.btn-outline-hub, #themeToggle, .nav-link, .navbar-brand, #diningNow .status-pill', 'Dashboard');
    });

    // Each page below is a new tab, i.e. a fresh load that has to pick up the saved choice
    await checkSubtest('dining.html: opens dark; cards, stars, pills and Clear filters stay readable', 'dining.html', async (page) => {
      assert.deepEqual(await page.evaluate(THEME_STATE), DARK_STATE, 'the saved dark theme carries over');
      await expectEventually(page, "document.querySelectorAll('#diningCards .status-pill').length",
        dining.locations.length, 'cards rendered');
      await expectReadable(page, '.fav-btn', 'favorite stars');
      await expectReadable(page, '.status-pill', 'OPEN/CLOSED pills');
      await expectReadable(page, '#hoursBody td, #hoursBody th', 'weekly hours table');
      await typeSearch(page, 'zzzz no such place');
      await expectEventually(page, "!!document.getElementById('clearFilters')", true, 'empty state shown');
      await expectReadable(page, '#clearFilters', 'Clear filters');
    });

    await checkSubtest('map.html: opens dark; Save spot, Directions, chips and Clear filters stay readable', 'map.html', async (page) => {
      assert.deepEqual(await page.evaluate(THEME_STATE), DARK_STATE, 'the saved dark theme carries over');
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      await clickPlace(page, spot.id); // enables Save spot and Directions
      await expectReadable(page, '#saveSpot, #directions', 'Save spot and Directions');
      const withPhoto = places.find((p) => p.image);
      if (withPhoto) {
        await clickPlace(page, withPhoto.id);
        await expectReadable(page, '#detailCredit, #detailCredit a', 'photo credit and its links');
      }
      await expectReadable(page, '.chip, .place-btn', 'category chips and result list');
      await typePlaceSearch(page, 'zzzz no such place');
      await expectEventually(page, "!!document.getElementById('clearFilters')", true, 'empty state shown');
      await expectReadable(page, '#clearFilters', 'Clear filters');

      // Toggling back is saved too
      await page.evaluate("document.getElementById('themeToggle').click()");
      assert.deepEqual(await page.evaluate(THEME_STATE), { theme: 'light', pressed: 'false', icon: 'bi-moon', stored: '"light"' },
        'clicking again: light, not pressed, moon icon, saved');
    });

    // Accessibility (PH-27). After the dark-mode checks, which leave the saved theme on light.
    for (const file of ['index.html', 'dining.html', 'map.html']) {
      await checkSubtest(`${file}: skip link first, focus ring on, 44px touch targets`, file, async (page) => {
        // Let the page fill in (cards, list, map controls) so the targets checked are all there
        await page.waitFor("document.querySelectorAll('#diningNow li .status-pill, #diningCards article, #placeList .place-btn').length", (n) => n > 0);
        await page.press('Tab');
        assert.deepEqual(await page.evaluate(FOCUSED), { id: 'a.visually-hidden-focusable', ring: true, inMain: false },
          'the first Tab lands on the skip link, with the focus ring');
        assert.equal(await page.evaluate('document.activeElement.textContent'), 'Skip to main content');
        await page.press('Enter');
        await expectEventually(page, 'location.hash', '#main', 'Enter on the skip link jumps to <main>');
        await page.press('Tab');
        const next = await page.evaluate(FOCUSED);
        assert.ok(next.inMain && next.ring, `the next Tab goes to a control inside <main> and shows the ring (${JSON.stringify(next)})`);

        await expectTouchTargets(page, file);
        if (file === 'dining.html') {
          // The label's tap area reaches 21px above and below its middle (44px in all), and
          // tapping there toggles the switch
          const hits = await page.evaluate(`(() => {
            const label = document.querySelector('label[for="openNow"]');
            const box = label.getBoundingClientRect();
            const x = box.left + box.width / 2;
            const middle = box.top + box.height / 2;
            return [middle - 21, middle + 21].map((y) => document.elementFromPoint(x, y) === label);
          })()`);
          assert.deepEqual(hits, [true, true], 'the "Open now only" label is a 44px-tall tap target');
          await page.evaluate(`(() => {
            const box = document.querySelector('label[for="openNow"]').getBoundingClientRect();
            document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2 - 21).click();
          })()`);
          assert.equal(await page.evaluate("document.getElementById('openNow').checked"), true,
            'tapping the top edge of that area turns "Open now only" on');
        }
      });
    }

    await checkSubtest('index.html: after Retry, focus stays in the weather card', 'index.html', async (page) => {
      // FAKE_WEATHER fails the page's own load-time request, so the card opens on the error state
      await expectEventually(page, "!!document.getElementById('weatherRetry')", true, 'the weather card shows Retry');
      await page.evaluate("document.getElementById('weatherRetry').focus()");
      await page.press('Enter');
      await expectEventually(page, '(' + FOCUSED + ').id', 'weatherRetry',
        'Retry fails again: focus moves onto the new Retry button, not the top of the page');
      // Now answer with a made-up forecast, so the check doesn't depend on Open-Meteo being up
      await page.evaluate(`(() => {
        const days = 5;
        window.weatherReply = { current: { temperature_2m: 60, weather_code: 1 }, daily: {
          time: Array.from({ length: days }, (_, i) => \`2026-01-0\${i + 1}\`),
          temperature_2m_max: Array(days).fill(65), temperature_2m_min: Array(days).fill(45), weather_code: Array(days).fill(1) } };
      })()`);
      await page.press(' ');
      await expectEventually(page, "!!document.querySelector('#weatherBody .weather-now')", true, 'the weather loads');
      assert.equal((await page.evaluate(FOCUSED)).id, 'weatherTitle', 'Retry works: focus rests on the card heading');
    }, { initScript: FAKE_WEATHER });

    await checkSubtest('map.html: pins are named buttons that answer Enter and Space', 'map.html', async (page) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
      const pins = await page.evaluate(`[...document.querySelectorAll('#map .leaflet-marker-icon')].map((pin) => ({
        role: pin.getAttribute('role'), title: pin.title, tabIndex: pin.tabIndex,
        numberHidden: pin.querySelector('.map-pin span').getAttribute('aria-hidden') === 'true' }))`);
      assert.deepEqual(pins, places.map((p) => ({ role: 'button', title: p.name, tabIndex: 0, numberHidden: true })),
        'each pin is a focusable button named for its place (its number is aria-hidden)');

      const focusPin = (p) => page.evaluate(`[...document.querySelectorAll('#map .leaflet-marker-icon')]
        .find((pin) => pin.title === ${JSON.stringify(p.name)}).focus()`);
      const [first, second] = [places[1], places[places.length - 1]];
      await focusPin(first);
      await page.press(' ');
      await expectEventually(page, `(${DETAIL_STATE}).name`, first.name, 'Space on a pin selects its place');
      assert.equal(await page.evaluate('window.scrollY'), 0, 'Space on a pin does not scroll the page');
      await focusPin(second);
      await page.press('Enter');
      await expectEventually(page, `(${DETAIL_STATE}).name`, second.name, 'Enter on a pin selects its place');

      const focusListButton = (p) => page.evaluate(`[...document.querySelectorAll('#placeList .place-btn')]
        .find((b) => b.dataset.id === ${JSON.stringify(p.id)}).focus()`);
      await focusListButton(places[0]);
      await page.press('Enter');
      await expectEventually(page, `(${DETAIL_STATE}).currentListIds`, [places[0].id], 'Enter on a list button selects it');
      await focusListButton(places[2]);
      await page.press(' ');
      await expectEventually(page, `(${DETAIL_STATE}).currentListIds`, [places[2].id], 'Space on a list button selects it');
      await page.evaluate("document.getElementById('saveSpot').focus()");
      await page.press(' ');
      await expectEventually(page, "document.getElementById('saveSpot').getAttribute('aria-pressed')", 'true', 'Space on Save spot saves');
      await page.press('Enter');
      await expectEventually(page, "document.getElementById('saveSpot').getAttribute('aria-pressed')", 'false', 'Enter on Save spot un-saves');
    });

    const jumpTo = places[places.length - 1];
    await checkSubtest('map.html (reduced motion): the map jumps instead of gliding', `map.html?spot=${jumpTo.id}`, async (page) => {
      await expectEventually(page, `(${DETAIL_STATE}).name`, jumpTo.name, `${jumpTo.name} fills the detail panel`);
      assert.deepEqual(await page.evaluate('[map.options.zoomAnimation, map.options.fadeAnimation, map.options.markerZoomAnimation]'),
        [false, false, false], 'Leaflet zoom, fade and marker animations are off');
      // No waitForMapToSettle: without the flyTo the map is already there
      const metersOff = await page.evaluate(`map.getCenter().distanceTo([${jumpTo.lat}, ${jumpTo.lng}])`);
      assert.ok(metersOff < 1, `centered on ${jumpTo.name} at once (${Math.round(metersOff)} m away)`);

      // A filter change fits the map in one step on the next frame, with no zoom animation
      const category = [...new Set(places.map((p) => p.category))]
        .find((c) => expectedPlaces(places, '', c).length > 1);
      await clickChip(page, category);
      const listed = expectedPlaces(places, '', category);
      await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await page.evaluate("!!document.querySelector('#map .leaflet-zoom-anim')"), false, 'no zoom animation runs');
      const gap = await fitGap(page, places.filter((p) => listed.includes(p.id)));
      assert.equal(gap.zoom, gap.expectedZoom, 'the map already fits the filtered places');
    }, { reducedMotion: true });

    /* ---------- Edge cases (PH-29) ---------- */

    // Fake times against the real dining.json. Each page opens with its clock held at a moment
    // just before an open/close minute (or midnight), so the "before" state can be checked
    // however long the page took to load; then the clock runs and the minute tick must update
    // the page on that minute, not up to a minute later. Favorites are cleared so cards keep
    // dining.json order.
    const clockAt = (parts) => `localStorage.removeItem('ph-dining-favorites'); ${fakeClock(parts)}`;
    const FRI_BEFORE_CLOSE = [2026, 11, 18, 13, 59, 58];
    const FRI_CLOSE = [2026, 11, 18, 14, 0, 0];
    await checkSubtest('dining.html (fake Friday 1:59:58 PM): pills and countdowns change on the 2:00 PM closing minute', 'dining.html', async (page) => {
      assert.notDeepEqual(statusesAt(dining.locations, FRI_BEFORE_CLOSE), statusesAt(dining.locations, FRI_CLOSE),
        'something in dining.json changes at 2:00 PM on a Friday');
      await expectEventually(page, CARD_STATUSES, statusesAt(dining.locations, FRI_BEFORE_CLOSE), 'at 1:59:58 PM');
      await page.evaluate('fakeClock.start()');
      await expectEventually(page, CARD_STATUSES, statusesAt(dining.locations, FRI_CLOSE),
        'at 2:00 PM, within seconds: never OPEN after closing, never "0m"');
    }, { initScript: clockAt(FRI_BEFORE_CLOSE) });

    // Hidden tabs' timers can run a minute late, so coming back to the tab refreshes at once
    const FRI_EARLY = [2026, 11, 18, 13, 58, 0, 100];
    await checkSubtest('dining.html (fake Friday 1:58 PM): coming back to the tab refreshes the countdowns', 'dining.html', async (page) => {
      await expectEventually(page, CARD_STATUSES, statusesAt(dining.locations, FRI_EARLY), 'at 1:58 PM');
      // The next tick is a minute away; jump past 2:00 PM and "come back" to the tab
      await page.evaluate("fakeClock.jump(2 * 60 * 1000); document.dispatchEvent(new Event('visibilitychange'))");
      await expectEventually(page, CARD_STATUSES, statusesAt(dining.locations, [2026, 11, 18, 14, 0, 0, 100]),
        'shown again: up to date at once, without waiting for the tick');
    }, { initScript: clockAt(FRI_EARLY) });

    const SUN_BEFORE_BRUNCH = [2026, 11, 20, 10, 29, 58];
    const SUN_BRUNCH = [2026, 11, 20, 10, 30, 0];
    await checkSubtest('dining.html (fake Sunday 10:29:58 AM): Brunch filter, and "Open now" picks up brunch on the minute', 'dining.html', async (page) => {
      await expectEventually(page, CARD_IDS, dining.locations.map((l) => l.id), 'every card is shown');
      const brunch = dining.locations.filter((l) => (l.hours.sun || []).some((b) => b.meal === 'Brunch')).map((l) => l.id);
      assert.ok(brunch.length > 0, 'dining.json has a Sunday brunch');
      assert.equal(await chooseMeal(page, 'Brunch'), 'sun', 'the page thinks it is Sunday');
      await expectEventually(page, CARD_IDS, brunch, 'Brunch: the places serving brunch today');
      await chooseMeal(page, '');

      const openAt = (parts) => dining.locations.filter((l) => hoursLogic('isOpenNow')(l, new Date(...parts)).open).map((l) => l.id);
      assert.notDeepEqual(openAt(SUN_BEFORE_BRUNCH), openAt(SUN_BRUNCH), 'brunch opens at 10:30');
      await page.evaluate("(() => { const box = document.getElementById('openNow'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); })()");
      await expectEventually(page, CARD_IDS, openAt(SUN_BEFORE_BRUNCH), 'Open now at 10:29:58 AM');
      await page.evaluate('fakeClock.start()');
      await expectEventually(page, CARD_IDS, openAt(SUN_BRUNCH), 'Open now at 10:30 AM: brunch has started');
      await expectEventually(page, FILTER_NOTE, noteFor(openAt(SUN_BRUNCH).length, dining.locations.length), 'the new count is announced');
      const expected = statusesAt(dining.locations, SUN_BRUNCH);
      const shown = await page.evaluate(CARD_STATUSES);
      Object.entries(shown).forEach(([name, status]) => assert.equal(status, expected[name], `${name} at 10:30 AM`));
    }, { initScript: clockAt(SUN_BEFORE_BRUNCH) });

    const FRI_NIGHT = [2026, 11, 18, 23, 59, 58];
    const SAT_MIDNIGHT = [2026, 11, 19, 0, 0, 0];
    await checkSubtest('dining.html (fake Friday 11:59:58 PM): at midnight the cards switch to Saturday', 'dining.html', async (page) => {
      const todayFor = (day) => Object.fromEntries(dining.locations.map((l) => [l.name, todayLine(l, day)]));
      await expectEventually(page, CARD_TODAY, todayFor('fri'), 'Friday\'s hours on each card');
      await expectEventually(page, CARD_STATUSES, statusesAt(dining.locations, FRI_NIGHT), 'Friday 11:59:58 PM');
      await page.evaluate('fakeClock.start()');
      await expectEventually(page, CARD_TODAY, todayFor('sat'), 'Saturday\'s hours (or "Closed today") after midnight');
      await expectEventually(page, CARD_STATUSES, statusesAt(dining.locations, SAT_MIDNIGHT), 'Saturday 12:00 AM');
    }, { initScript: clockAt(FRI_NIGHT) });

    const THU_NIGHT = [2026, 11, 17, 23, 59, 58];
    const FRI_MIDNIGHT = [2026, 11, 18, 0, 0, 0];
    await checkSubtest('index.html (fake Thursday 11:59:58 PM): "Dining right now" and the greeting roll over at midnight', 'index.html', async (page) => {
      await expectEventually(page, ROW_STATUSES, statusesAt(dining.locations, THU_NIGHT), 'Thursday 11:59:58 PM');
      assert.equal(await page.evaluate("document.getElementById('greeting').textContent"), 'Good evening, Panther');
      await page.evaluate('fakeClock.start()');
      await expectEventually(page, ROW_STATUSES, statusesAt(dining.locations, FRI_MIDNIGHT), 'Friday 12:00 AM');
      await expectEventually(page, "document.getElementById('greeting').textContent", 'Good morning, Panther', 'a new morning');
    }, { initScript: clockAt(THU_NIGHT) });

    // Weather, answered by the test instead of Open-Meteo: offline first, then a very slow answer
    await checkSubtest('index.html: weather offline → error + Retry; on a slow network Retry shows the loading state', 'index.html', async (page) => {
      await expectEventually(page, WEATHER_STATE, { loading: false, loaded: false, retry: true, live: 'polite' },
        'offline: an error with a Retry button, not a blank card or an endless spinner');
      assert.match(await page.evaluate("document.getElementById('weatherBody').textContent"), /Weather unavailable/);
      page.route('api.open-meteo.com', 'stall');
      await page.evaluate("document.getElementById('weatherRetry').click()");
      await expectEventually(page, WEATHER_STATE, { loading: true, loaded: false, retry: false, live: 'polite' },
        'Retry on a slow network: "Loading weather…" with a spinner');
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      while (page.stalledCount() === 0 && Date.now() < deadline) await wait(POLL_INTERVAL_MS);
      assert.equal(page.stalledCount(), 1, 'the Retry request is waiting for an answer');
      assert.equal((await page.evaluate(WEATHER_STATE)).loading, true, 'still loading while the request waits');
      await page.answerStalled(FAKE_FORECAST);
      await expectEventually(page, WEATHER_STATE, { loading: false, loaded: true, retry: false, live: 'polite' },
        'the slow answer arrives: the forecast replaces the spinner');
      assert.equal(await page.evaluate("document.querySelectorAll('#forecast li').length"), 5, 'five forecast days');
    }, { intercept: { 'api.open-meteo.com': 'fail' } });

    /**
     * The Campus Map's list, search, chips, detail panel and Save spot, which must work
     * whatever happens to the map itself. Leaves nothing saved.
     * @param {object} page
     * @param {string} label - what is wrong with the map, for messages
     */
    const checkListWorks = async (page, label) => {
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), `${label}: every place is listed`);
      const word = places[1].name.split(' ')[0];
      await typePlaceSearch(page, word);
      await expectEventually(page, LIST_IDS, expectedPlaces(places, word, 'All'), `${label}: search filters the list`);
      await typePlaceSearch(page, '');
      await clickChip(page, otherCategory);
      await expectEventually(page, LIST_IDS, expectedPlaces(places, '', otherCategory), `${label}: a chip filters the list`);
      await clickChip(page, 'All');
      await expectEventually(page, LIST_IDS, places.map((p) => p.id), `${label}: All shows every place again`);
      await clickPlace(page, other.id);
      await expectEventually(page, `(${DETAIL_STATE}).name`, other.name, `${label}: a list button fills the detail panel`);
      await page.evaluate("document.getElementById('saveSpot').click()");
      // Earlier checks may have left other ids saved, so only ask whether this one was added
      const state = await page.evaluate(SAVE_STATE);
      assert.deepEqual({ ...state, stored: state.stored.includes(other.id) },
        { disabled: false, pressed: 'true', text: 'Saved', stored: true, href: osmDirections(other), newTab: true },
        `${label}: Save spot and Directions work`);
      await page.evaluate("document.getElementById('saveSpot').click()"); // un-save, for the checks after this one
    };
    // Every tile drawn on the map, and how many of them loaded
    const TILES = "({ tiles: document.querySelectorAll('#map img.leaflet-tile').length, loaded: document.querySelectorAll('#map img.leaflet-tile-loaded').length })";

    for (const [mode, label] of [['fail', 'tiles offline'], ['stall', 'tiles very slow']]) {
      await checkSubtest(`map.html (${label}): pins, list, search and Save spot still work`, 'map.html', async (page) => {
        await checkListWorks(page, label);
        assert.equal(await page.evaluate("document.querySelectorAll('#map .leaflet-marker-icon').length"), places.length,
          `${label}: every pin is on the map`);
        const tiles = await page.evaluate(TILES);
        assert.ok(tiles.tiles > 0 && tiles.loaded === 0, `${label}: no tile loaded (${JSON.stringify(tiles)})`);
      }, { intercept: { 'tile.openstreetmap.org': mode } });
    }

    // Leaflet itself (from the unpkg CDN) unreachable: the map can't be drawn, but the rest of the page works
    await checkSubtest('map.html?spot= (Leaflet CDN offline): a message in the map\'s place; the list, ?spot= and Save spot work',
      `map.html?spot=${encodeURIComponent(spot.id)}`, async (page) => {
        await expectEventually(page, `(${DETAIL_STATE}).name`, spot.name, '?spot= still selects the place');
        assert.deepEqual(await page.evaluate(DETAIL_STATE),
          { name: spot.name, directionsDisabled: false, currentListIds: [spot.id], activePins: 0 },
          'its list button is highlighted (there are no pins)');
        assert.equal(await page.evaluate("typeof L"), 'undefined', 'Leaflet really did not load');
        assert.match(await page.evaluate("document.getElementById('map').textContent"), /map could not be loaded/i,
          'the map area says the map could not be loaded');
        assert.equal(await page.evaluate("document.getElementById('map').getAttribute('aria-label')"), 'Campus map (unavailable)',
          'its region name says the map is unavailable');
        await checkListWorks(page, 'Leaflet offline');
      }, { intercept: { 'unpkg.com/leaflet': 'fail' } });

    // Every subtest shares the one Chrome profile, so localStorage carries over from check to check
    // (only the tab, its intercepts and its fake clock are new each time). These run last, and
    // "blocked" last of all, because they leave corrupt values behind; a check added after them
    // should set or clear the keys it relies on, like clockAt() does for favorites.
    // Cleared, corrupt or blocked localStorage: every page opens without an error, treats it as
    // "nothing saved" (the theme follows the OS, light here), and saving works again afterwards
    for (const broken of BROKEN_STORAGE) {
      const stored = (value) => (broken.blocked ? 'blocked' : value);
      await checkSubtest(`index.html (localStorage ${broken.name}): no saved spots, theme from the OS, the toggle still saves`, 'index.html', async (page) => {
        await expectEventually(page, "document.querySelectorAll('#diningNow .dining-row').length", dining.locations.length,
          '"Dining right now" filled');
        await expectEventually(page, SAVED_CARD, { links: [], text: SAVED_EMPTY_TEXT }, '"My saved spots": the empty state');
        assert.equal(await page.evaluate("document.documentElement.getAttribute('data-bs-theme')"), 'light', 'theme: the OS setting');
        await page.evaluate("document.getElementById('themeToggle').click()");
        assert.deepEqual(await page.evaluate(`[document.documentElement.getAttribute('data-bs-theme'), ${storedValue('ph-theme')}]`),
          ['dark', stored('"dark"')], 'the toggle switches to dark and saves it');
      }, { initScript: broken.script });

      await checkSubtest(`dining.html (localStorage ${broken.name}): every card, usable favorites, a star still saves`, 'dining.html', async (page) => {
        /** Card ids with these favorites first, each group in dining.json order (like the page). */
        const favoritesFirst = (favs) => {
          const ids = dining.locations.map((l) => l.id);
          return [...ids.filter((id) => favs.includes(id)), ...ids.filter((id) => !favs.includes(id))];
        };
        const expectedOrder = favoritesFirst([broken.favorite]);
        await expectEventually(page, CARD_IDS, expectedOrder,
          broken.favorite ? `the one usable favorite (${broken.favorite}) first` : 'every card, in dining.json order');
        const target = expectedOrder[expectedOrder.length - 1];
        await page.evaluate(`[...document.querySelectorAll('#diningCards article[data-id]')]
          .find((a) => a.dataset.id === ${JSON.stringify(target)}).querySelector('.fav-btn').click()`);
        await expectEventually(page, CARD_IDS, favoritesFirst([broken.favorite, target]), 'the starred card moves up');
        const saved = await page.evaluate(storedValue('ph-dining-favorites'));
        if (broken.blocked) assert.equal(saved, 'blocked');
        else assert.ok(JSON.parse(saved).includes(target), `the favorite is saved as a valid list (${saved})`);
      }, { initScript: broken.script });

      await checkSubtest(`map.html (localStorage ${broken.name}): nothing saved, Save spot still saves`, 'map.html', async (page) => {
        await expectEventually(page, LIST_IDS, places.map((p) => p.id), 'every place is listed');
        await clickPlace(page, spot.id);
        assert.equal((await page.evaluate(SAVE_STATE.replace("JSON.parse(localStorage.getItem('ph-saved-spots') || '[]')", 'null'))).pressed,
          'false', 'not shown as saved');
        await page.evaluate("document.getElementById('saveSpot').click()");
        assert.equal(await page.evaluate("document.getElementById('saveSpot').getAttribute('aria-pressed')"), 'true', 'Save spot works');
        const saved = await page.evaluate(storedValue('ph-saved-spots'));
        if (broken.blocked) assert.equal(saved, 'blocked');
        else assert.ok(JSON.parse(saved).includes(spot.id), `the spot is saved as a valid list (${saved})`);
      }, { initScript: broken.script });
    }
  } finally {
    // Close everything that keeps Node's event loop alive, or the test process never exits.
    // Each step tolerates the earlier ones having failed (or never started).
    await cdp?.close();
    await chrome?.close();
    if (server) await stopServer(server);
  }
});
