/* =====================================================================
   dining.js — logic for dining.html
     ② Location cards with OPEN/CLOSED badge + live countdown
     ③ Favorite star: toggles, saves to localStorage, favorites sort first
     ④ Weekly hours table built from data/dining.json
     ① Filter bar: search + meal + open-now, combined in applyFilters()
   Requires common.js to be loaded first.
   ===================================================================== */

// null until dining.json loads, so a loaded-but-empty list can still show the empty state
let locations = null;

/* ---------- ② Location cards ---------- */

/**
 * Summarize today's meal blocks for one location, e.g.
 * "Breakfast 7:30 AM–10:00 AM · Lunch 11:00 AM–2:00 PM".
 * @param {object} location
 * @returns {string} the summary, or "Closed today"
 */
function todaySummary(location) {
  const blocks = location.hours[DAY_KEYS[new Date().getDay()]] || [];
  if (blocks.length === 0) return 'Closed today';
  return blocks.map((b) => `${b.meal} ${formatHHMM(b.open)}–${formatHHMM(b.close)}`).join(' · ');
}

/**
 * Build the HTML for one dining card (Bootstrap column + <article>).
 * @param {object} location
 * @returns {string}
 */
function cardHTML(location) {
  // The photo frame appears only for a location with a photo in dining.json, so a card
  // without one shows no empty placeholder box. The photo's credit (author, license),
  // if dining.json gives one, goes right under it.
  const image = photoHTML(location);
  const credit = photoCreditHTML(location);
  const photo = image
    ? `<div>
            <div class="card-photo">${image}</div>
            ${credit ? `<p class="photo-credit small text-body-secondary mt-1 mb-0">${credit}</p>` : ''}
          </div>`
    : '';
  // Star state comes from `favorites` on every render (filters, re-sorts, minute tick)
  const fav = favState(location.name, favorites.has(location.id));

  return `
    <div class="col-12 col-md-6 col-lg-4">
      <article class="card hub-card h-100" data-id="${escapeHTML(location.id)}">
        <div class="card-body d-flex flex-column gap-3">
          ${photo}
          <div class="d-flex justify-content-between align-items-start gap-2">
            <div>
              <h2 class="h5 mb-1">${escapeHTML(location.name)}</h2>
              <p class="small text-body-secondary mb-0">${escapeHTML(location.kind)}</p>
            </div>
            <!-- Favorite star: toggleFavorite() handles clicks (via initFavorites) -->
            <button type="button" class="btn btn-outline-hub icon-btn fav-btn"
                    aria-label="${escapeHTML(fav.label)}" aria-pressed="${fav.pressed}">
              <i class="bi ${fav.icon}" aria-hidden="true"></i>
            </button>
          </div>
          <!-- Status + countdown are filled by updateStatuses() so they can refresh every minute -->
          <div class="d-flex align-items-center flex-wrap gap-2">
            <span class="js-status"></span>
            <span class="countdown js-countdown"></span>
          </div>
          <p class="small text-body-secondary mb-0">Today: ${escapeHTML(todaySummary(location))}</p>
        </div>
      </article>
    </div>`;
}

/**
 * Render the given locations as cards, or the empty state when none match.
 * @param {object[]} list - the (already filtered) locations to show
 */
function renderCards(list) {
  const container = document.getElementById('diningCards');
  if (list.length === 0) {
    container.innerHTML = `
      <div class="col-12">
        <div class="saved-empty d-flex flex-wrap align-items-center gap-3">
          <span>No dining spots match your filters.</span>
          <button type="button" class="btn btn-outline-hub clear-filters-btn" id="clearFilters">
            <i class="bi bi-x-circle" aria-hidden="true"></i> Clear filters
          </button>
        </div>
      </div>`;
    return;
  }
  container.innerHTML = list.map(cardHTML).join('');
  updateStatuses();
}

