/* OpenVibe.Cam: the camera app's enhancement. The page is complete without it; with it, the preview runs, the
 * timer, burst and grid work, and the on-device filter is applied to the canvas before the picture is posted to
 * /api/v1/photos. The picture goes to OpenVibe.Pics; Cam never receives it as anything but a request body. */
(function () {
    'use strict';

    // One source for the filters, the canvas capture and opening the camera: the <ov-camera> element in
    // public/embed/ov-camera.js. The layout loads that file before this one, so the app and an embed cannot drift apart.
    var CORE = window.OVCameraCore || null;
    var FILTERS = (CORE && CORE.FILTERS) || {
        none: 'none',
        mono: 'grayscale(1) contrast(1.08)',
        warm: 'sepia(.35) saturate(1.15)',
        cool: 'hue-rotate(-10deg) saturate(1.1)',
        fade: 'saturate(.8) contrast(.92) brightness(1.06)',
        vivid: 'saturate(1.45) contrast(1.06)',
        blur: 'blur(1.5px)'
    };

    // The camera on the page now. Leaving the page, for good or for another one swapped in place (boost), turns it off.
    // pagehide keeps the page's stop: a page restored from the back/forward cache is the same page, and its camera must
    // still go off the next time it is left (it was forgotten after the first pagehide).
    var stopCamera = null;
    function off() { if (stopCamera) stopCamera(); }
    function studioBase() {
        var camera = document.getElementById('cm-camera');
        return (camera && camera.getAttribute('data-cm-studio-edit')) || '';
    }
    window.addEventListener('pagehide', off);
    document.addEventListener('ov:boost:before', function () { off(); stopCamera = null; });
    // What one wiring added to document, removed when boost swaps the page out: a listener left behind holds the old
    // camera page (the release check's navigation test, 11-15: +430 nodes and a visibilitychange listener a visit).
    var unwire = null;
    document.addEventListener('ov:boost:before', function () { if (unwire) { unwire(); unwire = null; } });

    // The camera app is wired when its page is shown: on load, and when boost swaps it in (a link from the home or the
    // navbar). It used to be wired only on load, so a visit from another page left a camera that did nothing.
    function wire() {
        var root = document.getElementById('cm-camera');
        if (!root || root.dataset.cmReady) return;
        root.dataset.cmReady = '1';
        var video = root.querySelector('[data-cm-preview]');
        var canvas = root.querySelector('[data-cm-canvas]');
        var statusEl = root.querySelector('[data-cm-status]');
        var startBtn = root.querySelector('[data-cm-start]');
        var shootBtn = root.querySelector('[data-cm-shoot]');
        var timerSel = root.querySelector('[data-cm-timer]');
        var burstBtn = root.querySelector('[data-cm-burst]');
        var filterSel = root.querySelector('[data-cm-filter]');
        var captionEl = root.querySelector('[data-cm-caption]');
        var gridBtn = root.querySelector('[data-cm-grid-toggle]');
        var gridEl = root.querySelector('[data-cm-grid]');
        var fileInput = root.querySelector('[data-cm-file]');
        var gallery = document.getElementById('cm-gallery');
        // The app's own controls (11-07): flip, the timer pill, the filter strip, the modes, the flash and the thumb.
        var flipBtn = root.querySelector('[data-cm-flip]');
        var timerBtn = root.querySelector('[data-cm-timer-btn]');
        var timerLabel = root.querySelector('[data-cm-timer-label]');
        var flashEl = root.querySelector('[data-cm-flash]');
        var countEl = root.querySelector('[data-cm-count]');
        var thumb = root.querySelector('[data-cm-thumb]');
        var picks = Array.prototype.slice.call(root.querySelectorAll('[data-cm-filter-pick]'));
        var modeBtns = Array.prototype.slice.call(root.querySelectorAll('[data-cm-mode]'));
        var facing = 'environment';
        var mode = 'photo';
        var stream = null;
        var busy = false;


        function say(text) { if (statusEl) statusEl.textContent = text; }

        // The camera opens through OpenVibe's shared capture core, served from this site's own /shared (the same one
        // <ov-camera> and Live use), and only when the person presses a button. A request that went stale while the
        // browser was asking (flip, a second press, leaving the page) is cancelled: it asks the browser nothing more, and
        // any camera it is still handed, now or later, is turned off.
        var opening = 0;
        var pending = false;
        var asking = null;
        function release(s) { if (s) s.getTracks().forEach(function (t) { t.stop(); }); }
        function cancelAsking() {
            if (!asking) return;
            try { asking.abort(); } catch (e) { /* already aborted */ }
            asking = null;
        }
        function previewFailed() {
            var err = new Error('The camera opened, but its picture did not show.');
            err.name = 'PreviewError';
            return err;
        }
        // A camera is on only once a picture has arrived: playing is not enough, the first frame must be decoded (it has a
        // size). Until then the shutter saves nothing. A frame that never comes is a preview that did not show.
        function hasFrame() { return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0; }
        function live(s) { return !!s && s.getVideoTracks().some(function (t) { return t.readyState === 'live'; }); }
        // A camera the browser ends while it is on (the permission withdrawn, another app takes it, it is unplugged) is a
        // camera off: the preview keeps its last picture, and the shutter must not save that frozen picture as a photo.
        function watchEnd(s, seq) {
            s.getVideoTracks().forEach(function (t) {
                t.addEventListener('ended', function () {
                    if (seq !== opening || stream !== s || live(s)) return;
                    opening++;
                    pending = false;
                    cancelAsking();
                    release(s);
                    stream = null;
                    video.srcObject = null;
                    root.dataset.state = 'off';
                    say('The camera stopped. Press Turn on the camera to use it again, or pick a picture instead.');
                });
            });
        }
        function whenFrame() {
            if (hasFrame()) return Promise.resolve(true);
            return new Promise(function (resolve) {
                var timer = null;
                var names = ['loadeddata', 'loadedmetadata', 'playing', 'resize', 'canplay'];
                function check() { if (hasFrame()) finish(true); }
                function finish(ok) {
                    names.forEach(function (n) { video.removeEventListener(n, check); });
                    if (timer) clearTimeout(timer);
                    resolve(ok);
                }
                names.forEach(function (n) { video.addEventListener(n, check); });
                timer = setTimeout(function () { finish(hasFrame()); }, 8000);
            });
        }
        function start() {
            var seq = ++opening;
            cancelAsking();
            release(stream);
            stream = null;
            video.srcObject = null;
            if (!CORE || typeof CORE.openCamera !== 'function') {
                say('The camera code did not load. Reload the page, or pick a picture instead.');
                return Promise.resolve(false);
            }
            pending = true;
            say('Turning the camera on…');
            var ask = typeof AbortController === 'function' ? new AbortController() : null;
            asking = ask;
            // A phone opens on its back camera; a computer on whatever it has. Flip swaps them. The person's saved camera
            // choices are neither read nor changed here: the app asks for its own (back first, 4:3 at 1920 × 1440).
            var options = { mode: 'camera_only', video: true, audio: false, facing: facing, lens: 'main', resolution: '1440', aspect: '4:3' };
            if (ask) options.signal = ask.signal;
            return CORE.openCamera(options).then(function (s) {
                if (seq !== opening) { release(s); return false; }
                stream = s;
                video.srcObject = s;
                watchEnd(s, seq);
                var track = s.getVideoTracks()[0];
                var settings = track && track.getSettings ? track.getSettings() : {};
                root.dataset.facing = settings.facingMode || (facing === 'user' ? 'user' : 'environment');
                // The camera is on only once its picture shows: a preview that does not play is not a camera on.
                return Promise.resolve().then(function () { return video.play(); }).then(whenFrame).then(function (shown) {
                    if (!shown) throw new Error('No frame');
                    return true;
                }).catch(function () {
                    if (seq !== opening) return false;
                    release(s);
                    if (stream === s) stream = null;
                    video.srcObject = null;
                    throw previewFailed();
                });
            }).then(function (ok) {
                if (seq !== opening) return false;
                pending = false;
                if (asking === ask) asking = null;
                if (!ok) return false;
                shootBtn.disabled = false;
                root.dataset.state = 'on';
                say('The camera is on. Nothing is recorded.');
                return true;
            }).catch(function (err) {
                if (seq !== opening) return false;
                pending = false;
                if (asking === ask) asking = null;
                root.dataset.state = 'off';
                say(err && err.name === 'PreviewError'
                    ? err.message + ' Press Turn on the camera to try again, or pick a picture instead.'
                    : CORE.explain(err, 'camera_only', 'Or pick a picture instead.'));
                return false;
            });
        }
        // The filter shows live on the preview, the way a phone camera does.
        function setFilter(name) {
            filterSel.value = name;
            video.style.filter = FILTERS[name] || 'none';
            picks.forEach(function (b) { b.setAttribute('aria-checked', b.dataset.cmFilterPick === name ? 'true' : 'false'); });
        }
        function flash() {
            if (!flashEl) return;
            flashEl.classList.remove('is-on'); void flashEl.offsetWidth; flashEl.classList.add('is-on');
            shootBtn.classList.add('is-firing');
            setTimeout(function () { shootBtn.classList.remove('is-firing'); }, 160);
            if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) { /* not every browser */ } }
        }

        // A photo from this app is 4:3 lying down and 3:4 standing, as a phone camera's are. A camera that gave another
        // shape (the generic 1280 × 720 a browser hands over when it could not be asked for 4:3, or 720 × 1280 on a phone
        // held upright) is cut to that shape from the middle, never saved 16:9. A standing picture stays standing: cutting
        // it to a 4:3 strip lost the top and bottom the person framed on the phone's standing viewfinder. Called only with a
        // frame on the video.
        function drawFiltered() {
            var vw = video.videoWidth;
            var vh = video.videoHeight;
            var sw = vw;
            var sh = vh;
            var long = vw >= vh ? 4 : 3;
            var short = vw >= vh ? 3 : 4;
            if (vw * short > vh * long) sw = Math.round(vh * long / short); else if (vw * short < vh * long) sh = Math.round(vw * short / long);
            var sx = Math.round((vw - sw) / 2);
            var sy = Math.round((vh - sh) / 2);
            canvas.width = sw;
            canvas.height = sh;
            var ctx = canvas.getContext('2d');
            ctx.filter = FILTERS[filterSel.value] || 'none';
            ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
        }

        function addToGallery(p) {
            if (!gallery || !p || !p.pics_direct) return;
            var list = gallery.querySelector('.cm-photos');
            if (!list) {
                list = document.createElement('ul');
                list.className = 'cm-photos';
                gallery.appendChild(list);
            }
            var li = document.createElement('li');
            li.className = 'cm-photo';
            var a = document.createElement('a');
            a.className = 'cm-photo-link';
            a.href = p.pics_url;
            a.rel = 'noopener';
            var img = document.createElement('img');
            img.src = p.pics_direct;
            img.alt = p.caption || 'A photo on OpenVibe.Cam';
            img.loading = 'lazy';
            a.appendChild(img);
            li.appendChild(a);
            var studioBase = root.getAttribute('data-cm-studio-edit') || '';
            if (studioBase && p.pics_slug) {
                var edit = document.createElement('a');
                edit.className = 'cm-edit-studio';
                edit.href = studioBase + encodeURIComponent(p.pics_slug) + '&from=cam';
                edit.textContent = 'Edit in Studio';
                li.appendChild(edit);
            }
            list.insertBefore(li, list.firstChild);
            // The thumb shows the newest photo, with a small pop.
            if (thumb) {
                thumb.textContent = '';
                var t = document.createElement('img'); t.src = p.pics_direct; t.alt = ''; thumb.appendChild(t);
                thumb.classList.remove('is-new'); void thumb.offsetWidth; thumb.classList.add('is-new');
            }
        }

        function upload(blob, type, filterName) {
            if (busy) return Promise.resolve(null);
            busy = true;
            var headers = { 'Content-Type': type, 'X-Filter': filterName || 'none', 'X-Filename': encodeURIComponent('cam-' + Date.now() + '.jpg') };
            var caption = captionEl && captionEl.value ? captionEl.value : '';
            if (caption) headers['X-Caption'] = encodeURIComponent(caption);
            return fetch('/api/v1/photos', { method: 'POST', credentials: 'same-origin', headers: headers, body: blob })
                .then(function (res) {
                    return res.json().catch(function () { return {}; }).then(function (body) {
                        if (res.status === 401 || res.status === 403) { say('Sign in to save this photo to OpenVibe.Pics.'); return null; }
                        if (!res.ok) { say((body && body.detail) || 'The photo was not saved.'); return null; }
                        say('Saved to OpenVibe.Pics.');
                        addToGallery(body);
                        if (statusEl && studioBase() && body && body.pics_slug) {
                            var edit = document.createElement('a');
                            edit.href = studioBase() + encodeURIComponent(body.pics_slug) + '&from=cam';
                            edit.textContent = ' Edit in Studio';
                            statusEl.appendChild(edit);
                        }
                        return body;
                    });
                })
                .catch(function () { say('The photo was not saved: the network did not answer.'); return null; })
                .then(function (out) { busy = false; return out; });
        }

        // The shutter saves only a picture that has arrived: not while the camera is still turning on, not before a frame.
        function ready() {
            if (pending) { say('The camera is still turning on. Take the photo when its picture shows.'); return false; }
            if (!stream) { say('Turn the camera on first.'); return false; }
            if (!live(stream)) { say('The camera stopped. Press Turn on the camera to use it again, or pick a picture instead.'); return false; }
            if (!hasFrame()) { say('The camera has no picture yet. Try again in a moment.'); return false; }
            return true;
        }
        function snap() {
            if (!ready()) return;
            flash();
            drawFiltered();
            canvas.toBlob(function (blob) { if (blob) upload(blob, 'image/jpeg', filterSel.value); }, 'image/jpeg', 0.92);
        }

        function countdown(n) {
            if (n <= 0) { if (countEl) countEl.textContent = ''; if (mode === 'burst') burst(); else snap(); return; }
            say(n + '…');
            if (countEl) { countEl.textContent = String(n); countEl.classList.remove('is-tick'); void countEl.offsetWidth; countEl.classList.add('is-tick'); }
            setTimeout(function () { countdown(n - 1); }, 1000);
        }

        function shoot() {
            if (mode === 'live') { takeStill(); return; }
            // The shutter turns the camera on when it is off, like opening a phone camera.
            if (pending) { ready(); return; }
            if (!live(stream)) { start(); return; }
            var n = parseInt(timerSel.value, 10) || 0;
            if (n > 0) countdown(n); else if (mode === 'burst') burst(); else snap();
        }

        function burst() {
            if (!ready()) return;
            say('Burst of three…');
            for (var i = 0; i < 3; i++) setTimeout(snap, i * 450);
        }

        startBtn.addEventListener('click', start);
        shootBtn.disabled = false;
        shootBtn.addEventListener('click', shoot);
        if (flipBtn) flipBtn.addEventListener('click', function () { facing = facing === 'user' ? 'environment' : 'user'; if (stream || pending) start(); });
        if (timerBtn) timerBtn.addEventListener('click', function () {
            var steps = ['0', '3', '5', '10'];
            var next = steps[(steps.indexOf(timerSel.value) + 1) % steps.length];
            timerSel.value = next;
            if (timerLabel) timerLabel.textContent = next === '0' ? 'Off' : next + 's';
            timerBtn.classList.toggle('is-set', next !== '0');
            timerBtn.setAttribute('aria-label', next === '0' ? 'Timer: off' : 'Timer: ' + next + ' seconds');
        });
        picks.forEach(function (b) { b.addEventListener('click', function () { setFilter(b.dataset.cmFilterPick); b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); }); });
        modeBtns.forEach(function (b) { b.addEventListener('click', function () {
            mode = b.dataset.cmMode;
            root.dataset.mode = mode;
            modeBtns.forEach(function (x) { x.setAttribute('aria-checked', x === b ? 'true' : 'false'); });
            shootBtn.setAttribute('aria-label', mode === 'burst' ? 'Take three photos' : mode === 'live' ? 'Save a still of this stream' : 'Take the photo');
            if (mode === 'live') enterLive(); else leaveLive();
        }); });

        // Live (11-07, the owner's "stream still"): pick who is live on OpenVibe.Live, see their picture, and the shutter
        // saves a still of it to your Pics, as the cam button on a stream does (POST /api/v1/stills). The camera itself
        // is not needed. The picture is Media's frame, fetched again every five seconds while it is on screen.
        var liveEl = root.querySelector('[data-cm-live]');
        var liveFrame = root.querySelector('[data-cm-live-frame]');
        var liveEmpty = root.querySelector('[data-cm-live-empty]');
        var livePicks = root.querySelector('[data-cm-live-picks]');
        var liveSel = null;
        var liveTimer = null;
        var MEDIA = 'https://openvibe.media';
        function liveSay(text, link) {
            if (!liveEmpty) return;
            liveEmpty.textContent = text;
            if (link) { var a = document.createElement('a'); a.href = link.href; a.textContent = link.text; liveEmpty.appendChild(document.createElement('br')); liveEmpty.appendChild(a); }
            liveEmpty.hidden = false;
        }
        function refreshFrame() {
            if (!liveSel || !liveFrame || document.hidden) return;
            liveFrame.src = MEDIA + '/live/' + encodeURIComponent(liveSel.slot) + '/frame.jpg?w=960&t=' + Date.now();
        }
        function pickLive(item) {
            liveSel = item;
            Array.prototype.forEach.call(livePicks.children, function (b) { b.setAttribute('aria-checked', b.dataset.slot === item.slot ? 'true' : 'false'); });
            if (liveFrame) liveFrame.alt = item.name + (item.title ? ': ' + item.title : '');
            liveSay('Loading ' + item.name + '…');
            refreshFrame();
            clearInterval(liveTimer);
            liveTimer = setInterval(refreshFrame, 5000);
        }
        function enterLive() {
            if (!liveEl) return;
            liveEl.hidden = false;
            say('Pick who is live, then press the shutter to save a still to your Pics.');
            liveSay('Looking for who is live…');
            fetch('/api/v1/live', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
                .then(function (res) { return res.ok ? res.json() : null; })
                .then(function (data) {
                    if (mode !== 'live') return;
                    var list = data && Array.isArray(data.streams) ? data.streams : null;
                    livePicks.textContent = '';
                    if (!list) { liveSay('OpenVibe.Live did not answer. Try again in a moment.'); return; }
                    if (!list.length) { if (liveFrame) liveFrame.hidden = true; liveSay('Nobody is live on OpenVibe.Live right now.', { href: 'https://openvibe.live/', text: 'Go live yourself' }); return; }
                    list.forEach(function (item) {
                        var b = document.createElement('button');
                        b.type = 'button'; b.className = 'cm-live-pick'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', 'false');
                        b.dataset.slot = item.slot; b.textContent = item.name;
                        if (item.title) b.title = item.title;
                        b.addEventListener('click', function () { pickLive(item); });
                        livePicks.appendChild(b);
                    });
                    var keep = liveSel && list.filter(function (x) { return x.slot === liveSel.slot; })[0];
                    pickLive(keep || list[0]);
                })
                .catch(function () { if (mode === 'live') liveSay('OpenVibe.Live did not answer. Try again in a moment.'); });
        }
        function leaveLive() {
            clearInterval(liveTimer); liveTimer = null;
            if (liveEl && !liveEl.hidden) say(stream ? 'The camera is on. Nothing is recorded.' : 'The camera is off.');
            if (liveEl) liveEl.hidden = true;
            if (liveFrame) { liveFrame.removeAttribute('src'); liveFrame.hidden = true; }
        }
        if (liveFrame) {
            liveFrame.addEventListener('load', function () { liveFrame.hidden = false; if (liveEmpty) liveEmpty.hidden = true; });
            liveFrame.addEventListener('error', function () { liveFrame.hidden = true; if (liveSel) liveSay(liveSel.name + ' has no picture right now.'); });
        }
        function onVisible() { if (!document.hidden && mode === 'live') refreshFrame(); }
        document.addEventListener('visibilitychange', onVisible);
        unwire = function () { document.removeEventListener('visibilitychange', onVisible); };
        function takeStill() {
            if (!liveSel) { say('Pick who is live first.'); return; }
            if (busy) return;
            busy = true;
            flash();
            say('Saving a still of ' + liveSel.name + '…');
            var body = { slot: liveSel.slot, stream_id: liveSel.stream_id, w: 1280, caption: captionEl && captionEl.value ? captionEl.value : '' };
            fetch('/api/v1/stills', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) })
                .then(function (res) {
                    return res.json().catch(function () { return {}; }).then(function (out) {
                        if (res.status === 401) { say('Sign in to save a still to your Pics.'); return; }
                        if (!res.ok) { say((out && out.detail) || 'The still was not saved.'); return; }
                        addToGallery(out.still);
                        say('Saved a still of ' + liveSel.name + ' to your Pics. ');
                        if (statusEl && out.share && out.share.url) {
                            var c = document.createElement('button');
                            c.type = 'button'; c.className = 'cm-copy'; c.setAttribute('data-copy', out.share.url); c.textContent = 'Copy link';
                            statusEl.appendChild(c);
                        }
                    });
                })
                .catch(function () { say('The still was not saved: the network did not answer.'); })
                .then(function () { busy = false; });
        }
        // Swipe the viewfinder sideways to change mode, as a phone camera does (11-07). Not from the filter strip or the
        // top controls, which scroll or press on their own; the mode's name shows on the picture for a moment.
        var stageEl = root.querySelector('.cm-stage');
        var modeSay = root.querySelector('[data-cm-mode-say]');
        var modeSayTimer = null;
        function stepMode(step) {
            var at = -1;
            modeBtns.forEach(function (x, i) { if (x.getAttribute('aria-checked') === 'true') at = i; });
            var next = modeBtns[at + step];
            if (!next) return;
            next.click();
            if (!modeSay) return;
            modeSay.textContent = next.textContent;
            modeSay.classList.remove('is-on');
            void modeSay.offsetWidth;
            modeSay.classList.add('is-on');
            clearTimeout(modeSayTimer);
            modeSayTimer = setTimeout(function () { modeSay.classList.remove('is-on'); }, 900);
        }
        if (stageEl && modeBtns.length > 1) {
            var swipe = null;
            stageEl.addEventListener('pointerdown', function (e) {
                swipe = (e.target.closest && e.target.closest('.cm-filters, .cm-top, .cm-off, .cm-live-picks')) ? null : { x: e.clientX, y: e.clientY, t: Date.now() };
            });
            stageEl.addEventListener('pointerup', function (e) {
                if (!swipe) return;
                var dx = e.clientX - swipe.x, dy = e.clientY - swipe.y, quick = Date.now() - swipe.t < 700;
                swipe = null;
                if (quick && Math.abs(dx) > 50 && Math.abs(dy) < Math.abs(dx) * 0.6) stepMode(dx < 0 ? 1 : -1);
            });
            stageEl.addEventListener('pointercancel', function () { swipe = null; });
        }
        burstBtn.addEventListener('click', burst);
        if (gridBtn) gridBtn.addEventListener('click', function () {
            if (!gridEl) return;
            var show = gridEl.hidden;
            gridEl.hidden = !show;
            gridBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
        });
        if (fileInput) fileInput.addEventListener('change', function () {
            var f = fileInput.files && fileInput.files[0];
            if (!f) return;
            if (!/^image\//.test(f.type)) { say('That is not a picture.'); return; }
            upload(f, f.type, 'none');
            fileInput.value = '';
        });
        // Leaving (or coming back to this page from the cache) leaves no stopped camera on the screen: the preview's source
        // is cleared and the page says the camera is off.
        stopCamera = function () {
            var was = !!stream || pending;
            opening++; pending = false; cancelAsking(); release(stream); stream = null;
            video.srcObject = null;
            root.dataset.state = 'off';
            leaveLive();
            if (was) say('The camera is off. Press Turn on the camera to use it again, or pick a picture instead.');
        };
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
    document.addEventListener('ov:boost:load', wire);
})();

// The home's Copy button beside the <ov-camera> snippet, and a saved still's Copy link (11-07).
document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('.cm-build-copy[data-copy], .cm-copy[data-copy]') : null;
    if (!b || !navigator.clipboard) return;
    var label = b.dataset.label || (b.dataset.label = b.textContent);
    navigator.clipboard.writeText(b.getAttribute('data-copy')).then(function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = label; }, 1500); }, function () {});
});
