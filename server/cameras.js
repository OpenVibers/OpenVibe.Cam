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
    let slot = b.slot == null || b.slot === '' ? null : String(b.slot);

    if (streamId != null) {
        if (!Number.isSafeInteger(streamId) || streamId <= 0) return refusal(400, 'cam.invalid', 'stream_id must be a positive whole number');
        let stream;
        try { stream = await upstreams.liveStream(streamId); } catch (err) {
            return { ok: false, status: err.status || 502, code: err.code || 'cam.live.unavailable', message: err.message || 'OpenVibe.Live did not answer' };
        }
        if (!stream) return refusal(404, 'cam.stream_not_found', 'No such live stream.');
        if (!toSubject(principal.subject) || stream.creator_subject_id !== principal.subject || Number(stream.id) !== streamId) {
            return refusal(403, 'cam.not_your_stream', 'That Live stream is not on your channel.');
        }
        if (!slot && stream.managed_stream_id != null) slot = String(stream.managed_stream_id);
    }
    if (slot) {
        const own = await ownSlot({ upstreams, principal, slot });
        if (!own.ok) return own;
        slot = own.slot;
    }

    return await cameras.createCamera({
        owner: principal.subject, name: b.name, source: b.source || 'phone',
        streamId, slot, notes: b.notes,
    });
}

/** Verify through Live by subject, never by comparing a channel with an old session claim. */
async function ownSlot({ upstreams, principal, slot }) {
    const sel = String(slot == null ? '' : slot);
    if (!sel) return { ok: true, slot: null };
    const owner = toSubject(principal?.subject);
    const notYours = () => refusal(403, 'cam.not_your_slot', 'That Live stream is not on your channel.');
    if (!owner) return notYours();
    if (sel.startsWith('@')) {
        if (!/^@[a-zA-Z0-9_.-]{1,40}$/.test(sel)) return notYours();
        const who = await upstreams.resolveUsername(sel.slice(1));
        if (!who.ok || who.subject !== owner) return notYours();
        // The marker exceeds the name grammar's maximum. It cannot be an account even if
        // an older instance reads it. Existing @name rows work identically.
        return { ok: true, slot: '@dynamic-live-slot-resolved-only-by-camera-owner-subject' };
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(sel)) return refusal(400, 'cam.invalid', 'slot must be one of your Live streams');
    let channel;
    try { channel = await upstreams.channelSlots(owner); } catch (err) {
        return refusal(503, err.code || 'cam.live.unavailable', 'OpenVibe.Live did not answer, so your streams could not be checked. Try again in a minute.');
    }
    const hit = channel && (/^\d+$/.test(sel)
        ? channel.slots.find((x) => x.id === Number(sel))
        : channel.slots.find((x) => x.slug && x.slug.toLowerCase() === sel.toLowerCase()));
    return hit ? { ok: true, slot: String(hit.id) } : notYours();
}

/**
 * A single label batch per view, and (only when needed) one Live read per owner.
 * The raw camera slot never supplies a name to Media. A missing subject, an outage,
 * or a disconnected channel yields no dynamic frame, not a lookup of the old name.
 */
async function cameraView(upstreams, owner, rows, grants = [], picker = false) {
    const [labels, channel] = await Promise.all([
        upstreams.labels([owner, ...grants.map((g) => g.viewer_subject)]),
        picker || rows.some((r) => r.slot_mode === 'live') ? upstreams.channelSlots(owner).catch(() => null) : null,
    ]);
    const username = labels.get(owner) || null;
    return {
        username, slots: channel?.slots || null,
        cameras: rows.map((row) => ({
            ...row, owner_username: username,
            slot: row.slot_mode === 'live' ? channel?.active || null : row.slot,
        })),
        grants: grants.map((g) => ({ ...g, viewer_username: labels.get(g.viewer_subject) || null })),
    };
}

async function resolveViewer({ upstreams, body }) {
    const b = body && typeof body === 'object' ? body : {};
    const explicit = b.viewer_subject != null && b.viewer_subject !== '';
    const subject = explicit ? toSubject(b.viewer_subject) : null;
    if (explicit && !subject) return refusal(400, 'cam.invalid', 'viewer_subject must be a user ID');
    if (b.viewer_username != null && typeof b.viewer_username !== 'string') return refusal(400, 'cam.invalid', 'viewer_username must be text');
    const username = typeof b.viewer_username === 'string' ? b.viewer_username : '';
    if (subject && !username) return { ok: true, subject, username: null };
    if (username && !/^@?[A-Za-z0-9_.-]{1,40}$/.test(username)) return refusal(400, 'cam.invalid', 'viewer_username is not a Network username');
    if (!username) return refusal(400, 'cam.invalid', 'viewer_username or viewer_subject is required');
    const got = await upstreams.resolveUsername(username);
    if (!got.ok) {
        if (got.code === 'invalid') return refusal(400, 'cam.invalid', 'viewer_username is not a Network username');
        if (got.code === 'not_found') return refusal(404, 'cam.viewer_not_found', 'Nobody holds that OpenVibe username.');
        return refusal(503, 'cam.identity_unavailable', 'OpenVibe.Network could not resolve that username just now; send viewer_subject instead.');
    }
    if (subject && got.subject !== subject) return refusal(409, 'cam.viewer_changed', 'The username no longer identifies this viewer. Confirm the recipient.');
    return { ok: true, subject: got.subject, username: got.display_name || got.username };
}

module.exports = { pairCamera, ownSlot, resolveViewer, cameraView, refusal };
