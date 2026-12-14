/* =====================================================================
   comments.test.js — keeps the in-code documentation rules (PH-30) enforced:
   every js/*.js file starts with a header comment, every `function`
   declaration has a JSDoc block right above it, and no console.log or
   debugger statements are left behind (console.error in a catch is fine).
   Run: node --test "tests/*.test.js"
   ===================================================================== */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, readText } = require('./helpers');

const JS_FILES = fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js'));

JS_FILES.forEach((file) => {
  const source = readText(`js/${file}`);

  test(`js/${file}: starts with a header comment naming the file`, () => {
    assert.ok(source.startsWith('/* ='), 'the first line should open the /* ==== */ header banner');
    const header = source.slice(0, source.indexOf('*/'));
    assert.ok(header.includes(file), `the header should name ${file}`);
  });

  test(`js/${file}: every function declaration has a JSDoc comment`, () => {
    const lines = source.split('\n');
    const missing = [];
    lines.forEach((line, i) => {
      const match = line.match(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
      if (!match) return;
      // The line right above must close a comment block, and that block must open with /**
      // (a plain /* … */ section banner doesn't count)
      if (!(lines[i - 1] || '').trim().endsWith('*/')) {
        missing.push(`${match[1]} (line ${i + 1})`);
        return;
      }
      let start = i - 1;
      while (start > 0 && !lines[start].trim().startsWith('/*')) start -= 1;
      if (!lines[start].trim().startsWith('/**')) missing.push(`${match[1]} (line ${i + 1})`);
    });
    assert.deepEqual(missing, [], `functions without a /** … */ comment: ${missing.join(', ')}`);
  });

  test(`js/${file}: no leftover console.log / debugger`, () => {
    const leftovers = source.split('\n')
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => /\bconsole\.(log|debug|info)\s*\(|^\s*debugger\s*;?$/.test(line));
    assert.deepEqual(leftovers.map(({ n, line }) => `${n}: ${line}`), [], 'remove debugging output');
  });
});
