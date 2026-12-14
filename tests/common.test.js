/* =====================================================================
   common.test.js — unit tests for the shared helpers in js/common.js
   (time formatting, open/closed logic, countdown text, storage, escaping,
   the dark/light theme choice, the reduced-motion setting)
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadBrowserScripts, fakeStorage, fakeMatchMedia, fakeThemeButton, normalizeSpaces, readJSON,
} = require('./helpers');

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

const HOUR_MS = 60 * 60 * 1000;

// Weeks to sweep hour by hour. The two DST weeks start the day before the US
// clock change (America/New_York): spring forward Sun 8 Mar 2026 2:00 AM → 3:00 AM,
// fall back Sun 1 Nov 2026 2:00 AM → 1:00 AM.
const SWEEP_WEEKS = [
  { name: 'a normal week', start: new Date(2026, 11, MON, 0, 5) },
  { name: 'the spring-forward week', start: new Date(2026, 2, 7, 0, 5) },
  { name: 'the fall-back week', start: new Date(2026, 9, 31, 0, 5) },
];

test('the pinned America/New_York time zone is in effect, with both 2026 DST changes', () => {
  // If TZ weren't applied, these offsets would be the machine's, and the DST sweeps below would test nothing.
  assert.equal(new Date(2026, 2, 7, 12).getTimezoneOffset(), 300, 'EST (UTC-5) before spring forward');
  assert.equal(new Date(2026, 2, 8, 12).getTimezoneOffset(), 240, 'EDT (UTC-4) after spring forward');
  assert.equal(new Date(2026, 9, 31, 12).getTimezoneOffset(), 240, 'EDT before fall back');
  assert.equal(new Date(2026, 10, 1, 12).getTimezoneOffset(), 300, 'EST after fall back');
});

SWEEP_WEEKS.forEach(({ name, start }) => {
  test(`nextChange agrees with isOpenNow for the real dining.json, every hour of ${name}`, () => {
    const { locations } = readJSON('data/dining.json');
    // Every posted open/close time, as minutes after midnight, to check events land on a posted wall-clock time
    const postedMinutes = (loc) => new Set(Object.values(loc.hours).flat()
      .flatMap((b) => [b.open, b.close])
      .map((hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))));

    locations.forEach((loc) => {
      const posted = postedMinutes(loc);
      // Step in real elapsed hours (not wall-clock hours), so a DST week has a
      // skipped 2 AM in spring and a repeated 1 AM in the fall.
      for (let step = 0; step < 7 * 24; step += 1) {
        const now = new Date(start.getTime() + step * HOUR_MS);
        const change = nextChange(loc, now);
        const where = `${loc.id} at ${now}`;
        assert.equal(typeof change.text, 'string', where);
        assert.ok(change.text.length > 0, where);
        assert.equal(change.open, isOpenNow(loc, now).open, `open state agrees: ${where}`);
        if (change.at) {
          assert.ok(change.ms > 0, `next change is in the future: ${where}`);
          assert.equal(change.ms, change.at - now, `ms is the real time until the change: ${where}`);
          const atMinutes = change.at.getHours() * 60 + change.at.getMinutes();
          assert.ok(posted.has(atMinutes), `next change lands on a posted time, not an hour off: ${where}`);
        }
      }
    });
  });
});

test('nextChange and isOpenNow use wall-clock hours across a DST change', () => {
  // Made-up location: Sunday breakfast, and a Saturday-night block that runs past 2 AM.
  const weekend = {
    hours: {
      sat: [{ meal: 'Late night', open: '23:00', close: '03:00' }],
      sun: [{ meal: 'Breakfast', open: '09:00', close: '10:00' }],
    },
  };

  // Sat 8 PM → Sun 9 AM is 13 wall-clock hours: 12 real hours in spring, 14 in the fall.
  const spring = nextChange(weekend, new Date(2026, 2, 7, 20, 0));
  assert.equal(spring.ms, 3 * HOUR_MS, 'until Late night (11 PM) is unaffected');
  const springBreakfast = nextChange(weekend, new Date(2026, 2, 8, 3, 0));
  assert.equal(springBreakfast.text, 'Breakfast starts in 6h', '3 AM → 9 AM on spring-forward day');
  assert.equal(springBreakfast.at.getHours(), 9);
  const springLong = nextChange({ hours: { sun: weekend.hours.sun } }, new Date(2026, 2, 7, 20, 0));
  assert.equal(springLong.ms, 12 * HOUR_MS, 'spring forward: one hour shorter');
  assert.equal(springLong.at.getHours(), 9, 'still opens at 9 AM wall-clock time');

  const fallLong = nextChange({ hours: { sun: weekend.hours.sun } }, new Date(2026, 9, 31, 20, 0));
  assert.equal(fallLong.ms, 14 * HOUR_MS, 'fall back: one hour longer');
  assert.equal(fallLong.at.getHours(), 9);

  // The Saturday-night block ends at 3 AM wall-clock time on both DST Sundays.
  assert.equal(isOpenNow(weekend, new Date(2026, 2, 8, 1, 30)).open, true, 'spring: open at 1:30 AM');
  assert.equal(isOpenNow(weekend, new Date(2026, 2, 8, 3, 0)).open, false, 'spring: closed at 3:00 AM');
  assert.equal(nextChange(weekend, new Date(2026, 2, 8, 1, 0)).ms, HOUR_MS,
    'spring: 1 AM → 3 AM is one real hour (2 AM is skipped)');
  assert.equal(nextChange(weekend, new Date(2026, 10, 1, 0, 0)).ms, 4 * HOUR_MS,
    'fall: midnight → 3 AM is four real hours (1 AM happens twice)');
  assert.equal(isOpenNow(weekend, new Date(2026, 10, 1, 3, 0)).open, false, 'fall: closed at 3:00 AM');
});

test('escapeHTML escapes markup characters and handles null', () => {
  assert.equal(escapeHTML('<b>Tom & Jerry</b>'), '&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;');
  assert.equal(escapeHTML(null), '');
  assert.equal(escapeHTML(undefined), '');
});

test('photoHTML: an <img> with alt, width and height, or nothing when there is no photo', () => {
  const photoHTML = get('photoHTML');
  assert.equal(photoHTML({ image: 'img/pitts.jpg', alt: 'Pitts Dining Hall serving line', width: 800, height: 500 }),
    '<img src="img/pitts.jpg" alt="Pitts Dining Hall serving line" width="800" height="500" loading="lazy" decoding="async">');
  // No photo → no placeholder box: the caller leaves the frame out
  assert.equal(photoHTML({ image: '', alt: 'unused' }), '');
  assert.equal(photoHTML({}), '');
  assert.equal(photoHTML(null), '');
  // Data is escaped, quotes included (the values sit inside "…" attributes)
  assert.equal(photoHTML({ image: 'img/a.jpg', alt: 'The "Hill" <Grill> & Bistro', width: 1, height: 1 }),
    '<img src="img/a.jpg" alt="The &quot;Hill&quot; &lt;Grill&gt; &amp; Bistro" width="1" height="1" loading="lazy" decoding="async">');
  // A missing alt still gives alt="" rather than no alt at all (data.test.js requires one with a photo)
  assert.match(photoHTML({ image: 'img/a.jpg' }), /\salt=""/);
});

test('every photo in the data renders with its alt text and size', () => {
  const photoHTML = get('photoHTML');
  const items = [...readJSON('data/dining.json').locations, ...readJSON('data/locations.json').places];
  items.filter((item) => item.image).forEach((item) => {
    const html = photoHTML(item);
    assert.ok(html.includes(` alt="${escapeHTML(item.alt).replace(/"/g, '&quot;')}"`), `${item.id}: alt text`);
    assert.ok(html.includes(` width="${item.width}" height="${item.height}"`), `${item.id}: width and height`);
  });
});

test('photoCreditHTML: title, author and license, linked; nothing without a photo or credit', () => {
  const photoCreditHTML = get('photoCreditHTML');
  const credit = {
    title: 'LaGrange College Library',
    url: 'https://www.flickr.com/photos/1/2',
    author: 'McCain Library @ Erskine College and Seminary',
    license: 'CC BY-NC-ND 2.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-nc-nd/2.0/',
  };
  assert.equal(photoCreditHTML({ image: 'img/a.jpg', credit }),
    'Photo: <a href="https://www.flickr.com/photos/1/2">“LaGrange College Library”</a> by McCain Library @ Erskine College and Seminary, '
    + '<a href="https://creativecommons.org/licenses/by-nc-nd/2.0/">CC BY-NC-ND 2.0</a>');
  // Your own photo: just the author
  assert.equal(photoCreditHTML({ image: 'img/a.jpg', credit: { author: 'Jo Student' } }), 'Photo by Jo Student');
  // No title: the author links to the photo's page
  assert.equal(photoCreditHTML({ image: 'img/a.jpg', credit: { author: 'Jo', url: 'https://example.org/p' } }),
    'Photo by <a href="https://example.org/p">Jo</a>');
  // No photo, no credit, or no author → no line
  assert.equal(photoCreditHTML({ image: '', credit }), '');
  assert.equal(photoCreditHTML({ image: 'img/a.jpg' }), '');
  assert.equal(photoCreditHTML({ image: 'img/a.jpg', credit: { title: 'x' } }), '');
  assert.equal(photoCreditHTML(null), '');
  // Data is escaped, and only http(s) URLs become links
  assert.equal(photoCreditHTML({ image: 'img/a.jpg', credit: { author: '<b>A & "B"</b>', url: 'javascript:alert(1)', license: 'L', licenseUrl: 'https://x.org/?a="b"' } }),
    'Photo by &lt;b&gt;A &amp; "B"&lt;/b&gt;, <a href="https://x.org/?a=&quot;b&quot;">L</a>');
});

test('every photo in the data renders a credit line with its author and license', () => {
  const photoCreditHTML = get('photoCreditHTML');
  const items = [...readJSON('data/dining.json').locations, ...readJSON('data/locations.json').places];
  items.filter((item) => item.image).forEach((item) => {
    const html = photoCreditHTML(item);
    assert.ok(html.includes(escapeHTML(item.credit.author)), `${item.id}: credit names the author`);
    if (item.credit.license) {
      assert.ok(html.includes(`<a href="${item.credit.licenseUrl}">${escapeHTML(item.credit.license)}</a>`), `${item.id}: license is linked`);
    }
  });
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

/* ---------- Theme (dark mode) ---------- */

