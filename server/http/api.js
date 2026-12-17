'use strict';

/**
 * /api/v1 — OpenVibe.Cam's JSON API.
 *
 *   POST   /photos                          a person: raw image bytes → OpenVibe.Pics, recorded here
 *   GET    /photos                          your photos
 *   GET    /photos/:id                      one of your photos
 *   GET    /cameras                         your paired cameras
 *   POST   /cameras                         pair one (a Live stream id is checked against Live)
 *   GET    /cameras/:id                     one of your cameras
 *   PATCH  /cameras/:id                     name, source, status, slot, notes
 *   DELETE /cameras/:id                     unpair it
 *   GET    /cameras/:id/wall                owner or an active viewer
 *   GET    /cameras/:id/grants              owner
 *   POST   /cameras/:id/grants              owner: @username or subject, and days
 *   DELETE /cameras/:id/grants/:grantId     owner: revoke at once
 *   GET    /me/camera-settings              your camera choices on every site
 *   PUT    /me/camera-settings              save facing, lens, mic, resolution and mirror
 *   GET    /live                            who is live on OpenVibe.Live now (the camera app's Live mode)
 *   POST   /stills                          the Live cam button: fetch Media's frame, save to Pics
 *   GET    /stills                          your stills
 *   GET    /stills/:id                      one still (unlisted: the link; private: its owner)
 *
 * Errors are application/problem+json with a `code`. A person is the cam_at session cookie or a Network user
 * token as a Bearer; a session write must come from openvibe.cam itself (403 cam.cross_site). No route needs an app
 * or service token: the still is saved to the viewer's own Pics with the viewer's own token.
 */
const crypto = require('crypto');
const express = require('express');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { sameOrigin } = require('./principal');
const { pairCamera, ownSlot, resolveViewer, cameraView } = require('../cameras');
const { frameUrl } = require('../views');

