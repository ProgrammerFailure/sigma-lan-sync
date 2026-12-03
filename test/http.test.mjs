import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { firstReachable, peerClient } from '../server/http.js';

function fakeSigma(name = 'project-sigma') {
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(req.url === '/api/health' ? { ok: true, name } : {}));
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('a dead address listed first does not hold up the one that answers', async () => {
    const sigma = await fakeSigma();
    const good = `127.0.0.1:${sigma.address().port}`;
    // 10.255.255.1 is unroutable here: a sequential try would wait out its whole timeout
    const started = Date.now();
    const found = await firstReachable(['10.255.255.1:7788', good], { timeout: 3000 });
    sigma.close();
    assert.equal(found, good);
    assert.ok(Date.now() - started < 1500, `answered in ${Date.now() - started}ms`);
});

test('a server that is not Project Σ is passed over, and none answering is null', async () => {
    const other = await fakeSigma('something-else');
    const found = await firstReachable([`127.0.0.1:${other.address().port}`], { timeout: 1000 });
    other.close();
    assert.equal(found, null);
});

test('download reports gzip wire bytes, inflated bytes, and the named plain size', async () => {
    const body = Buffer.from('x'.repeat(200_000));
    const gz = zlib.gzipSync(body);
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/x-sqlite3');
        res.setHeader('Content-Encoding', 'gzip');
        // the sender knows the plain size even though gzip has no Content-Length
        res.setHeader('X-Snapshot-Length', String(body.length));
        res.end(gz);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const dst = path.join(os.tmpdir(), `sigma-progress-${process.pid}-${Date.now()}.bin`);
    const seen = [];
    try {
        const peer = peerClient({ address: `127.0.0.1:${server.address().port}`, deviceId: 'a', secret: 'b' });
        const out = await peer.download('/peer/db-snapshot', {
            dst,
            json: {},
            compress: true,
            onProgress: p => seen.push(p),
        });
        assert.equal(out.status, 200);
        assert.deepEqual(fs.readFileSync(dst), body);
        assert.ok(seen.length > 0, 'progress was reported');
        const last = seen.at(-1);
        assert.equal(last.total, body.length);
        assert.equal(last.written, body.length);
        assert.equal(last.encoded, true);
        assert.ok(last.received > 0 && last.received <= gz.length);
    } finally {
        try { fs.unlinkSync(dst); } catch { /* ignore */ }
        server.close();
    }
});
