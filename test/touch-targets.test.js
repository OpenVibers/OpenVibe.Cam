'use strict';
// Cam's small targets on a touch screen (12-09, UI note #426: Copy hit at 58 x 32 and the header rows' link at 64 x 16).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'cam.css'), 'utf8');
const touch = css.slice(css.lastIndexOf('@media (pointer: coarse)'));
assert.match(touch, /\.cm-build-copy::after \{ content: ""; position: absolute; inset: -7px -4px; \}/, 'Copy hits at 44 px, drawn as before');
assert.match(touch, /\.cm-head-row \.cm-more \{ display: inline-flex; align-items: center; min-height: 44px; \}/, 'the header rows\' link is 44 px');
console.log('touch-targets: Copy and the header link are 44 px on a touch screen: passed');