/** Refresh each card's OPEN/CLOSED pill and countdown text. */
function updateStatuses() {
  const now = new Date();
  locations.forEach((loc) => {
    const card = document.querySelector(`article[data-id="${loc.id}"]`);
    if (!card) return;
    const change = nextChange(loc, now);
    card.querySelector('.js-status').innerHTML = statusPillHTML(change.open);
    card.querySelector('.js-countdown').textContent = change.text;
  });
}

/* ---------- ③ Favorites ---------- */

// localStorage key; same 'ph-' prefix as the saved spots and theme preference
const FAVORITES_KEY = 'ph-dining-favorites';

// Ids of favorited locations; filled from localStorage by initFavorites()
let favorites = new Set();

/**
 * Read the saved favorite ids. Anything that isn't an array of strings
 * (hand-edited, corrupt, or blocked storage) is dropped, so bad data can't break the page.
 * @returns {Set<string>}
 */
function loadFavorites() {
  const saved = loadJSON(FAVORITES_KEY, []);
  if (!Array.isArray(saved)) return new Set();
  return new Set(saved.filter((id) => typeof id === 'string'));
}

/** Save the current favorites as an array of ids (fails silently if storage is blocked). */
function saveFavorites() {
  saveJSON(FAVORITES_KEY, [...favorites]);
}

/**
 * Put favorited locations first, keeping dining.json order within each group.
 * @param {object[]} list
 * @returns {object[]} a new, re-ordered array
 */
function sortFavoritesFirst(list) {
  return [
    ...list.filter((loc) => favorites.has(loc.id)),
    ...list.filter((loc) => !favorites.has(loc.id)),
  ];
}

/**
 * Label, aria-pressed value, and icon for a star, so cardHTML() and
 * setFavButton() always agree. The name keeps each star's label unique.
 * @param {string} name - location name
 * @param {boolean} isFav
 * @returns {{label: string, pressed: string, icon: string}}
 */
function favState(name, isFav) {
  return {
    label: isFav ? `Remove ${name} from favorites` : `Add ${name} to favorites`,
    pressed: String(isFav),
    icon: isFav ? 'bi-star-fill' : 'bi-star',
  };
}

/**
 * Update an existing star button in place.
 * @param {HTMLButtonElement} button
 * @param {string} name - location name
 * @param {boolean} isFav
 */
function setFavButton(button, name, isFav) {
  const fav = favState(name, isFav);
  button.setAttribute('aria-label', fav.label);
  button.setAttribute('aria-pressed', fav.pressed);
  button.querySelector('.bi').className = `bi ${fav.icon}`;
}

/**
 * Find a card's star button by location id (avoids building a CSS selector from data).
 * @param {string} id
 * @returns {HTMLButtonElement|null}
 */
function findFavButton(id) {
  const card = [...document.querySelectorAll('#diningCards article[data-id]')]
    .find((a) => a.dataset.id === id);
  return card ? card.querySelector('.fav-btn') : null;
}

/**
 * Flip one location's favorite, save it, and re-sort the cards.
 * @param {HTMLButtonElement} button - the star that was clicked
 */
function toggleFavorite(button) {
  const id = button.closest('article[data-id]').dataset.id;
  const loc = locations.find((l) => l.id === id);
  if (!loc) return;

  if (favorites.has(id)) {
    favorites.delete(id);
  } else {
    favorites.add(id);
  }
  saveFavorites();

  // Update this button first: if the order doesn't change, applyFilters() won't re-render it
  setFavButton(button, loc.name, favorites.has(id));
  // Re-sort. Usually only the order changes, and the star's new label and pressed state
  // are the feedback (focus follows the card via restoreCardFocus()). But "Open now" and
  // the meal filter are re-checked against the clock here, so if a place closed since the
  // last tick the visible set changes too; onlyIfSetChanged announces just that case.
  applyFilters({ onlyIfSetChanged: true });

  // If the card moved, it was rebuilt; scroll the whole card (not just the star) into
  // view only as far as needed. restoreCardFocus() uses preventScroll, which suits the
  // tick but not a click. The card's scroll-margin keeps it off the viewport edge.
  const moved = findFavButton(id);
  if (moved && moved !== button) moved.closest('article').scrollIntoView({ block: 'nearest' });
}

