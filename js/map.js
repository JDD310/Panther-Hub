/* =====================================================================
   map.js — logic for map.html
     ③ Leaflet map with OpenStreetMap tiles + numbered markers (API #2)
     ② Results list of <button>s, kept in sync with the pins
     ④ Detail panel for the selected place: Save spot (localStorage) + Directions link
     ① Search box + category chips: filter the list AND the pins in applyFilters()
     map.html?spot=<id> (the Dashboard's saved-spot links) opens with that place selected
   Pins answer Enter and Space like the list buttons, and every map movement skips its
   animation when the OS asks for reduced motion (common.js → prefersReducedMotion).
   Requires Leaflet (global L) and common.js to be loaded first.
   ===================================================================== */

let map;                     // the Leaflet map instance
let markerLayer;             // layer group holding only the pins that pass the filters
let places = null;           // entries from data/locations.json; null until loaded (or if loading failed)
const markers = {};          // place id → Leaflet marker, so the list can open the right pin
let selectedId = null;       // id of the place shown in the detail panel, or null when none is selected
let detailDefaults = null;   // the detail panel's starting text, so clearDetail() can put it back
let pendingFit = null;       // places the next fit should show; the latest request wins
let fitFrame = 0;            // requestAnimationFrame id of a scheduled runPendingFit(), 0 if none

/**
 * The number shown on a place's pin and list button. Based on its position in
 * locations.json (not in the filtered list), so pin "7" and result "7" always match.
 * @param {string} id
 * @returns {number} 1-based position in locations.json
 */
function pinNumber(id) {
  return places.findIndex((p) => p.id === id) + 1;
}

/* ---------- ③ Leaflet map ---------- */

/**
 * Build a numbered teardrop pin as a Leaflet divIcon (styled in styles.css).
 * The number is aria-hidden: Leaflet makes the pin a role="button", and a visible "7"
 * would become its whole accessible name; hidden, the name falls back to the marker's
 * title (the place name), the same name its list button has.
 * @param {number} n - number shown in the pin (matches the list)
 * @param {boolean} active - filled style for the selected place
 * @returns {L.DivIcon}
 */
function pinIcon(n, active) {
  return L.divIcon({
    className: '', // drop Leaflet's default white square
    html: `<div class="map-pin${active ? ' is-active' : ''}"><span aria-hidden="true">${n}</span></div>`,
    iconSize: [32, 32],
    iconAnchor: [16, 32],  // tip of the pin sits on the coordinate
    popupAnchor: [0, -30],
  });
}

/**
 * API CALL: create the map and load OpenStreetMap tiles (free, no key).
 * The attribution credit is required by the OSM tile usage policy.
 * @param {{lat:number,lng:number}} center
 */
function initMap(center) {
  // Reduced motion: no zoom/fade animations, even for the user's own +/- and wheel zooms.
  // Leaflet reads these once, so map moves made by this file also pass animate (see animateMap)
  const still = prefersReducedMotion();
  map = L.map('map', { zoomAnimation: !still, fadeAnimation: !still, markerZoomAnimation: !still })
    .setView([center.lat, center.lng], 16);
  // Tile URL template: Leaflet requests one 256 px PNG per visible square, filling in
  // {z} = zoom level and {x}/{y} = the tile's column/row at that zoom. Each response is an image.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  // Pins live in this group so applyFilters() can add/remove them without touching the tiles
  markerLayer = L.layerGroup().addTo(map);

  // Leaflet drops any new view asked for during a zoom animation (~250 ms), so a
  // fit requested meanwhile waits in pendingFit (see runPendingFit) and is
  // scheduled again when the zoom ends.
  map.on('zoomend', () => {
    if (pendingFit) scheduleFit();
  });

  // Leaflet makes each pin a focusable role="button", but Enter only opens its popup (no
  // click) and Space does nothing, so a keyboard user couldn't select a place from the map.
  // Enter or Space on a focused pin → the same selection as clicking it.
  map.getContainer().addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const id = Object.keys(markers).find((key) => markers[key].getElement() === event.target);
    if (!id) return;
    event.preventDefault(); // no page scroll on Space; selectPlace() opens the popup itself
    selectPlace(id, { fromMap: true });
  });
}

