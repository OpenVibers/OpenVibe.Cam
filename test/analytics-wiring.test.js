'use strict';
// Cam's request analytics is the SDK's forService (its own long test lives in OpenVibe.SDK); this checks Cam's wiring:
// off in a drill, labels carry Cam's mount prefixes, and the stop runs last in the close list.
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createLifecycle } = require('../server/index');

(async () => {
    const batches = [];
    const ingest = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => { batches.push(JSON.parse(Buffer.concat(chunks).toString())); res.writeHead(202); res.end(); });
    });
    await new Promise((r) => ingest.listen(0, '127.0.0.1', r));
    process.env.ANALYTICS_INGEST_URL = `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`;
    process.env.ANALYTICS_VISITOR_KEY = Buffer.alloc(32, 7).toString('base64url');

    await check('a restore drill counts nothing', async () => {
        const t = await boot();
        try { assert.strictEqual(t.ctx.traffic, null); } finally { await t.close(); }
    });

    await check('requests are counted with the mount prefix, and the stop is the last close step', async () => {
        const t = await boot({ env: { CAM_DRILL: null } });
        try {
            assert.ok(t.ctx.traffic, 'configured: mounted');
            const headers = { 'x-forwarded-for': '203.0.113.9' };
            assert.strictEqual((await t.get('/api/v1/ping', { headers })).status, 200);
            assert.strictEqual((await t.get('/auth/me', { headers })).status, 200);
            const order = [];
            const ctx = { keys: { client: { stop() {} } }, s: { close: () => order.push('store') }, traffic: { stop: () => order.push('traffic') } };
            await createLifecycle({ ctx, exit() {}, signals: false, extra: [() => order.push('extra')] }).stop();
            assert.deepStrictEqual(order, ['store', 'extra', 'traffic']);
            await t.ctx.traffic.stop();
            const events = batches.flatMap((b) => b.events);
            const routes = events.map((e) => e.route);
            assert.ok(routes.includes('/api/v1/ping'), routes.join(','));
            assert.ok(routes.includes('/auth/me'), routes.join(','));
            assert.ok(events.every((e) => e.site === 'openvibe.cam' && e.account === null));
            assert.ok(!JSON.stringify(batches).includes('203.0.113.9'), 'the raw address is never sent');
        } finally { await t.close(); }
    });

    await new Promise((r) => ingest.close(r));
    done();
})();
