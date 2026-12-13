/* =====================================================================
   pages.test.js — static checks on the three HTML pages and their scripts:
   valid structure, no broken local links, every id the JS looks up exists,
   labels/ARIA point at real elements, CDN versions are pinned, and the
   accessibility basics (skip link, heading levels, labelled fields and
   icon-only buttons, new-tab links that say so, focusable scroll boxes).
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, PAGES, readText } = require('./helpers');

/** All values of one attribute in an HTML (or JS template) string. */
const attrValues = (html, attr) =>
  [...html.matchAll(new RegExp(`\\s${attr}="([^"]*)"`, 'g'))].map((m) => m[1]);

/** Local (same-site) script files a page loads, in order. */
const localScripts = (html) => attrValues(html, 'src').filter((s) => s.endsWith('.js') && !/^https?:/.test(s));

const isExternal = (url) => /^(https?:)?\/\//.test(url) || /^(mailto|tel|data):/.test(url);

test('every js/*.js file parses', () => {
  fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js')).forEach((f) => {
    assert.doesNotThrow(() => new vm.Script(readText(`js/${f}`), { filename: f }), `js/${f} has a syntax error`);
  });
});

PAGES.forEach((page) => {
  const html = readText(page);
  const scripts = localScripts(html);
  const scriptText = scripts.map(readText).join('\n');
  const htmlIds = attrValues(html, 'id');
  // Ids the page's own scripts create (e.g. id="clearFilters" inside a template string)
  const allIds = new Set([...htmlIds, ...attrValues(scriptText, 'id')]);

  test(`${page}: document basics`, () => {
    assert.match(html, /^<!doctype html>/i, 'should start with <!doctype html>');
    assert.match(html, /<html[^>]*\slang="en"/, '<html> needs lang="en"');
    assert.match(html, /<meta charset="utf-8">/i, 'needs <meta charset="utf-8">');
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/, 'needs the responsive viewport meta');
    assert.match(html, /<title>[^<]+<\/title>/, 'needs a non-empty <title>');
    assert.match(html, /<meta name="description" content="[^"]+">/, 'needs a meta description');
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, 'should have exactly one <h1>');
    assert.match(html, /<main id="main"/, 'needs <main id="main"> for the skip link');
  });

  test(`${page}: ids are unique`, () => {
    const dupes = htmlIds.filter((id, i) => htmlIds.indexOf(id) !== i);
    assert.deepEqual(dupes, [], `duplicate ids: ${dupes.join(', ')}`);
  });

  test(`${page}: navbar links to all pages and marks itself current`, () => {
    PAGES.forEach((p) => assert.ok(html.includes(`href="${p}"`), `missing nav link to ${p}`));
    const current = [...html.matchAll(/aria-current="page" href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(current, [page], 'exactly one nav link should have aria-current="page", pointing at this page');
  });

  test(`${page}: local links, scripts, and stylesheets exist`, () => {
    [...attrValues(html, 'href'), ...attrValues(html, 'src')]
      .filter((url) => url && !isExternal(url))
      .forEach((url) => {
        if (url.startsWith('#')) {
          if (url.length > 1) assert.ok(allIds.has(url.slice(1)), `in-page link ${url} has no matching id`);
          return;
        }
        const file = url.split(/[?#]/)[0];
        assert.ok(fs.existsSync(path.join(ROOT, file)), `${url} does not exist`);
      });
  });

  test(`${page}: CDN assets are pinned to an exact version`, () => {
    [...attrValues(html, 'href'), ...attrValues(html, 'src')]
      .filter((url) => /cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/.test(url))
      .forEach((url) => assert.match(url, /@\d+\.\d+\.\d+\//, `${url} should pin an exact version (pkg@x.y.z)`));
  });

  test(`${page}: common.js loads first, before the page script`, () => {
    assert.equal(scripts[0], 'js/common.js', `local scripts: ${scripts.join(', ')}`);
    assert.ok(scripts.length >= 2, 'expected a page-specific script after common.js');
  });

  test(`${page}: common.js loads in <head> so the saved theme applies before the page is drawn`, () => {
    const head = html.slice(0, html.indexOf('</head>'));
    assert.match(head, /<script src="js\/common\.js"><\/script>/, 'common.js should be a plain (not async/defer) <script> in <head>');
    assert.ok(head.indexOf('js/common.js') > head.indexOf('css/styles.css'), 'common.js should come after the stylesheets');
  });

  test(`${page}: dark-mode toggle is a labelled toggle button with a moon icon`, () => {
    const tag = (html.match(/<button\b[^>]*id="themeToggle"[^>]*>/) || [''])[0];
    assert.ok(tag, 'missing #themeToggle');
    assert.match(tag, /\saria-label="[^"]+"/, '#themeToggle needs an aria-label (it is icon-only)');
    assert.match(tag, /\saria-pressed="false"/, '#themeToggle should start with aria-pressed="false"');
    assert.match(html.slice(html.indexOf(tag)), /^[^]*?<i class="bi bi-moon" aria-hidden="true"><\/i>\s*<\/button>/, 'moon icon inside the toggle');
  });

  test(`${page}: no .btn-dark / .btn-outline-dark (unreadable in dark mode; use .btn-hub / .btn-outline-hub)`, () => {
    [html, scriptText].forEach((text) => {
      assert.doesNotMatch(text, /\bbtn-(outline-)?dark\b/, `${page} or its scripts use a dark-only button class`);
    });
  });

  test(`${page}: every getElementById in its scripts finds an element`, () => {
    const lookedUp = [...scriptText.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
    const missing = [...new Set(lookedUp)].filter((id) => !allIds.has(id));
    assert.deepEqual(missing, [], `ids used in ${scripts.join(', ')} but missing from ${page}: ${missing.join(', ')}`);
  });

  test(`${page}: labels and ARIA references point at real elements`, () => {
    ['for', 'aria-labelledby', 'aria-describedby', 'aria-controls'].forEach((attr) => {
      attrValues(html, attr).flatMap((v) => v.split(/\s+/)).forEach((id) => {
        assert.ok(allIds.has(id), `${attr}="${id}" has no matching id`);
      });
    });
  });

  test(`${page}: a "Skip to main content" link comes first and points at <main>`, () => {
    const body = html.slice(html.indexOf('<body'));
    const first = (body.match(/<a\b[^>]*>[^<]*<\/a>/) || [''])[0];
    assert.match(first, /\bskip-link\b/, 'the first link in <body> should be the skip link');
    assert.match(first, /href="#main"/, 'the skip link should point at #main');
    assert.match(first, />Skip to main content</, 'the skip link should say "Skip to main content"');
  });

  test(`${page}: headings start at <h1> and never skip a level`, () => {
    // Static headings, then the ones the page's script builds (e.g. an <h2> per dining card)
    const levels = [...`${html}\n${scriptText}`.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    assert.equal(levels[0], 1, 'the first heading should be the <h1>');
    levels.forEach((level, i) => {
      if (i > 0) assert.ok(level <= levels[i - 1] + 1, `<h${level}> follows <h${levels[i - 1]}>, skipping a level`);
    });
  });

  test(`${page}: every form field has a <label> (or aria-label)`, () => {
    const labelled = new Set(attrValues(html, 'for'));
    (html.match(/<(input|select|textarea)\b[^>]*>/g) || []).forEach((tag) => {
      const id = (tag.match(/\sid="([^"]+)"/) || [])[1];
      assert.ok((id && labelled.has(id)) || /\saria-label="[^"]+"/.test(tag), `${tag} needs a <label for> or an aria-label`);
    });
  });

  test(`${page}: icon-only buttons have an aria-label`, () => {
    [html, scriptText].forEach((text) => {
      [...text.matchAll(/<button\b([^>]*)>([^]*?)<\/button>/g)].forEach(([tag, attrs, inner]) => {
        // What a screen reader would read: text and ${…} values, minus icons and aria-hidden parts
        const spoken = inner
          .replace(/<svg\b[^]*?<\/svg>/g, '')
          .replace(/<(\w+)\b[^>]*aria-hidden="true"[^>]*>[^]*?<\/\1>/g, '')
          .replace(/<[^>]+>/g, '')
          .trim();
        if (!spoken) assert.match(attrs, /\saria-label="[^"]+"/, `icon-only button needs an aria-label: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`);
      });
    });
  });

  test(`${page}: links that open a new tab say so to screen readers`, () => {
    [...html.matchAll(/<a\b[^>]*target="_blank"[^>]*>([^]*?)<\/a>/g)].forEach(([tag, inner]) => {
      assert.match(inner, /<span class="visually-hidden">\s*\(opens in new tab\)<\/span>/,
        `${tag.replace(/\s+/g, ' ').slice(0, 100)} should include a visually-hidden "(opens in new tab)"`);
    });
  });

  test(`${page}: sideways-scrolling tables can be reached with the keyboard`, () => {
    (html.match(/<div\b[^>]*class="[^"]*\btable-responsive\b[^>]*>/g) || []).forEach((tag) => {
      assert.match(tag, /\stabindex="0"/, `${tag} needs tabindex="0" so arrow keys can scroll it`);
      assert.match(tag, /\saria-label(ledby)?="[^"]+"/, `${tag} needs a name for that tab stop`);
    });
  });

  test(`${page}: images have alt text and new-tab links are safe`, () => {
    (html.match(/<img\b[^>]*>/g) || []).forEach((tag) => assert.match(tag, /\salt="/, `${tag} needs an alt attribute`));
    (html.match(/<a\b[^>]*target="_blank"[^>]*>/g) || []).forEach((tag) => {
      assert.match(tag, /rel="[^"]*noopener/, `${tag} should have rel="noopener"`);
    });
  });

  test(`${page}: every <img> (in the page or built by its scripts) sets width and height`, () => {
    [html, scriptText].forEach((text) => {
      // <img\s, not <img\b: a bare "<img>" is a comment talking about one, not a tag
      (text.match(/<img\s[^>]*>/g) || []).forEach((tag) => {
        assert.match(tag, /\swidth="[^"]+"/, `${tag} needs width (reserves its space, so the page doesn't shift)`);
        assert.match(tag, /\sheight="[^"]+"/, `${tag} needs height (reserves its space, so the page doesn't shift)`);
        assert.match(tag, /\salt="/, `${tag} needs an alt attribute`);
      });
    });
  });

  test(`${page}: header shows the logo, and the tab shows the favicon`, () => {
    const brand = (html.match(/<a class="navbar-brand[^"]*" href="index\.html">([^]*?)<\/a>/) || [])[1];
    assert.ok(brand, 'missing the .navbar-brand link to index.html');
    // alt="" because the link text "Panther Hub" already names it; an alt would be read twice
    assert.match(brand, /<img class="logo-mark" src="img\/logo\.svg" alt="" width="40" height="40">/,
      'the brand link should hold the decorative logo <img>');
    assert.match(brand, /Panther Hub/, 'the brand link should keep its text');
    assert.match(html, /<link rel="icon" href="img\/favicon-32\.png" type="image\/png" sizes="32x32">\s*<link rel="icon" href="img\/logo\.svg" type="image\/svg\+xml">/,
      'missing the PNG favicon followed by the SVG one');
    assert.match(html, /<link rel="apple-touch-icon" href="img\/apple-touch-icon\.png">/, 'missing the iOS home-screen icon');
  });
});

test('index.html: the four quick links go to their own LaGrange College pages, not the homepage', () => {
  const html = readText('index.html');
  const block = (html.match(/<div class="quick-links">([^]*?)<\/div>/) || [])[1];
  assert.ok(block, 'missing the .quick-links block');
  const links = [...block.matchAll(/<a href="([^"]+)"[^>]*>[^]*?<\/i>([^<]+)</g)].map((m) => ({ url: m[1], name: m[2].trim() }));
  assert.deepEqual(links.map((l) => l.name), ['Student portal', 'Library', 'Campus safety', 'Academic calendar']);
  links.forEach(({ url, name }) => {
    assert.match(url, /^https:\/\/([a-z]+\.)?lagrange\.edu\/\S+/, `${name} should link to a page on lagrange.edu`);
    assert.doesNotMatch(url, /^https:\/\/(www\.)?lagrange\.edu\/?$/, `${name} still points at the bare homepage`);
  });
  assert.equal(new Set(links.map((l) => l.url)).size, links.length, 'each quick link should go to a different page');
});
