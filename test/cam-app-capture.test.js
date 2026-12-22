'use strict';
/**
 * The camera app (/app, public/js/cam.js) opens the camera through the shared capture core from its own
 * /shared/ov-capture.js, the one <ov-camera> and Live use, and keeps Cam's own outcomes: the back camera first, flip,
 * 4:3 photos, "or pick a picture" when it cannot, and the person's saved choices untouched. The real Cam app runs here
 * with a synthetic getUserMedia (no real camera), and every request to another origin fails (no real network).
 * Chrome is the harness's; where it is missing the browser part skips. CAM_SHOTS_DIR=dir saves the 390/1280 Paper/Vibe
 * shots of the camera on.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const harness = require('openvibe-shared/browser-harness');
const core = require('../public/embed/ov-camera.js');

const SYNTHETIC = `(() => {
  window.__gum = []; window.__tracks = []; window.__slow = [];
  if (location.hash === '#nomedia') { Object.defineProperty(Navigator.prototype, 'mediaDevices', { configurable: true, get: () => undefined }); return; }
  const make = () => {
    const c = document.createElement('canvas'); c.width = 64; c.height = 48;
    const g = c.getContext('2d'); g.fillStyle = '#4a8'; g.fillRect(0, 0, 64, 48);
    const s = c.captureStream(5); s.getTracks().forEach((t) => window.__tracks.push(t)); return s;
  };
  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: (c) => {
    window.__gum.push(JSON.parse(JSON.stringify(c || {})));
    const want = window.__want || 'ok';
    if (want === 'denied') return Promise.reject(new DOMException('no', 'NotAllowedError'));
    if (want === 'busy') return Promise.reject(new DOMException('busy', 'NotReadableError'));
    if (want === 'none') return Promise.reject(new DOMException('none', 'NotFoundError'));
    if (want === 'slow') return new Promise((r) => window.__slow.push(() => r(make())));
    return Promise.resolve(make());
  } });
})();`;

(async () => {
    await check('cam.js asks the shared core for the camera, never getUserMedia itself', async () => {
        const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'cam.js'), 'utf8');
        assert.ok(!/getUserMedia\s*\(/.test(js), 'no browser-direct camera in the app');
        assert.match(js, /CORE\.openCamera\(/);
        assert.strictEqual(typeof core.openCamera, 'function');
        assert.strictEqual(core.explain(new Error('The camera code did not load.'), 'camera_only', 'Or pick a picture instead.'), 'The camera code did not load. Or pick a picture instead.');
    });

    const bin = harness.findChrome(process.env.CHROME_BIN);
    if (!bin) { console.log('  skip  Chrome is not installed'); return done(); }
    const t = await boot();
    const browser = await harness.launch({ bin });
    const shotsDir = process.env.CAM_SHOTS_DIR || '';
    async function open({ width = 390, theme = 'paper', hash = '', missingCore = false } = {}) {
        const context = await browser.newContext();
        const page = await harness.openPage(browser, context, { width, height: width < 700 ? 844 : 900 });
        page.away = [];
        page.on('Fetch.requestPaused', (p) => {
            const mine = p.request.url.startsWith(t.base) && !(missingCore && p.request.url.includes('/shared/ov-capture.js'));
            if (!mine) page.away.push(p.request.url);
            page.send(mine ? 'Fetch.continueRequest' : 'Fetch.failRequest', mine ? { requestId: p.requestId } : { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        });
        await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
        await page.send('Network.setCookie', { name: 'ov_theme_id', value: theme, url: t.base });
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SYNTHETIC });
        await page.goto(`${t.base}/app${hash}`);
        page.done = async () => { await page.close(); await context.dispose(); };
        page.status = () => page.evaluate("document.querySelector('[data-cm-status]').textContent");
        page.camState = () => page.evaluate("document.getElementById('cm-camera').dataset.state || 'off'");
        return page;
    }
    const click = (sel) => `document.querySelector('${sel}').click()`;

    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            await check(`${width} px ${theme}: nothing opens until a press, then the back camera at 4:3 through /shared/ov-capture.js`, async () => {
                const page = await open({ width, theme });
                try {
                    await page.evaluate("localStorage.setItem('ov_capture_settings', JSON.stringify({ facing: 'user', lens: 'cam-x', resolution: '720' }))");
                    assert.deepStrictEqual(await page.evaluate('window.__gum'), [], 'no camera before a press');
                    assert.ok(!page.state.urls.some((u) => u.includes('/shared/ov-capture.js')), 'not even the core before a press');
                    await page.evaluate(click('[data-cm-start]'));
                    await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                    assert.ok(page.state.urls.includes(`${t.base}/shared/ov-capture.js`), 'the core from this site');
                    const asked = (await page.evaluate('window.__gum'))[0];
                    assert.deepStrictEqual(asked, { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
                    assert.strictEqual(await page.status(), 'The camera is on. Nothing is recorded.');
                    assert.strictEqual(await page.evaluate("localStorage.getItem('ov_capture_settings')"), JSON.stringify({ facing: 'user', lens: 'cam-x', resolution: '720' }), 'saved choices untouched');
                    assert.deepStrictEqual(page.away.filter((u) => !/openvibe\.network/.test(u)), [], 'nothing from another site but the sign-in frame');
                    assert.ok(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll');
                    assert.ok(!page.state.errors.some((e) => /Content Security Policy/.test(e.text)), 'the page CSP allows the core');
                    if (width < 700) for (const sel of ['[data-cm-shoot]', '[data-cm-flip]']) assert.ok(await page.evaluate(`document.querySelector('${sel}').getBoundingClientRect().height >= 44`), `${sel} is 44 px`);
                    if (shotsDir) {
                        const shot = await page.send('Page.captureScreenshot', { format: 'png' });
                        fs.writeFileSync(path.join(shotsDir, `app-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                    }
                    await page.evaluate(click('[data-cm-flip]'));
                    await harness.eventually(async () => assert.strictEqual((await page.evaluate('window.__gum')).slice(-1)[0].video.facingMode.ideal, 'user'));
                    await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                    assert.strictEqual(await page.evaluate("window.__tracks[0].readyState"), 'ended', 'the back camera is off after flip');
                    await page.evaluate("window.dispatchEvent(new Event('pagehide'))");
                    assert.ok(await page.evaluate("window.__tracks.every((x) => x.readyState === 'ended')"), 'leaving turns every camera off');
                } finally { await page.done(); }
            });
        }

        for (const [want, words] of [['denied', /^Your browser said no to the camera\./], ['busy', /^Another app is using your camera\./], ['none', /^No camera found\. .*Or pick a picture instead\.$/]]) {
            await check(`${want}: the core's plain words, the camera stays off`, async () => {
                const page = await open();
                try {
                    await page.evaluate(`window.__want = '${want}'`);
                    await page.evaluate(click('[data-cm-start]'));
                    await harness.eventually(async () => assert.match(await page.status(), words));
                    assert.strictEqual(await page.camState(), 'off');
                } finally { await page.done(); }
            });
        }

        await check('no camera in this browser, or the core is missing: say so, offer a picture, ask nothing', async () => {
            for (const o of [{ hash: '#nomedia', words: /^This browser can't use your camera here\. .*Or pick a picture instead\.$/ }, { missingCore: true, words: /did not load\. Reload the page, then try again\. Or pick a picture instead\.$/ }]) {
                const page = await open(o);
                try {
                    await page.evaluate(click('[data-cm-start]'));
                    await harness.eventually(async () => assert.match(await page.status(), o.words));
                    assert.deepStrictEqual(await page.evaluate('window.__gum || []'), []);
                } finally { await page.done(); }
            }
        });

        await check('a late answer is turned off: flip while asking, then leave while asking', async () => {
            const page = await open();
            try {
                await page.evaluate("window.__want = 'slow'");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__slow.length'), 1));
                await page.evaluate(click('[data-cm-flip]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__slow.length'), 2));
                await page.evaluate('window.__slow[0](); window.__slow[1]()');
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.deepStrictEqual(await page.evaluate('window.__tracks.map((x) => x.readyState)'), ['ended', 'live'], 'the stale back camera is off, the front one on');
                assert.strictEqual((await page.evaluate('window.__gum'))[1].video.facingMode.ideal, 'user');
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__slow.length'), 3));
                await page.evaluate("window.dispatchEvent(new Event('pagehide')); window.__slow[2]()");
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__tracks.length'), 3));
                await harness.eventually(async () => assert.ok(await page.evaluate("window.__tracks.every((x) => x.readyState === 'ended')"), 'the late camera is turned off'));
                assert.strictEqual(await page.camState(), 'off');
            } finally { await page.done(); }
        });
    } finally {
        await browser.close();
        await t.close();
    }
    done();
})().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
