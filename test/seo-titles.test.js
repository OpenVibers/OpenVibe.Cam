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
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { renderPage } = require('../server/render/layout');
const { boot } = require('./helpers/boot');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.cam' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));
const HOME_TITLE = 'OpenVibe.Cam: Private Camera App, Photos & Viewer Grants';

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
            const run = async (command) => {
                const target = command.replaceAll('https://openvibe.cam', t.base);
                const urls = target.match(/https?:\/\/[^\s"'<>|;)]+/g) || [];
                assert.ok(urls.length > 0, 'recipe has a loopback target');
                for (const raw of urls) {
                    const u = new URL(raw);
                    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname), `loopback recipe target only: ${raw}`);
                }
                return (await execFileAsync('sh', ['-c', target], { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' })).stdout;
            };
            const openapiOut = await run(commands[0]);
            assert.ok(/^\d+$/.test(openapiOut.trim()), 'OpenAPI recipe prints a numeric path count');
            const releaseOut = JSON.parse(await run(commands[1]));
            assert.ok(releaseOut && typeof releaseOut.service === 'string' && typeof releaseOut.release === 'string', 'release recipe prints service and release');
            // Warm the HTML /developers cache first, then execute the advertised Markdown recipe: it uses the
            // verified /developers.md twin, so cached HTML cannot be returned. Reading the twin first also leaves the
            // HTML page HTML.
            const warmHtml = await t.get('/developers', { headers: { Accept: 'text/html' } });
            assert.strictEqual(warmHtml.status, 200);
            assert.match(warmHtml.headers.get('content-type') || '', /^text\/html/);
            const markdownOut = await run(commands[2]);
            assert.match(markdownOut, /^---\n[\s\S]*title:/, 'Markdown recipe returns Markdown after HTML was warmed');
            assert.ok(markdownOut.replace(/\n$/, '').split('\n').length <= 20, 'Markdown recipe pipes through head');
            assert.ok(!/<\/?(?:html|head|body)\b/i.test(markdownOut), 'Markdown recipe returns no HTML');
            const twin = await t.get('/developers.md');
            assert.strictEqual(twin.status, 200);
            assert.match(twin.text, /^---\n/, '/developers.md is Markdown');
            const htmlAgain = await t.get('/developers', { headers: { Accept: 'text/html' } });
            assert.strictEqual(htmlAgain.status, 200);
            assert.match(htmlAgain.headers.get('content-type') || '', /^text\/html/, 'HTML page stays HTML after the twin was read');
        } finally { await t.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
