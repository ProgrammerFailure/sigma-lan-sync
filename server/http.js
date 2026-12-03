// The two ways the server half talks: to its own Σ over the public HTTP API (so every write it makes is a
// write like the app's own: guarded, reported on the change feed, seen by every open tab), and to a paired
// device's server half with signed requests.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { signHeaders } from './crypto.js';

const EXT_ROOT = '/api/ext/lan-sync';

const bareIp = (ip) => String(ip || '').replace(/^::ffff:/, '');
const hostPart = (ip) => (ip.includes(':') ? `[${ip}]` : ip);

/** This server's own address, as the request reached it. */
export function localBase(req) {
    return `http://${hostPart(bareIp(req.socket.localAddress) || '127.0.0.1')}:${req.socket.localPort}`;
}

/** The address a request came from, without its IPv4-in-IPv6 prefix. */
export const remoteIp = (req) => bareIp(req.socket.remoteAddress);

/** The address the server listens on, and whether only this machine can reach it. */
export function listenInfo(req) {
    const address = req.socket.server?.address?.();
    const host = typeof address === 'object' && address ? bareIp(address.address) : '';
    return { host, loopbackOnly: host === '127.0.0.1' || host === '::1' || host === 'localhost' };
}

// 100.64.0.0/10 is the shared range Tailscale and other overlay networks hand out
const isOverlay = (ip) => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

// adapters that carry no home network: virtual switches, game LANs, VPNs a phone is not on
const VIRTUAL_IFACE = /vethernet|hyper-?v|wsl|virtualbox|vmware|vbox|docker|loopback|xlink|radmin|hamachi|zerotier|\btap\b|\btun\b|vpn|bluetooth/i;
const PHYSICAL_IFACE = /wi-?fi|wlan|wireless|^en\d|^eth\d|^ethernet/i;

/**
 * The IPv4 addresses another device may reach this one by, the likeliest first: a real Wi-Fi or Ethernet
 * adapter's home address, then other private ones, then an overlay network (Tailscale), virtual adapters last.
 */
export function reachableAddresses(port) {
    const out = [];
    for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs || []) {
            if (a.family !== 'IPv4' || a.internal) continue;
            if (a.address.startsWith('169.254.')) continue;
            const kind = isOverlay(a.address) ? 'overlay' : VIRTUAL_IFACE.test(iface) ? 'virtual' : isPrivate(a.address) ? 'lan' : 'other';
            let score = { lan: 0, overlay: 20, other: 30, virtual: 40 }[kind];
            if (kind === 'lan') score += (PHYSICAL_IFACE.test(iface) ? 0 : 5) + (a.address.startsWith('192.168.') ? 0 : 1);
            out.push({ address: `${a.address}:${port}`, ip: a.address, iface, kind, score });
        }
    }
    return out.sort((x, y) => x.score - y.score).map(({ score, ...a }) => a);
}

async function errorOf(resp) {
    const text = await resp.text().catch(() => '');
    let said = '';
    try { said = JSON.parse(text)?.error || ''; } catch { /* not JSON */ }
    const err = new Error(said || text.slice(0, 200) || `HTTP ${resp.status}`);
    err.status = resp.status;
    return err;
}

const withTimeout = (signal, ms) => (ms ? (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)) : signal);

/** A client for this server's own API, at the address the request reached it on. */
export function localClient(base) {
    const request = async (path, { method = 'GET', json, body, headers = {}, signal, ok = true } = {}) => {
        const init = { method, headers: { ...headers }, signal };
        if (json !== undefined) {
            init.body = JSON.stringify(json);
            init.headers['Content-Type'] = 'application/json';
        } else if (body !== undefined) {
            init.body = body;
            // a stream body is sent as it arrives
            if (typeof body?.getReader === 'function' || typeof body?.pipe === 'function') init.duplex = 'half';
        }
        const resp = await fetch(`${base}${path}`, init);
        if (ok && !resp.ok) throw await errorOf(resp);
        return resp;
    };
    return {
        base,
        request,
        json: async (path, opts) => (await request(path, opts)).json(),
    };
}