/** Load saved favorites and listen for star clicks. */
function initFavorites() {
  favorites = loadFavorites();
  // Cards are rebuilt on every filter change, so listen on the container instead of each star.
  // click also fires for Enter/Space on a focused <button>, so this covers the keyboard.
  document.getElementById('diningCards').addEventListener('click', (event) => {
    const button = event.target.closest('.fav-btn');
    if (button) toggleFavorite(button);
  });
}

/* ---------- ④ Weekly hours table ---------- */

// Monday-first order for the table columns, and the short names used in a grouped column ("Mon–Thu")
const WEEK_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const SHORT = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

/**
 * Group consecutive days that share identical hours into one column,
 * e.g. Mon–Thu | Friday | Sat–Sun (matches the wireframe).
 * @param {object} location
 * @returns {{label: string, key: string}[]} key = first day in the group
 */
function groupDays(location) {
  const groups = [];
  WEEK_ORDER.forEach((day) => {
    // Two days have the same hours when their meal blocks serialize to the same string;
    // a day matching the previous group joins it, otherwise it starts a new group
    const signature = JSON.stringify(location.hours[day] || []);
    const last = groups[groups.length - 1];
    if (last && last.signature === signature) {
      last.days.push(day);
    } else {
      groups.push({ signature, days: [day] });
    }
  });
  return groups.map((g) => ({
    key: g.days[0],
    label: g.days.length === 1
      ? DAY_NAMES[DAY_KEYS.indexOf(g.days[0])]
      : `${SHORT[g.days[0]]}–${SHORT[g.days[g.days.length - 1]]}`,
  }));
}

/**
 * Render the weekly hours table for one location.
 * Rows = meals, columns = day groups, "—" where there's no service.
 * @param {string} locationId
 */
function renderHoursTable(locationId) {
  const loc = locations.find((l) => l.id === locationId);
  if (!loc) return;

  const groups = groupDays(loc);

  // Collect every meal name this location ever serves, in first-seen order
  const meals = [];
  WEEK_ORDER.forEach((day) => (loc.hours[day] || []).forEach((b) => {
    if (!meals.includes(b.meal)) meals.push(b.meal);
  }));

  document.getElementById('hoursCaption').textContent = `${loc.name} — hours subject to change`;

  // Header row: <th scope="col"> for each day group
  document.getElementById('hoursHead').innerHTML = `
    <tr>
      <th scope="col">Meal</th>
      ${groups.map((g) => `<th scope="col">${g.label}</th>`).join('')}
    </tr>`;

  // Body rows: <th scope="row"> for each meal
  document.getElementById('hoursBody').innerHTML = meals
    .map((meal) => {
      const cells = groups.map((g) => {
        const block = (loc.hours[g.key] || []).find((b) => b.meal === meal);
        return `<td>${block ? `${formatHHMM(block.open)}–${formatHHMM(block.close)}` : '—'}</td>`;
      });
      return `<tr><th scope="row">${escapeHTML(meal)}</th>${cells.join('')}</tr>`;
    })
    .join('');
}

/** Fill the location <select> and re-render the table when it changes. */
function initHoursSelector() {
  const select = document.getElementById('hoursLocation');
  select.innerHTML = locations
    .map((l) => `<option value="${escapeHTML(l.id)}">${escapeHTML(l.name)}</option>`)
    .join('');
  // change event → rebuild the table for the chosen location
  select.addEventListener('change', (event) => renderHoursTable(event.target.value));
  renderHoursTable(select.value);
}

/* ---------- ① Filter bar ---------- */

// What's on screen, all null until the first render:
//   renderedIds — card ids in display order, so a favorites re-sort triggers a re-render
//   renderedSet — the same ids sorted, so only a change in WHICH cards show is announced
//   renderedDay — the day the cards were built for ("Today:" text, meal filter)
let renderedIds = null;
let renderedSet = null;
let renderedDay = null;

