/* =====================================================================
   data.test.js — checks that data/*.json has the shape the pages expect,
   so a typo in hours or coordinates fails here instead of in the browser.
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, readJSON, readText } = require('./helpers');

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** Assert a value is a non-empty string, with a helpful label. */
function assertText(value, label) {
  assert.equal(typeof value, 'string', `${label} should be a string`);
  assert.ok(value.trim().length > 0, `${label} should not be empty`);
}

/** Assert every item has a unique, URL-safe id. */
function assertUniqueIds(items, label) {
  const seen = new Set();
  items.forEach((item, i) => {
    assert.match(item.id ?? '', ID, `${label}[${i}].id "${item.id}" should be lowercase-kebab-case`);
    assert.ok(!seen.has(item.id), `${label}: duplicate id "${item.id}"`);
    seen.add(item.id);
  });
}

test('dining.json: locations have the fields the cards and table use', () => {
  const data = readJSON('data/dining.json');
  assert.ok(Array.isArray(data.locations) && data.locations.length > 0, 'locations should be a non-empty array');
  assert.ok(data.lastVerified === null || /^\d{4}-\d{2}-\d{2}$/.test(data.lastVerified),
    'lastVerified should be null or YYYY-MM-DD');
  assertUniqueIds(data.locations, 'locations');

  data.locations.forEach((loc) => {
    assertText(loc.name, `${loc.id}.name`);
    assertText(loc.kind, `${loc.id}.kind`);
    if (loc.keywords !== undefined) assert.ok(Array.isArray(loc.keywords), `${loc.id}.keywords should be an array`);
    assert.equal(typeof (loc.image ?? ''), 'string', `${loc.id}.image should be a string`);
    if (loc.image) {
      assert.ok(fs.existsSync(path.join(ROOT, loc.image)), `${loc.id}.image "${loc.image}" does not exist`);
      assertText(loc.alt, `${loc.id}.alt (required when there is an image)`);
    }
    assert.equal(typeof loc.hours, 'object', `${loc.id}.hours should be an object`);
    Object.keys(loc.hours).forEach((day) => {
      assert.ok(DAY_KEYS.includes(day), `${loc.id}.hours has unknown day key "${day}"`);
    });
  });
});

test('dining.json: every meal block has valid, non-overlapping times', () => {
  const { locations } = readJSON('data/dining.json');
  locations.forEach((loc) => {
    Object.entries(loc.hours).forEach(([day, blocks]) => {
      assert.ok(Array.isArray(blocks), `${loc.id}.hours.${day} should be an array`);
      let lastEnd = -1;
      blocks.forEach((b, i) => {
        const where = `${loc.id}.hours.${day}[${i}]`;
        assertText(b.meal, `${where}.meal`);
        assert.match(b.open, HHMM, `${where}.open "${b.open}" should be HH:MM (24-hour)`);
        assert.match(b.close, HHMM, `${where}.close "${b.close}" should be HH:MM (24-hour)`);
        assert.notEqual(b.open, b.close, `${where} opens and closes at the same time`);

        const start = toMinutes(b.open);
        let end = toMinutes(b.close);
        const overnight = end < start;
        if (overnight) {
          assert.equal(i, blocks.length - 1, `${where} runs past midnight, so it must be the last block of the day`);
          end += 24 * 60;
        }
        assert.ok(start >= lastEnd, `${where} (${b.meal}) overlaps or is out of order with the block before it`);
        lastEnd = end;
      });
    });
  });
});

test('locations.json: places have valid coordinates near campus and known categories', () => {
  const data = readJSON('data/locations.json');
  const { center } = data;
  assert.ok(Number.isFinite(center?.lat) && Number.isFinite(center?.lng), 'center needs numeric lat/lng');
  assert.ok(Array.isArray(data.places) && data.places.length > 0, 'places should be a non-empty array');
  assertUniqueIds(data.places, 'places');

  // The category chips in map.html are the list of valid categories.
  const chipCategories = [...readText('map.html').matchAll(/data-category="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((c) => c !== 'All');

  data.places.forEach((p) => {
    ['name', 'category', 'area', 'description'].forEach((field) => assertText(p[field], `${p.id}.${field}`));
    assert.ok(chipCategories.includes(p.category),
      `${p.id}.category "${p.category}" has no filter chip in map.html (${chipCategories.join(', ')})`);
    assert.ok(Number.isFinite(p.lat) && Number.isFinite(p.lng), `${p.id} needs numeric lat/lng`);
    // ~5 km box around the campus center catches swapped lat/lng or a dropped minus sign.
    assert.ok(Math.abs(p.lat - center.lat) < 0.05 && Math.abs(p.lng - center.lng) < 0.05,
      `${p.id} (${p.lat}, ${p.lng}) is not near the campus center (${center.lat}, ${center.lng})`);
  });
});
