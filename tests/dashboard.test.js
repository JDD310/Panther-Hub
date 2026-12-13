/* =====================================================================
   dashboard.test.js — unit tests for js/dashboard.js logic that runs
   without a browser: the "My saved spots" card (which saved ids are
   listed, looked up in locations.json, and where each one links)
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserScripts, readJSON } = require('./helpers');

const get = loadBrowserScripts(['js/common.js', 'js/dashboard.js']);
const savedSpotIds = get('savedSpotIds');
const savedSpotPlaces = get('savedSpotPlaces');
const spotURL = get('spotURL');

// Results come back as sandbox arrays, so compare plain arrays built in this realm.
const plain = (list) => Array.from(list);
const ids = (list) => Array.from(list, (p) => p.id);

const { places } = readJSON('data/locations.json');

test('saved spots: reads the same localStorage key the map writes', () => {
  assert.equal(get('SAVED_SPOTS_KEY'), loadBrowserScripts(['js/common.js', 'js/map.js'])('SAVED_SPOTS_KEY'));
});

test('savedSpotIds: the saved string ids, in saved order, each once', () => {
  assert.deepEqual(plain(savedSpotIds([])), []);
  assert.deepEqual(plain(savedSpotIds(['pitts', 'library'])), ['pitts', 'library']);
  assert.deepEqual(plain(savedSpotIds(['library', 'pitts', 'library'])), ['library', 'pitts'], 'duplicates once');
});

test('savedSpotIds: bad stored data counts as nothing saved instead of crashing', () => {
  assert.deepEqual(plain(savedSpotIds([{ name: 'Old shape' }, 7, null, 'library'])), ['library'], 'non-strings dropped');
  assert.deepEqual(plain(savedSpotIds({ library: true })), [], 'not an array');
  assert.deepEqual(plain(savedSpotIds(null)), []);
  assert.deepEqual(plain(savedSpotIds('library')), []);
});

test('savedSpotPlaces: looks up names and categories in locations.json', () => {
  const [first, second] = places;
  const found = savedSpotPlaces([second.id, first.id], places);
  assert.deepEqual(ids(found), [second.id, first.id], 'saved order is kept');
  assert.equal(found[0].name, second.name);
  assert.equal(found[0].category, second.category);
});

test('savedSpotPlaces: ignores ids that no longer exist in locations.json', () => {
  const [first] = places;
  assert.deepEqual(ids(savedSpotPlaces(['no-such-place', first.id, 'removed-building'], places)), [first.id]);
  assert.deepEqual(ids(savedSpotPlaces(['no-such-place'], places)), [], 'only stale ids → the empty state');
});

test('spotURL: links to the map with the place pre-selected', () => {
  assert.equal(spotURL('library'), 'map.html?spot=library');
  assert.equal(spotURL('a&b c'), 'map.html?spot=a%26b%20c', 'the id is URL-encoded');
});

test('spotURL + map.js spotFromQuery: every place round-trips from the Dashboard link to the map', () => {
  const spotFromQuery = loadBrowserScripts(['js/common.js', 'js/map.js'])('spotFromQuery');
  places.forEach((p) => {
    const search = new URL(spotURL(p.id), 'http://x/').search;
    assert.equal(spotFromQuery(search, places), p.id, `${p.id}: the map selects it`);
  });
  assert.equal(spotFromQuery('?spot=no-such-place', places), null, 'an unknown id selects nothing');
  assert.equal(spotFromQuery('', places), null, 'no ?spot= selects nothing');
});
