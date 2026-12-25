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
  window.__gum = []; window.__tracks = []; window.__slow = []; window.__plan = []; window.__settingsCalls = []; window.__uploads = [];
  {
    // What the app would save: the size of each picture it posts (decoded here), answered as saved. Nothing leaves the page.
    const real = window.fetch;
    window.fetch = function (url, o) {
      if (!String(url).includes('/api/v1/photos')) return real.apply(this, arguments);
      createImageBitmap(o.body).then((b) => window.__uploads.push([b.width, b.height]));
      return Promise.resolve(new Response('{}', { status: 201, headers: { 'Content-Type': 'application/json' } }));
    };
  }
  // No picture has arrived until the test says so: playing succeeds, but the video has no size yet.
  if (location.hash === '#noframe') {
    window.__w = 0;
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get() { return window.__w; } });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get() { return window.__w * 3 / 4; } });
    Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { configurable: true, get() { return window.__w ? 4 : 0; } });
    window.__frame = () => { window.__w = 64; document.querySelector('video').dispatchEvent(new Event('loadeddata')); };
  }
  if (location.hash === '#remote') {
    const real = window.fetch;
    window.fetch = function (url, o) {
      if (!String(url).includes('/api/v1/me/camera-settings')) return real.apply(this, arguments);
      window.__settingsCalls.push((o && o.method) || 'GET');
      return Promise.resolve(new Response(JSON.stringify({ facing: 'environment', lens: 'cam-remote', mic: 'default', resolution: '1080', mirror: false }), { headers: { 'Content-Type': 'application/json' } }));
    };
  }
  if (location.hash === '#noplay') HTMLMediaElement.prototype.play = function () { return Promise.reject(new DOMException('no', 'NotAllowedError')); };
  if (location.hash === '#nomedia') { Object.defineProperty(Navigator.prototype, 'mediaDevices', { configurable: true, get: () => undefined }); return; }
  const make = () => {
    // #wide is the generic camera a browser falls back to: 16:9 (128 x 72) instead of the 4:3 asked for. #tall is a phone
    // held upright, whose camera hands its picture over standing (48 x 64, 3:4), and #tallwide its 9:16 fallback (72 x 128).
    const SIZES = { '#wide': [128, 72], '#tall': [48, 64], '#tallwide': [72, 128] };
    const [W, H] = SIZES[location.hash] || [64, 48];
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d'); g.fillStyle = '#4a8'; g.fillRect(0, 0, W, H);
    const s = c.captureStream(5); s.getTracks().forEach((t) => window.__tracks.push(t)); return s;
  };
  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: (c) => {
    window.__gum.push(JSON.parse(JSON.stringify(c || {})));
    const want = window.__plan.length ? window.__plan.shift() : (window.__want || 'ok');
    if (want === 'denied') return Promise.reject(new DOMException('no', 'NotAllowedError'));
    if (want === 'busy') return Promise.reject(new DOMException('busy', 'NotReadableError'));
    if (want === 'none') return Promise.reject(new DOMException('none', 'NotFoundError'));
    if (want === 'exactonly' && !(c && c.video && c.video.facingMode && c.video.facingMode.exact)) return Promise.reject(new DOMException('no', 'OverconstrainedError'));
    if (want === 'slow') return new Promise((r, j) => { const ok = () => r(make()); ok.fail = (name) => j(new DOMException(name, name)); window.__slow.push(ok); });
    return Promise.resolve(make());
  } });
})();`;

// The core loaded ahead of a press (as a second camera on the page would), so a test can watch it and shorten its limit.
const PRELOAD = (setup = '') => `new Promise((resolve, reject) => {
  const tag = document.createElement('script'); tag.src = '/shared/ov-capture.js'; tag.onload = resolve; tag.onerror = reject; document.head.appendChild(tag);
}).then(() => { window.__gaveUp = 0; OVCapture.on('gave-up', () => { window.__gaveUp++; }); ${setup}; return true; })`;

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
    async function open({ width = 390, theme = 'paper', hash = '', missingCore = false, stallCore = 0 } = {}) {
        const context = await browser.newContext();
        const page = await harness.openPage(browser, context, { width, height: width < 700 ? 844 : 900 });
        page.away = [];
        page.stalled = [];
        page.on('Fetch.requestPaused', (p) => {
            // stallCore: that many requests for the core get no answer at all (a network that hangs), the next ones load.
            if (stallCore > 0 && p.request.url.includes('/shared/ov-capture.js')) { stallCore--; page.stalled.push(p.requestId); return; }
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

        // Every way it cannot open ends with the page's own way out, the picture picker (denied and busy too).
        for (const [want, words] of [['denied', /^Your browser said no to the camera\. .*Or pick a picture instead\.$/], ['busy', /^Another app is using your camera\. .*Or pick a picture instead\.$/], ['none', /^No camera found\. .*Or pick a picture instead\.$/]]) {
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

        await check('a second press, a flip and leaving cancel the request in flight: nothing more is asked, its late camera goes off', async () => {
            const page = await open();
            try {
                await page.evaluate(PRELOAD());
                await page.evaluate("window.__want = 'slow'");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__slow.length'), 1));
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__gaveUp'), 1, 'the first request stops asking at once'));
                await page.evaluate(click('[data-cm-flip]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__gaveUp'), 2));
                await page.evaluate("window.dispatchEvent(new Event('pagehide'))");
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__gaveUp'), 3));
                assert.strictEqual(await page.evaluate('window.__gum.length'), 3, 'one question each, no strategy after the cancel');
                await page.evaluate("window.__slow[0].fail('OverconstrainedError'); window.__slow[1](); window.__slow[2]()");
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__tracks.length'), 2));
                await harness.eventually(async () => assert.ok(await page.evaluate("window.__tracks.every((x) => x.readyState === 'ended')"), 'both late cameras are off'));
                assert.strictEqual(await page.evaluate('window.__gum.length'), 3, 'a failure after the cancel asks nothing more');
                assert.strictEqual(await page.camState(), 'off');
            } finally { await page.done(); }
        });

        await check('a strategy that timed out and answers later has its camera turned off, whether the next one opened or none did', async () => {
            const page = await open();
            try {
                await page.evaluate(PRELOAD("OVCapture.use('timeoutMs', 150)"));
                await page.evaluate("window.__plan = ['slow', 'ok']");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                await page.evaluate('window.__slow[0]()');
                await harness.eventually(async () => assert.deepStrictEqual(await page.evaluate('window.__tracks.map((x) => x.readyState)'), ['live', 'ended'], 'the camera shown stays on, the late one goes off'));
                await page.evaluate("window.__want = 'slow'");
                await page.evaluate(click('[data-cm-flip]'));
                await harness.eventually(async () => assert.match(await page.status(), /^Your browser didn't answer\. .*Or pick a picture instead\.$/), { timeout: 8000 });
                assert.strictEqual(await page.camState(), 'off');
                const asked = await page.evaluate('window.__slow.length');
                assert.ok(asked >= 3, `every strategy asked (${asked})`);
                await page.evaluate('window.__slow.slice(1).forEach((ok) => ok())');
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__tracks.length'), 2 + asked - 1));
                await harness.eventually(async () => assert.ok(await page.evaluate("window.__tracks.every((x) => x.readyState === 'ended')"), 'every late camera is off'));
            } finally { await page.done(); }
        });

        await check('opening the camera neither syncs nor saves the person\'s camera settings', async () => {
            const page = await open({ hash: '#remote' });
            try {
                const saved = JSON.stringify({ facing: 'user', lens: 'cam-x', resolution: '720' });
                await page.evaluate(`localStorage.setItem('ov_capture_settings', ${JSON.stringify(saved)})`);
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                await page.evaluate(click('[data-cm-flip]'));
                await harness.eventually(async () => assert.strictEqual((await page.evaluate('window.__gum')).slice(-1)[0].video.facingMode.ideal, 'user'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.strictEqual(await page.evaluate("localStorage.getItem('ov_capture_settings')"), saved, 'facing, lens and resolution as they were');
                assert.deepStrictEqual(await page.evaluate('window.__settingsCalls'), [], 'Cam\'s camera settings neither read nor written');
            } finally { await page.done(); }
        });

        await check('4:3 holds on the fallback that asks for the side exactly, and when another Cam wrapper came first', async () => {
            const page = await open();
            try {
                await page.evaluate(PRELOAD('OVCapture.__ovCamExact = true'));
                await page.evaluate("window.__want = 'exactonly'");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                const asked = await page.evaluate('window.__gum');
                assert.deepStrictEqual(asked[0].video.width, { ideal: 1920 }, 'the first ask is 4:3');
                assert.deepStrictEqual(asked.slice(-1)[0], { video: { facingMode: { exact: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
            } finally { await page.done(); }
        });

        await check('a preview that does not play is not a camera on: it is turned off, and a picture is offered', async () => {
            const page = await open({ hash: '#noplay' });
            try {
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.match(await page.status(), /did not show\. .*or pick a picture instead\.$/));
                assert.strictEqual(await page.camState(), 'off');
                assert.ok(await page.evaluate("window.__tracks.length === 1 && window.__tracks[0].readyState === 'ended'"), 'its camera is off');
            } finally { await page.done(); }
        });

        await check('a page shown again after pagehide (the back/forward cache) still turns its camera off when left', async () => {
            const page = await open();
            try {
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                await page.evaluate("window.dispatchEvent(new Event('pagehide'))");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                await page.evaluate("window.dispatchEvent(new Event('pagehide'))");
                assert.ok(await page.evaluate("window.__tracks.length === 2 && window.__tracks.every((x) => x.readyState === 'ended')"), 'both cameras are off');
                assert.strictEqual(await page.camState(), 'off');
            } finally { await page.done(); }
        });

        await check('the shutter saves nothing while the picture is pending; once it has arrived the photo is saved', async () => {
            const page = await open({ hash: '#noframe' });
            try {
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__gum.length'), 1));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate("document.querySelector('video').srcObject !== null"), true));
                assert.strictEqual(await page.camState(), 'off', 'a camera without a picture is not on');
                await page.evaluate(click('[data-cm-shoot]'));
                assert.match(await page.status(), /still turning on/);
                assert.strictEqual(await page.evaluate('window.__gum.length'), 1, 'the shutter does not ask the browser again');
                await page.evaluate(click('[data-cm-burst]'));
                await page.evaluate('window.__frame()');
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.deepStrictEqual(await page.evaluate('window.__uploads'), [], 'nothing was saved before the picture arrived');
                await page.evaluate(click('[data-cm-shoot]'));
                await harness.eventually(async () => assert.deepStrictEqual(await page.evaluate('window.__uploads'), [[64, 48]]));
                assert.strictEqual(await page.status(), 'Saved to OpenVibe.Pics.');
            } finally { await page.done(); }
        });

        await check('a picture that never arrives is a preview that did not show: its camera is turned off', async () => {
            const page = await open({ hash: '#noframe' });
            try {
                await page.evaluate("window.__realSetTimeout = window.setTimeout; window.setTimeout = (f, ms, ...a) => window.__realSetTimeout(f, ms === 8000 ? 0 : ms, ...a)");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.match(await page.status(), /did not show\. .*or pick a picture instead\.$/));
                assert.strictEqual(await page.camState(), 'off');
                assert.ok(await page.evaluate("window.__tracks.length === 1 && window.__tracks[0].readyState === 'ended'"), 'its camera is off');
                assert.deepStrictEqual(await page.evaluate('window.__uploads'), []);
            } finally { await page.done(); }
        });

        await check('Back (pagehide) clears the stopped picture from the preview and says the camera is off', async () => {
            const page = await open();
            try {
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.strictEqual(await page.evaluate("document.querySelector('video').srcObject !== null"), true);
                await page.evaluate("window.dispatchEvent(new Event('pagehide'))");
                assert.strictEqual(await page.evaluate("document.querySelector('video').srcObject"), null, 'no stopped source left on the preview');
                assert.match(await page.status(), /^The camera is off\. /);
                assert.strictEqual(await page.camState(), 'off');
                await page.evaluate(click('[data-cm-shoot]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
            } finally { await page.done(); }
        });

        await check('a camera the browser ends while on (permission withdrawn, taken by another app) is off: its frozen picture is never saved', async () => {
            const page = await open();
            try {
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                await page.evaluate("(() => { const t = document.querySelector('video').srcObject.getVideoTracks()[0]; t.stop(); t.dispatchEvent(new Event('ended')); })()");
                assert.strictEqual(await page.camState(), 'off');
                assert.match(await page.status(), /^The camera stopped\. .*or pick a picture instead\.$/);
                assert.strictEqual(await page.evaluate("document.querySelector('video').srcObject"), null, 'no frozen picture left on the preview');
                await page.evaluate(click('[data-cm-shoot]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.strictEqual(await page.evaluate('window.__gum.length'), 2, 'the shutter asks for the camera again');
                assert.deepStrictEqual(await page.evaluate('window.__uploads'), [], 'the frozen picture was not saved');
                // Ended without an event (some browsers say nothing): the shutter still sees it and asks again.
                await page.evaluate("document.querySelector('video').srcObject.getVideoTracks()[0].stop()");
                await page.evaluate(click('[data-cm-shoot]'));
                await harness.eventually(async () => assert.strictEqual(await page.evaluate('window.__gum.length'), 3));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.deepStrictEqual(await page.evaluate('window.__uploads'), [], 'nothing saved from the ended camera');
                await page.evaluate(click('[data-cm-shoot]'));
                await harness.eventually(async () => assert.deepStrictEqual(await page.evaluate('window.__uploads'), [[64, 48]]));
            } finally { await page.done(); }
        });

        await check('a core that never answers is given up: the page says so, and the next press loads it and opens the camera', async () => {
            const page = await open({ stallCore: 1 });
            try {
                // The load limit (15 s) passes at once, the first time only.
                await page.evaluate("window.__realSetTimeout = window.setTimeout; window.__once = true; window.setTimeout = (f, ms, ...a) => window.__realSetTimeout(f, ms === 15000 && window.__once ? (window.__once = false, 0) : ms, ...a)");
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.match(await page.status(), /did not load\. Reload the page, then try again\. Or pick a picture instead\.$/));
                assert.strictEqual(await page.camState(), 'off');
                assert.strictEqual(page.stalled.length, 1);
                assert.deepStrictEqual(await page.evaluate('window.__gum'), [], 'nothing asked without the core');
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                assert.strictEqual(await page.evaluate('window.__gum.length'), 1);
                assert.ok(page.state.urls.some((u) => u.startsWith(`${t.base}/shared/ov-capture.js?try=`)), 'the second try asks for its own copy');
            } finally { await page.done(); }
        });

        await check('a camera that gives 16:9 (the generic 1280 x 720 fallback) is saved at 4:3, cut from the middle', async () => {
            const page = await open({ hash: '#wide' });
            try {
                await page.evaluate(click('[data-cm-start]'));
                await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                await page.evaluate(click('[data-cm-shoot]'));
                await harness.eventually(async () => assert.deepStrictEqual(await page.evaluate('window.__uploads'), [[96, 72]]));
            } finally { await page.done(); }
        });

        // A phone held upright frames a standing picture on a standing viewfinder; its photo is 3:4, as a phone camera's
        // is, never a 4:3 strip cut across the middle of it (that cut away the top and bottom the person framed).
        for (const [hash, size] of [['#tall', [48, 64]], ['#tallwide', [72, 96]]]) {
            await check(`a camera held upright (${hash.slice(1)}) is saved standing at 3:4, not cut to a 4:3 strip`, async () => {
                const page = await open({ hash });
                try {
                    await page.evaluate(click('[data-cm-start]'));
                    await harness.eventually(async () => assert.strictEqual(await page.camState(), 'on'));
                    await page.evaluate(click('[data-cm-shoot]'));
                    await harness.eventually(async () => assert.deepStrictEqual(await page.evaluate('window.__uploads'), [size]));
                } finally { await page.done(); }
            });
        }
    } finally {
        await browser.close();
        await t.close();
    }
    done();
})().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
