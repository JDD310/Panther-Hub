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

// Photos should be compressed to about this size or less (Jira PH-26)
const MAX_IMAGE_BYTES = 200 * 1024;

/**
 * Check an item's optional photo (`image`, `alt`, `width`, `height`), as photoHTML() in
 * common.js reads it: no image is fine (the page shows no photo frame); an image must
 * exist in img/, have alt text, and give its pixel size so the page doesn't shift as it loads.
 */
function assertPhoto(item, label) {
  assert.equal(typeof (item.image ?? ''), 'string', `${label}.image should be a string`);
  if (!item.image) return;
  assert.match(item.image, /^img\/[^/]+\.(jpe?g|png|webp|avif|svg)$/i, `${label}.image "${item.image}" should be a file in img/`);
  assert.ok(fs.existsSync(path.join(ROOT, item.image)), `${label}.image "${item.image}" does not exist`);
  assertText(item.alt, `${label}.alt (required when there is an image)`);
  ['width', 'height'].forEach((dim) => {
    assert.ok(Number.isInteger(item[dim]) && item[dim] > 0,
      `${label}.${dim} should be the photo's ${dim} in pixels (stops the page shifting as it loads)`);
  });

  // The credit line shown with the photo (photoCreditHTML in common.js). Every photo needs one:
  // for your own photo, just { "author": "<your name>" }
  const { credit } = item;
  assert.ok(credit && typeof credit === 'object', `${label}.credit is required with an image (at least { "author": … })`);
  assertText(credit.author, `${label}.credit.author`);
  ['title', 'license'].forEach((field) => {
    if (credit[field] !== undefined) assertText(credit[field], `${label}.credit.${field}`);
  });
  ['url', 'licenseUrl'].forEach((field) => {
    if (credit[field] !== undefined) assert.match(credit[field], /^https:\/\/\S+$/, `${label}.credit.${field} should be an https:// link`);
  });
  // A license is credited by name AND link (Creative Commons licenses ask for the link)
  assert.equal(credit.license === undefined, credit.licenseUrl === undefined,
    `${label}.credit needs both license and licenseUrl, or neither (your own photo)`);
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
  assert.match(data.note ?? '', /hours subject to change/i, 'note should say "Hours subject to change" (Jira PH-5)');
  assertUniqueIds(data.locations, 'locations');

  data.locations.forEach((loc) => {
    assertText(loc.name, `${loc.id}.name`);
    assertText(loc.kind, `${loc.id}.kind`);
    if (loc.keywords !== undefined) assert.ok(Array.isArray(loc.keywords), `${loc.id}.keywords should be an array`);
    assertPhoto(loc, loc.id);
    assert.equal(typeof loc.hours, 'object', `${loc.id}.hours should be an object`);
    Object.keys(loc.hours).forEach((day) => {
      assert.ok(DAY_KEYS.includes(day), `${loc.id}.hours has unknown day key "${day}"`);
    });
    // All 7 days are listed, so a closed day is an explicit [] rather than a missing key (Jira PH-5)
    DAY_KEYS.forEach((day) => {
      assert.ok(Array.isArray(loc.hours[day]), `${loc.id}.hours.${day} is missing (use [] for a day with no service)`);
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
    assertPhoto(p, p.id);
    assert.ok(Number.isFinite(p.lat) && Number.isFinite(p.lng), `${p.id} needs numeric lat/lng`);
    // ~5 km box around the campus center catches swapped lat/lng or a dropped minus sign.
    assert.ok(Math.abs(p.lat - center.lat) < 0.05 && Math.abs(p.lng - center.lng) < 0.05,
      `${p.id} (${p.lat}, ${p.lng}) is not near the campus center (${center.lat}, ${center.lng})`);
  });

  // Every filter chip finds at least one place (Jira PH-6: every wireframe category is covered)
  chipCategories.forEach((category) => {
    assert.ok(data.places.some((p) => p.category === category), `no place in locations.json has category "${category}"`);
  });
  assert.equal(typeof data.coordinatesVerified, 'boolean', 'coordinatesVerified should be true or false');
  assertText(data.note, 'locations.json note (where the coordinates came from)');
});

test('locations.json: every dining spot has a map place, and the weather uses the campus center', () => {
  const { center, places } = readJSON('data/locations.json');
  // The three dining spots share their id across files (README "Adding a photo")
  const placeIds = places.map((p) => p.id);
  readJSON('data/dining.json').locations.forEach((loc) => {
    assert.ok(placeIds.includes(loc.id), `dining.json "${loc.id}" has no place with that id in locations.json`);
  });

  // dashboard.js asks Open-Meteo for the weather at CAMPUS; it should be the map's center
  const match = readText('js/dashboard.js').match(/const CAMPUS = \{ lat: (-?[\d.]+), lng: (-?[\d.]+) \}/);
  assert.ok(match, 'js/dashboard.js should define const CAMPUS = { lat: …, lng: … }');
  assert.deepEqual({ lat: Number(match[1]), lng: Number(match[2]) }, center,
    'the weather location (CAMPUS in js/dashboard.js) should match "center" in locations.json');
});

test('img/: every image is compressed to 200 KB or less', () => {
  const files = fs.readdirSync(path.join(ROOT, 'img')).filter((f) => !f.startsWith('.'));
  assert.ok(files.length > 0, 'img/ should hold at least the logo');
  files.forEach((f) => {
    const { size } = fs.statSync(path.join(ROOT, 'img', f));
    assert.ok(size <= MAX_IMAGE_BYTES, `img/${f} is ${Math.round(size / 1024)} KB; compress it to 200 KB or less`);
  });
});