/**
 * Should this map move animate? Not when the OS asks for reduced motion: the view
 * then jumps straight to the new place instead of gliding or zooming there.
 * @returns {boolean}
 */
function animateMap() {
  return !prefersReducedMotion();
}

/**
 * Is a Leaflet zoom animation running? Leaflet puts .leaflet-zoom-anim on the
 * map pane before it fires zoomanim and removes it before zoomend, even when it
 * ends the zoom at once inside its own zoomanim handler (a zoom to the view it
 * already had). A flag set on zoomanim would be set after that zoomend and stay
 * stuck, so ask the pane instead. flyTo moves frame by frame without this class,
 * so it never holds a fit back; a fit during a flyTo simply stops it.
 * @returns {boolean}
 */
function zoomAnimating() {
  return map.getPane('mapPane').classList.contains('leaflet-zoom-anim');
}

/**
 * Create one marker per place; clicking a marker selects that place.
 * Markers aren't shown yet: applyFilters() adds the ones that match to markerLayer.
 */
function addMarkers() {
  places.forEach((place, i) => {
    const marker = L.marker([place.lat, place.lng], {
      icon: pinIcon(i + 1, false),
      title: place.name,      // tooltip + accessible name for the marker
      alt: place.name,
    })
      .bindPopup(`<strong>${escapeHTML(place.name)}</strong><br>${escapeHTML(place.category)}`);

    // click event on a pin → same selection flow as clicking the list
    marker.on('click', () => selectPlace(place.id, { fromMap: true }));
    markers[place.id] = marker;
  });
}

/**
 * Zoom so every given place's pin is in view. maxZoom stops a single result from
 * zooming all the way in; an empty list leaves the view where it is (and drops
 * any fit still waiting to run). Replaces any earlier fit that hasn't run yet.
 * @param {object[]} list
 */
function fitToPlaces(list) {
  pendingFit = null;
  if (list.length === 0 || !map) return; // no map when Leaflet didn't load
  pendingFit = list;
  scheduleFit();
}

/**
 * Run the pending fit on the next animation frame. Waiting a frame matters:
 * Leaflet starts a zoom animation one frame after fitBounds(), so a second fit
 * in that gap would be dropped even though no zoom looks to be running yet. A
 * frame requested after fitBounds() runs after Leaflet's, by which time
 * zoomAnimating() is accurate. Several requests in one frame collapse into one fit.
 */
function scheduleFit() {
  if (!fitFrame) fitFrame = requestAnimationFrame(runPendingFit);
}

/** Fit the map to pendingFit, unless a zoom is running (zoomend will schedule it again). */
function runPendingFit() {
  fitFrame = 0;
  if (!pendingFit || zoomAnimating()) return;
  const bounds = L.latLngBounds(pendingFit.map((p) => [p.lat, p.lng]));
  pendingFit = null;
  map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17, animate: animateMap() });
}

/* ---------- ② Results list ---------- */

/**
 * Render the given places as buttons (Tab + Enter reachable), or the empty
 * state with a Clear filters button when none match.
 * @param {object[]} list - the (already filtered) places to show
 */
function renderList(list) {
  const container = document.getElementById('placeList');
  if (list.length === 0) {
    container.innerHTML = `
      <li>
        <div class="saved-empty d-flex flex-wrap align-items-center gap-3">
          <span>No places match your search and category.</span>
          <button type="button" class="btn btn-outline-hub clear-filters-btn" id="clearFilters">
            <i class="bi bi-x-circle" aria-hidden="true"></i> Clear filters
          </button>
        </div>
      </li>`;
    return;
  }
  container.innerHTML = list
    .map((place) => `
      <li>
        <button type="button" class="place-btn" data-id="${escapeHTML(place.id)}"${place.id === selectedId ? ' aria-current="true"' : ''}>
          <span class="place-num" aria-hidden="true">${pinNumber(place.id)}</span>
          <span>
            <span class="d-block fw-semibold">${escapeHTML(place.name)}</span>
            <span class="d-block small text-body-secondary">${escapeHTML(place.category)}</span>
          </span>
        </button>
      </li>`)
    .join('');
  // New results start at the top of the list, unless the selected place is still listed
  container.scrollTop = 0;
  scrollListToSelected();
}