const THEME_ATTR = "document.documentElement.getAttribute('data-bs-theme')";

/** Storage that already holds a saved theme value (stored as JSON, like saveJSON does). */
const storageWithTheme = (value) => {
  const storage = fakeStorage();
  storage.setItem('ph-theme', JSON.stringify(value));
  return storage;
};

test('resolveTheme: a saved choice wins, otherwise the OS setting decides', () => {
  const resolveTheme = get('resolveTheme');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('light', true), 'light', 'a saved "light" beats an OS in dark mode');
  assert.equal(resolveTheme(null, true), 'dark', 'first visit: follow the OS');
  assert.equal(resolveTheme(null, false), 'light');
  assert.equal(resolveTheme('purple', true), 'dark', 'an unknown saved value counts as no choice');
  assert.equal(resolveTheme(42, false), 'light');
});

test('common.js sets <html data-bs-theme> as soon as it loads', () => {
  const cases = [
    ['nothing saved, OS light', {}, 'light'],
    ['nothing saved, OS dark', { matchMedia: fakeMatchMedia(true) }, 'dark'],
    ['nothing saved, no matchMedia', {}, 'light'],
    ['saved dark, OS light', { localStorage: storageWithTheme('dark'), matchMedia: fakeMatchMedia(false) }, 'dark'],
    ['saved light, OS dark', { localStorage: storageWithTheme('light'), matchMedia: fakeMatchMedia(true) }, 'light'],
    ['storage blocked, OS dark', { localStorage: fakeStorage({ broken: true }), matchMedia: fakeMatchMedia(true) }, 'dark'],
  ];
  cases.forEach(([label, options, expected]) => {
    assert.equal(loadBrowserScripts(['js/common.js'], options)(THEME_ATTR), expected, label);
  });
});

