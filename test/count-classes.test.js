'use strict';
// The countdown over the viewfinder and the small counts beside headings are different things (Codex's UI note #34,
// 12-08): they shared .cm-count, the countdown's rule came last, and on My cameras the Paired and Stills counts became
// screen-sized ovals over the Pair form.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'cam.css'), 'utf8');
const views = fs.readFileSync(path.join(__dirname, '..', 'server', 'views', 'index.js'), 'utf8');
for (const m of css.matchAll(/(^|\n)\.cm-count(?![-\w])[^{]*\{([^}]*)\}/g)) {
    assert.ok(!/position:\s*absolute|inset:/.test(m[2]), `.cm-count never covers the page: ${m[0].trim().slice(0, 80)}`);
}
assert.match(css, /\.cm-countdown \{ position: absolute; inset: 0;/, 'the countdown has its own class');
assert.match(views, /<div class="cm-countdown" data-cm-count aria-hidden="true"><\/div>/, 'the viewfinder uses it');
assert.ok(!/class="cm-count" data-cm-count/.test(views), 'and not the counts\' class');
console.log('cam counts: the countdown and the heading counts no longer share a class');