/**
 * Scroll the results list so the selected place's button is in view, then, only if it is
 * still outside the window, scroll the page just enough to show it.
 * On desktop the list scrolls inside its own box (styles.css), so a pin click could
 * highlight a place that is out of sight further down. scrollIntoView() would scroll the
 * page whenever the button isn't flush with its edge, so the list's own scrollTop is moved
 * first. The page only moves on a short window, where the bottom of the list sits below the
 * window's edge (styles.css). On phones and tablets the list doesn't scroll on its own and
 * sits under the map, so nothing moves (scrolling to it would take the map off screen).
 */
function scrollListToSelected() {
  const list = document.getElementById('placeList');
  const button = list.querySelector('.place-btn[aria-current="true"]');
  if (!button || getComputedStyle(list).overflowY !== 'auto') return;
  const margin = 8; // keep the button's border and focus ring clear of the edge
  const listBox = list.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  if (box.top < listBox.top + margin) {
    list.scrollTop -= listBox.top + margin - box.top;
  } else if (box.bottom > listBox.bottom - margin) {
    list.scrollTop += box.bottom - (listBox.bottom - margin);
  }

  const shown = button.getBoundingClientRect();
  if (shown.bottom > window.innerHeight - margin) {
    window.scrollBy(0, shown.bottom - (window.innerHeight - margin));
  } else if (shown.top < margin) {
    window.scrollBy(0, shown.top - margin);
  }
}

/**
 * Keep a clicked list button where it was on screen. Below the lg breakpoint the detail
 * panel sits above the list, and its height changes with the place (a photo and its credit,
 * or a longer description), which would move the list under the user's finger. Browsers
 * with scroll anchoring often correct this already, in which case the button hasn't moved
 * and nothing happens; Safari has no scroll anchoring. On desktop the list is beside the
 * map and scrolls in its own box, so it isn't touched (scrollListToSelected handles it).
 * @param {HTMLElement} button
 * @param {number} topBefore - the button's viewport top before the panel changed
 */
function keepListButtonInPlace(button, topBefore) {
  const list = document.getElementById('placeList');
  if (getComputedStyle(list).overflowY === 'auto') return; // desktop: own scroll box
  const moved = button.getBoundingClientRect().top - topBefore;
  // 'instant': Bootstrap sets smooth scrolling on the page, which would show the jump
  if (Math.abs(moved) >= 1) window.scrollBy({ top: moved, behavior: 'instant' });
}

/** One click listener on the whole list (event delegation) instead of one per button. */
function initListClicks() {
  document.getElementById('placeList').addEventListener('click', (event) => {
    const button = event.target.closest('.place-btn');
    if (!button) return;
    // Measured before selectPlace() refills the detail panel above the list
    const topBefore = button.getBoundingClientRect().top;
    selectPlace(button.dataset.id);
    keepListButtonInPlace(button, topBefore);
  });
}

/* ---------- ④ Selection + detail panel ---------- */

/**
 * Select a place: fly the map to it, open its popup, highlight its pin and
 * list item, and fill the detail panel. Keeps map, list, and panel in sync.
 * @param {string} id
 * @param {{fromMap?: boolean}} [options]
 */
function selectPlace(id, options = {}) {
  const index = places.findIndex((p) => p.id === id);
  if (index === -1) return;
  const place = places[index];

  // Un-highlight the previous pin, highlight the new one
  if (selectedId && markers[selectedId]) {
    markers[selectedId].setIcon(pinIcon(pinNumber(selectedId), false));
  }
  if (markers[id]) markers[id].setIcon(pinIcon(index + 1, true));
  selectedId = id;

  // Move the map (a pin click already has the map in view, so just open the popup).
  // A filter fit still waiting must not undo the flyTo, so drop it. A pin click
  // doesn't move the map, so it keeps the fit. (A newer filter change that alters
  // the visible set still refits: fitBounds stops a running flyTo, and the latest
  // action wins.)
  if (!options.fromMap && map) {
    pendingFit = null;
    if (animateMap()) map.flyTo([place.lat, place.lng], 17, { duration: 0.6 });
    else map.setView([place.lat, place.lng], 17, { animate: false }); // reduced motion: jump there
  }
  if (markers[id]) markers[id].openPopup();

  // Highlight the matching list button, and scroll the list to it (a pin or a
  // ?spot= link can select a place that is out of sight in the list)
  document.querySelectorAll('.place-btn').forEach((btn) => {
    if (btn.dataset.id === id) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
  });
  scrollListToSelected();

  renderDetail(place);
}

