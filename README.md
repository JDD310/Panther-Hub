# Panther Hub

A three-page Campus Life Super App for LaGrange College students: check the weather, see which dining spots are open right now, and find buildings and study spots on an interactive map.

> Student project, not an official LaGrange College site.

**Live site:** https://jdd310.github.io/Panther-Hub/

## Status: MVP (Unit 12)

| Page | Working now | Coming in the Final release |
| --- | --- | --- |
| **Dashboard** (`index.html`) | Greeting + live clock, Open-Meteo weather with 5-day forecast (loading/error/retry), "Dining right now" with live status, "My saved spots" (places saved on the map, each opening the map on that place), quick links | — |
| **Dining** (`dining.html`) | Location cards with OPEN/CLOSED badge + countdown, search / meal / open-now filters with result count and Clear filters, favorite stars saved in localStorage (favorites listed first), weekly hours table with location picker | — |
| **Campus Map** (`map.html`) | Leaflet + OpenStreetMap map, numbered pins, clickable results list, detail panel with Save spot (saved in localStorage) and Directions link, `map.html?spot=<id>` opens with that place selected, search + category chips that filter the list and pins together (result count, Clear filters, map zooms to fit the results) | — |

On every page, the moon button in the header switches dark mode on and off. The choice is saved in localStorage and used on all three pages; on a first visit the site follows the device's light/dark setting.

## Changes from MVP feedback

Peer feedback on the MVP (Jira PH-25) led to these changes:

- **More color:** a second tone in the college's colors, red (`#C4203C`, PMS 200 C, from the "Color Palette" page of the [LaGrange College Brand Book](https://www.lagrange.edu/faculty-and-staff/_images/LaGrange%20Brand%20Book%20V02.pdf), p. 23) with black, alongside the existing blue. Red marks the key parts: a stripe across the header, the active page in the navbar, the main button (Save spot), button hovers, and the left edge of Dashboard links. It is only ever a fill (with white text) or a line, never text, so it can't be confused with the red CLOSED label; every pairing keeps at least 4.5:1 text contrast in light and dark mode. One reviewer suggested school colors *or* photos of the dining spots; the school colors cover that, so no photos were added.
- **Campus Map:** on desktop the location list scrolls inside its own box next to the map, so you can click through places without scrolling the map off screen. Picking a pin scrolls the list to that place without moving the page (on a short window, under about 700px tall, the page scrolls just enough to show it). On phones the map still comes first and the list follows it.
- **Dashboard:** Quick links spans the full width on desktop with its four links in one row (2×2 on phones and tablets), so the cards line up evenly.

## Tech