test('toggleTheme flips the theme and saves the choice for the next page', () => {
  const storage = fakeStorage();
  const page = loadBrowserScripts(['js/common.js'], { localStorage: storage, matchMedia: fakeMatchMedia(false) });
  assert.equal(page('toggleTheme')(), 'dark');
  assert.equal(page(THEME_ATTR), 'dark');
  assert.equal(storage.getItem('ph-theme'), '"dark"');

  // The next page (or a reload) starts in the saved theme even though the OS is light
  assert.equal(loadBrowserScripts(['js/common.js'], { localStorage: storage, matchMedia: fakeMatchMedia(false) })(THEME_ATTR), 'dark');

  assert.equal(page('toggleTheme')(), 'light');
  assert.equal(page(THEME_ATTR), 'light');
  assert.equal(storage.getItem('ph-theme'), '"light"', 'switching back is saved too, so it beats a dark OS later');

  // Blocked storage: the toggle still works for this page, it just isn't remembered
  const blocked = loadBrowserScripts(['js/common.js'], { localStorage: fakeStorage({ broken: true }) });
  assert.doesNotThrow(() => blocked('toggleTheme')());
  assert.equal(blocked(THEME_ATTR), 'dark');
});

/**
 * Load common.js with a header toggle and run initThemeToggle(), as DOMContentLoaded would.
 * @returns {{ page: Function, button: object, os: Function, theme: () => string, state: () => object }}
 */
