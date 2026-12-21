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
const { renderPage } = require('../server/render/layout');
const { boot, check, done } = require('./helpers/boot');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.cam' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));
const HOME_TITLE = 'OpenVibe.Cam: Private Camera App, Photos & Viewer Grants';

(async () => {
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

    await check('llms-full home title matches the served home title, and the llms.txt recipes run both warm orders', async () => {
        const t = await boot();
        try {
            const full = await t.get('/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(full.text.includes(HOME_TITLE), 'llms-full home title matches the served title');
            assert.ok(!full.text.includes('OpenVibe.Cam home'), 'no bare home label in llms-full');
            const llms = await t.get('/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.text.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.cam/openapi.json" | jq '.paths | keys | length'`));
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.cam/release.json" | jq '{service, release}'`));
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.cam/developers.md" | head -20`));
            assert.ok(llms.text.indexOf('## Command line') < llms.text.indexOf('## Optional'), 'command line comes before Optional');

            const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms.text);
            assert.ok(block, 'llms.txt has a fenced shell block');
            const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
            assert.strictEqual(commands.length, 3, 'three curl recipes');

            // Verify the two JSON recipe endpoints with Node HTTP (no shell tools required).
            const openapi = await t.get('/openapi.json');
            assert.strictEqual(openapi.status, 200);
            const openapiDoc = JSON.parse(openapi.text);
            assert.ok(openapiDoc.paths && Object.keys(openapiDoc.paths).length > 0, 'OpenAPI recipe path count is positive');
            assert.ok(commands[0].includes('/openapi.json'), 'first recipe fetches the OpenAPI document');
            const release = await t.get('/release.json');
            assert.strictEqual(release.status, 200);
            const releaseDoc = JSON.parse(release.text);
            assert.ok(releaseDoc && typeof releaseDoc.service === 'string' && typeof releaseDoc.release === 'string', 'release recipe endpoints return service and release');
            assert.ok(commands[1].includes('/release.json'), 'second recipe fetches the release metadata');

            // Both cache orders: warm the HTML /developers page before reading /developers.md, then read the twin
            // first and confirm the HTML page still answers HTML. The recipe names the /developers.md twin.
            const warmHtml = await t.get('/developers', { headers: { Accept: 'text/html' } });
            assert.strictEqual(warmHtml.status, 200);
            assert.match(warmHtml.headers.get('content-type') || '', /^text\/html/);
            const twin = await t.get('/developers.md');
            assert.strictEqual(twin.status, 200);
            assert.match(twin.text, /^---\n[\s\S]*title:/, '/developers.md returns Markdown after HTML was warmed');
            assert.ok(twin.text.split('\n').slice(0, 20).join('\n').trim().length > 0, 'Markdown twin has content in the first 20 lines');
            assert.ok(!/<\/?(?:html|head|body)\b/i.test(twin.text), 'Markdown twin returns no HTML');
            assert.ok(twin.text.includes('OpenVibe.Cam'), 'Markdown twin is the developers page');
            const twinAgain = await t.get('/developers.md');
            assert.strictEqual(twinAgain.status, 200);
            assert.match(twinAgain.text, /^---\n/, '/developers.md stays Markdown on a second read');
            const htmlAgain = await t.get('/developers', { headers: { Accept: 'text/html' } });
            assert.strictEqual(htmlAgain.status, 200);
            assert.match(htmlAgain.headers.get('content-type') || '', /^text\/html/, 'HTML page stays HTML after the twin was read');
        } finally { await t.close(); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