function createApi(ctx) {
    const { config, s, principal, cameras, upstreams, events } = ctx;
    const r = asyncRouter();

    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    // A site can call settings with a person's Bearer token; browser sessions stay same-origin.
    r.use((req, res, next) => {
        if (req.path !== '/me/camera-settings') return next();
        const origin = req.get('origin');
        if (['https://openvibe.cam', 'https://openvibe.live', 'https://openvibe.video', 'https://openvibe.codes'].includes(origin)) {
            res.set('Access-Control-Allow-Origin', origin);
            res.set('Vary', 'Origin');
            res.set('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
            res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
            if (req.method === 'OPTIONS') return res.sendStatus(204);
        }
        return next();
    });
    r.use(principal.middleware);

    // Per-actor limits, on top of the per-address limit in server/app.js: a signed-in person gets the minute and
    // hour budget from config, and an app or anonymous caller is left to the address limiter. A second process
    // has its own counters; VALKEY_URL would make them shared (the readiness check says so).
    const buckets = new Map();
    function windowCount(key, windowMs, limit) {
        const now = Date.now();
        let b = buckets.get(key);
        if (!b || now - b.start >= windowMs) { b = { start: now, n: 0 }; buckets.set(key, b); }
        b.n += 1;
        return b.n <= limit;
    }
    r.use((req, res, next) => {
        if (req.principal && req.principal.kind === 'user' && req.principal.subject) {
            const who = `user:${req.principal.subject}`;
            const okMinute = windowCount(`${who}:m`, 60_000, config.limits.minute);
            const okHour = windowCount(`${who}:h`, 60 * 60_000, config.limits.hour);
            if (!okMinute || !okHour) return problem(res, 429, 'cam.rate_limited', 'too many requests from this account; retry shortly');
            if (buckets.size > 20_000) {
                for (const [k, b] of buckets) if (Date.now() - b.start > 2 * 60 * 60_000) buckets.delete(k);
            }
        }
        return next();
    });

    const problem = (res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: res.req && res.req.ov });
    const invalid = (res, detail) => problem(res, 400, 'cam.invalid', detail);

    function person(req, res) {
        const p = req.principal;
        if (p.kind === 'anonymous') { problem(res, 401, 'cam.sign_in_required', 'Sign in at openvibe.cam, or send a person\'s Network token as a Bearer.'); return null; }
        if (p.kind !== 'user') { problem(res, 403, 'cam.person_required', 'A camera and a picture are a person\'s; an app or service token cannot act here.'); return null; }
        if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, config.baseUrl)) {
            problem(res, 403, 'cam.cross_site', 'A signed-in request that changes something must come from openvibe.cam itself.');
            return null;
        }
        return p;
    }
    const requirePerson = (req, res, next) => (person(req, res) ? next() : undefined);

    function upstreamProblem(res, err) {
        const status = err && Number.isFinite(Number(err.status)) ? Number(err.status) : 502;
        const safe = status >= 400 && status < 600 ? status : 502;
        return problem(res, safe, (err && err.code) || 'cam.upstream', (err && err.message) || 'an upstream service did not answer');
    }

    const asInt = (v, def) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : def);
    const decoded = (req, name, max) => { try { return decodeURIComponent(String(req.get(name) || '')).slice(0, max); } catch { return null; } };

    r.get('/ping', (_req, res) => res.json({ ok: true, service: config.service }));

    // A JSON body everywhere except the photo upload, whose body is the picture itself.
    const jsonBody = express.json({ limit: '64kb' });
    const eventBody = express.json({ limit: `${config.timeline.maxBodyMb}mb` });
    const familiarBody = express.json({ limit: `${config.timeline.maxBodyMb}mb` });
    r.use((req, res, next) => {
        if (req.method === 'POST' && req.path === '/photos') return next();
        if (req.method === 'POST' && (/^\/cameras\/[^/]+\/events$/.test(req.path) || /^\/cameras\/[^/]+\/familiar-faces\/(enroll|match)$/.test(req.path))) return next();
        return jsonBody(req, res, next);
    });

    r.get('/me/camera-settings', requirePerson, async (req, res) => res.json(await cameras.cameraSettings(req.principal.subject)));
    r.put('/me/camera-settings', requirePerson, async (req, res) => {
        const out = await cameras.putCameraSettings(req.principal.subject, req.body);
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.json(out.settings);
    });

    // ── Cameras ─────────────────────────────────────────────
    r.get('/cameras', requirePerson, async (req, res) => {
        const list = await cameras.camerasOf(req.principal.subject);
        const view = await cameraView(upstreams, req.principal.subject, list);
        return res.json({ count: list.length, cameras: view.cameras });
    });

    r.post('/cameras', requirePerson, async (req, res) => {
        const out = await pairCamera({ cameras, upstreams, principal: req.principal, body: req.body || {} });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        res.set('Location', `/api/v1/cameras/${out.camera.id}`);
        const [camera] = (await cameraView(upstreams, req.principal.subject, [out.camera])).cameras;
        return res.status(201).json({ ...camera, frame_url: frameUrl(config, camera) });
    });

    async function ownCamera(req, res) {
        const row = await cameras.cameraById(String(req.params.id || ''));
        if (!row || row.owner !== req.principal.subject) {
            problem(res, 404, 'cam.not_found', 'No such camera.');
            return null;
        }
        return row;
    }

    r.get('/cameras/:id', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        const [camera] = (await cameraView(upstreams, row.owner, [cameras.wireCamera(row)])).cameras;
        return res.json({ ...camera, frame_url: frameUrl(config, camera) });
    });

    r.patch('/cameras/:id', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        const body = { ...(req.body || {}) };
        if (body.slot != null && body.slot !== '') {
            const own = await ownSlot({ upstreams, principal: req.principal, slot: body.slot });
            if (!own.ok) return problem(res, own.status, own.code, own.message);
            body.slot = own.slot;
        }
        const out = await cameras.patchCamera(row.id, req.principal.subject, body);
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        const [camera] = (await cameraView(upstreams, row.owner, [out.camera])).cameras;
        return res.json({ ...camera, frame_url: frameUrl(config, camera) });
    });

    r.delete('/cameras/:id', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        // Deleting the camera deletes its familiar-faces library too (F1). A Vision outage refuses the unpair,
        // so the owner never leaves an unowned library behind.
        if (row.vision_library_id) {
            try { await upstreams.vision.deleteLibrary({ token: req.principal.token, libraryId: row.vision_library_id }); }
            catch (err) { if (!(err && err.status === 404)) return upstreamProblem(res, err); }
        }
        const out = await cameras.removeCamera(row.id, req.principal.subject);
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.status(204).end();
    });

    r.get('/cameras/:id/wall', requirePerson, async (req, res) => {
        const wall = await cameras.wall(String(req.params.id || ''), req.principal.subject);
        if (!wall) return problem(res, 404, 'cam.not_found', 'No such camera, or you have no grant for it.');
        const view = await cameraView(upstreams, wall.camera.owner, [cameras.wireCamera(wall.camera)], wall.grant ? [wall.grant] : []);
        const [camera] = view.cameras;
        if (!wall.owner) {
            delete camera.notes;
            for (const key of ['familiar_faces', 'vision_library_id', 'region', 'region_mode', 'quiet_hours']) delete camera[key];
        }
        return res.json({
            camera,
            owner: wall.owner,
            grant: view.grants[0] || null,
            frame_url: frameUrl(config, camera),
            photos: wall.photos,
        });
    });

    // ── F1: familiar faces ──────────────────────────────────
    // The owner's page talks to Cam; Cam passes the owner's own Network token to Vision and keeps no template or
    // crop here. A proxy refusal is Vision's own problem detail.
    async function familiarLibrary(req, res) {
        const row = await ownCamera(req, res);
        if (!row) return null;
        if (!row.vision_library_id) {
            problem(res, 409, 'cam.familiar_faces_off', 'Turn on Familiar faces for this camera first.');
            return null;
        }
        return { row, libraryId: row.vision_library_id, token: req.principal.token };
    }

    r.get('/cameras/:id/familiar-faces', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        const presence = await cameras.presenceOf(req.principal.subject);
        let library = null;
        if (row.vision_library_id) {
            try { library = await upstreams.vision.getLibrary({ token: req.principal.token, libraryId: row.vision_library_id }); }
            catch (err) { if (!(err && err.status === 404)) return upstreamProblem(res, err); }
        }
        return res.json({
            camera_id: row.id,
            enabled: Boolean(row.familiar_faces),
            region: row.region,
            region_mode: row.region_mode,
            quiet_hours: row.quiet_hours,
            away: presence.state === 'away',
            library,
            people: library && Array.isArray(library.people) ? library.people : [],
        });
    });

    r.put('/cameras/:id/familiar-faces', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const allowed = ['enabled', 'region', 'quiet_hours', 'threshold'];
        const unknown = Object.keys(b).filter((k) => !allowed.includes(k));
        if (unknown.length) return invalid(res, `Unknown field: ${unknown[0]}`);
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return invalid(res, 'enabled must be true or false');
        let library = null;
        if (b.enabled === true) {
            try {
                if (!row.vision_library_id) {
                    library = await upstreams.vision.createLibrary({
                        token: req.principal.token, cameraIds: [row.id],
                        region: b.region == null || b.region === '' ? row.region : String(b.region).slice(0, 40),
                        threshold: b.threshold == null ? undefined : Number(b.threshold),
                    });
                } else if (b.region !== undefined || b.threshold !== undefined) {
                    library = await upstreams.vision.patchLibrary({
                        token: req.principal.token, libraryId: row.vision_library_id,
                        body: { ...(b.region === undefined ? {} : { region: String(b.region).slice(0, 40) }), ...(b.threshold === undefined ? {} : { threshold: Number(b.threshold) }) },
                    });
                }
            } catch (err) { return upstreamProblem(res, err); }
        }
        const out = await cameras.setFamiliarFaces(row.id, req.principal.subject, {
            enabled: b.enabled === undefined ? row.familiar_faces : b.enabled,
            libraryId: library ? library.id : undefined,
            region: library ? library.region : (b.region === undefined ? undefined : String(b.region).slice(0, 40)),
            regionMode: library ? library.region_mode : undefined,
            quietHours: b.quiet_hours,
        });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.json({
            camera_id: out.camera.id, enabled: out.camera.familiar_faces, region: out.camera.region,
            region_mode: out.camera.region_mode, quiet_hours: out.camera.quiet_hours, library,
        });
    });

    r.delete('/cameras/:id/familiar-faces', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        if (row.vision_library_id) {
            try { await upstreams.vision.deleteLibrary({ token: req.principal.token, libraryId: row.vision_library_id }); }
            catch (err) { if (!(err && err.status === 404)) return upstreamProblem(res, err); }
        }
        const out = await cameras.setFamiliarFaces(row.id, req.principal.subject, { enabled: false, libraryId: null });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.json({ deleted: true, camera_id: row.id });
    });

    r.post('/cameras/:id/familiar-faces/enroll', requirePerson, familiarBody, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const image = b.image == null ? '' : String(b.image);
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return invalid(res, 'image must be a JPEG, PNG or WebP data URL');
        const name = String(b.name == null ? '' : b.name).replace(/\s+/g, ' ').trim();
        if (!name || name.length > 80) return invalid(res, 'name is 1 to 80 characters of plain text');
        try {
            const out = await upstreams.vision.enroll({ token: got.token, libraryId: got.libraryId, image, name, subject: b.subject == null ? null : String(b.subject) });
            return res.status(201).json({ ...out, camera_id: got.row.id, library_id: got.libraryId });
        } catch (err) { return upstreamProblem(res, err); }
    });

    r.post('/cameras/:id/familiar-faces/match', requirePerson, familiarBody, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        const image = req.body && req.body.image == null ? '' : String(req.body.image);
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return invalid(res, 'image must be a JPEG, PNG or WebP data URL');
        try { return res.json(await upstreams.vision.match({ token: got.token, libraryId: got.libraryId, image })); }
        catch (err) { return upstreamProblem(res, err); }
    });

    r.get('/cameras/:id/familiar-faces/people', requirePerson, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        try { return res.json(await upstreams.vision.people({ token: got.token, libraryId: got.libraryId })); }
        catch (err) { return upstreamProblem(res, err); }
    });

    r.patch('/cameras/:id/familiar-faces/people/:personId', requirePerson, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const body = {};
        if (b.name !== undefined) body.name = String(b.name);
        if (b.muted !== undefined) body.muted = Boolean(b.muted);
        try { return res.json(await upstreams.vision.patchPerson({ token: got.token, libraryId: got.libraryId, personId: req.params.personId, body })); }
        catch (err) { return upstreamProblem(res, err); }
    });

    r.delete('/cameras/:id/familiar-faces/people/:personId', requirePerson, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        try { return res.json(await upstreams.vision.removePerson({ token: got.token, libraryId: got.libraryId, personId: req.params.personId })); }
        catch (err) { return upstreamProblem(res, err); }
    });

    r.post('/cameras/:id/familiar-faces/people/:personId/request', requirePerson, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        try { return res.json(await upstreams.vision.requestConsent({ token: got.token, libraryId: got.libraryId, personId: req.params.personId })); }
        catch (err) { return upstreamProblem(res, err); }
    });

    r.post('/cameras/:id/familiar-faces/consent-check', requirePerson, async (req, res) => {
        const got = await familiarLibrary(req, res);
        if (!got) return undefined;
        try { return res.json(await upstreams.vision.checkConsent({ token: got.token, libraryId: got.libraryId })); }
        catch (err) { return upstreamProblem(res, err); }
    });

    // ── F1: the event timeline ──────────────────────────────
    // A detection arrives with its own clip/still reference; a person may arrive with a face crop. Cam asks Vision
    // to match only this camera's library and keeps the event even when the match cannot run.
    r.post('/cameras/:id/events', requirePerson, eventBody, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        const out = await events.ingest({ owner: req.principal.subject, token: req.principal.token, camera: row, body: req.body || {} });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        res.set('Location', `/api/v1/events/${out.event.id}`);
        return res.status(201).json({ event: out.event, notification: out.notification });
    });

    r.get('/cameras/:id/events', requirePerson, async (req, res) => {
        const row = await ownCamera(req, res);
        if (!row) return undefined;
        const list = await cameras.eventsOf({
            owner: req.principal.subject, cameraId: row.id,
            limit: asInt(req.query.limit, 60), kind: req.query.kind ? String(req.query.kind) : null,
            since: req.query.since ? String(req.query.since) : null,
        });
        return res.json({ count: list.length, camera_id: row.id, events: list });
    });

    r.get('/events', requirePerson, async (req, res) => {
        const list = await cameras.eventsOf({
            owner: req.principal.subject, limit: asInt(req.query.limit, 60),
            kind: req.query.kind ? String(req.query.kind) : null, since: req.query.since ? String(req.query.since) : null,
        });
        return res.json({ count: list.length, events: list });
    });

    // A private link the owner shares; the token is returned once and only its sha256 is stored.
    r.post('/events/:id/share', requirePerson, async (req, res) => {
        const event = await cameras.eventById(String(req.params.id || ''), req.principal.subject);
        if (!event) return problem(res, 404, 'cam.not_found', 'No such event.');
        const purpose = req.body && req.body.purpose === 'police' ? 'police' : 'link';
        const days = Math.min(config.timeline.shareDays, Math.max(1, asInt(req.body && req.body.days, config.timeline.shareDays)));
        const token = crypto.randomBytes(24).toString('base64url');
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const expiresAt = new Date(s.now() + days * 86_400_000).toISOString();
        const out = await cameras.shareEvent({ eventId: event.id, owner: req.principal.subject, purpose, tokenHash, expiresAt });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        const base = String(config.baseUrl).replace(/\/+$/, '');
        return res.status(201).json({
            share: out.share, purpose, token,
            url: `${base}/e/${token}`,
            api_url: `${base}/api/v1/events/shared/${token}`,
            expires_at: expiresAt,
        });
    });

    r.get('/events/shared/:token', async (req, res) => {
        const raw = String(req.params.token || '');
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(raw)) return problem(res, 404, 'cam.not_found', 'No such shared event.');
        const got = await cameras.eventByShare(crypto.createHash('sha256').update(raw).digest('hex'));
        if (!got) return problem(res, 404, 'cam.not_found', 'No such shared event.');
        return res.json({ event: got.event, purpose: got.purpose, expires_at: got.expires_at });
    });

    r.get('/events/:id/export', requirePerson, async (req, res) => {
        const row = await cameras.eventById(String(req.params.id || ''), req.principal.subject);
        if (!row) return problem(res, 404, 'cam.not_found', 'No such event.');
        const camera = await cameras.cameraById(row.camera_id);
        const file = {
            kind: 'cam.event.police-export',
            version: 1,
            exported_at: new Date(s.now()).toISOString(),
            event: {
                id: row.id, kind: row.kind, at: row.at, title: row.title,
                person_name: row.person_name, known: row.known,
                still_url: row.still_url, clip: row.clip,
                time: row.at, place: row.location,
            },
            camera: camera ? { id: camera.id, name: camera.name } : { id: row.camera_id, name: null },
            note: 'This file records the event time and place and links to the still and the clip. The clip itself stays in the private reference.',
        };
        res.setHeader('Content-Disposition', `attachment; filename="cam-event-${row.id}.json"`);
        return res.type('application/json').send(JSON.stringify(file, null, 2));
    });

    r.post('/events/:id/police', requirePerson, async (req, res) => {
        const event = await cameras.eventById(String(req.params.id || ''), req.principal.subject);
        if (!event) return problem(res, 404, 'cam.not_found', 'No such event.');
        const base = String(config.baseUrl).replace(/\/+$/, '');
        return res.json({
            event_id: event.id,
            download_url: `${base}/api/v1/events/${event.id}/export`,
            purpose: 'police',
            time: event.at,
            place: event.location,
            clip: event.clip,
            still_url: event.still_url,
        });
    });

    r.get('/events/:id', requirePerson, async (req, res) => {
        const event = await cameras.eventById(String(req.params.id || ''), req.principal.subject);
        if (!event) return problem(res, 404, 'cam.not_found', 'No such event.');
        return res.json({ event });
    });

    r.patch('/events/:id', requirePerson, async (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const out = await cameras.annotateEvent(String(req.params.id || ''), req.principal.subject, {
            personName: b.person_name, personId: b.person_id, muted: b.muted,
        });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.json({ event: out.event });
    });

    // ── F1: away mode ───────────────────────────────────────
    r.get('/presence', requirePerson, async (req, res) => {
        const presence = await cameras.presenceOf(req.principal.subject);
        return res.json({ presence });
    });

    r.put('/presence', requirePerson, async (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const out = await cameras.setPresence(req.principal.subject, {
            state: b.state, source: b.source || 'browser', cameraId: b.camera_id == null || b.camera_id === '' ? null : String(b.camera_id),
        });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.json({ presence: out.presence });
    });

    // ── Viewer grants ───────────────────────────────────────
    r.get('/cameras/:id/grants', requirePerson, async (req, res) => {
        const out = await cameras.grantsOf(String(req.params.id || ''), req.principal.subject);
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        const view = await cameraView(upstreams, req.principal.subject, [], out.grants);
        return res.json({ count: out.grants.length, grants: view.grants });
    });

    r.post('/cameras/:id/grants', requirePerson, async (req, res) => {
        const camera = await ownCamera(req, res);
        if (!camera) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const viewer = await resolveViewer({ upstreams, body: b });
        if (!viewer.ok) return problem(res, viewer.status, viewer.code, viewer.message);
        const out = await cameras.grantCamera(camera.id, {
            owner: req.principal.subject, viewerSubject: viewer.subject, viewerUsername: viewer.username,
            days: b.days == null || b.days === '' ? null : Number(b.days),
        });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        res.set('Location', `/api/v1/cameras/${camera.id}/grants`);
        return res.status(out.changed ? 201 : 200).json({ ...out.grant, viewer_username: viewer.username });
    });

    r.delete('/cameras/:id/grants/:grantId', requirePerson, async (req, res) => {
        const camera = await ownCamera(req, res);
        if (!camera) return undefined;
        const out = await cameras.revokeGrant(camera.id, String(req.params.grantId || ''), { owner: req.principal.subject });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        return res.json({ revoked: out.revoked, already: out.already, grant: out.grant });
    });

    // ── Photos: the raw picture is the body ─────────────────
    const rawBody = express.raw({ type: () => true, limit: config.photos.maxBytes + 1024 });
    r.post('/photos', requirePerson, (req, res, next) => {
        rawBody(req, res, (err) => {
            if (err && err.type === 'entity.too.large') return problem(res, 413, 'cam.too_large', `A photo can be up to ${Math.round(config.photos.maxBytes / 1024 / 1024)} MB.`);
            if (err) return next(err);
            return next();
        });
    }, async (req, res) => {
        const type = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
            return problem(res, 415, 'cam.not_an_image', 'Send the picture as the body, with an image/jpeg, image/png or image/webp Content-Type.');
        }
        const bytes = Buffer.isBuffer(req.body) ? req.body : null;
        if (!bytes || !bytes.length) return invalid(res, 'The picture is empty.');
        if (bytes.length > config.photos.maxBytes) return problem(res, 413, 'cam.too_large', `A photo can be up to ${Math.round(config.photos.maxBytes / 1024 / 1024)} MB.`);
        const filter = String(req.get('x-filter') || 'none').toLowerCase();
        if (!cameras.FILTERS.includes(filter)) return invalid(res, `X-Filter must be one of ${cameras.FILTERS.join(', ')}`);
        const caption = decoded(req, 'x-caption', 280);
        if (caption === null) return invalid(res, 'X-Caption must be URI-encoded text');
        const cameraId = String(req.get('x-camera') || '').trim() || null;
        const filename = decoded(req, 'x-filename', 200) || `cam-${Date.now()}.jpg`;
        let stored;
        try {
            stored = await upstreams.picsUpload({
                token: req.principal.token, bytes, contentType: type,
                title: caption || 'A photo on OpenVibe.Cam', filename,
            });
        } catch (err) { return upstreamProblem(res, err); }
        const out = await cameras.createPhoto({
            subject: req.principal.subject, cameraId, filter, caption: caption || null, pics: stored,
        });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        res.set('Location', `/api/v1/photos/${out.photo.id}`);
        return res.status(201).json(out.photo);
    });

    r.get('/photos', requirePerson, async (req, res) => {
        const photos = await cameras.photosOf(req.principal.subject, { limit: asInt(req.query.limit, 60) });
        return res.json({ count: photos.length, photos });
    });

    r.get('/photos/:id', requirePerson, async (req, res) => {
        const photo = await cameras.photoById(String(req.params.id || ''));
        if (!photo || photo.subject !== req.principal.subject) return problem(res, 404, 'cam.not_found', 'No such photo.');
        return res.json(photo);
    });

    // ── Who is live: the camera app's Live mode picks a stream from this ─────────────────────────
    let liveCache = { at: 0, streams: null };
    r.get('/live', async (req, res) => {
        if (!liveCache.streams || Date.now() - liveCache.at > 15000) {
            try { liveCache = { at: Date.now(), streams: await upstreams.liveNow() }; } catch (err) { return upstreamProblem(res, err); }
        }
        res.set('Cache-Control', 'public, max-age=15');
        return res.json({ count: liveCache.streams.length, streams: liveCache.streams });
    });

    // ── Stills: the Live cam button ─────────────────────────
    r.post('/stills', requirePerson, async (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        let slot = String(b.slot == null ? '' : b.slot);
        if (!cameras.SLOT_RE.test(slot)) return invalid(res, 'slot must be a Live slot id, slug or @username');
        const w = b.w == null || b.w === '' ? config.stills.defaultWidth : Number(b.w);
        if (!Number.isFinite(w) || w < 160 || w > 1920) return invalid(res, 'w must be from 160 to 1920');
        const streamId = b.stream_id == null || b.stream_id === '' ? null : Number(b.stream_id);
        if (streamId != null && (!Number.isSafeInteger(streamId) || streamId <= 0)) return invalid(res, 'stream_id must be a positive whole number');
        const visibility = b.visibility == null || b.visibility === '' ? 'unlisted' : String(b.visibility);
        if (!cameras.STILL_VISIBILITIES.includes(visibility)) return invalid(res, `visibility must be one of ${cameras.STILL_VISIBILITIES.join(', ')}`);
        const caption = b.caption == null ? '' : String(b.caption);

        // Existing Live buttons can still name a public channel instead of a numeric slot.
        // Resolve it now and pin the frame to a verified slot, not to a reusable username.
        if (slot.startsWith('@')) {
            const person = await upstreams.resolveUsername(slot.slice(1));
            if (!person.ok) return problem(res, person.code === 'unavailable' ? 503 : 404, 'cam.channel_unavailable', 'No current Live channel could be confirmed.');
            try {
                const channel = await upstreams.channelSlots(person.subject);
                let selected = channel?.active;
                if (streamId) {
                    const stream = await upstreams.liveStream(streamId);
                    selected = stream?.creator_subject_id === person.subject && Number(stream.id) === streamId && stream.is_live
                        && channel?.slots.some((x) => x.id === Number(stream.managed_stream_id)) ? String(stream.managed_stream_id) : null;
                }
                if (!selected) return problem(res, 404, 'cam.stream_offline', 'That channel has no matching live slot.');
                slot = selected;
            } catch (err) { return upstreamProblem(res, err); }
        }
        let frame;
        try { frame = await upstreams.liveFrame({ slot, w: Math.round(w), maxBytes: config.stills.maxBytes }); } catch (err) { return upstreamProblem(res, err); }
        if (!frame.ok) {
            if (frame.code === 'offline') return problem(res, 404, 'cam.stream_offline', 'That slot is offline right now.');
            if (frame.code === 'busy') return problem(res, 429, 'cam.frame_busy', 'OpenVibe.Media is busy grabbing that frame; try again in a second.');
            if (frame.code === 'too_large') return problem(res, 413, 'cam.too_large', 'That frame is too large to save.');
            return problem(res, 502, 'cam.frame_unavailable', 'OpenVibe.Media did not return a JPEG frame.');
        }
        let stored;
        try {
            stored = await upstreams.picsUpload({
                token: req.principal.token, bytes: frame.bytes, contentType: 'image/jpeg',
                title: caption || `A still from ${slot}`, filename: `still-${slot.replace(/[^A-Za-z0-9_.-]/g, '')}-${Date.now()}.jpg`,
            });
        } catch (err) { return upstreamProblem(res, err); }
        const out = await cameras.createStill({
            subject: req.principal.subject, streamId, slot, caption, visibility, pics: stored,
        });
        if (!out.ok) return problem(res, out.status, out.code, out.message);
        const shareUrl = `${String(config.baseUrl).replace(/\/+$/, '')}/s/${out.still.id}`;
        const text = (out.still.caption ? `${out.still.caption} — ${shareUrl}` : `A still from ${out.still.slot}: ${shareUrl}`).slice(0, 500);
        res.set('Location', `/api/v1/stills/${out.still.id}`);
        return res.status(201).json({
            still: out.still,
            frame_url: `${String(config.upstreams.media).replace(/\/+$/, '')}/live/${encodeURIComponent(slot)}/frame.jpg?w=${Math.round(w)}`,
            share: { url: shareUrl, caption: out.still.caption, text },
        });
    });

    r.get('/stills', requirePerson, async (req, res) => {
        const stills = await cameras.stillsOf(req.principal.subject, { limit: asInt(req.query.limit, 60) });
        return res.json({ count: stills.length, stills });
    });

    r.get('/stills/:id', async (req, res) => {
        const still = await cameras.stillById(String(req.params.id || ''));
        if (!still) return problem(res, 404, 'cam.not_found', 'No such still.');
        const mine = req.principal.kind === 'user' && req.principal.subject === still.subject;
        if (still.visibility !== 'unlisted' && !mine) return problem(res, 404, 'cam.not_found', 'No such still.');
        const out = { ...still, mine };
        if (!mine) delete out.subject;
        return res.json(out);
    });

    return r;
}

module.exports = { createApi };
