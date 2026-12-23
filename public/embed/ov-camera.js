/* OpenVibe.Cam <ov-camera>: the camera app as one framework-free custom element.
 *
 *   <script src="https://openvibe.cam/embed/ov-camera.js" async></script>
 *   <ov-camera facing="user" filters="none,mono,warm" timer="3" mode="photo" upload="off"></ov-camera>
 *
 * The preview, the filters, the timer and the burst run in the browser; nothing is recorded. With upload="off" the
 * picture never leaves the page and is delivered as an ov-camera:capture event. With upload="openvibe" and the
 * page served from openvibe.cam, the picture is also posted to POST /api/v1/photos as the signed-in person.
 *
 * The same file is the camera app's filter and capture code: public/js/cam.js reads window.OVCameraCore, so the
 * app and the element cannot drift apart. Node can require it for the parsing helpers (no DOM is touched then).
 */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.OVCameraCore = api;
    if (root && root.customElements && root.HTMLElement) api.define(root);
})(typeof window !== 'undefined' ? window : null, function (root) {
    'use strict';

    // The FILTER_CSS names the camera app uses; the attribute and the API's X-Filter accept these.
    var FILTERS = {
        none: 'none',
        mono: 'grayscale(1) contrast(1.08)',
        warm: 'sepia(.35) saturate(1.15)',
        cool: 'hue-rotate(-10deg) saturate(1.1)',
        fade: 'saturate(.8) contrast(.92) brightness(1.06)',
        vivid: 'saturate(1.45) contrast(1.06)',
        blur: 'blur(1.5px)'
    };
    var LABELS = { none: 'None', mono: 'Mono', warm: 'Warm', cool: 'Cool', fade: 'Fade', vivid: 'Vivid', blur: 'Soft' };
    var FILTER_NAMES = Object.keys(FILTERS);
    var FACINGS = ['user', 'environment'];
    var TIMERS = [0, 3, 10];
    var MODES = ['photo', 'burst'];
    var UPLOADS = ['off', 'openvibe'];
    var DEFAULT_SRC = 'https://openvibe.cam/embed/ov-camera.js';
    var SCRIPT_ORIGIN = null;
    var CAPTURE_PATH = '/shared/ov-capture.js';
    // A load of the core that gets no answer (a network that hangs) ends here, so the next press asks again. The browser
    // shares a request still in flight with a second one for the same address, so a later try asks for its own.
    var CORE_LOAD_MS = 15000;
    var coreTries = 0;
    var capture = null;
    var capturePending = null;
    var corePending = null;
    var remote = null;

    // ── The shared capture core, from the embedding page's own origin (never another site). ──────────────────────
    function captureSrc() {
        try { return new URL(CAPTURE_PATH, root.location.href).href; } catch (e) { return ''; }
    }

    // ── A request for a camera that nobody wants any more (12-21 review of Cam #378). The core tries its strategies in
    // turn, each with a time limit, and keeps going after the page has moved on: a strategy that timed out could still
    // hand over a camera later, and a flip, a second press or leaving the page left the first request asking the
    // browser again. openCamera() gives each call a request; while one of its strategies starts (the core's 'opening'
    // event, in the same tick as its getUserMedia), that getUserMedia is the request's. A cancelled request asks the
    // browser nothing more, and every camera it was handed but did not return is turned off, whenever it arrives.
    var REQUEST = '__ovCamRequest';
    var asking = null;

    function abortError(message) {
        var text = message || 'The camera is no longer wanted.';
        try { return new root.DOMException(text, 'AbortError'); } catch (e) { var err = new Error(text); err.name = 'AbortError'; return err; }
    }

    function stopTracks(stream, keep) {
        if (!stream || typeof stream.getTracks !== 'function') return;
        stream.getTracks().forEach(function (t) {
            if (keep && keep.indexOf(t) >= 0) return;
            try { t.stop(); } catch (e) { /* already stopped */ }
        });
    }

    function makeRequest() {
        var req = { live: true, streams: [], waiting: [] };
        /** One getUserMedia for this request: refused at once when it was cancelled, turned off when it answers late. */
        req.ask = function (call) {
            if (!req.live) return Promise.reject(abortError());
            return new Promise(function (resolve, reject) {
                var wait = { reject: reject };
                req.waiting.push(wait);
                var forget = function () { var i = req.waiting.indexOf(wait); if (i >= 0) req.waiting.splice(i, 1); };
                Promise.resolve().then(call).then(function (stream) {
                    forget();
                    if (!req.live) { stopTracks(stream); return; }
                    req.streams.push(stream);
                    resolve(stream);
                }, function (err) { forget(); reject(err); });
            });
        };
        /** The core answered (kept: the stream it returned) or the page gave up (kept: null): every other camera goes off. */
        req.finish = function (kept) {
            req.live = false;
            var keep = kept && typeof kept.getTracks === 'function' ? kept.getTracks() : null;
            req.streams.splice(0).forEach(function (s) { stopTracks(s, keep); });
            req.waiting.splice(0).forEach(function (w) { w.reject(abortError()); });
        };
        return req;
    }

    /** A chosen camera is that camera, and its side is exact when its id has gone stale (Live's setup). */
    function install(core) {
        if (!core || !core.strategies || typeof core.use !== 'function') return core;
        if (!core.__ovCamExact && !core.__glExact) {
            var before = core.use('constraints', function (o) {
                var constraints = before(o || {});
                o = o || {};
                if (constraints.video && o.lens && o.lens !== 'main' && o.lens !== 'default' && o.lens !== '-') {
                    var rest = { ...constraints.video };
                    delete rest.facingMode;
                    delete rest.deviceId;
                    constraints.video = { ...rest, deviceId: { exact: o.lens } };
                }
                return constraints;
            });
            core.__ovCamExact = true;
        }
        // The camera app's photos are 4:3, as a phone camera's are (1920 × 1440 at 1440), on whichever wrapper came first
        // (cam-kit.js and Live's set their own lens rule and the flag above).
        if (!core.__ovCamAspect) {
            var sized = core.use('constraints', function (o) {
                var constraints = sized(o || {});
                return aspectOf(o, constraints);
            });
            core.__ovCamAspect = true;
        }
        if (!core.__ovCamRequests && typeof core.on === 'function') {
            core.on('opening', function (detail) {
                var req = detail && detail.options ? detail.options[REQUEST] : null;
                asking = req || null;
                if (req) Promise.resolve().then(function () { if (asking === req) asking = null; });
            });
            var direct = core.use('getUserMedia', function (constraints) {
                var req = asking;
                if (!req) return direct(constraints);
                return req.ask(function () { return direct(constraints); });
            });
            core.__ovCamRequests = true;
        }
        var hasSide = core.strategies.list().some(function (s) { return s.name === 'side'; });
        if (!hasSide) {
            core.strategies.add({
                name: 'side',
                note: 'The chosen camera\'s side exactly (its id changed): the back camera stays the back camera.',
                open: function (o, c) {
                    if (!o.facing || o.video === false || o.mode === 'mic_only') {
                        var e = new Error('No side to ask for');
                        e.name = 'NotFoundError';
                        throw e;
                    }
                    var height = Number(o.resolution) || 720;
                    return c.part('getUserMedia')(aspectOf(o, {
                        video: { facingMode: { exact: o.facing }, width: { ideal: Math.round(height * 16 / 9) }, height: { ideal: height } },
                        audio: o.mode !== 'camera_only' && o.audio !== false,
                    }));
                },
            }, { before: 'basic' });
        }
        return core;
    }

    /** aspect '4:3' asks for a 4:3 picture: the width follows the height asked for. */
    function aspectOf(o, constraints) {
        if (o && o.aspect === '4:3' && constraints && constraints.video && constraints.video.height && constraints.video.height.ideal) {
            constraints.video = { ...constraints.video, width: { ideal: Math.round(constraints.video.height.ideal * 4 / 3) } };
        }
        return constraints;
    }

    function settingsUrl() {
        try { return new URL('/api/v1/me/camera-settings', root.location.href).href; } catch (e) { return ''; }
    }

    function camStore() {
        if (remote) return remote;
        var url = settingsUrl();
        if (!url || !root || typeof root.fetch !== 'function') return null;
        var store = {
            latest: null,
            load: function () {
                return root.fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (res) {
                    if (!res.ok) throw new Error('No camera settings here');
                    return res.json();
                }).then(function (data) { store.latest = data; return data; });
            },
            save: function (values) {
                return root.fetch(url, {
                    method: 'PUT', credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(values),
                }).then(function (res) {
                    if (!res.ok) throw new Error('The camera settings were not saved');
                    return res.json();
                });
            },
        };
        remote = store;
        return store;
    }

    /** Let facing, resolution and mirror follow the person; the lens is this device's own id, applied here. */
    function syncSettings(core) {
        if (!core || !core.settings || typeof core.settings.sync !== 'function' || typeof core.on !== 'function') return Promise.resolve(core);
        var store = camStore();
        if (!store) return Promise.resolve(core);
        return new Promise(function (resolve) {
            var finished = false, offSynced = null, offFailed = null, timer = null;
            function finish() {
                if (finished) return;
                finished = true;
                if (offSynced) offSynced();
                if (offFailed) offFailed();
                if (timer) root.clearTimeout(timer);
                resolve(core);
            }
            offSynced = core.on('synced', function () {
                if (store.latest && typeof store.latest.lens === 'string' && store.latest.lens) {
                    try { core.settings.save({ lens: store.latest.lens }); } catch (e) { /* this device keeps its own */ }
                }
                finish();
            });
            offFailed = core.on('sync-failed', finish);
            timer = root.setTimeout(finish, 1500);
            try { core.settings.sync(store); } catch (e) { finish(); }
        });
    }

    /** The element's core: loaded, and the person's saved choices brought from Cam's camera settings. */
    function loadCapture() {
        if (capturePending) return capturePending;
        capturePending = loadCore().then(syncSettings).catch(function (err) {
            capturePending = null;
            throw err;
        });
        return capturePending;
    }

    /** The core alone, from this site's own /shared, with Cam's parts installed; nothing saved is read or written. */
    function loadCore() {
        if (corePending) return corePending;
        if (root && root.OVCapture && typeof root.OVCapture.open === 'function') {
            capture = install(root.OVCapture);
            corePending = Promise.resolve(capture);
            return corePending;
        }
        var src = root ? captureSrc() : '';
        if (!src || !root.document || !root.document.createElement) return Promise.reject(new Error('The camera needs this page\'s address.'));
        coreTries++;
        if (coreTries > 1) src += (src.indexOf('?') < 0 ? '?' : '&') + 'try=' + coreTries;
        corePending = new Promise(function (resolve, reject) {
            var tag = root.document.createElement('script');
            tag.src = src;
            tag.async = true;
            var over = false;
            var timer = root.setTimeout ? root.setTimeout(function () {
                over = true;
                if (tag.remove) tag.remove();
                reject(new Error('The camera code did not load. Reload the page, then try again.'));
            }, CORE_LOAD_MS) : null;
            tag.addEventListener('load', function () {
                if (timer) root.clearTimeout(timer);
                if (over) return;
                if (root.OVCapture && typeof root.OVCapture.open === 'function') {
                    capture = install(root.OVCapture);
                    resolve(capture);
                } else {
                    if (tag.remove) tag.remove();
                    reject(new Error('The camera code loaded without OVCapture. Reload the page, then try again.'));
                }
            });
            tag.addEventListener('error', function () {
                if (timer) root.clearTimeout(timer);
                if (tag.remove) tag.remove();
                reject(new Error('The camera code did not load. Reload the page, then try again.'));
            });
            (root.document.head || root.document.documentElement).appendChild(tag);
        }).catch(function (err) {
            corePending = null;
            throw err;
        });
        return corePending;
    }

    function explainedFailure(core, err, mode) {
        if (core && typeof core.explain === 'function') {
            try {
                var said = core.explain(err, mode);
                if (said && said.title) return [said.title].concat(said.steps || []).join(' ');
            } catch (e) { /* fall back to the error's own words */ }
        }
        return (err && err.message) || 'The camera could not be started. Pick a picture instead.';
    }

    /**
     * The camera app's door to the same core (public/js/cam.js): one camera, opened only when the person asks. The
     * options are the core's, plus `signal` (an AbortSignal): aborted, the request asks the browser nothing more, and a
     * camera that arrives for it is turned off. Every camera the core was handed but did not return (a strategy that
     * timed out and answered later) is turned off too. The person's saved choices are neither synced nor saved here.
     */
    function openCamera(options) {
        var asked = {};
        var signal = options && options.signal ? options.signal : null;
        Object.keys(options || {}).forEach(function (k) { if (k !== 'signal') asked[k] = options[k]; });
        var req = makeRequest();
        asked[REQUEST] = req;
        if (signal && signal.aborted) return Promise.reject(abortError());
        var onAbort = function () { req.finish(null); };
        if (signal) signal.addEventListener('abort', onAbort);
        var done = function () { if (signal) signal.removeEventListener('abort', onAbort); };
        return loadCore().then(function (core) {
            if (!req.live) throw abortError();
            return core.open(asked);
        }).then(function (stream) {
            done();
            if (!req.live) { stopTracks(stream); throw abortError(); }
            req.finish(stream);
            return stream;
        }, function (err) {
            done();
            var wanted = req.live;
            req.finish(null);
            throw wanted ? err : abortError();
        });
    }

    /** What went wrong, in the core's plain words, ending with the page's own way out (`instead`) every time. */
    function explain(err, mode, instead) {
        if (capture && typeof capture.explain === 'function') {
            try {
                var said = capture.explain(err, mode || 'camera_only', { instead: instead });
                if (said && said.title) {
                    var steps = (said.steps || []).slice();
                    if (instead && steps.indexOf(instead) < 0) steps.push(instead);
                    return [said.title + '.'].concat(steps).join(' ');
                }
            } catch (e) { /* fall back to the error's own words */ }
        }
        return ((err && err.message) || 'The camera could not be started.') + (instead ? ' ' + instead : '');
    }

    /** "none, mono, WARM" → ['none','mono','warm']; unknown names and duplicates are dropped, empty → ['none']. */
    function parseFilters(value) {
        if (value === null || value === undefined || String(value).trim() === '') return ['none'];
        var seen = {};
        var out = [];
        String(value).split(',').forEach(function (raw) {
            var name = raw.trim().toLowerCase();
            if (name === 'soft') name = 'blur';
            if (FILTERS[name] && !seen[name]) { seen[name] = true; out.push(name); }
        });
        return out.length ? out : ['none'];
    }

    /** 0, 3 or 10 seconds; anything else is 0 (no timer). */
    function parseTimer(value) {
        var n = parseInt(value, 10);
        return TIMERS.indexOf(n) >= 0 ? n : 0;
    }

    /** user (the front camera) or environment (the back camera); user by default. */
    function parseFacing(value) {
        var v = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
        if (v === 'rear' || v === 'back') v = 'environment';
        if (v === 'front') v = 'user';
        return FACINGS.indexOf(v) >= 0 ? v : 'user';
    }

    /** photo or burst; photo by default. */
    function parseMode(value) {
        var v = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
        return MODES.indexOf(v) >= 0 ? v : 'photo';
    }

    /** off or openvibe; off by default, so an embed never uploads unless it says so. */
    function parseUpload(value) {
        var v = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
        return UPLOADS.indexOf(v) >= 0 ? v : 'off';
    }

    /** All five attributes at once, from a getter (element.getAttribute) or a plain object. */
    function parseAttrs(get) {
        var read = typeof get === 'function' ? get : function (name) { return get ? get[name] : null; };
        return {
            facing: parseFacing(read('facing')),
            filters: parseFilters(read('filters')),
            timer: parseTimer(read('timer')),
            mode: parseMode(read('mode')),
            upload: parseUpload(read('upload'))
        };
    }

    function filterCss(name) { return FILTERS[name] || 'none'; }
    function filterLabel(name) { return LABELS[name] || 'None'; }

    /** Draw a video or an image to a canvas with the named filter, at its own size. Returns { width, height }. */
    function drawTo(canvas, source, filter, width, height) {
        var w = Math.round(width || source.videoWidth || source.naturalWidth || source.width || 1280);
        var h = Math.round(height || source.videoHeight || source.naturalHeight || source.height || 720);
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('The canvas is not available in this browser.');
        ctx.filter = filterCss(filter);
        ctx.drawImage(source, 0, 0, w, h);
        return { width: w, height: h };
    }

    /** canvas.toBlob as a promise; jpeg 0.92 is what the camera app posts. */
    function toBlob(canvas, type, quality) {
        return new Promise(function (resolve, reject) {
            if (!canvas.toBlob) { reject(new Error('This browser cannot encode a picture.')); return; }
            canvas.toBlob(function (blob) {
                if (blob) resolve(blob); else reject(new Error('The picture could not be encoded.'));
            }, type || 'image/jpeg', quality === undefined ? 0.92 : quality);
        });
    }

    /** The origin of the page the element runs on and the origin the embed script came from. */
    function originOf(url) {
        try { return new URL(url, root && root.location ? root.location.href : DEFAULT_SRC).origin; } catch { return ''; }
    }
    function isSameOrigin(a, b) {
        return Boolean(a && b && originOf(a) === originOf(b));
    }

    /**
     * A picture picked from disk, drawn through the same filter and encoded the same way a capture is. Resolves to
     * { blob, width, height, filter } and revokes the object URL it used to decode the file.
     */
    function fileToCapture(file, filter, makeCanvas) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file);
            var img = new Image();
            img.onload = function () {
                var canvas = makeCanvas();
                var size;
                try { size = drawTo(canvas, img, filter); } catch (err) { URL.revokeObjectURL(url); reject(err); return; }
                toBlob(canvas, 'image/jpeg', 0.92).then(function (blob) {
                    URL.revokeObjectURL(url);
                    resolve({ blob: blob, width: size.width, height: size.height, filter: filter });
                }, function (err) { URL.revokeObjectURL(url); reject(err); });
            };
            img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('That file is not a picture this browser can read.')); };
            img.src = url;
        });
    }

    /** A captured picture through the chosen filter, so the file looks the way the preview did. */
    function filterPhoto(blob, filter, width, height) {
        if (!filter || filter === 'none' || !root || !root.document || !root.URL || !root.Image) return Promise.resolve(blob);
        return new Promise(function (resolve, reject) {
            var url = root.URL.createObjectURL(blob);
            var img = new root.Image();
            img.onload = function () {
                var canvas = root.document.createElement('canvas');
                try { drawTo(canvas, img, filter, width, height); }
                catch (err) { root.URL.revokeObjectURL(url); reject(err); return; }
                toBlob(canvas, 'image/jpeg', 0.92).then(function (out) {
                    root.URL.revokeObjectURL(url);
                    resolve(out);
                }, function (err) { root.URL.revokeObjectURL(url); reject(err); });
            };
            img.onerror = function () { root.URL.revokeObjectURL(url); reject(new Error('The picture could not be read.')); };
            img.src = url;
        });
    }

    var ICONS = {
        timer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="13.5" r="7"/><path d="M12 13.5V10M9.5 3.5h5"/></svg>',
        flip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9a8 8 0 0 1 14.3-3.3L20 7.5M20 3.5v4h-4M20 15a8 8 0 0 1-14.3 3.3L4 16.5M4 20.5v-4h4"/></svg>',
        photos: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="3"/><path d="m3.5 16 5-5 4 4 2.5-2.5 5.5 5.5"/></svg>',
        upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15.5V4M7.5 8.5 12 4l4.5 4.5M5 15.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-3.5"/></svg>'
    };

    // The camera app's look, in the shadow tree: the dark framed viewfinder, the off card, the filter strip, the
    // pill controls and the shutter. The two public knobs are --ov-camera-accent and --ov-camera-radius.
    var CSS = [
        ':host{display:block;--_accent:var(--ov-camera-accent,#00c7d2);--_radius:var(--ov-camera-radius,26px);',
        '--_ink:var(--ov-camera-ink,#e6edf7);--_muted:var(--ov-camera-muted,#96a7c2);--_line:var(--ov-camera-border,#1f2d47);',
        '--_card:var(--ov-camera-card,#0f1729);--_on:var(--ov-camera-on-accent,#041416);',
        'color:var(--_ink);font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.4;',
        'contain:layout style;--_camera-gap:12px}',
        '*,*::before,*::after{box-sizing:border-box}',
        '.wrap{display:grid;gap:14px;padding:14px;border-radius:calc(var(--_radius) + 6px);background:var(--_card);border:1px solid var(--_line)}',
        '.stage{position:relative;overflow:hidden;border-radius:var(--_radius);background:#04060b;aspect-ratio:4/3;',
        'box-shadow:inset 0 0 0 1px rgba(255,255,255,.06),0 30px 70px -40px rgba(0,0,0,.9);isolation:isolate}',
        '.stage video,.stage canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:filter .25s ease}',
        ':host([facing="user"]) .stage video{transform:scaleX(-1)}',
        '.count{position:absolute;inset:0;z-index:3;display:grid;place-items:center;font-size:clamp(64px,20vw,140px);font-weight:900;color:#fff;text-shadow:0 6px 30px rgba(0,0,0,.5);pointer-events:none}',
        '.count:empty{display:none}.count.is-tick{animation:ov-tick .9s cubic-bezier(.2,1.3,.4,1)}',
        '@keyframes ov-tick{0%{transform:scale(1.6);opacity:0}30%{transform:scale(1);opacity:1}100%{opacity:.2}}',
        '.off{position:absolute;inset:0;z-index:5;display:grid;place-content:center;justify-items:center;gap:10px;padding:24px;text-align:center;color:#e8ecf3;',
        'background:radial-gradient(120% 90% at 50% 20%,color-mix(in srgb,var(--_accent) 22%,#04060b) 0%,#04060b 70%)}',
        '.camera:not([data-state="off"]) .off{display:none}',
        '.off-title{margin:0;font-size:clamp(22px,4vw,30px);font-weight:800;letter-spacing:-.03em}',
        '.off-text{margin:0;max-width:34ch;color:rgba(232,236,243,.75);font-size:14px}',
        '.btn-big{min-height:52px;padding:0 26px;border:0;border-radius:999px;font:inherit;font-size:16px;font-weight:800;cursor:pointer;',
        'background:var(--_accent);color:var(--_on);box-shadow:0 10px 30px -12px var(--_accent)}',
        '.btn-big:focus-visible,.round:focus-visible,.pill:focus-visible,.shutter:focus-visible,.swatch:focus-visible,.pick:focus-within{outline:2px solid var(--_accent);outline-offset:2px}',
        '.pick{position:relative;display:inline-flex;align-items:center;gap:8px;min-height:42px;padding:0 14px;border-radius:999px;color:rgba(232,236,243,.85);font-size:14px;font-weight:650;cursor:pointer}',
        '.pick svg{width:18px;height:18px}.pick:hover{background:rgba(255,255,255,.08)}',
        '.pick input{position:absolute;inset:0;opacity:0;cursor:pointer}',
        '.top{position:absolute;z-index:2;top:12px;left:12px;right:12px;display:flex;justify-content:flex-end;gap:8px}',
        '.round,.pill{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:44px;min-width:44px;padding:0 12px;border:0;border-radius:999px;',
        'color:#fff;background:rgba(4,6,11,.45);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);font:inherit;font-size:13px;font-weight:750;cursor:pointer}',
        '.round{padding:0;width:44px}.round svg,.pill svg{width:20px;height:20px}',
        '.pill.is-set{background:color-mix(in srgb,var(--_accent) 75%,rgba(4,6,11,.4))}',
        '.filters{position:absolute;z-index:2;left:0;right:0;bottom:12px;display:flex;gap:8px;padding:4px 14px;overflow-x:auto;scrollbar-width:none}',
        '.filters::-webkit-scrollbar{display:none}.filters[hidden]{display:none}',
        '.swatch{flex:none;display:grid;justify-items:center;gap:4px;padding:4px;border:0;background:none;color:#fff;font:inherit;font-size:11.5px;font-weight:700;cursor:pointer;text-shadow:0 1px 6px rgba(0,0,0,.6)}',
        '.swatch-chip{width:42px;height:42px;border-radius:13px;box-shadow:0 0 0 2px rgba(255,255,255,.35);transition:box-shadow .15s,transform .15s;filter:var(--_filter,none);',
        'background:radial-gradient(circle at 30% 30%,#ffd27a 0 18%,transparent 19%),linear-gradient(160deg,#6fb6ff,#8f6bff 45%,#ff7aa8 75%,#ffcf6b)}',
        '.swatch[aria-checked="true"] .swatch-chip{box-shadow:0 0 0 3px #fff;transform:scale(1.06)}',
        '.camera[data-state="off"] .top,.camera[data-state="off"] .filters{display:none}',
        '.bar{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:12px;padding:0 4px}',
        '.thumb{justify-self:start;display:grid;place-items:center;width:52px;height:52px;padding:0;border:1px solid var(--_line);border-radius:14px;overflow:hidden;cursor:pointer;',
        'color:var(--_muted);background:var(--_card)}.thumb img{width:100%;height:100%;object-fit:cover}.thumb svg{width:24px;height:24px}',
        '.thumb[aria-label="Your last photo"]{cursor:pointer}',
        '.flip{justify-self:end;color:var(--_ink);background:var(--_card);border:1px solid var(--_line);-webkit-backdrop-filter:none;backdrop-filter:none}',
        '.shoot-wrap{display:grid;justify-items:center;gap:8px}',
        '.modes{display:inline-flex;gap:2px;padding:3px;border-radius:999px;background:color-mix(in srgb,var(--_ink) 6%,transparent)}',
        '.mode{height:30px;padding:0 12px;border:0;border-radius:999px;background:none;color:var(--_muted);font:inherit;font-size:12.5px;font-weight:750;letter-spacing:.02em;text-transform:uppercase;cursor:pointer}',
        '.mode[aria-checked="true"]{color:var(--_accent);background:color-mix(in srgb,var(--_accent) 16%,transparent)}',
        '.shutter{position:relative;display:grid;place-items:center;width:76px;height:76px;padding:0;border:0;border-radius:50%;background:none;cursor:pointer}',
        '.shutter::before{content:"";position:absolute;inset:0;border-radius:50%;box-shadow:inset 0 0 0 4px var(--_ink)}',
        '.shutter span{width:60px;height:60px;border-radius:50%;background:var(--_ink);transition:transform .12s ease,background-color .15s}',
        '.shutter:active span,.shutter.is-firing span{transform:scale(.86)}',
        '.camera[data-mode="burst"] .shutter span{background:var(--_accent)}',
        '.shutter[disabled]{opacity:.45;cursor:not-allowed}',
        '.status{margin:0;min-height:1.4em;text-align:center;font-size:13px;font-variant-numeric:tabular-nums;color:var(--_muted)}',
        '.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}'
    ].join('');

    var TEMPLATE = '<div class="wrap camera" part="wrap"><div class="stage" part="stage">'
        + '<video part="preview" playsinline muted aria-label="Camera preview"></video>'
        + '<canvas part="canvas" hidden></canvas>'
        + '<div class="count" part="countdown" aria-hidden="true"></div>'
        + '<div class="off"><p class="off-title">Camera</p><p class="off-text">Live filters on your device. Nothing is recorded.</p>'
        + '<button class="btn-big" type="button" data-start>Turn on the camera</button>'
        + '<label class="pick">' + ICONS.upload + '<span>Or pick a picture</span><input data-file type="file" accept="image/jpeg,image/png,image/webp"></label></div>'
        + '<div class="top"><button class="pill" type="button" data-timer aria-label="Timer: off">' + ICONS.timer + '<b data-timer-label>Off</b></button></div>'
        + '<div class="filters" role="radiogroup" aria-label="Filter" data-filters></div>'
        + '</div><div class="bar"><button class="thumb" type="button" data-thumb disabled aria-label="No photo yet">' + ICONS.photos + '</button>'
        + '<div class="shoot-wrap"><div class="modes" role="radiogroup" aria-label="Mode">'
        + '<button class="mode" type="button" role="radio" aria-checked="true" data-mode="photo">Photo</button>'
        + '<button class="mode" type="button" role="radio" aria-checked="false" data-mode="burst">Burst</button></div>'
        + '<button class="shutter" type="button" data-shoot aria-label="Take the photo"><span></span></button></div>'
        + '<button class="round flip" type="button" data-flip aria-label="Switch camera">' + ICONS.flip + '</button></div>'
        + '<p class="status" part="status" role="status" aria-live="polite">The camera is off.</p></div>';

    function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

    var OvCamera = root && root.HTMLElement ? class OvCamera extends root.HTMLElement {
        constructor() {
            super();
            this._stream = null;
            this._starting = null;
            this._capturing = false;
            this._selectedFilter = 'none';
            this._lastUrl = null;
            var shadow = this.attachShadow({ mode: 'open' });
            shadow.innerHTML = '<style>' + CSS + '</style>' + TEMPLATE;
            this._camera = shadow.querySelector('.camera') || shadow.querySelector('.wrap');
            this._video = shadow.querySelector('video');
            this._canvas = shadow.querySelector('canvas');
            this._countEl = shadow.querySelector('.count');
            this._statusEl = shadow.querySelector('.status');
            this._startBtn = shadow.querySelector('[data-start]');
            this._shootBtn = shadow.querySelector('[data-shoot]');
            this._flipBtn = shadow.querySelector('[data-flip]');
            this._timerBtn = shadow.querySelector('[data-timer]');
            this._timerLabel = shadow.querySelector('[data-timer-label]');
            this._filterGroup = shadow.querySelector('[data-filters]');
            this._fileInput = shadow.querySelector('[data-file]');
            this._thumb = shadow.querySelector('[data-thumb]');
            this._modeBtns = Array.prototype.slice.call(shadow.querySelectorAll('[data-mode]'));
            this._facing = 'user';
            this._config = parseAttrs(null);

            var self = this;
            this._startBtn.addEventListener('click', function () {
                if (self._stream) self.stop(); else self.start().catch(function () { /* start() already dispatched the error */ });
            });
            this._shootBtn.addEventListener('click', function () {
                if (!self._stream) { self.start().catch(function () { /* start() already dispatched the error */ }); return; }
                self.capture().catch(function () { /* capture() already dispatched the error */ });
            });
            this._flipBtn.addEventListener('click', function () { self.flip().catch(function () { /* no camera is not an error here */ }); });
            this._timerBtn.addEventListener('click', function () {
                var next = TIMERS[(TIMERS.indexOf(self._config.timer) + 1) % TIMERS.length];
                self.setAttribute('timer', String(next));
            });
            this._filterGroup.addEventListener('click', function (e) {
                var btn = e.target.closest ? e.target.closest('[data-filter]') : null;
                if (!btn) return;
                self._selectFilter(btn.getAttribute('data-filter'));
            });
            this._modeBtns.forEach(function (btn) {
                btn.addEventListener('click', function () { self.setAttribute('mode', btn.getAttribute('data-mode')); });
            });
            this._fileInput.addEventListener('change', function () {
                var file = self._fileInput.files && self._fileInput.files[0];
                if (!file) return;
                if (!/^image\//.test(file.type)) { self._say('That is not a picture.'); self._fileInput.value = ''; return; }
                self._fromFile(file);
                self._fileInput.value = '';
            });
            this._thumb.addEventListener('click', function () { self._downloadLast(); });
        }

        static get observedAttributes() { return ['facing', 'filters', 'timer', 'mode', 'upload']; }

        connectedCallback() {
            if (!this._camera) return;
            this._explicitFacing = this.hasAttribute('facing');
            this._applyAttributes();
            this._camera.setAttribute('data-state', 'off');
            this._camera.setAttribute('data-mode', this._config.mode);
            this._camera.setAttribute('data-facing', this._config.facing);
            this._fromCapture = true;
            this.setAttribute('facing', this._config.facing);
            this._fromCapture = false;
        }

        disconnectedCallback() { this.stop(); }

        attributeChangedCallback(name, oldValue, newValue) {
            if (oldValue === newValue || !this._camera) return;
            if (name === 'facing' && !this._fromCapture) this._explicitFacing = true;
            var wasFacing = this._config.facing;
            this._applyAttributes();
            if (name === 'facing' && !this._fromCapture && this._stream && wasFacing !== this._config.facing) {
                var self = this;
                this.stop();
                this.start().catch(function () { /* start() already dispatched the error */ });
            }
        }

        // ── The public methods ───────────────────────────────
        /** Turn the camera on. Never called on connect: a camera starts only from a click or an explicit call. */
        start() {
            var self = this;
            if (this._stream) return Promise.resolve();
            if (this._starting) return this._starting;
            this._say('Turning the camera on…');
            this._camera.setAttribute('data-state', 'starting');
            var seq = (this._startSeq || 0) + 1;
            this._startSeq = seq;
            this._starting = loadCapture().then(function (core) {
                self._capture = core;
                var options = { mode: 'camera_only', video: true, audio: false };
                if (self._explicitFacing) options.facing = self._config.facing;
                return core.open(options);
            }).then(function (stream) {
                if (seq !== self._startSeq) { stream.getTracks().forEach(function (t) { t.stop(); }); return false; }
                self._stream = stream;
                self._video.srcObject = stream;
                var track = stream.getVideoTracks()[0];
                var settings = track && track.getSettings ? track.getSettings() : {};
                var saved = !self._explicitFacing && self._capture && self._capture.settings ? self._capture.settings.load() : {};
                var actual = settings.facingMode || saved.facing;
                self._camera.setAttribute('data-facing', actual || (self._config.facing === 'user' ? 'user' : 'environment'));
                if (actual && actual !== self._config.facing && !self._explicitFacing) {
                    self._fromCapture = true;
                    self.setAttribute('facing', actual);
                    self._fromCapture = false;
                }
                return self._video.play().catch(function () { /* muted autoplay is allowed; a blocked play is not fatal */ }).then(function () { return true; });
            }).then(function (ok) {
                if (ok === false || seq !== self._startSeq) return;
                self._camera.setAttribute('data-state', 'on');
                self._startBtn.textContent = 'Turn the camera off';
                self._say('The camera is on. Nothing is recorded.');
            }).catch(function (err) {
                if (seq !== self._startSeq) return;
                self._camera.setAttribute('data-state', 'off');
                var code = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError') ? 'permission_denied' : 'camera_unavailable';
                var message = explainedFailure(self._capture, err, 'camera_only');
                self._say(message);
                self._error(code, message);
            }).then(function () { self._starting = null; });
            return this._starting;
        }

        stop() {
            this._startSeq = (this._startSeq || 0) + 1;
            if (this._stream) {
                this._stream.getTracks().forEach(function (t) { t.stop(); });
                this._stream = null;
            }
            if (this._video) this._video.srcObject = null;
            if (this._camera) this._camera.setAttribute('data-state', 'off');
            if (this._startBtn) this._startBtn.textContent = 'Turn on the camera';
            if (this._statusEl && this.isConnected) this._say('The camera is off.');
        }

        /** Take one photo (or three, in burst mode), honouring the timer. Resolves to the capture detail(s). */
        capture() {
            var self = this;
            if (this._capturing) return Promise.resolve(null);
            if (!this._stream || !this._video || !this._video.videoWidth) {
                this._say('Turn the camera on first.');
                this._error('not_started', 'Turn the camera on first.');
                return Promise.resolve(null);
            }
            this._capturing = true;
            var timer = this._config.timer;
            var done = function () {
                self._capturing = false;
                self._say('The camera is on. Nothing is recorded.');
            };
            var run = timer > 0 ? this._countdown(timer) : Promise.resolve();
            return run.then(function () {
                if (self._config.mode === 'burst') {
                    var shots = [];
                    var chain = Promise.resolve();
                    for (var i = 0; i < 3; i++) {
                        chain = chain.then(function (i) {
                            return i ? sleep(450) : Promise.resolve();
                        }.bind(null, i)).then(function () { return self._snap(); }).then(function (detail) {
                            if (detail) shots.push(detail);
                        });
                    }
                    return chain.then(function () { done(); return shots; });
                }
                return self._snap().then(function (detail) { done(); return detail; });
            }).catch(function (err) {
                self._capturing = false;
                self._error('capture_failed', err && err.message ? err.message : 'The picture could not be taken.');
                return null;
            });
        }

        /** Switch front/back; if the camera is on it restarts on the other one. Resolves to the new facing. */
        flip() {
            var next = this._config.facing === 'user' ? 'environment' : 'user';
            this._explicitFacing = true;
            this.setAttribute('facing', next);
            loadCapture().then(function (core) {
                if (core.settings) core.settings.save({ facing: next });
            }).catch(function () { /* the attribute still flips this camera */ });
            return Promise.resolve(next);
        }

        // ── Internals ────────────────────────────────────────
        _applyAttributes() {
            var config = parseAttrs(this.getAttribute.bind(this));
            var filtersChanged = String(config.filters) !== String(this._config.filters);
            this._config = config;
            this._facing = config.facing;
            if (this._camera) this._camera.setAttribute('data-mode', config.mode);
            if (this._startBtn) this._startBtn.textContent = this._stream ? 'Turn the camera off' : 'Turn on the camera';
            if (this._timerLabel) this._timerLabel.textContent = config.timer ? config.timer + 's' : 'Off';
            if (this._timerBtn) {
                this._timerBtn.setAttribute('aria-label', config.timer ? 'Timer: ' + config.timer + ' seconds' : 'Timer: off');
                this._timerBtn.classList.toggle('is-set', config.timer !== 0);
            }
            this._modeBtns.forEach(function (b) { b.setAttribute('aria-checked', b.getAttribute('data-mode') === config.mode ? 'true' : 'false'); });
            if (this._shootBtn) this._shootBtn.setAttribute('aria-label', config.mode === 'burst' ? 'Take three photos' : 'Take the photo');
            if (filtersChanged || !this._filterGroup.children.length) this._renderFilters();
        }

        _renderFilters() {
            var allowed = this._config.filters;
            if (!allowed.includes(this._selectedFilter)) this._selectedFilter = allowed[0];
            var self = this;
            this._filterGroup.textContent = '';
            this._filterGroup.hidden = allowed.length <= 1;
            allowed.forEach(function (name) {
                var btn = root.document.createElement('button');
                btn.type = 'button';
                btn.className = 'swatch';
                btn.setAttribute('role', 'radio');
                btn.setAttribute('data-filter', name);
                btn.setAttribute('aria-label', filterLabel(name));
                btn.setAttribute('aria-checked', name === self._selectedFilter ? 'true' : 'false');
                var chip = root.document.createElement('span');
                chip.className = 'swatch-chip';
                chip.setAttribute('aria-hidden', 'true');
                if (name !== 'none') chip.style.filter = filterCss(name);
                var label = root.document.createElement('span');
                label.textContent = filterLabel(name);
                btn.appendChild(chip);
                btn.appendChild(label);
                self._filterGroup.appendChild(btn);
            });
            if (this._video) this._video.style.filter = filterCss(this._selectedFilter);
        }

        _selectFilter(name) {
            if (!this._config.filters.includes(name)) return;
            this._selectedFilter = name;
            Array.prototype.forEach.call(this._filterGroup.querySelectorAll('[data-filter]'), function (b) {
                b.setAttribute('aria-checked', b.getAttribute('data-filter') === name ? 'true' : 'false');
            });
            if (this._video) this._video.style.filter = filterCss(name);
        }

        _say(text) { if (this._statusEl) this._statusEl.textContent = text; }

        _error(code, message) {
            this.dispatchEvent(new root.CustomEvent('ov-camera:error', {
                detail: { code: code, message: message }, bubbles: true, composed: true
            }));
        }

        _countdown(n) {
            var self = this;
            return new Promise(function (resolve) {
                var left = n;
                var tick = function () {
                    if (left <= 0) { if (self._countEl) { self._countEl.textContent = ''; } resolve(); return; }
                    self._say(left + '…');
                    if (self._countEl) {
                        self._countEl.textContent = String(left);
                        self._countEl.classList.remove('is-tick');
                        void self._countEl.offsetWidth;
                        self._countEl.classList.add('is-tick');
                    }
                    left -= 1;
                    setTimeout(tick, 1000);
                };
                tick();
            });
        }

        _snap() {
            var self = this;
            var size = {
                width: this._video.videoWidth || 1280,
                height: this._video.videoHeight || 720,
            };
            if (this._shootBtn) {
                this._shootBtn.classList.add('is-firing');
                setTimeout(function () { if (self._shootBtn) self._shootBtn.classList.remove('is-firing'); }, 160);
            }
            if (root.navigator && root.navigator.vibrate) { try { root.navigator.vibrate(12); } catch (e) { /* not every browser */ } }
            return loadCapture().then(function (core) {
                self._capture = core;
                var settings = core.settings && typeof core.settings.load === 'function' ? core.settings.load() : {};
                var mirror = !!settings.mirror && self._config.facing === 'user';
                return core.photo(self._stream, { mirror: mirror });
            }).then(function (blob) {
                return filterPhoto(blob, self._selectedFilter, size.width, size.height);
            }).then(function (blob) {
                var detail = { blob: blob, width: size.width, height: size.height, filter: self._selectedFilter };
                self._showThumb(blob);
                self.dispatchEvent(new root.CustomEvent('ov-camera:capture', { detail: detail, bubbles: true, composed: true }));
                if (self._config.upload === 'openvibe') { self._upload(detail); }
                return detail;
            }).catch(function (err) {
                self._error('capture_failed', explainedFailure(self._capture, err, 'camera_only'));
                return null;
            });
        }

        _showThumb(blob) {
            if (!this._thumb || !root.URL || !root.URL.createObjectURL) return;
            if (this._lastUrl) root.URL.revokeObjectURL(this._lastUrl);
            this._lastUrl = root.URL.createObjectURL(blob);
            this._thumb.textContent = '';
            var img = root.document.createElement('img');
            img.alt = '';
            img.src = this._lastUrl;
            this._thumb.appendChild(img);
            this._thumb.disabled = false;
            this._thumb.setAttribute('aria-label', 'Your last photo');
        }

        _downloadLast() {
            if (!this._lastUrl || !root.document) return;
            var a = root.document.createElement('a');
            a.href = this._lastUrl;
            a.download = 'ov-camera-' + Date.now() + '.jpg';
            a.rel = 'noopener';
            root.document.body.appendChild(a);
            a.click();
            a.remove();
        }

        _fromFile(file) {
            var self = this;
            this._say('Reading the picture…');
            fileToCapture(file, this._selectedFilter, function () {
                var canvas = root.document.createElement('canvas');
                canvas.width = 1;
                canvas.height = 1;
                return canvas;
            }).then(function (detail) {
                self._say('The picture is ready.');
                self._showThumb(detail.blob);
                self.dispatchEvent(new root.CustomEvent('ov-camera:capture', { detail: detail, bubbles: true, composed: true }));
                if (self._config.upload === 'openvibe') self._upload(detail);
            }).catch(function (err) {
                self._say(err && err.message ? err.message : 'That picture could not be read.');
                self._error('file_unreadable', err && err.message ? err.message : 'That picture could not be read.');
            });
        }

        /** POST the picture to Cam as the signed-in person; only same-origin (openvibe.cam) pages can. */
        _upload(detail) {
            var self = this;
            var apiOrigin = SCRIPT_ORIGIN || originOf(DEFAULT_SRC);
            var pageOrigin = root.location ? root.location.origin : '';
            if (!isSameOrigin(pageOrigin, apiOrigin)) {
                self._error('upload_unavailable', 'upload="openvibe" posts only from openvibe.cam; keep upload="off" and send the blob to your own server.');
                return Promise.resolve(null);
            }
            this._say('Saving to OpenVibe.Pics…');
            return root.fetch('/api/v1/photos', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'image/jpeg',
                    'X-Filter': detail.filter || 'none',
                    'X-Filename': encodeURIComponent('cam-' + Date.now() + '.jpg')
                },
                body: detail.blob
            }).then(function (res) {
                return res.json().catch(function () { return {}; }).then(function (body) {
                    if (res.status === 401 || res.status === 403) {
                        self._say('Sign in to save this photo to OpenVibe.Pics.');
                        self._error('upload_denied', 'Sign in to save this photo to OpenVibe.Pics.');
                        return null;
                    }
                    if (!res.ok) {
                        var message = (body && body.detail) || 'The photo was not saved.';
                        self._say(message);
                        self._error('upload_failed', message);
                        return null;
                    }
                    self._say('Saved to OpenVibe.Pics.');
                    return body;
                });
            }).catch(function () {
                self._say('The photo was not saved: the network did not answer.');
                self._error('upload_failed', 'The photo was not saved: the network did not answer.');
                return null;
            });
        }
    } : null;

    function define(win) {
        if (!SCRIPT_ORIGIN) SCRIPT_ORIGIN = originOf((win.document && win.document.currentScript && win.document.currentScript.src) || DEFAULT_SRC);
        if (!OvCamera || !win.customElements || win.customElements.get('ov-camera')) return;
        win.customElements.define('ov-camera', OvCamera);
    }

    return {
        FILTERS: FILTERS,
        FILTER_NAMES: FILTER_NAMES,
        LABELS: LABELS,
        DEFAULT_SRC: DEFAULT_SRC,
        parseFilters: parseFilters,
        parseTimer: parseTimer,
        parseFacing: parseFacing,
        parseMode: parseMode,
        parseUpload: parseUpload,
        parseAttrs: parseAttrs,
        filterCss: filterCss,
        filterLabel: filterLabel,
        drawTo: drawTo,
        toBlob: toBlob,
        openCamera: openCamera,
        explain: explain,
        isSameOrigin: isSameOrigin,
        version: '1.0.0',
        define: function () { if (root) define(root); }
    };
});
