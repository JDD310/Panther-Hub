/* =====================================================================
   map.test.js — unit tests for the Campus Map logic in js/map.js:
   search text + category chip → which places show in the list and pins,
   and the detail panel's Save spot (localStorage) and Directions link
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserScripts, fakeStorage, readJSON, readText } = require('./helpers');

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

/* ---------- ④ Save spot + Directions ---------- */

/** Load map.js with a fresh storage holding `raw` (a string, as localStorage stores it) under the saved-spots key. */
function loadSavedWith(raw, options = {}) {
  const localStorage = fakeStorage(options);
  if (raw !== undefined) localStorage.setItem('ph-saved-spots', raw);
  const getFrom = loadBrowserScripts(['js/common.js', 'js/map.js'], { localStorage });
  return { saved: [...getFrom('loadSavedSpots()')], key: getFrom('SAVED_SPOTS_KEY') };
}

test('saved spots: stored under their own key, separate from the Dining favorites', () => {
  const { key } = loadSavedWith(undefined);
  assert.equal(key, 'ph-saved-spots');
  assert.notEqual(key, loadBrowserScripts(['js/common.js', 'js/dining.js'])('FAVORITES_KEY'));
});

test('loadSavedSpots: reads saved ids and drops anything that is not a string id', () => {
  assert.deepEqual(loadSavedWith(undefined).saved, [], 'nothing saved yet');
  assert.deepEqual(loadSavedWith('["library","pitts"]').saved, ['library', 'pitts']);
  assert.deepEqual(loadSavedWith('["library",7,null,{"id":"x"}]').saved, ['library'], 'non-strings dropped');
  assert.deepEqual(loadSavedWith('{"library":true}').saved, [], 'not an array');
  assert.deepEqual(loadSavedWith('not json').saved, [], 'corrupt JSON');
  assert.deepEqual(loadSavedWith(undefined, { broken: true }).saved, [], 'blocked storage');
});

test('saveSavedSpots + loadSavedSpots: saved ids survive a reload', () => {
  const localStorage = fakeStorage();
  const first = loadBrowserScripts(['js/common.js', 'js/map.js'], { localStorage });
  first('savedSpots.add("library"); savedSpots.add("pitts"); saveSavedSpots()');
  assert.equal(localStorage.getItem('ph-saved-spots'), '["library","pitts"]', 'stored as a JSON array of ids');
  // A new page load (fresh script scope) with the same storage reads them back
  const reloaded = loadBrowserScripts(['js/common.js', 'js/map.js'], { localStorage });
  assert.deepEqual([...reloaded('loadSavedSpots()')], ['library', 'pitts']);
});

test('directionsURL: OpenStreetMap directions to the place\'s exact lat/lng', () => {
  assert.equal(get('directionsURL')({ lat: 33.0412, lng: -85.0312 }),
    'https://www.openstreetmap.org/directions?to=33.0412%2C-85.0312');
  readJSON('data/locations.json').places.forEach((p) => {
    const to = new URL(get('directionsURL')(p)).searchParams.get('to');
    assert.equal(to, `${p.lat},${p.lng}`, `${p.id}: "to" is its coordinates`);
  });
});

test('map.html: Save spot is an aria-pressed toggle with an aria-hidden SVG star, no text star', () => {
  const html = readText('map.html');
  const button = html.match(/<button[^>]*id="saveSpot"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(button, 'expected #saveSpot');
  assert.match(button[0], /aria-pressed="false"/, 'starts not pressed');
  assert.match(button[1], /<svg[^>]*aria-hidden="true"/, 'the star is an aria-hidden inline SVG');
  assert.match(button[1], /id="saveSpotText"[^>]*>Save spot</, 'visible "Save spot" text');
  assert.doesNotMatch(button[1], /[☆★]/, 'no star text characters');
});

test('map.html: Directions opens in a new tab safely and says so to screen readers', () => {
  const link = readText('map.html').match(/<a[^>]*id="directions"[^>]*>([\s\S]*?)<\/a>/);
  assert.ok(link, 'expected #directions');
  assert.match(link[0], /target="_blank"/);
  assert.match(link[0], /rel="noopener"/);
  assert.match(link[1], /<span class="visually-hidden">\(opens in new tab\)<\/span>/);
});
