/* =====================================================================
   helpers.js — shared test utilities (no npm packages needed)
     - ROOT / PAGES / readText / readJSON: paths into the site
     - loadBrowserScripts(): run the real js/*.js files inside a Node `vm`
       sandbox with a tiny fake `document` (and optionally a fake
       `matchMedia`), so pure logic can be tested without a browser
   ===================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Pin the time zone so hour-based tests behave the same on every machine and in CI.
process.env.TZ = 'America/New_York';

const ROOT = path.resolve(__dirname, '..');
const PAGES = ['index.html', 'dining.html', 'map.html'];

/** Read a file from the repo root as UTF-8 text. */
function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

/** Read and parse a JSON file from the repo root. */
function readJSON(relPath) {
  return JSON.parse(readText(relPath));
}

/**
 * Minimal stand-in for a DOM element: enough for escapeHTML(), which sets
 * textContent and reads innerHTML. Escapes the same characters a browser does.
 */
function fakeElement() {
  let text = '';
  return {
    set textContent(value) { text = String(value); },
    get textContent() { return text; },
    get innerHTML() {
      return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
  };
}

/** An in-memory localStorage. Pass { broken: true } to simulate blocked storage. */
function fakeStorage({ broken = false } = {}) {
  const store = new Map();
  const fail = () => { throw new Error('storage blocked'); };
  return {
    getItem: broken ? fail : (k) => (store.has(k) ? store.get(k) : null),
    setItem: broken ? fail : (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => store.delete(k),
  };
}

/** Minimal stand-in for <html>: common.js sets data-bs-theme on it as soon as it loads. */
function fakeRoot() {
  const attrs = new Map([['data-bs-theme', 'light']]); // the pages' default
  return {
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => { attrs.set(name, String(value)); },
  };
}

/**
 * A matchMedia() that reports the OS dark-mode and reduced-motion settings.
 * Call .setDark(bool) on it to simulate the user changing the OS theme: like a
 * browser, it updates `matches` and fires every "change" listener.
 * @param {boolean} dark - does the fake OS ask for dark mode?
 * @param {{reducedMotion?: boolean}} [options] - does it ask for reduced motion? (default no)
 */
function fakeMatchMedia(dark, { reducedMotion = false } = {}) {
  let osDark = dark;
  const listeners = [];
  const matchMedia = (query) => {
    const isDarkQuery = query === '(prefers-color-scheme: dark)';
    if (query === '(prefers-reduced-motion: reduce)') {
      return { matches: reducedMotion, addEventListener() {} };
    }
    return {
      get matches() { return isDarkQuery && osDark; },
      addEventListener: (type, fn) => { if (type === 'change' && isDarkQuery) listeners.push(fn); },
    };
  };
  matchMedia.setDark = (value) => {
    osDark = value;
    listeners.forEach((fn) => fn({ matches: value }));
  };
  return matchMedia;
}

/** Minimal stand-in for window: records listeners so a test can fire e.g. "pageshow". */
function fakeWindow() {
  const listeners = [];
  return {
    addEventListener: (type, fn) => { listeners.push([type, fn]); },
    dispatch: (type, event = {}) => listeners.filter(([t]) => t === type).forEach(([, fn]) => fn(event)),
  };
}

/**
 * Minimal stand-in for the header #themeToggle button (with its <i class="bi bi-moon">).
 * .click() runs the "click" listeners like a real click.
 */
function fakeThemeButton() {
  const attrs = new Map([['aria-pressed', 'false']]);
  const icon = { className: 'bi bi-moon' };
  const clicks = [];
  return {
    icon,
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => { attrs.set(name, String(value)); },
    querySelector: (selector) => (selector === '.bi' ? icon : null),
    addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); },
    click: () => clicks.forEach((fn) => fn({})),
  };
}

/**
 * Load browser scripts (e.g. ['js/common.js']) into a fresh sandbox.
 * Pass matchMedia (e.g. fakeMatchMedia(true)) to simulate the OS theme; without it
 * the sandbox has no matchMedia at all, like a browser that can't tell.
 * Pass elements ({ id: fakeElement }) for document.getElementById() to find; `window`
 * is a fakeWindow(), reachable as get('window'). Pass globals (e.g. { setTimeout }) to add more.
 * @returns {(name: string) => any} get(name) returns a top-level function/const,
 *   or the value of any expression, e.g. get("document.documentElement.getAttribute('data-bs-theme')")
 */
function loadBrowserScripts(files, { localStorage = fakeStorage(), matchMedia, elements = {}, globals = {} } = {}) {
  const context = vm.createContext({
    console,
    localStorage,
    URLSearchParams, // a browser global that a bare vm context doesn't have
    ...globals,
    ...(matchMedia ? { matchMedia } : {}),
    window: fakeWindow(),
    document: {
      documentElement: fakeRoot(),
      createElement: fakeElement,
      addEventListener() {},
      querySelectorAll: () => [],
      getElementById: (id) => elements[id] ?? null,
    },
  });
  files.forEach((file) => {
    vm.runInContext(readText(file), context, { filename: file });
  });
  // Top-level const/let live in the sandbox's script scope, so read them by evaluating the name.
  return (name) => vm.runInContext(name, context);
}

/** Replace the narrow no-break space newer ICU puts before AM/PM with a normal space. */
function normalizeSpaces(str) {
  return str.replace(/[  ]/g, ' ');
}

module.exports = {
  ROOT, PAGES, readText, readJSON, loadBrowserScripts, fakeStorage, fakeMatchMedia, fakeThemeButton, normalizeSpaces,
};