function themePage({ storage = fakeStorage(), osDark = false } = {}) {
  const os = fakeMatchMedia(osDark);
  const button = fakeThemeButton();
  const page = loadBrowserScripts(['js/common.js'], { localStorage: storage, matchMedia: os, elements: { themeToggle: button } });
  page('initThemeToggle')();
  const theme = () => page(THEME_ATTR);
  // The page's theme plus what the button shows, which should always agree
  const state = () => ({ theme: theme(), pressed: button.getAttribute('aria-pressed'), icon: button.icon.className });
  return { page, button, os, theme, state };
}
const DARK = { theme: 'dark', pressed: 'true', icon: 'bi bi-sun' };
const LIGHT = { theme: 'light', pressed: 'false', icon: 'bi bi-moon' };

test('initThemeToggle: the button matches the theme on load, and a click flips both', () => {
  const { button, state } = themePage({ osDark: true });
  assert.deepEqual(state(), DARK, 'dark OS, nothing saved: pressed with a sun icon');
  button.click();
  assert.deepEqual(state(), LIGHT, 'click: light, not pressed, moon icon');
});

test('OS theme changes are followed until the user picks a theme, then ignored', () => {
  const storage = fakeStorage();
  const { button, os, state } = themePage({ storage });
  os.setDark(true);
  assert.deepEqual(state(), DARK, 'no pick yet: the page follows the OS to dark');
  os.setDark(false);
  assert.deepEqual(state(), LIGHT, '...and back to light');

  button.click(); // pick dark
  os.setDark(true);
  os.setDark(false);
  assert.deepEqual(state(), DARK, 'after a pick, OS changes leave the page alone');
  assert.equal(storage.getItem('ph-theme'), '"dark"');
});

test('pageshow (back/forward cache) picks up a theme chosen on another page', () => {
  const storage = fakeStorage();
  const { page, state } = themePage({ storage });
  assert.deepEqual(state(), LIGHT);
  storage.setItem('ph-theme', JSON.stringify('dark')); // the user switched on another page
  page('window').dispatch('pageshow', { persisted: true });
  assert.deepEqual(state(), DARK, 'restored page shows the saved dark theme, button included');
});

test('with storage blocked, the pick survives OS changes and pageshow for this page', () => {
  const { page, button, os, state } = themePage({ storage: fakeStorage({ broken: true }), osDark: true });
  assert.deepEqual(state(), DARK, 'starts from the OS setting');
  button.click(); // pick light; it can't be saved
  assert.deepEqual(state(), LIGHT);
  os.setDark(false);
  os.setDark(true);
  assert.deepEqual(state(), LIGHT, 'an OS change does not undo the pick');
  page('window').dispatch('pageshow', { persisted: true });
  assert.deepEqual(state(), LIGHT, 'nor does pageshow');
});

test('prefersReducedMotion follows the OS "reduce motion" setting', () => {
  const reduced = (options) => loadBrowserScripts(['js/common.js'], options)('prefersReducedMotion()');
  assert.equal(reduced({}), false, 'no matchMedia (can\'t tell): animate as usual');
  assert.equal(reduced({ matchMedia: fakeMatchMedia(false) }), false, 'OS has no preference');
  assert.equal(reduced({ matchMedia: fakeMatchMedia(false, { reducedMotion: true }) }), true, 'OS asks for reduced motion');
  assert.equal(reduced({ matchMedia: fakeMatchMedia(true, { reducedMotion: true }) }), true, 'independent of the dark-mode setting');
});

