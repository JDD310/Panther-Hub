/* =====================================================================
   common.js — shared helpers loaded on every page (before the page script)
   Contents:
     1. Data loading (fetchJSON)
     2. localStorage helpers (loadJSON / saveJSON)
     3. Time formatting helpers
     4. Dining hours logic (isOpenNow / nextChange) — used by the
        Dashboard AND the Dining page so the rules live in one place;
        also the HTML builders (status pill, escapeHTML/escapeAttr,
        photoHTML, photoCreditHTML)
     5. Theme (dark mode): saved choice or OS setting, applied on load
     6. Shared page setup (footer year, dark-mode toggle)
     7. Reduced motion (prefersReducedMotion), read by map.js before it animates
   Loaded in <head> on every page (so the theme is set before anything is
   drawn); the page scripts load at the end of <body> and use these helpers.
   ===================================================================== */

/* ---------- 1. Data loading ---------- */

/**
 * Fetch a JSON file and return the parsed object.
 * Throws on network errors or non-2xx responses so callers can show an error state.
 * Note: fetch() of local files fails over file:// — use Live Server or `python3 -m http.server`.
 * @param {string} url - relative path (e.g. "data/dining.json") or full API URL
 * @returns {Promise<any>} the parsed JSON body; each caller documents the shape it expects
 */
