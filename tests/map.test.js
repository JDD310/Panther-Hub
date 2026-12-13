/* =====================================================================
   map.test.js — unit tests for the Campus Map filter logic in js/map.js
   (search text + category chip → which places show in the list and pins)
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserScripts, readJSON, readText } = require('./helpers');

const get = loadBrowserScripts(['js/common.js', 'js/map.js']);
const filterPlaces = get('filterPlaces');

// Results come back as sandbox arrays, so compare plain id lists built in this realm.
const ids = (list) => Array.from(list, (p) => p.id);

// Made-up places so each search field can be tested on its own, whatever locations.json holds.
const sample = [
  { id: 'a', name: 'Alpha Hall', category: 'Housing', area: 'North campus', description: 'Rooms and a lounge.' },
  { id: 'b', name: 'Beta Cafe', category: 'Dining', area: 'Central quad', description: 'Coffee and bagels.' },
  { id: 'c', name: 'Gamma Library', category: 'Study', area: 'Library area', description: 'Quiet floors.' },
  { id: 'd', name: 'Delta Lot', category: 'Parking', area: 'West campus', description: 'Permit parking.' },
];

test('filterPlaces: "All" with an empty search keeps every place, in data order', () => {
  assert.deepEqual(ids(filterPlaces(sample, '', 'All')), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids(filterPlaces(sample, '   ', 'All')), ['a', 'b', 'c', 'd'], 'blank search = no search');
});

test('filterPlaces: a category keeps only places in that category', () => {
  assert.deepEqual(ids(filterPlaces(sample, '', 'Dining')), ['b']);
  assert.deepEqual(ids(filterPlaces(sample, '', 'Athletics')), [], 'a category with no places is empty');
});

test('filterPlaces: search checks name, category, area, and description, ignoring case and spaces', () => {
  assert.deepEqual(ids(filterPlaces(sample, 'alpha', 'All')), ['a'], 'name');
  assert.deepEqual(ids(filterPlaces(sample, 'PARKING', 'All')), ['d'], 'category (and description)');
  assert.deepEqual(ids(filterPlaces(sample, 'quad', 'All')), ['b'], 'area');
  assert.deepEqual(ids(filterPlaces(sample, 'coffee', 'All')), ['b'], 'description');
  assert.deepEqual(ids(filterPlaces(sample, '  Library ', 'All')), ['c'], 'trimmed, case-insensitive');
  assert.deepEqual(ids(filterPlaces(sample, 'campus', 'All')), ['a', 'd'], 'several matches keep data order');
  assert.deepEqual(ids(filterPlaces(sample, 'zzz', 'All')), [], 'no match');
});

test('filterPlaces: search and category must BOTH match', () => {
  assert.deepEqual(ids(filterPlaces(sample, 'campus', 'Parking')), ['d']);
  assert.deepEqual(ids(filterPlaces(sample, 'coffee', 'Study')), []);
});

test('filterPlaces: on locations.json, every chip shows exactly its category', () => {
  const { places } = readJSON('data/locations.json');
  const chips = [...readText('map.html').matchAll(/data-category="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(chips[0], 'All', '"All" is the first chip');
  chips.forEach((category) => {
    const expected = places.filter((p) => category === 'All' || p.category === category).map((p) => p.id);
    assert.deepEqual(ids(filterPlaces(places, '', category)), expected, `chip "${category}"`);
  });
});

test('map.html: chips are <button>s with aria-pressed, and only "All" starts pressed', () => {
  const chips = readText('map.html').match(/<button[^>]*class="chip"[^>]*>/g) || [];
  assert.ok(chips.length > 1, 'expected category chips in map.html');
  chips.forEach((tag) => {
    assert.match(tag, /type="button"/, `${tag} should be type="button"`);
    const pressed = tag.match(/aria-pressed="(true|false)"/);
    assert.ok(pressed, `${tag} needs aria-pressed`);
    const category = tag.match(/data-category="([^"]+)"/)[1];
    assert.equal(pressed[1], String(category === 'All'), `chip "${category}" default aria-pressed`);
  });
});

test('map.html: the result count has a polite live region next to the filters', () => {
  assert.match(readText('map.html'), /<p id="filterNote"[^>]*aria-live="polite"/);
});
