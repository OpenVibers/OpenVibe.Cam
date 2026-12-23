'use strict';

/**
 * Page shell. Every page is server-rendered through openvibe-shared/shell and is complete without JavaScript.
 * This is Meme's layout with Cam's name, navigation, room accent and assets.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const shell = require('openvibe-shared/shell');
const rooms = require('openvibe-shared/rooms');
const ovServe = require('openvibe-shared/serve');
const cache = require('openvibe-shared/cache-policy');
const { render, esc } = require('./html');

const NETWORK_URL = 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Cam';
const TAGLINE = 'Your camera, your cameras, and the moment Live\'s cam button takes.';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const NAV = [
    { label: 'Home', href: '/' },
    { label: 'Camera', href: '/app' },
    { label: 'My cameras', href: '/my' },
    { label: 'Developers', href: '/developers' },
];

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;

let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

/**
 * o: title, description, body (html), viewer, config, path, index, cache, crumbs, jsonLd, scripts
 */
function renderPage(o) {
    const viewer = o.viewer || { kind: 'anonymous' };
    const signedIn = viewer.kind === 'user';
    const pathNow = o.path || '/';
    const loginNext = encodeURIComponent(pathNow);
    const canonical = `${o.config.baseUrl}${pathNow.split('?')[0]}`;
    // An indexable page has a Markdown twin (server/agent-pages.js) and names it in the head; a page drawn
    // for a signed-in person, or a private wall/still, is noindex and advertises none.
    const agentHead = o.index
        ? require('openvibe-shared/agent-layer').linkHeaderTags(canonical, `${String(o.config.baseUrl).replace(/\/+$/, '')}/llms.txt`).head
        : '';
    const nav = {
        service: 'cam',
        apiBase: NETWORK_URL,
        links: NAV.map((l) => ({ label: l.label, href: l.href, active: pathNow === l.href || pathNow.startsWith(`${l.href}/`) })),
        history: { type: 'page', title: o.title || SITE_NAME },
        silentLogin: `${o.config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        tokenUrl: '/auth/navbar-token',
        loginUrl: '/auth/login?next={path}',
        logoutUrl: '/auth/logout?next={path}',
        notificationsRealtime: true,
        // TV mode (plan 178): lets a browser opt in with ?tv=1 (?tv=0 ends it). Only then does the shared navbar load
        // ov-tv.js (arrow-key focus for a remote, text read from across a room); phones and desktops load nothing new.
        tv: true,
    };
    const footer = { service: 'cam', variant: 'full', mount: '#ov-footer', brandName: SITE_NAME };
    const account = signedIn
        ? `Signed in as <strong>${esc(viewer.displayName || viewer.username || 'you')}</strong> · <a href="/auth/logout?next=${loginNext}">Sign out</a>`
        : `<a href="/auth/login?next=${loginNext}">Sign in with OpenVibe</a>`;
    const crumbs = (o.crumbs || []).length
        ? `<nav class="crumbs" aria-label="Breadcrumbs">${o.crumbs.map((c, i) => `${i ? ' / ' : ''}${c.href ? `<a href="${c.href}">${c.label}</a>` : c.label}`).join('')}</nav>`
        : '';
    const scripts = (o.scripts || []).map((rel) => `<script src="${asset(rel)}" defer></script>`).join('');
    return shell.page({
        name: SITE_NAME,
        lang: 'en',
        title: o.title || `${SITE_NAME}: Private Camera App, Photos & Viewer Grants`,
        titleSuffix: o.title ? ` · ${SITE_NAME}` : '',
        siteName: SITE_NAME,
        description: o.description || 'Private camera app: photos with on-device filters to OpenVibe.Pics, cameras you own with one viewer for a week, stills from Live.',
        canonical,
        robots: o.index ? 'index, follow' : 'noindex, nofollow',
        jsonLd: (o.jsonLd || []).filter(Boolean),
        home: '/',
        navLinks: NAV,
        navbar: nav,
        footer,
        head: `<meta name="referrer" content="strict-origin-when-cross-origin">
${agentHead}
${appIcon.headTags({ site: 'cam' })}
<link rel="stylesheet" href="${ovServe.url('kit.css')}">
<link rel="stylesheet" href="${ovServe.url('room.css')}">
<link rel="stylesheet" href="${ovServe.url('showcase.css')}">
<link rel="stylesheet" href="${asset('css/cam.css')}">
<script src="${ovServe.url('motion.js')}" defer></script>
<script src="${asset('embed/ov-camera.js')}" defer></script>
<script src="${asset('js/cam.js')}" defer></script>
${scripts}
<meta name="ov-boost" content="cam@${require('./html').esc(RELEASE)}">
<script src="${require('openvibe-shared/serve').url('boost.js')}" data-main="#main" defer></script>`,
        body: `<a class="skip" href="#main">Skip to content</a>
<div id="navbar-mount"></div>
<noscript><div class="account-bar" role="navigation" aria-label="Account">${account}</div></noscript>
<main id="main" class="cm ov-room" style="${rooms.style('cam')}">
${crumbs}
${render(o.body)}
</main>
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the Frame is optional */ }
});
</script>`,
    });
}

/** Send a page; a page rendered for a signed-in person is private and never cached. */
function send(res, status, o) {
    const personal = o.viewer && o.viewer.kind === 'user';
    if (!res.get('Cache-Control')) res.set('Cache-Control', personal ? cache.htmlHeaders({ private: true }) : (o.cache || cache.htmlHeaders({ private: true })));
    res.set('Vary', 'Cookie');
    // An indexable page names its Markdown twin in the Link header, exactly as the agent layer's own responses do.
    if (o.index) {
        const canonical = `${String(o.config.baseUrl).replace(/\/+$/, '')}${String(o.path || '/').split('?')[0]}`;
        res.set('Link', require('openvibe-shared/agent-layer').linkHeaderTags(canonical, `${String(o.config.baseUrl).replace(/\/+$/, '')}/llms.txt`).header);
    }
    res.status(status).type('html').send(renderPage(o));
}

module.exports = { renderPage, send, asset, assetVersion, setRelease, SITE_NAME, TAGLINE, NETWORK_URL, NAV };
