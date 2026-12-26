// ============================================================================
//  Ведьмак: Старый мир — LAN game server (Node >= 18, zero dependencies)
// ----------------------------------------------------------------------------
//  * serves the client (witcher/client), the engine (witcher/shared), Babylon (../libs)
//    and the miniatures (Witcher/**/*.obj -> compact decimated meshes at /models/…);
//  * the table itself (lobby, seats, bots, undo) is room.mjs, shared with cloud/;
//  * hand-rolled WebSocket (RFC 6455);
//  * authoritative rules: the full state lives only here, every seat gets its own view;
//  * undo (snapshots), save/load (witcher/saves), reconnect by token, bots.
//
//    node witcher/server.mjs            -> port 8095 (or the next free one)
//    node witcher/server.mjs --port=N
// ============================================================================
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MODEL_TRIS, modelJson, artIndex, indexHtml } from './site.mjs';
import { createRoom } from './room.mjs';
import { writeScenarios, SCENARIO_NAMES } from './tools/scenarios.mjs';

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SAVES = path.join(HERE, 'saves');
const argPort = process.argv.find(a => /^--port=\d+$/.test(a));
const PORT_BASE = argPort ? Number(argPort.split('=')[1]) : 8095;
const BOT_DELAY = Number(process.env.WITCHER_BOT_DELAY ?? 650);

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

// ---------------------------------------------------------------------------------------------
// Build stamp: a tab that survived a restart compares it and reloads itself.
// ---------------------------------------------------------------------------------------------
function buildStamp() {
    const h = crypto.createHash('sha1');
    const walk = (dir) => {
        let list = [];
        try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of list.sort((a, b) => a.name.localeCompare(b.name))) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (/\.(js|mjs|css|html)$/.test(e.name)) { const st = fs.statSync(p); h.update(p + st.size + Math.round(st.mtimeMs)); }
        }
    };
    walk(path.join(HERE, 'client')); walk(path.join(HERE, 'shared'));
    return h.digest('hex').slice(0, 10);
}
const BUILD = buildStamp();

// ---------------------------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------------------------
function serve(req, res) {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/' || p === '/index.html') { res.writeHead(302, { Location: '/client/' }); res.end(); return; }
    if (p === '/client' || p === '/client/') p = '/client/index.html';
    if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (p === '/art-index.json') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(artIndex()));
        return;
    }
    let m;
    if ((m = /^\/models\/([A-Za-z0-9-]+)\.json$/.exec(p))) {
        const q = Number(new URL(req.url, 'http://x').searchParams.get('tris')) || MODEL_TRIS;
        const j = modelJson(m[1], Math.max(500, Math.min(60000, q)));
        if (!j) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'max-age=3600' });
        res.end(j);
        return;
    }
    const root = p.startsWith('/client/') ? path.join(HERE, 'client')
        : p.startsWith('/shared/') ? path.join(HERE, 'shared')
        : p.startsWith('/libs/') ? path.join(REPO, 'libs') : null;
    if (!root) { res.writeHead(403); res.end(); return; }
    const prefix = p.slice(1).split('/')[0];
    const file = path.join(root, p.slice(prefix.length + 2));
    const rel = path.relative(root, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403); res.end(); return; }
    fs.stat(file, (e, st) => {
        if (e || !st.isFile()) { res.writeHead(404); res.end('404'); return; }
        if (/index\.html$/.test(file)) {
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
            res.end(indexHtml(BUILD));
            return;
        }
        const big = /\.(jpg|png|webp)$/.test(file) || p.startsWith('/libs/');
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': big ? 'max-age=3600' : 'no-store' });
        fs.createReadStream(file).pipe(res);
    });
}

