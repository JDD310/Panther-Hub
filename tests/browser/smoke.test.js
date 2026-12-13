/* =====================================================================
   smoke.test.js — loads each page in headless Chrome and checks that it
   renders with no JavaScript errors and no broken same-site requests,
   then exercises the dining filters (search, meal, open now, Clear) and
   the map filters (search + category chips on the list and pins, Clear).
   Talks to Chrome over the DevTools protocol using Node's built-in
   WebSocket (Node 22.4+), so no npm packages are needed.

   Run: node --test "tests/browser/*.test.js"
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
const { ROOT, readJSON } = require('../helpers');

const CHROME_START_MS = 15000; // how long Chrome gets to print its DevTools URL
const LOAD_TIMEOUT_MS = 20000; // how long a page gets to fire "load"
const POLL_TIMEOUT_MS = 10000; // how long a check waits for the page to reach the expected state
const POLL_INTERVAL_MS = 100;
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
 * @returns {Promise<{
 *   errors: string[], cdnFailures: string[], loadTimedOut: boolean,
 *   evaluate: (expr: string) => Promise<any>,
 *   waitFor: (expr: string, done: (value: any) => boolean) => Promise<any>,
 *   insertText: (text: string) => Promise<void>,
 *   close: () => Promise<void>,
 * }>}
 */
async function openPage(cdp, origin, file) {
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
        // Browsers request /favicon.ico on their own; the site doesn't reference one, so its 404 isn't a bug.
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
    await cdp.send('Page.navigate', { url: `${origin}/${file}` }, sessionId);
    // A hung CDN file can stop "load" from ever firing; note it and let the checks (and retry logic) decide.
    page.loadTimedOut = await Promise.race([loadedPromise.then(() => false), wait(LOAD_TIMEOUT_MS).then(() => true)]);
  } catch (err) {
    await page.close();
    throw err;
  }

  page.evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
      { expression, returnByValue: true }, sessionId);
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

  // Type into the focused element the way a keyboard would, so the page's "input" listener fires.
  page.insertText = (text) => cdp.send('Input.insertText', { text }, sessionId).then(() => {});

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
async function checkPage(t, cdp, origin, file, checks) {
  for (let attempt = 1; ; attempt += 1) {
    const page = await openPage(cdp, origin, file);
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

/** Click a place's result button (selects it and fills the detail panel). */
const clickPlace = (page, id) =>
  page.evaluate(`[...document.querySelectorAll('#placeList .place-btn')].find((b) => b.dataset.id === ${JSON.stringify(id)}).click()`);

// What the detail panel and selection highlights show right now
const DETAIL_STATE = `({
  name: document.getElementById('detailName').textContent,
  directionsDisabled: document.getElementById('directions').getAttribute('aria-disabled') === 'true'
    && document.getElementById('directions').classList.contains('disabled'),
  currentListIds: [...document.querySelectorAll('#placeList .place-btn[aria-current="true"]')].map((b) => b.dataset.id),
  activePins: document.querySelectorAll('#map .map-pin.is-active').length,
})`;

/* ---------- The tests ---------- */

const chromePath = findChrome();
const skip = !chromePath && !process.env.CI
  ? 'Chrome not found (set CHROME_PATH to run the browser smoke test)'
  : false;

test('pages render in headless Chrome without errors', { skip, timeout: 240000 }, async (t) => {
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
    const checkSubtest = (name, file, checks) => t.test(name, (st) => checkPage(st, cdp, origin, file, checks));

    await checkSubtest('index.html: clock, dining-now list', 'index.html', async (page) => {
      const clock = await page.waitFor("document.getElementById('clock').textContent", (v) => v !== '--:--:--');
      assert.notEqual(clock, '--:--:--', 'the clock should be ticking');
      await expectEventually(page, "document.querySelectorAll('#diningNow li').length", dining.locations.length,
        'one "Dining right now" row per location');
    });

    await checkSubtest('dining.html: one card per location, weekly table filled', 'dining.html', async (page) => {
      await expectEventually(page, "document.querySelectorAll('#diningCards article').length",
        dining.locations.length, 'one card per location in dining.json');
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

    await checkSubtest('map.html: map, one pin and one list entry per place', 'map.html', async (page) => {
      await expectEventually(page, "document.querySelectorAll('#placeList .place-btn').length",
        places.length, 'one result button per place');
      await expectEventually(page, "document.querySelectorAll('#map .leaflet-marker-icon').length",
        places.length, 'one map pin per place');
      await expectEventually(page, "document.getElementById('resultCount').textContent", String(places.length));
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
      const firstWord = (text) => text.split(/[^A-Za-z]+/).find((w) => w.length >= 4);
      const queries = ['', firstWord(places[0].name).toUpperCase(), firstWord(places[1 % total].area),
        firstWord(places[2 % total].description), 'zzzz no such place'];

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
  } finally {
    // Close everything that keeps Node's event loop alive, or the test process never exits.
    // Each step tolerates the earlier ones having failed (or never started).
    await cdp?.close();
    await chrome?.close();
    if (server) await stopServer(server);
  }
});
