'use strict';
// Every kit Cam published stays at its own ?v= (12-11: Cam #295 changed cam-kit.js, and Video's Record and the SDK's
// ov.cam, which pinned the old sha384, could not open the camera):
//   - today's cam-kit.js is archived under its version (run scripts/archive-cam-kit.js after changing it);
//   - each archived file is named by its own hash;
//   - /embed/cam-kit.js?v=<an archived version> answers that file, immutable and cross-origin; another ?v= answers
//     today's kit as before.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const kits = path.join(root, 'public', 'embed', 'kits');
const versionOf = (data) => crypto.createHash('sha384').update(data).digest('base64').slice(0, 12);
const safe = (v) => v.replace(/\+/g, '-').replace(/\//g, '_');

const current = fs.readFileSync(path.join(root, 'public', 'embed', 'cam-kit.js'));
const v = versionOf(current);
assert.ok(fs.existsSync(path.join(kits, `cam-kit.${safe(v)}.js`)), `today's cam-kit.js (v=${v}) is not archived: run node scripts/archive-cam-kit.js, then give the sites that pin it the new pin it prints`);
for (const f of fs.readdirSync(kits)) {
    const m = /^cam-kit\.([A-Za-z0-9_-]{12})\.js$/.exec(f);
    assert.ok(m, `${f}: kits/ holds only cam-kit.<version>.js`);
    assert.strictEqual(safe(versionOf(fs.readFileSync(path.join(kits, f)))), m[1], `${f} is named by its own hash`);
}
assert.ok(fs.existsSync(path.join(kits, 'cam-kit.6D72Zg6MS9RC.js')), 'the kit Record and ov.cam pinned until 12-11 stays');

const src = fs.readFileSync(path.join(root, 'server', 'app.js'), 'utf8');
assert.match(src, /app\.get\('\/embed\/cam-kit\.js'/, 'the versioned kit route');
assert.match(src, /immutable/);
console.log(`cam-kit-versions: today's kit (v=${v}) and every published one stay at their own version`);

// Over HTTP: an archived version answers its own bytes, immutable and cross-origin; another answers today's kit.
const { boot, check, done } = require('./helpers/boot');
(async () => {
    const t = await boot({});
    await check('over HTTP, a pinned version answers its own bytes; another answers today\'s kit', async () => {
        const old = fs.readFileSync(path.join(kits, 'cam-kit.6D72Zg6MS9RC.js'));
        const r = await t.get('/embed/cam-kit.js?v=6D72Zg6MS9RC');
        assert.strictEqual(r.status, 200);
        assert.ok(Buffer.from(r.buffer).equals(old), 'the pinned bytes, so the pinned sha384 matches');
        assert.match(r.headers.get('cache-control'), /immutable/);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        const today = await t.get('/embed/cam-kit.js?v=notakeptone1');
        assert.ok(Buffer.from(today.buffer).equals(current), "a version not kept: today's kit");
        const bad = await t.get('/embed/cam-kit.js?v=..%2F..%2Fxxxxx');
        assert.ok(Buffer.from(bad.buffer).equals(current), 'never a path outside kits/');
    });
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
