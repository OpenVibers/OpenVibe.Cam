'use strict';
/**
 * Searched titles (M6-1): the home/fallback title names what people search for (private camera app,
 * photos, viewer grants) instead of the 76-char slogan that clips at the 60-char budget; the fallback
 * description leads with those words under the cap; llms-full home title matches the served home title.
 * Per-camera and still titles are user content and unchanged.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes } = require('../server/http/discovery');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.cam' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));
const HOME_TITLE = 'OpenVibe.Cam: Private Camera App, Photos & Viewer Grants';

function get(server, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

(async () => {
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
    };

    await check('the home fallback title and description carry the searched camera words', () => {
        const html = page({});
        assert.strictEqual(titleOf(html), HOME_TITLE);
        assert.ok(titleOf(html).length <= 60, `home title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
        const desc = metaOf(html, 'description');
        assert.ok(desc.startsWith('Private camera app: photos with on-device filters'), desc);
        assert.ok(desc.length <= 160, `fallback description too long (${desc.length})`);
    });

    await check('a short title still carries the site suffix', () => {
        const html = page({ title: 'The camera app', path: '/app' });
        assert.strictEqual(titleOf(html), 'The camera app · OpenVibe.Cam');
    });

    const LONG_CAMERA = 'Front door camera over the porch and driveway';
    assert.ok(LONG_CAMERA.length > 43 && LONG_CAMERA.length + ' · OpenVibe.Cam'.length <= 60, `fixture camera name ${LONG_CAMERA.length} chars: name plus suffix just fits`);
    await check('a long camera title keeps its full name with the suffix intact', () => {
        const html = page({ title: LONG_CAMERA, path: '/cams/x' });
        assert.strictEqual(titleOf(html), `${LONG_CAMERA} · OpenVibe.Cam`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.ok(titleOf(html).length <= 60, 'long title within 60 chars');
    });

    await check('llms-full home title matches the served home title', async () => {
        const app = express();
        app.use(createDiscoveryRoutes({ config }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const full = await get(server, '/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(full.body.includes(HOME_TITLE), 'llms-full home title matches the served title');
            assert.ok(!full.body.includes('OpenVibe.Cam home'), 'no bare home label in llms-full');
            const llms = await get(server, '/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.body.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.body.includes(`curl -fsS "https://openvibe.cam/openapi.json" | jq '.paths | keys | length'`));
            assert.ok(llms.body.includes(`curl -fsS "https://openvibe.cam/release.json" | jq '{service, release}'`));
            assert.ok(llms.body.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.cam/developers" | head -20`));
            assert.ok(llms.body.indexOf('## Command line') < llms.body.indexOf('## Optional'), 'command line comes before Optional');
        } finally { server.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