// ---------------------------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------------------------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
class Socket {
    constructor(sock) {
        this.sock = sock; this.buf = Buffer.alloc(0); this.alive = true; this.onmessage = null; this.onclose = null;
        sock.on('data', d => this.feed(d)); sock.on('close', () => this.close()); sock.on('error', () => this.close());
    }
    feed(d) {
        this.buf = Buffer.concat([this.buf, d]);
        for (;;) {
            if (this.buf.length < 2) return;
            const op = this.buf[0] & 0x0f, masked = !!(this.buf[1] & 0x80);
            let len = this.buf[1] & 0x7f, off = 2;
            if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
            const key = masked ? this.buf.subarray(off, off + 4) : null;
            if (masked) off += 4;
            if (this.buf.length < off + len) return;
            const payload = Buffer.from(this.buf.subarray(off, off + len));
            this.buf = this.buf.subarray(off + len);
            if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
            if (op === 8) { this.close(); return; }
            if (op === 9) { this.frame(10, payload); continue; }
            if (op === 1 && this.onmessage) { let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; } try { this.onmessage(msg); } catch (e) { console.error('handler error', e); } }
        }
    }
    frame(op, payload) {
        if (!this.alive) return;
        const len = payload.length;
        let head;
        if (len < 126) head = Buffer.from([0x80 | op, len]);
        else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
        else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
        try { this.sock.write(Buffer.concat([head, payload])); } catch { this.close(); }
    }
    send(obj) { this.frame(1, Buffer.from(JSON.stringify(obj), 'utf8')); }
    close() { if (!this.alive) return; this.alive = false; try { this.sock.destroy(); } catch { /* */ } if (this.onclose) this.onclose(); }
}

// ---------------------------------------------------------------------------------------------
// The table: rules of the room live in room.mjs, here are only its files, timer and address
// ---------------------------------------------------------------------------------------------
function lanAddresses() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    return out;
}
function listSaves() {
    try { return fs.readdirSync(SAVES).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort().reverse().slice(0, 30); } catch { return []; }
}
const saveFile = (name) => path.join(SAVES, name.replace(/[\/\\]/g, '') + '.json');
let botTimer = null;
const table = createRoom({
    build: BUILD, addresses: lanAddresses, port: () => PORT, newToken: () => crypto.randomBytes(12).toString('hex'),
    saves: {
        list: listSaves,
        read: (name) => (fs.existsSync(saveFile(name)) ? fs.readFileSync(saveFile(name), 'utf8') : null),
        write: (name, json) => { fs.mkdirSync(SAVES, { recursive: true }); fs.writeFileSync(saveFile(name), json); },
    },
    botTimer: (on) => { clearTimeout(botTimer); botTimer = on ? setTimeout(() => table.runBots(), BOT_DELAY) : null; },
});

// ---------------------------------------------------------------------------------------------
let PORT = PORT_BASE;
const server = http.createServer(serve);
server.on('upgrade', (req, sock) => {
    if (!/^\/ws\b/.test(req.url)) { sock.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { sock.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    table.connect(new Socket(sock));
});
function openBrowser(link) {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', link]] : process.platform === 'darwin' ? ['open', [link]] : ['xdg-open', [link]];
    try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch { /* the address is printed anyway */ }
}
function listen(port, tries = 0) {
    server.once('error', (e) => { if (e.code === 'EADDRINUSE' && tries < 20) listen(port + 1, tries + 1); else throw e; });
    server.listen(port, '0.0.0.0', () => {
        PORT = port;
        console.log(`\n  Ведьмак: Старый мир — сервер запущен (сборка ${BUILD})`);
        console.log(`  Этот компьютер:  http://localhost:${port}/`);
        for (const a of lanAddresses()) console.log(`  Друзья по сети:  http://${a}:${port}/`);
        console.log('');
        if (process.argv.includes('--open')) openBrowser(`http://localhost:${port}/`);
    });
}
// Sandbox positions (fight test, poker test, mid-game) are always available in the lobby.
try { if (SCENARIO_NAMES.some(n => !listSaves().includes(n))) writeScenarios(); } catch (e) { console.warn('scenarios:', e.message); }
listen(PORT_BASE);
