'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'cam.css'), 'utf8');
assert.match(css, /\.cm-mode \{ height: 44px; \}/, 'Photo, Burst and Live are 44 px tall on a touch screen');
assert.match(css, /\.cm-mode\[aria-checked="true"\] \{ color: var\(--text-primary, var\(--room-strong/, 'the selected mode uses the readable room text token');
assert.match(css, /a\[href="\/developers"\] \{ display: inline-flex; align-items: center; min-height: 44px; \}/, 'the two home documentation links are 44 px tall');
console.log('ui-notes-targets: Cam modes and documentation links are 44 px: passed');