/**
 * Does a location match the search text? Checks name + kind only (per the
 * ticket), e.g. "coffee" matches Starbucks' kind and "grill" The Hill Grill's name.
 * @param {object} location
 * @param {string} query - already trimmed + lowercased
 * @returns {boolean} true for an empty query
 */
function matchesSearch(location, query) {
  if (!query) return true;
  const haystack = `${location.name} ${location.kind}`.toLowerCase();
  return haystack.includes(query);
}

/**
 * Does a location serve this meal today? "Today" matches the "Today: …"
 * line on each card, so users can see why a card matched.
 * @param {object} location
 * @param {string} meal - '' means All meals
 * @param {Date} now
 * @returns {boolean} true when no meal is chosen
 */
function servesMealToday(location, meal, now) {
  if (!meal) return true;
  const blocks = location.hours[DAY_KEYS[now.getDay()]] || [];
  return blocks.some((b) => b.meal === meal);
}

/**
 * Remember which card control has keyboard focus, so a re-render can put it back.
 * @returns {{id: string|null, index: number}|null} null when focus isn't inside #diningCards
 */
function captureCardFocus() {
  const active = document.activeElement;
  const container = document.getElementById('diningCards');
  if (!active || !container.contains(active)) return null;
  const card = active.closest('article[data-id]');
  if (!card) return { id: null, index: -1 }; // e.g. the empty state's Clear filters button
  const controls = [...card.querySelectorAll('button, a[href], input, select')];
  return { id: card.dataset.id, index: controls.indexOf(active) };
}

/**
 * After a re-render, refocus the same control on the same card (or the empty
 * state's Clear filters button if it's still shown), or move focus to Search
 * if it's gone, so focus never drops to <body>.
 * @param {{id: string|null, index: number}|null} saved - from captureCardFocus()
 */
function restoreCardFocus(saved) {
  if (!saved) return;
  let control = null;
  if (saved.id) {
    const card = [...document.querySelectorAll('#diningCards article[data-id]')]
      .find((a) => a.dataset.id === saved.id);
    control = card ? card.querySelectorAll('button, a[href], input, select')[saved.index] : null;
  } else {
    control = document.getElementById('clearFilters'); // null unless the empty state is still showing
  }
  // preventScroll: this can run from the minute tick while the user is reading
  // elsewhere on the page, so moving focus must not jump the scroll position
  (control || document.getElementById('diningSearch')).focus({ preventScroll: true });
}

/**
 * Write the result count to #filterNote, but only when the text changes:
 * reassigning identical text can make screen readers repeat it.
 * @param {string} message
 */
function setFilterNote(message) {
  const note = document.getElementById('filterNote');
  if (note.textContent !== message) note.textContent = message;
}

/**
 * Read all three controls, filter the full `locations` list, sort favorites
 * first, and re-render.
 * Skips the re-render when the same cards in the same order would come back for the same day
 * (e.g. the minute tick), so keyboard focus on a card isn't lost; statuses
 * still refresh. A new day re-renders so "Today:" text stays current.
 * @param {{announce?: boolean, onlyIfSetChanged?: boolean}} [options]
 *   announce=false skips the live-region update (first load);
 *   onlyIfSetChanged=true (minute tick, favorite toggle) announces only when the
 *   set of visible cards changed, not when they were merely re-ordered
 */