async function fetchJSON(url) {
  // API CALL: a plain GET with no options. Every source this app uses (the local data/*.json
  // files, Open-Meteo) is free and keyless, so there are no headers or tokens; any query
  // parameters are already part of `url`. Every fetch in the app goes through here.
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Request failed (${response.status}) for ${url}`);
  }
  return response.json();
}

/* ---------- 2. localStorage helpers ----------
   Wrapped in try/catch because storage can be blocked (private mode, etc.).
   Used for dining favorites, saved spots, and the theme preference. */

/**
 * Read a JSON value from localStorage.
 * @param {string} key
 * @param {any} fallback - returned when the key is missing or unreadable
 * @returns {any} the parsed value, or `fallback`
 */
function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

/**
 * Save a value to localStorage as JSON. Fails silently if storage is unavailable.
 * @param {string} key
 * @param {any} value
 */
function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    /* storage full or blocked — the app still works, it just won't remember */
  }
}

/* ---------- 3. Time formatting ---------- */

/** Day keys in the same order as Date.getDay() (0 = Sunday). Matches dining.json. */
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** Full day names in the same order, for text like "Opens Monday at 11:00 AM". */
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Turn a millisecond span into a short countdown string.
 * @param {number} ms
 * @returns {string} e.g. "2h 15m", "42m", "<1m"
 */
function formatCountdown(ms) {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60000));
  if (totalMinutes < 1) return '<1m';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/**
 * Format a Date as a short clock time, e.g. "7:30 AM".
 * @param {Date} date
 * @returns {string}
 */
function formatTime(date) {
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * Format a "HH:MM" 24-hour string from the JSON as "7:30 AM".
 * @param {string} hhmm - e.g. "07:30" or "17:30"
 * @returns {string} e.g. "7:30 AM", "5:30 PM"
 */
function formatHHMM(hhmm) {
  return formatTime(dateAt(new Date(), hhmm));
}

/* ---------- 4. Dining hours logic ----------
   Times are built as real Date objects (not string math) so comparisons
   work across midnight and day boundaries. */

/**
 * Build a Date on the same calendar day as `base` at the given "HH:MM" time.
 * @param {Date} base
 * @param {string} hhmm - 24-hour time, e.g. "17:30"
 * @returns {Date} a new Date (`base` is not changed)
 */
function dateAt(base, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(base);
  d.setHours(h, m, 0, 0);
  return d;
}

/**
 * Get a location's meal blocks for one calendar day as Date ranges, sorted by start.
 * A close time earlier than the open time (e.g. 20:00–01:00) rolls into the next day.
 * @param {object} location - one entry from dining.json "locations"
 * @param {Date} day - any time on the day you want
 * @returns {{meal: string, start: Date, end: Date}[]}
 */
function getBlocksForDay(location, day) {
  const blocks = location.hours[DAY_KEYS[day.getDay()]] || [];
  return blocks
    .map((b) => {
      const start = dateAt(day, b.open);
      const end = dateAt(day, b.close);
      if (end <= start) end.setDate(end.getDate() + 1); // overnight block
      return { meal: b.meal, start, end };
    })
    .sort((a, b) => a.start - b.start);
}

/**
 * Is the location open right now?
 * Checks yesterday's blocks too, in case one ran past midnight.
 * @param {object} location
 * @param {Date} [now=new Date()]
 * @returns {{open: boolean, block: ({meal:string,start:Date,end:Date}|null)}}
 */
function isOpenNow(location, now = new Date()) {
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const candidates = [...getBlocksForDay(location, yesterday), ...getBlocksForDay(location, now)];
  const block = candidates.find((b) => now >= b.start && now < b.end) || null;
  return { open: block !== null, block };
}

/**
 * Describe the next open/close event for a location.
 * @param {object} location
 * @param {Date} [now=new Date()]
 * @returns {{open: boolean, at: (Date|null), ms: number, text: string}}
 *   text examples: "Lunch ends in 42m", "Dinner starts in 2h 15m",
 *                  "Opens tomorrow at 7:30 AM", "Opens Monday at 11:00 AM"
 */
function nextChange(location, now = new Date()) {
  const status = isOpenNow(location, now);

  // Currently open → count down to the end of this block
  if (status.open) {
    const ms = status.block.end - now;
    return { open: true, at: status.block.end, ms, text: `${status.block.meal} ends in ${formatCountdown(ms)}` };
  }

  // Closed → look ahead up to 7 days for the next block that starts after now
  // (offset 7 = the same weekday next week, for a place open only one day a week)
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(now);
    day.setDate(now.getDate() + offset);
    const upcoming = getBlocksForDay(location, day).find((b) => b.start > now);
    if (!upcoming) continue;

    const ms = upcoming.start - now;
    let text;
    if (offset === 0) {
      text = `${upcoming.meal} starts in ${formatCountdown(ms)}`;
    } else if (offset === 1) {
      text = `Opens tomorrow at ${formatTime(upcoming.start)}`;
    } else {
      text = `Opens ${DAY_NAMES[upcoming.start.getDay()]} at ${formatTime(upcoming.start)}`;
    }
    return { open: false, at: upcoming.start, ms, text };
  }

  return { open: false, at: null, ms: Infinity, text: 'No upcoming hours posted' };
}

/**
 * Milliseconds from `now` until the clock reaches the next whole minute.
 * @param {Date} [now=new Date()]
 * @returns {number} 1–60000, e.g. 29750 at 1:59:30.250 PM
 */
function msUntilNextMinute(now = new Date()) {
  return 60000 - (now.getSeconds() * 1000 + now.getMilliseconds());
}

/**
 * Run `callback` at the start of every clock minute, so an OPEN/CLOSED pill and its
 * countdown change on the minute they should. A plain 60-second interval starts whenever
 * the page loaded, so it could still show "OPEN · ends in 1m" up to 59 seconds after closing.
 * @param {() => void} callback
 */
function everyMinute(callback) {
  /**
   * Wait for the next minute (50 ms past it: a timer a hair early would show the old minute),
   * then set up the next wait before running, so a callback that throws can't stop the refresh.
   */
  const schedule = () => setTimeout(() => {
    schedule();
    callback();
  }, msUntilNextMinute() + 50);
  schedule();
  // Back on the tab → refresh now: browsers slow down timers in hidden tabs, by up to a minute
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') callback();
  });
}

/**
 * Build the HTML for an OPEN/CLOSED pill. Uses the word, not just a color.
 * @param {boolean} open
 * @returns {string}
 */
function statusPillHTML(open) {
  return open
    ? '<span class="status-pill is-open">OPEN</span>'
    : '<span class="status-pill is-closed">CLOSED</span>';
}

/**
 * Escape text before inserting it with innerHTML (data comes from JSON files).
 * The browser does the escaping: text set as textContent comes back from innerHTML
 * with &, < and > turned into entities.
 * @param {string} str - null/undefined count as ''
 * @returns {string}
 */
function escapeHTML(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

/**
 * Escape a value for a double-quoted attribute. escapeHTML() escapes text, which leaves
 * " as is, so a quote in the data could otherwise end the attribute early.
 * @param {*} value
 * @returns {string}
 */
function escapeAttr(value) {
  return escapeHTML(String(value ?? '')).replace(/"/g, '&quot;');
}

/**
 * Build the <img> for a dining location or map place that has a photo in its JSON
 * (`image`, `alt`, `width`, `height`), or '' when it has none, so a page shows no empty
 * placeholder box. width/height let the browser reserve the photo's space before it loads
 * (no layout shift). Dining cards crop the photo to their frame; the map shows it whole
 * (styles.css). Used by dining.js and map.js.
 * @param {{image?: string, alt?: string, width?: number, height?: number}} item
 * @returns {string}
 */
function photoHTML(item) {
  if (!item || !item.image) return '';
  return `<img src="${escapeAttr(item.image)}" alt="${escapeAttr(item.alt)}" width="${escapeAttr(item.width)}" height="${escapeAttr(item.height)}" loading="lazy" decoding="async">`;
}

/**
 * Build the credit line shown with a photo, from its JSON `credit`
 * ({ author, title?, url?, license?, licenseUrl? }), e.g.
 * Photo: "LaGrange College Library" by McCain Library…, CC BY-NC-ND 2.0
 * The title links to the photo's page and the license to its text, which Creative Commons
 * licenses ask for wherever the photo is shown. With no title it reads "Photo by <author>",
 * the author linking to the page; with no license (your own photo) it ends after the author.
 * Returns '' when there is no photo or no credit, so the caller can hide the line.
 * @param {{image?: string, credit?: {author?: string, title?: string, url?: string, license?: string, licenseUrl?: string}}} item
 * @returns {string}
 */
function photoCreditHTML(item) {
  const credit = item && item.image ? item.credit : null;
  if (!credit || !credit.author) return '';
  // Only http(s) links: anything else (e.g. a "javascript:" URL) is shown as plain text
  const link = (text, href) => (/^https?:\/\//.test(href || '')
    ? `<a href="${escapeAttr(href)}">${escapeHTML(text)}</a>`
    : escapeHTML(text));
  const work = credit.title
    ? `Photo: ${link(`“${credit.title}”`, credit.url)} by ${escapeHTML(credit.author)}`
    : `Photo by ${link(credit.author, credit.url)}`;
  const license = credit.license ? `, ${link(credit.license, credit.licenseUrl)}` : '';
  return `${work}${license}`;
}

/* ---------- 5. Theme (dark mode) ----------
   Bootstrap 5.3 switches its colors with <html data-bs-theme="dark">, and
   styles.css switches the --ph-* variables on the same attribute.
   common.js loads in <head>, so the theme below is applied before the page
   is drawn: a dark-mode reload never flashes white first. */

/** localStorage key for the user's choice: 'dark' or 'light' (missing = no choice yet). */
const THEME_KEY = 'ph-theme';
/** Media query for the OS/browser dark-mode setting. */
const DARK_QUERY = '(prefers-color-scheme: dark)';
/**
 * The theme the user picked on this page, kept in memory as well as in localStorage:
 * if storage is blocked, an OS theme change or a back/forward restore must not undo the pick.
 * @type {('dark'|'light'|null)}
 */
let pickedTheme = null;

/**
 * Decide which theme to show: a saved choice wins, otherwise follow the OS setting.
 * @param {any} saved - the value stored under THEME_KEY; anything but 'dark'/'light' counts as no choice
 * @param {boolean} prefersDark - does the OS/browser ask for dark mode?
 * @returns {'dark'|'light'}
 */
function resolveTheme(saved, prefersDark) {
  if (saved === 'dark' || saved === 'light') return saved;
  return prefersDark ? 'dark' : 'light';
}

/**
 * Does the OS/browser ask for dark mode? False when it can't tell (no matchMedia).
 * @returns {boolean}
 */
function prefersDarkScheme() {
  return typeof matchMedia === 'function' && matchMedia(DARK_QUERY).matches;
}

/**
 * The theme to show right now: the saved choice (or, when storage can't be read,
 * the choice made on this page), else the OS setting.
 * @returns {'dark'|'light'}
 */
function currentTheme() {
  return resolveTheme(loadJSON(THEME_KEY, pickedTheme), prefersDarkScheme());
}

/**
 * Switch the page to a theme by setting data-bs-theme on <html>.
 * @param {'dark'|'light'} theme
 */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-bs-theme', theme);
}

/**
 * Flip between light and dark and remember the choice for every page.
 * @returns {'dark'|'light'} the new theme
 */
function toggleTheme() {
  const next = document.documentElement.getAttribute('data-bs-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  pickedTheme = next;
  saveJSON(THEME_KEY, next);
  return next;
}

// Runs as soon as common.js loads (in <head>, before the body exists)
applyTheme(currentTheme());

/* ---------- 6. Shared page setup ---------- */

/** Put the current year into every .js-year element in the footer. */
function setFooterYear() {
  document.querySelectorAll('.js-year').forEach((el) => {
    el.textContent = new Date().getFullYear();
  });
}

/**
 * Make the header toggle match the page's theme: pressed with a sun icon
 * in dark mode, not pressed with a moon icon in light mode.
 * @param {HTMLElement} button - #themeToggle
 */
function syncThemeToggle(button) {
  const dark = document.documentElement.getAttribute('data-bs-theme') === 'dark';
  button.setAttribute('aria-pressed', String(dark));
  button.querySelector('.bi').className = `bi ${dark ? 'bi-sun' : 'bi-moon'}`;
}

/** Wire the header dark-mode button (#themeToggle) on every page. */
function initThemeToggle() {
  const button = document.getElementById('themeToggle');
  if (!button) return;
  syncThemeToggle(button);

  // Click → flip the theme and save it, so the other pages and reloads use it too
  button.addEventListener('click', () => {
    toggleTheme();
    syncThemeToggle(button);
  });

  /** Re-read the theme (saved or picked choice, else OS) and update the page and button. */
  const refresh = () => {
    applyTheme(currentTheme());
    syncThemeToggle(button);
  };
  // OS setting changed while the page is open → follow it, unless the user has picked a theme
  if (typeof matchMedia === 'function') {
    matchMedia(DARK_QUERY).addEventListener('change', refresh);
  }
  // Back/Forward can restore a page from the back/forward cache without re-running this file,
  // so re-read the saved theme in case it was changed on another page meanwhile
  window.addEventListener('pageshow', refresh);
}

// Run shared setup once the page's HTML has been parsed
document.addEventListener('DOMContentLoaded', () => {
  setFooterYear();
  initThemeToggle();
});

/* ---------- 7. Reduced motion ----------
   People who get dizzy or distracted by movement can turn on "reduce motion" in their
   OS. CSS handles its own animations (styles.css, section 8); scripts that animate
   from JavaScript (the map's flyTo and zooms) ask this first. */

/** Media query for the OS/browser "reduce motion" setting. */
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/**
 * Does the OS/browser ask for less motion? Read at the moment of each animation (not
 * once on load), so changing the setting takes effect without a reload.
 * False when it can't tell (no matchMedia).
 * @returns {boolean}
 */
function prefersReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia(REDUCED_MOTION_QUERY).matches;
}
