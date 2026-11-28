'use strict';
// The developer page's reference tables on a phone (11-28, a phone sweep of every site): three columns across 360 px
// broke values and a heading inside words ("envir / onmen / t", "VALU / ES"). Under 560 px each row is a block: the name
// and its values on one line, what it does under them; the headings stay for screen readers.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'cam.css'), 'utf8');
const phone = css.slice(css.indexOf('@media (max-width: 560px) {\n  .cm-doc-table thead'));
assert.ok(phone.length > 0, 'the phone rules exist');
assert.ok(/\.cm-doc-table thead \{ position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset\(50%\);/.test(phone), 'the headings are kept for screen readers');
assert.ok(/\.cm-doc-table tr \{ display: grid; grid-template-columns: auto minmax\(0, 1fr\);/.test(phone), 'a row: the name and its values side by side');
assert.ok(phone.includes('.cm-doc-table td:nth-child(3) { grid-column: 1 / -1; }'), 'what it does under them');
assert.ok(/\.cm-doc-table code \{ overflow-wrap: break-word; \}/.test(phone), 'code wraps between words, not inside them');
console.log('doc-table-phone: the reference tables stack on a phone, nothing broken inside a word');