/** A client for a paired device's server half: every request signed with the pair's secret. */
export function peerClient({ address, deviceId, secret }) {
    const base = `http://${address}`;
    const sign = (method, full, bodyText) => {
        const headers = signHeaders({ deviceId, secret }, method, full, bodyText);
        if (method !== 'GET') headers['Content-Type'] = 'application/json';
        return headers;
    };
    const request = async (path, { method = 'GET', json, signal, timeout = 30_000, ok = true } = {}) => {
        const full = `${EXT_ROOT}${path}`;
        const bodyText = method === 'GET' ? '' : JSON.stringify(json ?? {});
        const headers = sign(method, full, bodyText);
        let resp;
        try {
            resp = await fetch(`${base}${full}`, { method, headers, body: method === 'GET' ? undefined : bodyText, signal: withTimeout(signal, timeout) });
        } catch (e) {
            if (signal?.aborted) throw e;
            throw new Error(`could not reach ${address}: ${e.cause?.code || e.message}`);
        }
        if (ok && !resp.ok) throw await errorOf(resp);
        return resp;
    };
    /**
     * Fetch a response body straight onto disk. Uses node:http rather than fetch because a snapshot of a large
     * library is prepared before the first byte is sent, and fetch's built-in 5 minute header timeout would give
     * up on it; this waits as long as the pair is alive and the caller's signal allows. `timeout` (ms, 0 = none)
     * adds a deadline; `compress` asks for gzip and transparently inflates it. The write is atomic: a temp file
     * is renamed onto `dst` only on success, and partial output is removed on error. `dst` itself is never
     * truncated before the response is complete. `onProgress({received,written,total,compressedTotal,encoded})`
     * is called as bytes arrive: `received` counts wire bytes, `written` counts bytes after inflation, and
     * `total` is the inflated size when the server named it (`x-snapshot-length`), else the wire size.
     */
    const download = async (routePath, { dst, method = 'POST', json, signal, timeout = 0, compress = false, onProgress } = {}) => {
        const full = `${EXT_ROOT}${routePath}`;
        const bodyText = method === 'GET' ? '' : JSON.stringify(json ?? {});
        const headers = sign(method, full, bodyText);
        if (method !== 'GET') headers['Content-Length'] = String(Buffer.byteLength(bodyText));
        // `Accept-Encoding` isn't part of the signed request; response framing isn't signed either
        if (compress) headers['Accept-Encoding'] = 'gzip';
        const url = new URL(base);
        const abortSignal = withTimeout(signal, timeout);
        const status = await new Promise((resolve, reject) => {
            let tmpDst = null;
            let settled = false;
            const cleanupTmp = () => {
                if (tmpDst) { try { fs.unlinkSync(tmpDst); } catch { /* ignore */ } tmpDst = null; }
            };
            const settleReject = (err) => {
                if (settled) return;
                settled = true;
                cleanupTmp();
                reject(err);
            };
            const req = http.request({
                hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
                port: url.port || 80,
                path: full,
                method,
                headers,
                signal: abortSignal,
            }, (resp) => {
                if (resp.statusCode < 200 || resp.statusCode >= 300) {
                    let text = '';
                    resp.setEncoding('utf8');
                    resp.on('data', (chunk) => { text += chunk; });
                    resp.on('error', settleReject);
                    resp.on('end', () => {
                        let said = '';
                        try { said = JSON.parse(text)?.error || ''; } catch { /* not JSON */ }
                        const err = new Error(said || text.slice(0, 200) || `HTTP ${resp.statusCode}`);
                        err.status = resp.statusCode;
                        settleReject(err);
                    });
                    return;
                }
                try {
                    fs.mkdirSync(path.dirname(dst), { recursive: true });
                    tmpDst = `${dst}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
                    const out = fs.createWriteStream(tmpDst);
                    const encoded = String(resp.headers['content-encoding'] || '').toLowerCase();
                    // `x-snapshot-length` is the uncompressed size the sender knows before it gzips
                    const wireTotal = Number(resp.headers['content-length']) || 0;
                    const fullTotal = Number(resp.headers['x-snapshot-length']) || 0;
                    let received = 0;
                    let written = 0;
                    const report = () => {
                        if (typeof onProgress !== 'function') return;
                        try {
                            onProgress({
                                received,
                                written,
                                total: encoded === 'gzip' ? fullTotal : wireTotal,
                                compressedTotal: encoded === 'gzip' ? wireTotal : 0,
                                encoded: encoded === 'gzip',
                            });
                        } catch { /* a progress listener must not break the transfer */ }
                    };
                    const countIn = new Transform({
                        transform(chunk, _encoding, done) { received += chunk.length; report(); done(null, chunk); },
                    });
                    const countOut = new Transform({
                        transform(chunk, _encoding, done) { written += chunk.length; report(); done(null, chunk); },
                    });
                    const streams = encoded === 'gzip'
                        ? [resp, countIn, createGunzip(), countOut, out]
                        : [resp, countIn, countOut, out];
                    pipeline(streams).then(() => {
                        if (settled) return;
                        try {
                            fs.renameSync(tmpDst, dst);
                            tmpDst = null;
                            settled = true;
                            resolve(resp.statusCode);
                        } catch (e) { settleReject(e); }
                    }, settleReject);
                } catch (e) { settleReject(e); }
            });
            req.on('error', (e) => {
                if (signal?.aborted || abortSignal.aborted) return settleReject(e);
                settleReject(new Error(`could not reach ${address}: ${e.code || e.message}`));
            });
            req.end(method === 'GET' ? undefined : bodyText);
        });
        return { status };
    };
    return {
        address,
        request,
        download,
        json: async (path, opts) => (await request(path, opts)).json(),
    };
}

/**
 * The first of these host:port addresses whose Σ answers, all asked at once (an unreachable one costs a timeout
 * only when nothing else answers). Answers null when none does.
 */
export async function firstReachable(addresses, { timeout = 3000, signal } = {}) {
    const race = new AbortController();
    const stop = signal ? AbortSignal.any([signal, race.signal]) : race.signal;
    try {
        return await Promise.any(addresses.map(async (address) => {
            const resp = await fetch(`http://${address}/api/health`, { signal: withTimeout(stop, timeout) });
            const body = resp.ok ? await resp.json().catch(() => null) : null;
            if (body?.name !== 'project-sigma') throw new Error('not a Project Σ');
            return address;
        }));
    } catch {
        return null;
    } finally {
        race.abort();
    }
}

/** An unsigned call to another device's pairing routes, which answer only to the pairing code. */
export async function pairingCall(address, path, json, { timeout = 5000, signal } = {}) {
    const resp = await fetch(`http://${address}${EXT_ROOT}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(json),
        signal: withTimeout(signal, timeout),
    });
    if (!resp.ok) throw await errorOf(resp);
    return resp.json();
}
