'use strict';

/**
 * Pairing and sharing, shared by the JSON API and the plain forms so the two cannot drift.
 *
 *   pairCamera({ cameras, upstreams, principal, body })
 *       Validates a camera. Its Live slot must be one of the caller's own: the form offers only those, by number; the
 *       API also takes the caller's own slug, @their own name, or a stream id on their channel (that stream's slot).
 *       The slot is stored by number, because a slug like "irl" is unique only within a channel (Media answers a bare
 *       slug with whichever live slot it finds first) and a stream id is one broadcast, new each time they go live.
 *
 *   ownSlot({ upstreams, principal, slot })
 *       The caller's own slot for what was sent, or a refusal (403 cam.not_your_slot). Used by pairing and by edits.
 *
 *   resolveViewer({ upstreams, body })
 *       A viewer is a canonical subject, or an @username resolved through Network (identity.subject.resolve) with
 *       Cam's service token. A grant is never made against a name Cam did not resolve.
 *
 * A refusal is { ok: false, status, code, message } and the caller turns it into problem+json or a page message.
 */
const { toSubject } = require('./store');

const refusal = (status, code, message) => ({ ok: false, status, code, message });

async function pairCamera({ cameras, upstreams, principal, body }) {
    const b = body && typeof body === 'object' ? body : {};
    const streamId = b.stream_id == null || b.stream_id === '' ? null : Number(b.stream_id);
    let slot = b.slot == null || b.slot === '' ? null : String(b.slot).trim();
    let ownerUsername = principal.username || null;

    if (streamId != null) {
        if (!Number.isInteger(streamId) || streamId <= 0) return refusal(400, 'cam.invalid', 'stream_id must be a positive whole number');
        let stream;
        try { stream = await upstreams.liveStream(streamId); } catch (err) {
            return { ok: false, status: err.status || 502, code: err.code || 'cam.live.unavailable', message: err.message || 'OpenVibe.Live did not answer' };
        }
        if (!stream) return refusal(404, 'cam.stream_not_found', 'No such live stream.');
        const channelName = String((stream.channel && stream.channel.username) || stream.username || '');
        if (!principal.username || channelName.toLowerCase() !== String(principal.username).toLowerCase()) {
            return refusal(403, 'cam.not_your_stream', 'That Live stream is not on your channel.');
        }
        ownerUsername = channelName || ownerUsername;
        if (!slot && stream.managed_stream_id != null) slot = String(stream.managed_stream_id);
    }
    if (slot) {
        const own = await ownSlot({ upstreams, principal, slot });
        if (!own.ok) return own;
        slot = own.slot;
    }

    return await cameras.createCamera({
        owner: principal.subject, ownerUsername, name: b.name, source: b.source || 'phone',
        streamId, slot, notes: b.notes,
    });
}

/**
 * The caller's own Live slot for what was sent: a slot number, a slug of theirs, or @their own name (Media answers that
 * with their own live slot). Stored as the number, except @name. Anything else is refused: a camera never shows another
 * person's stream.
 */
async function ownSlot({ upstreams, principal, slot }) {
    const sel = String(slot == null ? '' : slot).trim();
    if (!sel) return { ok: true, slot: null };
    const me = String(principal && principal.username || '');
    const notYours = () => refusal(403, 'cam.not_your_slot', 'That Live stream is not on your channel.');
    if (!me) return notYours();
    if (sel.startsWith('@')) return sel.slice(1).toLowerCase() === me.toLowerCase() ? { ok: true, slot: `@${me}` } : notYours();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(sel)) return refusal(400, 'cam.invalid', 'slot must be one of your Live streams', 'slot');
    let slots;
    try { slots = await upstreams.channelSlots(me); } catch (err) {
        return { ok: false, status: 503, code: err.code || 'cam.live.unavailable', message: 'OpenVibe.Live did not answer, so your streams could not be checked. Try again in a minute.' };
    }
    const hit = /^\d+$/.test(sel)
        ? slots.find((x) => x.id === Number(sel))
        : slots.find((x) => x.slug && x.slug.toLowerCase() === sel.toLowerCase());
    return hit ? { ok: true, slot: String(hit.id) } : notYours();
}

async function resolveViewer({ upstreams, body }) {
    const b = body && typeof body === 'object' ? body : {};
    let subject = b.viewer_subject == null || b.viewer_subject === '' ? null : toSubject(b.viewer_subject);
    let username = b.viewer_username == null || b.viewer_username === '' ? null : String(b.viewer_username).trim().replace(/^@/, '');
    if (subject) return { ok: true, subject, username };
    if (!username) return refusal(400, 'cam.invalid', 'viewer_username or viewer_subject is required');
    const got = await upstreams.resolveUsername(username);
    if (!got.ok) {
        if (got.code === 'invalid') return refusal(400, 'cam.invalid', 'viewer_username is not a Network username');
        if (got.code === 'not_found') return refusal(404, 'cam.viewer_not_found', 'Nobody holds that OpenVibe username.');
        return refusal(503, 'cam.identity_unavailable', 'OpenVibe.Network could not resolve that username just now; send viewer_subject instead.');
    }
    return { ok: true, subject: got.subject, username: got.username || username };
}

module.exports = { pairCamera, ownSlot, resolveViewer, refusal };