/**
 * Fill the detail panel for one place.
 * @param {object} place
 */
function renderDetail(place) {
  document.getElementById('detailName').textContent = place.name;
  document.getElementById('detailMeta').textContent = `${place.category} · ${place.area}`;
  document.getElementById('detailDesc').textContent = place.description;
  setDetailPhoto(place);

  // Directions: open OpenStreetMap routing to this place's coordinates
  const directions = document.getElementById('directions');
  directions.href = directionsURL(place);
  directions.classList.remove('disabled');
  directions.removeAttribute('aria-disabled');
  directions.removeAttribute('tabindex');

  // selectedId is already this place, so the button shows its saved state
  updateSaveButton();
}

/**
 * Show a place's photo and its credit line in the detail panel, or hide both when the
 * place has no photo in locations.json (or nothing is selected), so the panel never
 * shows an empty box. The credit (author, title, license) comes from the place's "credit".
 * @param {object|null} place
 */
function setDetailPhoto(place) {
  const frame = document.getElementById('detailPhoto');
  const image = place ? photoHTML(place) : '';
  // Re-selecting the same place leaves the <img> alone, so the photo doesn't reload or flicker
  if (frame.innerHTML !== image) frame.innerHTML = image;
  frame.hidden = image === '';

  const credit = document.getElementById('detailCredit');
  const creditHTML = place ? photoCreditHTML(place) : '';
  if (credit.innerHTML !== creditHTML) credit.innerHTML = creditHTML;
  credit.hidden = creditHTML === '';
}

/**
 * OpenStreetMap directions to a place's exact coordinates. OSM's directions page
 * reads a "lat,lng" `to` value as a point (no address lookup), so the route ends
 * on the pin, not on whatever a geocoder finds near its name.
 * @param {{lat:number,lng:number}} place
 * @returns {string}
 */
function directionsURL(place) {
  return `https://www.openstreetmap.org/directions?to=${encodeURIComponent(`${place.lat},${place.lng}`)}`;
}

/**
 * Deselect the current place and put the detail panel back to its
 * "Select a place" state (used when the filters hide the selected place).
 */
function clearDetail() {
  if (selectedId && markers[selectedId]) {
    markers[selectedId].setIcon(pinIcon(pinNumber(selectedId), false));
  }
  selectedId = null;

  document.getElementById('detailName').textContent = detailDefaults.name;
  document.getElementById('detailMeta').textContent = detailDefaults.meta;
  document.getElementById('detailDesc').textContent = '';
  setDetailPhoto(null);

  // A disabled link can still be reached with Tab, so take it out of the tab order too
  const directions = document.getElementById('directions');
  directions.href = '#';
  directions.classList.add('disabled');
  directions.setAttribute('aria-disabled', 'true');
  directions.setAttribute('tabindex', '-1');

  updateSaveButton(); // nothing selected → disabled, not pressed
}

/* ---------- ④ Save spot ---------- */

// localStorage key: same helpers as the Dining favorites, different key
// (the Dashboard's "My saved spots" card reads it too)
const SAVED_SPOTS_KEY = 'ph-saved-spots';

// Ids of saved places; filled from localStorage by initSaveSpot()
let savedSpots = new Set();

/**
 * Read the saved place ids. Anything that isn't an array of strings
 * (hand-edited, corrupt, or blocked storage) is dropped, so bad data can't break the page.
 * @returns {Set<string>}
 */
function loadSavedSpots() {
  const saved = loadJSON(SAVED_SPOTS_KEY, []);
  if (!Array.isArray(saved)) return new Set();
  return new Set(saved.filter((id) => typeof id === 'string'));
}

/** Save the current spots as an array of ids (fails silently if storage is blocked). */
function saveSavedSpots() {
  saveJSON(SAVED_SPOTS_KEY, [...savedSpots]);
}

/**
 * Show the Save spot button's state for the selected place: pressed + "Saved"
 * when it's saved, "Save spot" when not, disabled when nothing is selected.
 * Called on every selection change, so the button never shows the last place's state.
 */
