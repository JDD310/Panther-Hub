# Panther Hub

**Live site: https://jdd310.github.io/Panther-Hub/**

A three-page Campus Life Super App for LaGrange College students: check the weather, see which dining spots are open right now, and find buildings and study spots on an interactive map.

> Student project, not an official LaGrange College site.

<img src="docs/screenshots/dashboard-desktop.png" alt="Panther Hub Dashboard on a desktop screen: a greeting with the date and a live clock, a weather card with a 5-day forecast, a Dining right now card showing each spot as OPEN or CLOSED, a My saved spots card, and a row of quick links." width="800">

**Contents:**
[Project description and purpose](#project-description-and-purpose) ·
[Technologies used](#technologies-used) ·
[Setup and deployment](#setup-and-deployment) ·
[Features and how to use them](#features-and-how-to-use-them) ·
[Future improvements](#future-improvements) ·
[Changes from MVP feedback](#changes-from-mvp-feedback) ·
[Accessibility](#accessibility) ·
[Data sources and credits](#data-sources-and-credits) ·
[Wireframes](#wireframes) ·
[Project structure](#project-structure) ·
[Tests](#tests) ·
[Known TODOs](#known-todos)

## Project description and purpose

Panther Hub answers three questions students ask every day, in one place: what's the weather, where can I eat right now, and where is that building or a good study spot?

| Pain point | What Panther Hub does | Page |
| --- | --- | --- |
| Checking the weather before walking across campus | Live weather card with a 5-day forecast | Dashboard (`index.html`) |
| Dining hours are buried in the student handbook and change by day | OPEN/CLOSED status with a live countdown, search and filters, favorites, and a weekly hours table | Dining (`dining.html`) |
| New students can't find buildings or quiet study spots | Interactive map with searchable, filterable pins, and spots you can save | Campus Map (`map.html`) |

**Who it's for:** new and transfer students, commuters, and visitors to LaGrange College.

**Status:** every page and feature planned for the MVP (Jira epic PH-1) and the Final release (PH-2) is built and live. What's left is listed under [Known TODOs](#known-todos).

The pages follow the [wireframes](#wireframes) in `docs/wireframes/`.

## Technologies used

- **HTML5:** three pages with semantic markup (`header`, `nav`, `main`, `section`, `article`, `aside`, `footer`, a `table` with a caption).
- **CSS3:** `css/styles.css` holds the theme colors as CSS custom properties (light and dark), the components, and the responsive rules (media queries, a sticky table column, `prefers-reduced-motion`).
- **[Bootstrap 5.3](https://getbootstrap.com/)** (5.3.3) and **[Bootstrap Icons](https://icons.getbootstrap.com/)** (1.11.3) from the jsDelivr CDN: grid, navbar, cards, form controls, and dark mode through `data-bs-theme`.
- **Vanilla JavaScript:** no framework and no build step. Plain `<script>` files: `fetch()` with `async`/`await`, DOM events, and timers for the clock (every second) and the countdowns (on each new minute).
- **[Leaflet](https://leafletjs.com/)** (1.9.4, from unpkg) with **[OpenStreetMap](https://www.openstreetmap.org/)** tiles for the campus map (free, no API key).
- **[Open-Meteo](https://open-meteo.com/)** forecast API for the weather (free, no API key).
- **localStorage** for dining favorites (`ph-dining-favorites`), saved map spots (`ph-saved-spots`), and the light/dark choice (`ph-theme`).
- **GitHub Pages**, deployed by **GitHub Actions** after the tests pass.
- **Tests:** Node's built-in test runner and headless Chrome. Nothing to install (see [Tests](#tests)).

## Setup and deployment

### Run it locally

You need a web browser and a way to serve files over `http://`. There are no packages to install and no API keys.

```bash
git clone https://github.com/JDD310/Panther-Hub.git
cd Panther-Hub
python3 -m http.server 8000      # on Windows: python -m http.server 8000
# then open http://localhost:8000
```

Or open the folder in VS Code and use the **Live Server** extension (right-click `index.html` → "Open with Live Server").

**Why not just double-click `index.html`?** The pages load their data (`data/dining.json` and `data/locations.json`) with `fetch()`. Browsers don't let a page opened from a `file://` address fetch other local files (Chrome reports "URL scheme 'file' is not supported"), so the Dining page, the Dashboard's dining card and the Campus Map would show their "unavailable" messages instead of data. A local server serves the files over `http://`, the same way GitHub Pages does.

### Deploy to GitHub Pages

The site is plain static files, so GitHub Pages serves the repo as it is. Every path in the pages is relative (`css/styles.css`, not `/css/styles.css`), so the site works under the `/Panther-Hub/` sub-path. File names are case-sensitive on Pages.

Deploys are handled by `.github/workflows/ci.yml`:

1. **Tests** run on every pull request and every push to `main`: the unit, data and page checks, then the headless-Chrome smoke test (Node 24 on Ubuntu).
2. **Deploy to GitHub Pages** runs only on `main` (after a merge, or from the "Run workflow" button), and only if the tests passed, so a broken build never goes live. It copies the tracked files with `git archive`, leaves out `.github/`, `.githooks/` and `tests/`, and publishes the rest with GitHub's `configure-pages`, `upload-pages-artifact` and `deploy-pages` actions. Only one deploy runs at a time.

One-time repo setting: **Settings → Pages → Build and deployment → Source: "GitHub Actions"**.

## Features and how to use them

The screenshots were taken in headless Chrome at a fixed time (Tuesday, 1:30 PM) with sample weather and three saved spots, so the weather in them isn't a real forecast.

### On every page

- **Navigation:** the header links to the Dashboard, Dining and Campus Map, and marks the page you're on. On phones the links fold into a menu button.
- **Dark mode:** the moon button in the header switches dark mode on and off. The choice is saved and used on all three pages; on a first visit the site follows your device's light/dark setting.
- **Phones, tablets and desktops:** every page fits from 320px wide with no sideways scrolling, following the mobile wireframes. The Dashboard cards go 1 → 2 → 3 columns, the Dining filters stack on phones and the weekly hours table scrolls sideways inside its box (its Meal column stays in view), and the Campus Map puts a shorter map above the list on phones and tablets, with the list beside the map on desktop.

<img src="docs/screenshots/dashboard-dark.png" alt="The Dashboard in dark mode: the same cards on a dark gray background with light text, and a sun icon on the header button to switch back to light mode." width="640">

### Dashboard (`index.html`)

<img src="docs/screenshots/dashboard-phone.png" alt="The Dashboard on a phone: greeting and clock, then the weather card, Dining right now, My saved spots and Quick links stacked in one column." width="220" align="right">

1. **Greeting and live clock:** "Good morning / afternoon / evening, Panther", today's date, and a clock that ticks every second.
2. **Weather · LaGrange, GA:** the current temperature and conditions with today's high and low, and a 5-day forecast, from Open-Meteo. While it loads you see a spinner; if the request fails the card says "Weather unavailable right now." with a **Retry** button.
3. **Dining right now:** each dining spot with an OPEN or CLOSED label and what changes next (for example "Lunch ends in 30m" or "Dinner starts in 3h 30m"). It updates on each new minute and when you come back to the tab. **See all hours →** opens the Dining page.
4. **My saved spots:** the places you saved on the Campus Map. Click one to open the map with that place selected. With nothing saved it says "No saved spots yet — star a place on the Campus Map."
5. **Quick links:** the student portal (MyLC), the library, campus safety and the academic calendar. Each opens the college's page in a new tab.

<br clear="right">

### Dining (`dining.html`)

<img src="docs/screenshots/dining-desktop.png" alt="The Dining page on a desktop screen: the search, meal and Open now only filters, three location cards with OPEN or CLOSED labels, countdowns, today's hours and star buttons (Starbucks starred and listed first), and the weekly hours table for Pitts Dining Hall." width="800">

1. **Filters:** type in **Search** to match a spot's name or kind (try "coffee" or "grill"), pick a **Meal** to show only spots serving it today, and turn on **Open now only** to hide closed spots. The filters combine. A line under them says how many spots are showing; if none match, a **Clear filters** button resets them and puts you back in the search box.
2. **Location cards:** Pitts Dining Hall, The Hill Grill & Bistro and Starbucks, each with an OPEN or CLOSED label, a countdown to the next change, and today's hours. They update on each new minute and when you come back to the tab.
3. **Favorites:** click the star on a card to make it a favorite. Favorites are saved in your browser and listed first.
4. **Weekly hours:** pick a **Location** to see its hours for the week in a table (days with the same hours are grouped, e.g. Mon–Thu). The page shows the date the hours were last checked; hours are subject to change.

<img src="docs/screenshots/dining-phone.png" alt="The Dining page on a phone: the filters stacked, the three cards in one column, and the weekly hours table below them." width="220">

### Campus Map (`map.html`)

<img src="docs/screenshots/map-desktop.png" alt="The Campus Map on a desktop screen: search box and category chips above a numbered results list on the left; on the right, an OpenStreetMap map of campus with numbered pins and the Frank and Laura Lewis Library selected, and below it the library's detail panel with a photo, description, a Saved button and a Directions button." width="800">

1. **Search and category chips:** type in **Search places** (it checks names, categories, areas and descriptions, e.g. "library" or "quad") and pick a category: All, Dining, Study, Academic, Housing, Athletics or Parking. The results list and the pins on the map filter together, the map zooms to fit what's left, and a line says how many places match. If none do, **Clear filters** resets them.
2. **Results list:** numbered to match the pins. Click a place (or Tab to it and press Enter) to select it.
3. **Map:** Leaflet with OpenStreetMap tiles and a numbered pin for each of the 15 campus places. Click a pin to select its place: the map moves to it, a popup shows its name, and the list scrolls to it. If the map can't load, the map area says so and the list, search, chips and Save spot still work.
4. **Detail panel:** the selected place's name, category, area and description, plus a photo and its credit where there is one.
   - **Save spot** saves the place in your browser; it then appears in **My saved spots** on the Dashboard. Click it again (it now reads "Saved") to remove it.
   - **Directions** opens OpenStreetMap directions to the place in a new tab.
5. **Links to a place:** `map.html?spot=<id>` (for example `map.html?spot=library`) opens the map with that place selected. The Dashboard's saved spots use these links.

<img src="docs/screenshots/map-phone.png" alt="The Campus Map on a phone: the map with the library's pin selected, the library's detail panel below it, then the search box and category chips." width="220">

## Future improvements

Stretch goals from the project plan:

- **Live menus:** show today's menu for each dining spot, if the dining site offers a feed the app can use.
- **Campus events page:** a fourth page listing campus events, with a Chart.js chart of events by category.
- **Weather-aware tips:** short notes from the forecast, such as "Rain at 3 PM, take an umbrella to class."
- **Easter egg:** a hidden surprise, for example a panther animation from the logo.

Smaller follow-ups:

- **Weather request timeout:** the weather card stays on "Loading weather…" until the browser gives up on a very slow connection. Stopping the request after a few seconds would show the error and Retry button sooner.
- **Holiday and break closures:** `data/dining.json` has the regular semester hours only, so the site can say a spot is open during a break or holiday closure (such as the December closure). Adding closure dates to the JSON would fix that.

## Changes from MVP feedback

Peer feedback on the MVP (Jira PH-25) led to these changes:

- **More color:** a second tone in the college's colors, red (`#C4203C`, PMS 200 C, from the "Color Palette" page of the [LaGrange College Brand Book](https://www.lagrange.edu/faculty-and-staff/_images/LaGrange%20Brand%20Book%20V02.pdf), p. 23) with black, alongside the existing blue. Red marks the key parts: a stripe across the header, the active page in the navbar, the main button (Save spot), button hovers, and the left edge of Dashboard links. It is only ever a fill (with white text) or a line, never text, so it can't be confused with the red CLOSED label; every pairing keeps at least 4.5:1 text contrast in light and dark mode. One reviewer suggested school colors *or* photos of the dining spots; the school colors cover that, so no photos were added.
- **Campus Map:** on desktop the location list scrolls inside its own box next to the map, so you can click through places without scrolling the map off screen. Picking a pin scrolls the list to that place without moving the page (on a short window, under about 700px tall, the page scrolls just enough to show it). On phones the map still comes first and the list follows it.
- **Dashboard:** Quick links spans the full width on desktop with its four links in one row (2×2 on phones and tablets), so the cards line up evenly.

## Accessibility

Every page, in light and dark mode:

- **Keyboard:** the first Tab shows a "Skip to main content" link. Every control shows the same solid blue focus ring and works with Enter or Space, including the map pins, which select their place just as clicking them does. On the Campus Map the search and list come before the map in the Tab order, matching the desktop layout (on phones the map is still shown first). The Dining weekly-hours table can be focused and scrolled sideways with the arrow keys on a phone. After Retry on the weather card, focus stays in the card.
- **Screen readers:** one `<h1>` per page with no skipped heading levels, a `<label>` on every field, an `aria-label` on icon-only buttons (dark mode, favorite stars, menu), `aria-pressed` on toggles (dark mode, stars, category chips, Save spot), `aria-current` on the nav link for the current page and on the selected map place, `aria-live` result counts, and "(opens in new tab)" on links that open one. Each map pin is announced by its place name.
- **Color:** text keeps at least 4.5:1 contrast, and form fields and switches have borders that are easy to see. Nothing depends on color alone: OPEN/CLOSED are words, and saved stars, pressed chips and the selected place are filled in, not just recolored.
- **Touch:** buttons, links, fields and map controls are at least 44×44 px. The only exceptions are the 32px map pins, which would overlap at 44px and each have a full-size list button, and the map's attribution links, which are part of a line of text.
- **Motion:** with "reduce motion" turned on in the OS, the map jumps to a place instead of gliding and zooming, and other animations are switched off.
- **Images:** every photo has alt text describing it; the header logo has `alt=""` because the link text next to it already says "Panther Hub".

The smoke test checks the skip link, the focus ring, the 44px targets at phone and desktop widths, Enter/Space on pins, list buttons and Save spot, focus after Retry, and the reduced-motion map. `tests/pages.test.js` checks the headings, labels, icon-only buttons and new-tab links.

### Lighthouse scores

> **TODO (not run yet):** run Lighthouse on the live site (Chrome DevTools → Lighthouse → Mode: Navigation, Device: Mobile and Desktop) and fill in the scores below. Add WAVE results too if you run it.

| Page | Accessibility | Performance | Best Practices | SEO |
| --- | --- | --- | --- | --- |
| Dashboard | _TODO_ | _TODO_ | _TODO_ | _TODO_ |
| Dining | _TODO_ | _TODO_ | _TODO_ | _TODO_ |
| Campus Map | _TODO_ | _TODO_ | _TODO_ | _TODO_ |

## Data sources and credits

- **Weather:** [Open-Meteo](https://open-meteo.com/) forecast API (free for non-commercial use, no API key). The weather card links to Open-Meteo.
- **Map:** [Leaflet](https://leafletjs.com/) with map tiles and data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). The credit is shown on the map, as the OpenStreetMap tile policy requires, and Directions links go to openstreetmap.org.
- **Dining hours** (`data/dining.json`): the fall/spring semester hours from the [LaGrange College Student Handbook 2025–2026](https://www.lagrange.edu/current-students/student-handbook/Student-Handbook-25-26.pdf), "Campus Hours", pp. 8–9, which match the college's [Where to Eat](https://lagrange.edu/ADMISSIONS/VISIT%20LAGRANGE/Where%20to%20eat.html) page. **Dining hours are subject to change**, as the handbook itself says. Break and holiday closures aren't included. The `lastVerified` date in the file is shown on the Dining page.
- **Map places** (`data/locations.json`): real LaGrange College buildings and lots, identified on the college's 2024 campus map and placed inside their OpenStreetMap building outlines (four pins without an outline were placed on Esri World Imagery and are approximate). Library hours come from the same handbook. The file's `note` explains the details.
- **School colors:** the [LaGrange College Brand Book](https://www.lagrange.edu/faculty-and-staff/_images/LaGrange%20Brand%20Book%20V02.pdf), p. 23.
- **Libraries:** Bootstrap and Bootstrap Icons (MIT license), Leaflet (BSD-2-Clause license).

### Images

- **Logo and favicon** (`img/logo.svg`): a white paw print on the site's red, drawn for this project; it is not a LaGrange College logo. The same SVG is the favicon, with `img/favicon-32.png` (32×32) for browsers that can't show SVG favicons. `img/apple-touch-icon.png` (180×180) is a square copy for iOS home screens. In the header the logo has `alt=""`, because the link text next to it already says "Panther Hub".
- **Location photos:** only places with a photo get a photo frame; the others show none (no empty placeholder box). Every photo shows its credit line (title, author and license, with the title linked to the photo's page and the license to its text) right with it on the site, as Creative Commons licenses ask. On the map the photo sits beside the place's details, shown whole with square corners, never cropped, and the credit runs below them. On dining cards the photo is cropped to fill a 140px-tall frame, so don't use a photo there whose license forbids changes (a "NoDerivs"/ND license).
- **Screenshots and wireframes** in `docs/` are of this project.

#### Photo credits

| File | Shows | Credit and license | Changes |
| --- | --- | --- | --- |
| `img/lewis-library.jpg` (map: Frank & Laura Lewis Library) | Corner entrance of the Frank & Laura Lewis Library, LaGrange College, with the building's name above the windows | "[LaGrange College Library](https://www.flickr.com/photos/25893203@N07/3589433572)" by McCain Library @ Erskine College and Seminary (Flickr: erskinelibrary), May 2009, licensed [CC BY-NC-ND 2.0](https://creativecommons.org/licenses/by-nc-nd/2.0/) | Scaled down from 771×1024 to 360×478 and re-compressed; metadata removed. Not cropped or edited. |

The NonCommercial (NC) term fits this site: a student project with no ads or sales. If Panther Hub ever became commercial, this photo would have to come out.

#### Places without a photo yet

No openly licensed photo was found for these, so they have none. Use your own photo, or ask the owner for permission and credit it above:

- **Pitts Dining Hall, The Hill Grill & Bistro, Starbucks:** no openly licensed photos found (searched Wikimedia Commons, Openverse and Flickr). The dining site's [Pitts Dining Hall page](https://lagrange.mydininghub.com/LocationsAndMenus/PittsDiningHall) has a photo, but it is "© Aramark" with no reuse license, so using it needs Aramark's permission. The college's [Where to eat](https://lagrange.edu/ADMISSIONS/VISIT%20LAGRANGE/Where%20to%20eat.html) page is another place to ask.
- **The other map places** (Smith Hall, Fuller E. Callaway Academic Building, Ida Callaway Hudson Lab Sciences Building, Lamar Dodd Art Center, Residential Quadrangle, J. K. Boatwright Hall, Candler Hall, Alfred Mariotti Gymnasium, Callaway Stadium, and the "Vernon Street Lot" and "West Lot", which are descriptive names, not official ones) are real LaGrange College places since Jira PH-6, but no one has searched for openly licensed photos of them yet.

#### Adding a photo

1. Use your own photo or one whose license allows it, and put it in `img/` (e.g. `img/pitts.jpg`).
2. Compress it to 200 KB or less (about 800 px wide is plenty) and remove its metadata (camera details, GPS location). `tests/data.test.js` fails on any file in `img/` over 200 KB.
3. In its entry in `data/dining.json` or `data/locations.json`, set `image` (the path), `alt` (what the photo shows), `width` / `height` (the photo's size in pixels, so the page doesn't shift while it loads), and `credit`, which the site shows with the photo. For someone else's photo: `{ "title": …, "url": <the photo's page>, "author": …, "license": e.g. "CC BY 2.0", "licenseUrl": <the license's page> }`. For your own: just `{ "author": "<your name>" }`. The data tests check all of these. The three dining spots are in both files: set the fields in both for the photo to show on the Dining page and on the map.
4. Also credit it in the table above: file, what it shows, who took it, the license (with a link) if it isn't yours, and any changes.

## Wireframes

The wireframes for all three pages, at desktop and phone size, are in [`docs/wireframes/panther-hub-wireframes.pdf`](docs/wireframes/panther-hub-wireframes.pdf) (6 pages). The numbered markers match the numbered sections in the code comments. Each page is also a PNG:

| Page | Desktop | Mobile |
| --- | --- | --- |
| Dashboard | [<img src="docs/wireframes/dashboard-desktop.png" alt="Dashboard wireframe, desktop: header with logo, navigation and dark-mode button; greeting and clock; weather, Dining right now and My saved spots cards in a row; Quick links below." width="360">](docs/wireframes/dashboard-desktop.png) | [<img src="docs/wireframes/dashboard-mobile.png" alt="Dashboard wireframe, mobile: menu button in the header, then the greeting, weather, Dining right now, My saved spots and Quick links stacked." width="130">](docs/wireframes/dashboard-mobile.png) |
| Dining | [<img src="docs/wireframes/dining-desktop.png" alt="Dining wireframe, desktop: search, meal and Open now only filters; three location cards with photos, OPEN or CLOSED labels and countdowns; a weekly hours table." width="360">](docs/wireframes/dining-desktop.png) | [<img src="docs/wireframes/dining-mobile.png" alt="Dining wireframe, mobile: search and Open now filters, then the three location cards stacked; the weekly hours table scrolls sideways below them." width="130">](docs/wireframes/dining-mobile.png) |
| Campus Map | [<img src="docs/wireframes/map-desktop.png" alt="Campus Map wireframe, desktop: search and category chips above a numbered results list on the left; the map with numbered pins on the right, with the detail panel (photo, Save spot, Directions) below it." width="360">](docs/wireframes/map-desktop.png) | [<img src="docs/wireframes/map-mobile.png" alt="Campus Map wireframe, mobile: a 300px-tall map, category chips, then the numbered results list." width="130">](docs/wireframes/map-mobile.png) |

## Project structure

```
index.html            Dashboard
dining.html           Dining
map.html              Campus Map
css/styles.css        theme variables (light and dark), components, responsive rules
js/common.js          shared fetch, localStorage, dining hours logic, and dark mode (loaded in <head>)
js/dashboard.js       clock, weather API, dining right now, saved spots
js/dining.js          dining cards, countdowns, filters, favorites, weekly hours table
js/map.js             Leaflet map, markers, list, detail panel, Save spot, search + category filters
data/dining.json      dining hours (semester hours from the 2025–26 Student Handbook; see lastVerified)
data/locations.json   map places (real LaGrange College buildings and lots, checked against OpenStreetMap and the college's campus map)
img/                  logo + favicon (logo.svg, favicon-32.png), iOS home-screen icon, location photos
docs/wireframes/      wireframe PDF, plus one PNG per page (desktop and mobile)
docs/screenshots/     README screenshots
tests/                unit, data, page and code-comment tests (Node's built-in test runner)
tests/browser/        headless-Chrome smoke test
.github/workflows/    CI: tests on every PR and push; deploys to GitHub Pages from main
.githooks/            pre-commit hook that runs the tests
README.md             this file
```

## Tests

The tests need only [Node.js](https://nodejs.org/) 22.4 or newer (the smoke test uses Node's built-in `WebSocket`, stable since 22.4; CI uses Node 24). There's nothing to install. Check your version with `node --version`.

```bash
node --test "tests/*.test.js"           # unit, data, and page checks (under a second)
node --test "tests/browser/*.test.js"   # loads each page in headless Chrome
```

- **Unit tests** (`tests/common.test.js`) cover the shared helpers in `js/common.js`: countdown text, 12-hour times, open/closed status (including overnight blocks and both daylight-saving changes, with the time zone pinned to America/New_York), localStorage fallbacks, and the dark/light theme choice (saved choice, else the device setting). `tests/map.test.js` covers the Campus Map's filter logic (which places a search + category shows) and its chip markup, and `tests/dashboard.test.js` the Dashboard's saved-spots helpers.
- **Data checks** (`tests/data.test.js`) make sure `data/*.json` has valid times, unique ids, map coordinates near campus, and complete photo fields (file in `img/`, alt text, width and height, and a credit with an author, and a license name and link together), and that every file in `img/` is 200 KB or less.
- **Page checks** (`tests/pages.test.js`) catch broken links, missing ids that the scripts look up, unlabeled controls, unpinned CDN versions, dark-only button classes (`btn-dark`, `btn-outline-dark`; use `btn-hub` / `btn-outline-hub`), any `<img>` (in a page or built by a script) without alt, width and height, and a missing header logo or favicon.
- **Code comments** (`tests/comments.test.js`) check that every file in `js/` starts with a header comment, that every function has a JSDoc comment, and that no `console.log` or `debugger` is left in.
- **Smoke test** (`tests/browser/smoke.test.js`) opens all three pages in headless Chrome and fails on any JavaScript error or missing file. On each page it checks that the header logo loads; dining cards and the map's detail panel must show a photo frame exactly for the places that have a photo, with its alt text. A map photo must load, sit beside the place's details and be no taller than them (on desktop and on a phone), show its credit line below them with both links, and stay outside the panel's aria-live text along with the credit, so a screen reader reads the place's name, not the photo's alt, first. At 390 and 768px wide, where the detail panel is above the results list, tapping places with and without a photo must leave the tapped list button where it was on screen. On the Dining page it also types in the search box and uses the meal filter, "Open now only", and Clear filters. On the Campus Map it checks that every category chip with several searches shows the same places in the list and on the map, tries Clear filters and the detail panel, and makes quick back-to-back filter changes to check that the map still zooms to fit the listed pins. At desktop width (900, 768 and 600px tall) it checks that the results list scrolls on its own and that clicking a pin, or opening a `?spot=` link, scrolls the list so that place is visible in the list and in the window; on the taller windows the page itself doesn't move. Last, it turns on dark mode, checks that the other pages open dark, and checks that their buttons, pills, and stars keep at least 4.5:1 contrast. It needs Chrome installed (set `CHROME_PATH` if it isn't found) and an internet connection for the CDN files; if a CDN file fails to load, the page is reloaded up to twice before the test fails.
- **Edge cases** (PH-29): the unit tests run the real `data/dining.json` at 11:59 PM, 12:01 AM, Friday night into Saturday, Sunday brunch, and exactly on each open/close minute, and sweep every minute of a week to check that a countdown is never negative, never "0m", and never stuck. The smoke test sets a fake clock in the page to check that the Dining page and Dashboard change on the closing minute and at midnight. It answers the weather request itself to test offline (error + Retry) and a very slow network (loading spinner). It fails or holds the map tiles, and blocks Leaflet's CDN, to check that the list, search, chips, `?spot=` and Save spot still work. It also opens every page with localStorage cleared, holding invalid JSON or wrong types, or blocked.

To run the fast tests on your staged changes before every commit, turn on the pre-commit hook once:

```bash
git config core.hooksPath .githooks
```

GitHub Actions (`.github/workflows/ci.yml`) runs every test on each pull request and push. When `main` changes and the tests pass, it redeploys the site to GitHub Pages (see [Deploy to GitHub Pages](#deploy-to-github-pages)).

## Known TODOs

- Add photos of the three dining spots (no openly licensed ones exist) and of the real campus buildings and places on the map (named in Jira PH-6), with credits (Jira PH-26; see "Places without a photo yet").
- Run Lighthouse (and WAVE) and fill in the [scores](#lighthouse-scores).
- Confirm the Fuller E. Callaway Academic Building on site: the base map labels that building "Samuel C Dobbs Hall", so its identification rests on the college's maps alone (see the `note` in `data/locations.json`).
- Check the dining hours with Dining Services: they come from the 2025–26 handbook, the newest one published.
