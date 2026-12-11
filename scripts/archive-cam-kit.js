#!/usr/bin/env node
'use strict';
// Keep today's cam-kit.js at its own version (public/embed/kits/cam-kit.<v>.js), so a site that pins this file's
// sha384 keeps working after the next change (12-11, Cam #295). Run after changing public/embed/cam-kit.js; prints the
// pin for the sites that load it (MediaHub server/video/layout.js, the SDK's src/cam/index.js).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const data = fs.readFileSync(path.join(root, 'public', 'embed', 'cam-kit.js'));
const sri = crypto.createHash('sha384').update(data).digest('base64');
const v = sri.slice(0, 12);
const dir = path.join(root, 'public', 'embed', 'kits');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `cam-kit.${v.replace(/\+/g, '-').replace(/\//g, '_')}.js`), data);
console.log(`archived: public/embed/kits/cam-kit.${v}.js`);
console.log(`pin: https://openvibe.cam/embed/cam-kit.js?v=${v}  integrity="sha384-${sri}"`);