function updateSaveButton() {
  const button = document.getElementById('saveSpot');
  const saved = selectedId !== null && savedSpots.has(selectedId);
  button.disabled = selectedId === null;
  button.setAttribute('aria-pressed', String(saved));
  // The label is inside the aria-live detail panel: rewriting identical text on every
  // selection can make screen readers read "Save spot" again, so only change it when it differs
  const label = document.getElementById('saveSpotText');
  const text = saved ? 'Saved' : 'Save spot';
  if (label.textContent !== text) label.textContent = text;
}

/** Save or un-save the selected place, store the list, and update the button. */
function toggleSavedSpot() {
  if (selectedId === null) return;
  if (savedSpots.has(selectedId)) {
    savedSpots.delete(selectedId);
  } else {
    savedSpots.add(selectedId);
  }
  saveSavedSpots();
  // The detail panel is aria-live, so the new "Saved"/"Save spot" text is announced
  updateSaveButton();
}

/** Load saved spots and listen for Save spot clicks. */
function initSaveSpot() {
  savedSpots = loadSavedSpots();
  // click also fires for Enter/Space on a focused <button>, so this covers the keyboard
  document.getElementById('saveSpot').addEventListener('click', toggleSavedSpot);
}

/* ---------- ① Search + category chips ---------- */

// Ids of the places on screen (list and pins), joined; null until the first render
let renderedKey = null;

/**
 * Does a place match the search text? Checks everything the page shows about
 * it: name, category, area, and description, e.g. "quad" finds the Residential
 * Quadrangle and Candler Hall (its area is on the quad), "coffee" finds Starbucks.
 * @param {object} place
 * @param {string} query - already trimmed + lowercased
 * @returns {boolean} true for an empty query
 */
function matchesSearch(place, query) {
  if (!query) return true;
  const haystack = `${place.name} ${place.category} ${place.area} ${place.description}`.toLowerCase();
  return haystack.includes(query);
}

/**
 * The places that match both the search text and the category, in
 * locations.json order. Pure (no DOM), so the list and the pins share one answer.
 * @param {object[]} list - all places
 * @param {string} query - raw search box text
 * @param {string} category - a place category, or 'All'
 * @returns {object[]}
 */
function filterPlaces(list, query, category) {
  const q = query.trim().toLowerCase();
  return list.filter((place) =>
    (category === 'All' || place.category === category) && matchesSearch(place, q));
}

/**
 * The category of the pressed chip ('All' if somehow none is pressed).
 * @returns {string}
 */
function selectedCategory() {
  const pressed = document.querySelector('#categoryChips .chip[aria-pressed="true"]');
  return pressed ? pressed.dataset.category : 'All';
}

/**
 * Press exactly one chip (the one for `category`) and release the rest.
 * @param {string} category
 */
function setCategory(category) {
  document.querySelectorAll('#categoryChips .chip').forEach((chip) => {
    chip.setAttribute('aria-pressed', String(chip.dataset.category === category));
  });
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
 * Read the search box and the pressed chip, filter the full `places` list,
 * and show exactly that set in BOTH the results list and the map pins.
 * When the set changes: clear the detail panel if its place was filtered
 * out, and zoom the map to fit the pins that are left.
 * @param {{announce?: boolean}} [options] announce=false skips the live-region update (first load)
 */
function applyFilters({ announce = true } = {}) {
  if (places === null) return; // data not ready (or failed)

  const query = document.getElementById('placeSearch').value;
  const matches = filterPlaces(places, query, selectedCategory());
  const visible = new Set(matches.map((p) => p.id));
  const key = matches.map((p) => p.id).join('|');

  // Typing that doesn't change the set (e.g. "lib" → "libr") skips the re-render and the re-zoom
  if (key !== renderedKey) {
    if (selectedId && !visible.has(selectedId)) clearDetail();
    // Marker sync: every marker exists from addMarkers(); here each one is added to or removed
    // from markerLayer so the pins show exactly the places in the list.
    // Removing a marker also closes its popup
    if (markerLayer) places.forEach((place) => {
      if (visible.has(place.id)) markerLayer.addLayer(markers[place.id]);
      else markerLayer.removeLayer(markers[place.id]);
    });
    renderList(matches);
    fitToPlaces(matches);
    renderedKey = key;
  }

  document.getElementById('resultCount').textContent = matches.length;

  // #filterNote is the only live region for the count ("Results (n)" is not live),
  // so each change is announced once
  if (announce) {
    const total = places.length;
    setFilterNote(matches.length === total
      ? `Showing all ${total} places.`
      : `Showing ${matches.length} of ${total} places.`);
  }
}

/** Reset the search and category, show every place again, and put focus back on the search box. */
function clearFilters() {
  const search = document.getElementById('placeSearch');
  // Focus Search first: the Clear button is about to be removed with the empty state
  search.focus();
  search.value = '';
  setCategory('All');
  applyFilters();
}

/** Wire the search box, chips, and Clear button; every change funnels through applyFilters(). */
function initFilters() {
  // input fires on every keystroke (and when the search "x" clears the box)
  document.getElementById('placeSearch').addEventListener('input', () => applyFilters());

  // One listener for all chips; click also fires for Enter/Space on a focused <button>
  document.getElementById('categoryChips').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    setCategory(chip.dataset.category);
    applyFilters();
  });

  // The Clear button is re-created with each empty state, so listen on the list instead
  document.getElementById('placeList').addEventListener('click', (event) => {
    if (event.target.closest('#clearFilters')) clearFilters();
  });
}

