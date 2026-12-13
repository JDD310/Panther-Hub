/* =====================================================================
   common.test.js — unit tests for the shared helpers in js/common.js
   (time formatting, open/closed logic, countdown text, storage, escaping)
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserScripts, fakeStorage, normalizeSpaces, readJSON } = require('./helpers');

const get = loadBrowserScripts(['js/common.js']);
const formatCountdown = get('formatCountdown');
const formatHHMM = get('formatHHMM');
const isOpenNow = get('isOpenNow');
const nextChange = get('nextChange');
const escapeHTML = get('escapeHTML');

// Fixed dates (local time, America/New_York): Mon 14 Dec 2026 … Sun 20 Dec 2026
const at = (day, hh, mm = 0) => new Date(2026, 11, day, hh, mm);
const MON = 14; const TUE = 15; const WED = 16; const FRI = 18; const SAT = 19;

// A made-up location that covers the tricky cases: two blocks, an empty day, an overnight block.
const sample = {
  id: 'sample',
  hours: {
    mon: [
      { meal: 'Breakfast', open: '07:30', close: '10:00' },
      { meal: 'Lunch', open: '11:00', close: '14:00' },
    ],
    tue: [{ meal: 'Breakfast', open: '07:30', close: '10:00' }],
    wed: [],
    fri: [{ meal: 'Late night', open: '20:00', close: '01:00' }],
  },
};

test('formatCountdown rounds up to whole minutes and formats hours', () => {
  assert.equal(formatCountdown(0), '<1m');
  assert.equal(formatCountdown(-5000), '<1m');
  assert.equal(formatCountdown(30 * 1000), '1m');
  assert.equal(formatCountdown(42 * 60000), '42m');
  assert.equal(formatCountdown(60 * 60000), '1h');
  assert.equal(formatCountdown(135 * 60000), '2h 15m');
});

test('formatHHMM turns 24-hour JSON times into 12-hour clock text', () => {
  assert.equal(normalizeSpaces(formatHHMM('07:30')), '7:30 AM');
  assert.equal(normalizeSpaces(formatHHMM('17:00')), '5:00 PM');
  assert.equal(normalizeSpaces(formatHHMM('00:15')), '12:15 AM');
  assert.equal(normalizeSpaces(formatHHMM('12:00')), '12:00 PM');
});

test('isOpenNow: open inside a block, closed at the exact closing minute', () => {
  assert.equal(isOpenNow(sample, at(MON, 7, 30)).open, true, 'opens on the minute');
  assert.equal(isOpenNow(sample, at(MON, 8)).block.meal, 'Breakfast');
  assert.equal(isOpenNow(sample, at(MON, 10)).open, false, 'closing time is exclusive');
  assert.equal(isOpenNow(sample, at(MON, 10, 30)).open, false, 'gap between meals');
  assert.equal(isOpenNow(sample, at(WED, 12)).open, false, 'empty day');
});

test('isOpenNow: an overnight block stays open past midnight into the next day', () => {
  assert.equal(isOpenNow(sample, at(FRI, 23, 30)).open, true);
  assert.equal(isOpenNow(sample, at(SAT, 0, 30)).open, true, 'Friday block still open Saturday 12:30 AM');
  assert.equal(isOpenNow(sample, at(SAT, 1)).open, false);
});

test('nextChange describes the next open/close event', () => {
  assert.equal(nextChange(sample, at(MON, 9, 18)).text, 'Breakfast ends in 42m');
  assert.equal(nextChange(sample, at(MON, 10, 30)).text, 'Lunch starts in 30m');
  assert.equal(normalizeSpaces(nextChange(sample, at(MON, 15)).text), 'Opens tomorrow at 7:30 AM');
  assert.equal(normalizeSpaces(nextChange(sample, at(TUE, 12)).text), 'Opens Friday at 8:00 PM');
  assert.equal(nextChange(sample, at(SAT, 0, 30)).text, 'Late night ends in 30m');

  const none = nextChange({ hours: {} }, at(MON, 12));
  assert.equal(none.text, 'No upcoming hours posted');
  assert.equal(none.ms, Infinity);
});

test('nextChange never throws and always returns text for the real dining.json, every hour of a week', () => {
  const { locations } = readJSON('data/dining.json');
  locations.forEach((loc) => {
    for (let hour = 0; hour < 7 * 24; hour += 1) {
      const now = new Date(2026, 11, MON, hour, 5);
      const change = nextChange(loc, now);
      assert.equal(typeof change.text, 'string', `${loc.id} at ${now}`);
      assert.ok(change.text.length > 0);
      assert.equal(change.open, isOpenNow(loc, now).open, `${loc.id} open state agrees at ${now}`);
    }
  });
});

test('escapeHTML escapes markup characters and handles null', () => {
  assert.equal(escapeHTML('<b>Tom & Jerry</b>'), '&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;');
  assert.equal(escapeHTML(null), '');
  assert.equal(escapeHTML(undefined), '');
});

test('loadJSON / saveJSON round-trip, and fall back when storage is blocked', () => {
  const ok = loadBrowserScripts(['js/common.js']);
  assert.deepEqual(ok('loadJSON')('missing', ['fallback']), ['fallback']);
  ok('saveJSON')('ph-test', { a: 1 });
  // The object is created inside the sandbox, so compare it by value, not by prototype.
  assert.equal(JSON.stringify(ok('loadJSON')('ph-test', null)), '{"a":1}');

  const blocked = loadBrowserScripts(['js/common.js'], { localStorage: fakeStorage({ broken: true }) });
  assert.doesNotThrow(() => blocked('saveJSON')('ph-test', { a: 1 }));
  assert.equal(blocked('loadJSON')('ph-test', 'fallback'), 'fallback');
});
