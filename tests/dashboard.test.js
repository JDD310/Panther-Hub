/* =====================================================================
   dashboard.test.js — unit tests for js/dashboard.js logic that runs
   without a browser: the "My saved spots" card's message
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserScripts } = require('./helpers');

const savedSpotsMessage = loadBrowserScripts(['js/common.js', 'js/dashboard.js'])('savedSpotsMessage');
const EMPTY = 'No saved spots yet — star a place on the Campus Map.';

test('savedSpotsMessage: the empty state when nothing is saved', () => {
  assert.equal(savedSpotsMessage([]), EMPTY);
});

test('savedSpotsMessage: counts the saved place ids the map stores', () => {
  assert.equal(savedSpotsMessage(['library']), 'Saved spots: 1. Open the map to see them.');
  assert.equal(savedSpotsMessage(['library', 'pitts']), 'Saved spots: 2. Open the map to see them.');
  assert.equal(savedSpotsMessage(['library', 'library']), 'Saved spots: 1. Open the map to see them.', 'duplicates count once');
});

test('savedSpotsMessage: bad stored data never shows blank rows or crashes', () => {
  assert.equal(savedSpotsMessage([{ name: 'Old shape' }, 7, null]), EMPTY, 'non-string entries are ignored');
  assert.equal(savedSpotsMessage(['library', 7]), 'Saved spots: 1. Open the map to see them.');
  assert.equal(savedSpotsMessage({ library: true }), EMPTY, 'not an array');
  assert.equal(savedSpotsMessage(null), EMPTY);
  assert.equal(savedSpotsMessage('library'), EMPTY);
});