/* ---------- ④ Open on a place from the Dashboard (map.html?spot=<id>) ---------- */

/**
 * The place id in a ?spot= query string, if that place exists. An unknown or
 * missing id gives null, so an old link just opens the map as usual.
 * @param {string} search - e.g. location.search, "?spot=library"
 * @param {object[]} list - all places
 * @returns {string|null}
 */
function spotFromQuery(search, list) {
  const id = new URLSearchParams(search).get('spot');
  return list.some((p) => p.id === id) ? id : null;
}

/**
 * Select the place named in the URL. If a search the browser restored (Back/Forward)
 * hides it, reset the filters first so its list item and pin are there to highlight.
 */
function selectSpotFromURL() {
  const id = spotFromQuery(window.location.search, places);
  if (id === null) return;
  const query = document.getElementById('placeSearch').value;
  if (!filterPlaces(places, query, selectedCategory()).some((p) => p.id === id)) {
    document.getElementById('placeSearch').value = '';
    setCategory('All');
    applyFilters({ announce: false });
  }
  selectPlace(id); // flies to it, opens its popup, and fills the detail panel
}

/* ---------- Start ---------- */

/** Load saved spots and locations.json, then build the map, pins, and list. */
async function initCampusMap() {
  detailDefaults = {
    name: document.getElementById('detailName').textContent,
    meta: document.getElementById('detailMeta').textContent,
  };
  initFilters();
  initSaveSpot();
  try {
    // GET data/locations.json (local file, no parameters). Shape:
    //   { center: { lat, lng }, places: [{ id, name, category, area, description, lat, lng,
    //     image?, alt?, width?, height?, credit?: { author, title?, url?, license?, licenseUrl? } }] }
    const data = await fetchJSON('data/locations.json');
    places = data.places;
    // Leaflet comes from a CDN. If it didn't load (offline, blocked), say so in the map's
    // place: the list, search, details, Save spot and Directions all work without it
    if (typeof L === 'undefined') {
      document.getElementById('map').innerHTML =
        '<p class="p-3 mb-0">The map could not be loaded. The list of places still works.</p>';
      document.getElementById('map').setAttribute('aria-label', 'Campus map (unavailable)');
    } else {
      initMap(data.center);
      addMarkers();
    }
    applyFilters({ announce: false }); // first render honors a search the browser restored
    initListClicks();
    selectSpotFromURL(); // after the first render, so it replaces the initial fit with a flyTo
  } catch (err) {
    console.error('Could not load the campus map:', err);
    document.getElementById('map').innerHTML =
      '<p class="p-3 mb-0">The campus map could not be loaded. Please try again later.</p>';
    document.getElementById('map').setAttribute('aria-label', 'Campus map (unavailable)');
    document.getElementById('placeList').innerHTML =
      '<li class="text-body-secondary">Places are unavailable right now.</li>';
  }
}

document.addEventListener('DOMContentLoaded', initCampusMap);
