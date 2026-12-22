'use strict';
// The camera glyph on the off card must be seen in every theme (#2629). The card is always dark (#04060b with a little
// of the room's accent mixed in), but the shared icon draws its lines in the theme's --text-primary unless the page
// sets --ovi-glyph: in Bright that is #0a0a0a, near black on near black.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'cam.css'), 'utf8');
const loader = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'openvibe-shared', 'theme-loader.js'), 'utf8');
const views = fs.readFileSync(path.join(__dirname, '..', 'server', 'views', 'index.js'), 'utf8');

assert.match(views, /<div class="cm-off" data-cm-off>\s*<span class="ov-icon" data-icon="cam"/, 'the off card shows the shared camera icon');

// Each theme's colours: [bg, …, text-primary at 6, …, accent at 9, …].
const themes = {};
for (const m of loader.matchAll(/'([a-z-]+)': \[('#[0-9a-f]{6}'|''),\s*'[^\]]*\]/g)) {
    const arr = m[0].slice(m[0].indexOf('[') + 1, -1).split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
    if (/^#[0-9a-f]{6}$/i.test(arr[6]) && /^#[0-9a-f]{6}$/i.test(arr[9])) themes[m[1]] = { text: arr[6], accent: arr[9] };
}
assert.ok(themes.bright, 'Bright is among the shared themes');
assert.ok(Object.keys(themes).length > 20, 'the shared themes were read');

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mix = (a, b, p) => a.map((v, i) => Math.round(v * p + b[i] * (1 - p)));
const lum = (c) => {
    const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// The card's background, from cam.css: its lightest point is the accent's share mixed into #04060b.
const off = css.match(/\n\.cm-off \{[^}]*radial-gradient\([^,]*,\s*color-mix\(in srgb, var\(--room-accent\) (\d+)%, (#[0-9a-f]{6})\)/i);
assert.ok(off, 'the off card is a dark radial gradient');
const share = Number(off[1]) / 100;
const base = rgb(off[2]);

// The glyph's colour: the page's --ovi-glyph on .cm-off .ov-icon, or the theme's text (the shared fallback).
const rule = css.match(/\n\.cm-off \.ov-icon \{([^}]*)\}/);
const set = rule && rule[1].match(/--ovi-glyph:\s*(#[0-9a-f]{6})/i);

for (const [name, t] of Object.entries(themes)) {
    const glyph = rgb(set ? set[1] : t.text);
    for (const bg of [base, mix(rgb(t.accent), base, share)]) {
        const ratio = contrast(glyph, bg);
        assert.ok(ratio >= 4.5, `${name}: the off card's camera glyph is ${ratio.toFixed(2)}:1 on its background, under 4.5:1`);
    }
}
console.log(`cam off card: the camera glyph is at least 4.5:1 in all ${Object.keys(themes).length} themes, Bright included`);