/* ---------- Edge cases (PH-29): fake times against the real dining.json ---------- */

const THU = 17; const SUN = 20;
const atSec = (day, hh, mm, ss, ms = 0) => new Date(2026, 11, day, hh, mm, ss, ms);
const realLocations = readJSON('data/dining.json').locations;
const real = Object.fromEntries(realLocations.map((loc) => [loc.id, loc]));

/**
 * Every location's open state and next-change text at `now`, spaces normalized.
 * @param {Date} now
 * @returns {Object<string, string>} id → e.g. "OPEN · Lunch ends in 3h"
 */
const statusAt = (now) => Object.fromEntries(realLocations.map((loc) => {
  const change = nextChange(loc, now);
  return [loc.id, `${change.open ? 'OPEN' : 'CLOSED'} · ${normalizeSpaces(change.text)}`];
}));

test('11:59 PM → 12:01 AM: closed overnight, counting down to the morning', () => {
  assert.deepEqual(statusAt(at(THU, 23, 59)), {
    pitts: 'CLOSED · Opens tomorrow at 7:30 AM',
    'hill-grill': 'CLOSED · Opens tomorrow at 11:00 AM',
    starbucks: 'CLOSED · Opens tomorrow at 7:30 AM',
  }, 'Thursday 11:59 PM');
  assert.deepEqual(statusAt(at(FRI, 0, 1)), {
    pitts: 'CLOSED · Breakfast starts in 7h 29m',
    'hill-grill': 'CLOSED · Lunch starts in 10h 59m',
    starbucks: 'CLOSED · Morning starts in 7h 29m',
  }, 'Friday 12:01 AM: the new day\'s first block');
});

test('Friday night → Saturday: weekend closures skip ahead to Monday', () => {
  assert.deepEqual(statusAt(at(FRI, 18, 59)), {
    pitts: 'OPEN · Dinner ends in 1m',
    'hill-grill': 'CLOSED · Opens Monday at 11:00 AM',
    starbucks: 'CLOSED · Opens Monday at 7:30 AM',
  }, 'Friday 6:59 PM (Friday dinner ends at 7:00, not 7:30)');
  assert.deepEqual(statusAt(at(FRI, 23, 59)), {
    pitts: 'CLOSED · Opens tomorrow at 10:30 AM',
    'hill-grill': 'CLOSED · Opens Monday at 11:00 AM',
    starbucks: 'CLOSED · Opens Monday at 7:30 AM',
  }, 'Friday 11:59 PM');
  assert.deepEqual(statusAt(at(SAT, 0, 1)), {
    pitts: 'CLOSED · Brunch starts in 10h 29m',
    'hill-grill': 'CLOSED · Opens Monday at 11:00 AM',
    starbucks: 'CLOSED · Opens Monday at 7:30 AM',
  }, 'Saturday 12:01 AM');
  assert.deepEqual(statusAt(at(SUN, 23, 59)), {
    pitts: 'CLOSED · Opens tomorrow at 7:30 AM',
    'hill-grill': 'CLOSED · Opens tomorrow at 11:00 AM',
    starbucks: 'CLOSED · Opens tomorrow at 7:30 AM',
  }, 'Sunday 11:59 PM: Monday is "tomorrow" again');
});

test('Sunday brunch opens and closes on the minute', () => {
  assert.equal(statusAt(at(SUN, 10, 29)).pitts, 'CLOSED · Brunch starts in 1m');
  assert.equal(statusAt(at(SUN, 10, 30)).pitts, 'OPEN · Brunch ends in 2h 30m', 'open at exactly 10:30');
  assert.equal(statusAt(atSec(SUN, 12, 59, 30)).pitts, 'OPEN · Brunch ends in 1m', '30 s left rounds up, never "0m"');
  assert.equal(statusAt(at(SUN, 13, 0)).pitts, 'CLOSED · Dinner starts in 4h', 'closed at exactly 1:00');
  assert.equal(isOpenNow(real.pitts, at(SUN, 12, 0)).block.meal, 'Brunch');
});

