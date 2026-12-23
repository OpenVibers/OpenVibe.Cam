'use strict';
/**
 * TV mode (plan 178): every Cam page tells the shared navbar `tv: true`, so a browser that opts in with ?tv=1 gets
 * ov-tv.js (arrow-key focus for a remote, text read from across a room). Without ?tv=1 nothing new loads, so phones
 * and desktops are unchanged. The browser part runs Cam's real page in the workstation's Chrome, and skips where
 * Chrome is missing (a CI image without it); the config part always runs.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { boot, check, done } = require('./helpers/boot');

const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

// The config each page hands OpenVibeNavbar.init(…) in the shell's boot script.
function navbarConfig(html) {
    const m = String(html).match(/OpenVibeNavbar\.init\((\{[\s\S]*?\})\); OVWebRuntime/);
    assert.ok(m, 'the page boots the shared navbar');
    return JSON.parse(m[1]);
}

function chrome(url) {
    return new Promise((resolve, reject) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cam-tv-chrome-'));
        execFile(CHROME, [
            '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
            `--user-data-dir=${dir}`, '--virtual-time-budget=6000', '--dump-dom', url,
        ], { timeout: 45000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a temp profile */ }
            if (err) return reject(Object.assign(err, { stderr }));
            resolve(stdout);
        });
    });
}

const attr = (dom, re) => { const m = re.exec(dom); return m ? m[1].replace(/&amp;/g, '&') : null; };

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    try {
        await check('home, the camera app, developers, a signed-in page and a 404 all say tv: true', async () => {
            const pages = [
                await t.get('/'),
                await t.get('/app'),
                await t.get('/developers'),
                await t.get('/my', { as: alice }),
                await t.get('/w/cam_nope', { as: alice }),
            ];
            assert.deepStrictEqual(pages.map((r) => r.status), [200, 200, 200, 200, 404]);
            for (const r of pages) {
                const cfg = navbarConfig(r.text);
                assert.strictEqual(cfg.service, 'cam');
                assert.strictEqual(cfg.tv, true, 'tv is the boolean true the navbar checks for');
            }
        });

        if (!fs.existsSync(CHROME)) {
            console.log(`  skip  ${CHROME} is not installed: the browser checks did not run`);
        } else {
            await check('in Chrome, /app?tv=1 loads ov-tv.js and its stylesheet from Cam and turns TV mode on', async () => {
                const dom = await chrome(`${t.base}/app?tv=1`);
                const src = attr(dom, /<script[^>]*id="ov-tv-loader"[^>]*src="([^"]+)"/) || attr(dom, /<script[^>]*src="([^"]+)"[^>]*id="ov-tv-loader"/);
                assert.ok(src, 'the navbar added the TV script');
                assert.ok(src.startsWith(`${t.base}/shared/ov-tv.js`) || src.startsWith('/shared/ov-tv.js'), src);
                assert.match(dom, /<html[^>]*class="[^"]*\bov-tv\b/, 'ov-tv.js ran and marked the page for TV');
                const css = attr(dom, /<link[^>]*id="ov-tv-css"[^>]*href="([^"]+)"/) || attr(dom, /<link[^>]*href="([^"]+)"[^>]*id="ov-tv-css"/);
                assert.ok(css, 'ov-tv.js added its stylesheet');
                for (const [url, type] of [[src, /javascript/], [css, /text\/css/]]) {
                    const r = await t.get(new URL(url, t.base).pathname + new URL(url, t.base).search);
                    assert.strictEqual(r.status, 200, url);
                    assert.match(r.headers.get('content-type') || '', type, url);
                }
            });

            await check('in Chrome, /app without ?tv=1 loads nothing new (phones and desktops unchanged)', async () => {
                const dom = await chrome(`${t.base}/app`);
                assert.match(dom, /id="cm-app"/, 'the camera page drew');
                assert.doesNotMatch(dom, /id="ov-tv-loader"/);
                assert.doesNotMatch(dom, /ov-tv\.js/);
                assert.doesNotMatch(dom, /<html[^>]*class="[^"]*\bov-tv\b/);
            });
        }
    } finally {
        await t.close();
    }
    done();
})();