function applyFilters({ announce = true, onlyIfSetChanged = false } = {}) {
  if (locations === null) return; // data not loaded (or failed) — leave the message alone

  const query = document.getElementById('diningSearch').value.trim().toLowerCase();
  const meal = document.getElementById('mealFilter').value;
  const openOnly = document.getElementById('openNow').checked;
  const now = new Date();

  // The filters combine with AND: a card shows only if it passes all three (an empty
  // search or "All meals" passes everything, and "Open now" only applies when ticked)
  const matches = sortFavoritesFirst(locations.filter((loc) =>
    matchesSearch(loc, query)
    && servesMealToday(loc, meal, now)
    && (!openOnly || isOpenNow(loc, now).open)));

  const ids = matches.map((loc) => loc.id);
  const orderKey = ids.join('|');
  const setKey = [...ids].sort().join('|');
  const day = now.getDay();
  const setChanged = setKey !== renderedSet;
  if (orderKey === renderedIds && day === renderedDay) {
    updateStatuses();
  } else {
    const savedFocus = captureCardFocus();
    renderCards(matches);
    restoreCardFocus(savedFocus);
    renderedIds = orderKey;
    renderedSet = setKey;
    renderedDay = day;
  }

  // #filterNote is the only aria-live region, so each change is announced once.
  // The empty-state box already says "No dining spots match…", so the note just gives the count.
  if (announce && (setChanged || !onlyIfSetChanged)) {
    const total = locations.length;
    const message = matches.length === total && total > 0
      ? `Showing all ${total} dining spots.`
      : `Showing ${matches.length} of ${total} dining spots.`;
    setFilterNote(message);
  }
}

/** Reset every control, show all cards again, and put focus back on the search box. */
function clearFilters() {
  // Focus Search first: the Clear button is about to be removed, and this is a
  // user action, so a normal (scrolling) focus is wanted rather than the tick's preventScroll restore
  document.getElementById('diningSearch').focus();
  document.getElementById('diningFilters').reset(); // search → '', meal → All meals, open-now → off
  applyFilters();
}

/** Wire the filter controls; every change funnels through applyFilters(). */
function initFilters() {
  // input fires on every keystroke (and when the search "x" clears the box)
  document.getElementById('diningSearch').addEventListener('input', () => applyFilters());
  // change fires once a new option / checkbox state is committed
  document.getElementById('mealFilter').addEventListener('change', () => applyFilters());
  document.getElementById('openNow').addEventListener('change', () => applyFilters());
  // Stop the form from reloading the page if someone presses Enter in the search box
  document.getElementById('diningFilters').addEventListener('submit', (event) => event.preventDefault());
  // The Clear button is re-created with each empty state, so listen on the container instead
  document.getElementById('diningCards').addEventListener('click', (event) => {
    if (event.target.closest('#clearFilters')) clearFilters();
  });
}

/**
 * Minute tick: with "Open now" on, places can open or close as time passes,
 * and past midnight the meal filter and "Today:" text refer to a new day, so
 * re-run the filters (announcing only if the visible cards changed);
 * otherwise just refresh the pills and countdowns.
 */
function onMinuteTick() {
  if (document.getElementById('openNow').checked || new Date().getDay() !== renderedDay) {
    applyFilters({ onlyIfSetChanged: true });
  } else {
    updateStatuses();
  }
}

/* ---------- Start ---------- */

/** Load favorites and dining.json, then build the cards, table, and timers. */
async function initDining() {
  initFilters();
  initFavorites(); // before the first render, so stars and order are right immediately
  try {
    // GET data/dining.json (local file, no parameters). Shape:
    //   { lastVerified: 'YYYY-MM-DD', note, locations: [{ id, name, kind, keywords, image, alt,
    //     hours: { mon: [{ meal, open: 'HH:MM', close: 'HH:MM' }], …, sun: [] } }] }
    const data = await fetchJSON('data/dining.json');
    locations = data.locations;
    if (data.lastVerified) {
      document.getElementById('lastVerified').textContent = `Last verified ${data.lastVerified}.`;
    }
    applyFilters({ announce: false }); // first render honors any values the browser restored
    initHoursSelector();
    setInterval(onMinuteTick, 60 * 1000); // countdowns (and open-now results) refresh every minute
  } catch (err) {
    console.error('Could not load dining.json:', err);
    document.getElementById('diningCards').innerHTML =
      '<p class="text-body-secondary">Dining hours are unavailable right now. Please try again later.</p>';
    document.getElementById('hoursCaption').textContent = 'Hours unavailable';
  }
}

document.addEventListener('DOMContentLoaded', initDining);