test('exactly at an open or close minute (and one millisecond either side)', () => {
  const cases = [
    { id: 'hill-grill', day: FRI, open: [11, 0], close: [14, 0] },
    { id: 'starbucks', day: MON, open: [16, 0], close: [22, 0] },
    { id: 'pitts', day: THU, open: [17, 0], close: [19, 30] },
  ];
  cases.forEach(({ id, day, open, close }) => {
    const loc = real[id];
    const openAt = at(day, ...open);
    const closeAt = at(day, ...close);
    const just = (date, ms) => new Date(date.getTime() + ms);
    assert.equal(isOpenNow(loc, just(openAt, -1)).open, false, `${id}: closed 1 ms before opening`);
    assert.equal(isOpenNow(loc, openAt).open, true, `${id}: open on the opening minute`);
    assert.equal(isOpenNow(loc, just(closeAt, -1)).open, true, `${id}: open 1 ms before closing`);
    assert.equal(isOpenNow(loc, closeAt).open, false, `${id}: closed on the closing minute`);
    assert.equal(nextChange(loc, just(closeAt, -1)).text.endsWith(' 1m'), true, `${id}: last moment shows 1m`);
    assert.equal(nextChange(loc, openAt).at.getTime(), closeAt.getTime(), `${id}: counts down to the close`);
  });
});

test('a place open one day a week still shows when it next opens', () => {
  const weekly = { hours: { mon: [{ meal: 'Lunch', open: '11:00', close: '13:00' }] } };
  const after = nextChange(weekly, at(MON, 14));
  assert.equal(normalizeSpaces(after.text), 'Opens Monday at 11:00 AM', 'not "No upcoming hours posted"');
  assert.equal(after.at.getTime(), at(MON + 7, 11).getTime(), 'a week later');
  assert.equal(normalizeSpaces(nextChange(weekly, at(TUE, 9)).text), 'Opens Monday at 11:00 AM');
});

test('real dining.json, every minute of a week: the countdown is never negative, "0m" or stuck', () => {
  const start = at(MON, 0, 0);
  realLocations.forEach((loc) => {
    let prev = null;
    for (let minute = 0; minute < 7 * 24 * 60; minute += 1) {
      // Each minute exactly on the minute and with 1 ms to go, as a refresh tick could land either way
      [0, 59999].forEach((extra) => {
        const now = new Date(start.getTime() + minute * 60000 + extra);
        const change = nextChange(loc, now);
        const where = `${loc.id} at ${now}`;
        assert.ok(change.at, `always a next change: ${where}`);
        assert.ok(change.ms > 0, `in the future: ${where}`);
        assert.doesNotMatch(change.text, /-|\b0m\b|\b0h\b|<1m/, `no negative, 0m or <1m countdown: ${where}`);
        if (extra === 0 && prev && prev.at.getTime() === change.at.getTime()) {
          assert.equal(prev.ms - change.ms, 60000, `counting down to the same change, it drops by a minute: ${where}`);
        }
        if (extra === 0) prev = change;
      });
    }
  });
});

test('msUntilNextMinute: the wait until the clock next shows :00 seconds', () => {
  const msUntilNextMinute = get('msUntilNextMinute');
  assert.equal(msUntilNextMinute(atSec(FRI, 13, 59, 30, 250)), 29750);
  assert.equal(msUntilNextMinute(atSec(FRI, 13, 59, 59, 999)), 1);
  assert.equal(msUntilNextMinute(atSec(FRI, 14, 0, 0, 0)), 60000, 'on the minute: wait a whole minute');
  assert.equal(msUntilNextMinute(atSec(SAT, 23, 59, 58)), 2000, 'across midnight');
});

test('everyMinute: the refresh keeps going after a callback throws', () => {
  // A fake setTimeout: queue the timers so the test can fire them one at a time
  const timers = [];
  const page = loadBrowserScripts(['js/common.js'], { globals: { setTimeout: (fn, ms) => timers.push({ fn, ms }) } });
  let calls = 0;
  page('everyMinute')(() => {
    calls += 1;
    if (calls === 1) throw new Error('render failed (test)');
  });
  assert.equal(timers.length, 1, 'waits for the next minute');
  assert.ok(timers[0].ms > 50 && timers[0].ms <= 60050, `waits until just past the next minute (${timers[0].ms} ms)`);
  assert.throws(() => timers.shift().fn(), /render failed/, 'the first tick throws');
  assert.equal(timers.length, 1, 'the next tick was set up anyway');
  timers.shift().fn();
  assert.equal(calls, 2, 'and it runs the callback again');
  assert.equal(timers.length, 1, 'and keeps going');
});
