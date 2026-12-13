/* =====================================================================
   helpers.js — shared test utilities (no npm packages needed)
     - ROOT / PAGES / readText / readJSON: paths into the site
     - loadBrowserScripts(): run the real js/*.js files inside a Node `vm`
       sandbox with a tiny fake `document`, so pure logic can be tested
       without a browser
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

/**
 * Load browser scripts (e.g. ['js/common.js']) into a fresh sandbox.
 * @returns {(name: string) => any} get(name) returns a top-level function/const
 */
function loadBrowserScripts(files, { localStorage = fakeStorage() } = {}) {
  const context = vm.createContext({
    console,
    localStorage,
    URLSearchParams, // a browser global that a bare vm context doesn't have
    document: {
      createElement: fakeElement,
      addEventListener() {},
      querySelectorAll: () => [],
      getElementById: () => null,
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

module.exports = { ROOT, PAGES, readText, readJSON, loadBrowserScripts, fakeStorage, normalizeSpaces };