- HTML, CSS, JavaScript (no build step)
- [Bootstrap 5.3](https://getbootstrap.com/) + Bootstrap Icons via CDN
- [Open-Meteo](https://open-meteo.com/) weather API (free, no key)
- [Leaflet](https://leafletjs.com/) with [OpenStreetMap](https://www.openstreetmap.org/) tiles (free, no key)

## Project structure

```
index.html          Dashboard
dining.html         Dining
map.html            Campus Map
css/styles.css      theme variables, components, responsive rules
js/common.js        shared fetch, localStorage, dining hours logic, and dark mode (loaded in <head>)
js/dashboard.js     clock, weather API, dining-now, saved spots
js/dining.js        dining cards, countdowns, filters, weekly hours table
js/map.js           Leaflet map, markers, list, detail panel, search + category filters
data/dining.json    dining hours (placeholder — verify before submitting)
data/locations.json map places (placeholder — verify before submitting)
docs/wireframes/    wireframe PDF
tests/              unit, data, and page tests (Node's built-in test runner)
tests/browser/      headless-Chrome smoke test
.github/workflows/  CI: tests on every PR and push; deploys to GitHub Pages from main
.githooks/          pre-commit hook that runs the tests
```

## Run locally

`fetch()` can't load the JSON files over `file://`, so use a local server:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

or use the VS Code Live Server extension.

## Accessibility

Every page, in light and dark mode:

- **Keyboard:** the first Tab shows a "Skip to main content" link. Every control shows the same solid blue focus ring and works with Enter or Space, including the map pins, which select their place just as clicking them does. On the Campus Map the search and list come before the map in the Tab order, matching the desktop layout (on phones the map is still shown first). The Dining weekly-hours table can be focused and scrolled sideways with the arrow keys on a phone. After Retry on the weather card, focus stays in the card.
- **Screen readers:** one `<h1>` per page with no skipped heading levels, a `<label>` on every field, an `aria-label` on icon-only buttons (dark mode, favorite stars, menu), `aria-pressed` on toggles (dark mode, stars, category chips, Save spot), `aria-current` on the nav link for the current page and on the selected map place, `aria-live` result counts, and "(opens in new tab)" on links that open one. Each map pin is announced by its place name.
- **Color:** text keeps at least 4.5:1 contrast, and form fields and switches have borders that are easy to see. Nothing depends on color alone: OPEN/CLOSED are words, and saved stars, pressed chips and the selected place are filled in, not just recolored.
- **Touch:** buttons, links, fields and map controls are at least 44×44 px. The only exceptions are the 32px map pins, which would overlap at 44px and each have a full-size list button, and the map's attribution links, which are part of a line of text.
- **Motion:** with "reduce motion" turned on in the OS, the map jumps to a place instead of gliding and zooming, and other animations are switched off.

The smoke test checks the skip link, the focus ring, the 44px targets at phone and desktop widths, Enter/Space on pins, list buttons and Save spot, focus after Retry, and the reduced-motion map. `tests/pages.test.js` checks the headings, labels, icon-only buttons and new-tab links.

Lighthouse (Accessibility) and WAVE scores: *to add (screenshots for the fair).*

## Tests

The tests need only [Node.js](https://nodejs.org/) 22.4 or newer (the smoke test uses Node's built-in `WebSocket`, stable since 22.4; CI uses Node 24). There's nothing to install. Check your version with `node --version`.

```bash
node --test "tests/*.test.js"           # unit, data, and page checks (under a second)
node --test "tests/browser/*.test.js"   # loads each page in headless Chrome
```

- **Unit tests** (`tests/common.test.js`) cover the shared helpers in `js/common.js`: countdown text, 12-hour times, open/closed status (including overnight blocks and both daylight-saving changes, with the time zone pinned to America/New_York), localStorage fallbacks, and the dark/light theme choice (saved choice, else the device setting). `tests/map.test.js` covers the Campus Map's filter logic (which places a search + category shows) and its chip markup.
- **Data checks** (`tests/data.test.js`) make sure `data/*.json` has valid times, unique ids, and map coordinates near campus.
- **Page checks** (`tests/pages.test.js`) catch broken links, missing ids that the scripts look up, unlabeled controls, unpinned CDN versions, and dark-only button classes (`btn-dark`, `btn-outline-dark`; use `btn-hub` / `btn-outline-hub`).
- **Smoke test** (`tests/browser/smoke.test.js`) opens all three pages in headless Chrome and fails on any JavaScript error or missing file. On the Dining page it also types in the search box and uses the meal filter, "Open now only", and Clear filters. On the Campus Map it checks that every category chip with several searches shows the same places in the list and on the map, tries Clear filters and the detail panel, and makes quick back-to-back filter changes to check that the map still zooms to fit the listed pins. At desktop width (900, 768 and 600px tall) it checks that the results list scrolls on its own and that clicking a pin, or opening a `?spot=` link, scrolls the list so that place is visible in the list and in the window; on the taller windows the page itself doesn't move. Last, it turns on dark mode, checks that the other pages open dark, and checks that their buttons, pills, and stars keep at least 4.5:1 contrast. It needs Chrome installed (set `CHROME_PATH` if it isn't found) and an internet connection for the CDN files; if a CDN file fails to load, the page is reloaded up to twice before the test fails.

To run the fast tests on your staged changes before every commit, turn on the pre-commit hook once:

```bash
git config core.hooksPath .githooks
```

GitHub Actions (`.github/workflows/ci.yml`) runs every test on each pull request and push. When `main` changes and the tests pass, it redeploys the site to GitHub Pages.

## Known TODOs before MVP submission

- Replace placeholder hours in `data/dining.json` with verified hours (Jira PH-5)
- Replace placeholder places and coordinates in `data/locations.json` (Jira PH-6)
- Set the real quick-link URLs in `index.html` (Jira PH-11)
