// One table in the cloud: a Durable Object around room.mjs.
// The platform unloads an idle object from memory (that is what makes it free) while the players'
// WebSockets stay open, so everything the room holds is written to the object's SQLite after each
// message and read back on wake-up. Only what changed is written: the free plan counts rows.
import { createRoom } from '../room.mjs';

const BOT_DELAY = 650;
const FORGET_AFTER = 60 * 24 * 3600 * 1000;   // a table nobody opened for 60 days is deleted
const MAX_MESSAGE = 256 * 1024;
const MAX_SAVES = 50;

/** What room.mjs calls a socket, over a platform WebSocket. */
class Socket {
    constructor(ws) { this.ws = ws; this.token = undefined; this.alive = true; this.onmessage = null; this.onclose = null; }
    send(obj) { if (!this.alive) return; try { this.ws.send(JSON.stringify(obj)); } catch { /* its close event is on the way */ } }
    close() {
        if (!this.alive) return;
        this.alive = false;
        try { this.ws.close(1000); } catch { /* already closed */ }
        if (this.onclose) this.onclose();
    }
}

export class CloudTable {
    /** built: { build, sandboxes } — what cloud/build.mjs prepared. */
    constructor(ctx, built) {
        this.ctx = ctx;
        this.built = built;
        this.sql = ctx.storage.sql;
        // Keep-alive pings are answered by the platform and do not wake the object.
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
        this.open();
    }
    open() {
        this.sql.exec('CREATE TABLE IF NOT EXISTS parts (k TEXT PRIMARY KEY, json TEXT NOT NULL)');
        this.sql.exec('CREATE TABLE IF NOT EXISTS undo (id INTEGER PRIMARY KEY, seat INTEGER, label TEXT, self INTEGER, json TEXT NOT NULL)');
        this.sql.exec('CREATE TABLE IF NOT EXISTS saves (name TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL)');
        this.written = new Map();   // key of `parts` -> the JSON stored there
        this.undoIds = new Map();   // undo entry -> its row
        this.nextUndo = 1;
        this.botAt = undefined;     // undefined: the timer was not touched by this message
        this.table = createRoom({
            build: this.built.build, addresses: () => [], port: () => 0,
            newToken: () => [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join(''),
            saves: { list: () => this.listSaves(), read: (name) => this.readSave(name), write: (name, json) => this.writeSave(name, json) },
            botTimer: (on) => { this.botAt = on ? Date.now() + BOT_DELAY : null; },
        });
        this.sockets = new Map();   // platform WebSocket -> Socket
        this.restore();
    }

    // ---- saves -------------------------------------------------------------------------------
    listSaves() {
        const { sandboxes } = this.built;
        // Own games first (newest on top), then the ready-made sandboxes.
        const own = this.sql.exec('SELECT name FROM saves ORDER BY at DESC').toArray().map(r => r.name);
        return [...own, ...Object.keys(sandboxes).filter(n => !own.includes(n))].slice(0, 30);
    }
    readSave(name) {
        const { sandboxes } = this.built;
        const row = this.sql.exec('SELECT json FROM saves WHERE name = ?', name).toArray()[0];
        return row ? row.json : Object.hasOwn(sandboxes, name) ? sandboxes[name] : null;
    }
    writeSave(name, json) {
        this.sql.exec('INSERT OR REPLACE INTO saves (name, at, json) VALUES (?, ?, ?)', name, Date.now(), json);
        this.sql.exec('DELETE FROM saves WHERE name NOT IN (SELECT name FROM saves ORDER BY at DESC LIMIT ?)', MAX_SAVES);
    }

    // ---- memory <-> storage --------------------------------------------------------------------
    restore() {
        const { room } = this.table;
        for (const { k, json } of this.sql.exec('SELECT k, json FROM parts').toArray()) {
            this.written.set(k, json);
            const v = JSON.parse(json);
            if (k === 'room') Object.assign(room, v, { seats: v.seats.map(s => ({ ...s, socket: null })) });
            else if (k === 'state') room.state = v;
            else if (k.startsWith('plan:')) room.plans.set(Number(k.slice(5)), v);
        }
        const { sql } = this;
        for (const r of this.sql.exec('SELECT id, seat, label, self FROM undo ORDER BY id').toArray()) {
            // Snapshots are read only when the undo happens.
            const entry = { seat: r.seat, label: r.label, self: !!r.self, get json() { return sql.exec('SELECT json FROM undo WHERE id = ?', r.id).one().json; } };
            room.undo.push(entry);
            this.undoIds.set(entry, r.id);
            this.nextUndo = r.id + 1;
        }
        for (const ws of this.ctx.getWebSockets()) this.attach(ws);
    }
    /** Wrap a platform WebSocket and put it back on the seat it had before the object was unloaded. */
    attach(ws) {
        const sock = new Socket(ws);
        this.sockets.set(ws, sock);
        sock.token = ws.deserializeAttachment()?.token ?? null;
        const seat = sock.token && this.table.room.seats.find(s => s.token === sock.token && !s.socket);
        if (seat) seat.socket = sock;
        this.table.connect(sock);
        return sock;
    }
    put(k, value) {
        const json = JSON.stringify(value);
        if (this.written.get(k) === json) return;
        this.sql.exec('INSERT OR REPLACE INTO parts (k, json) VALUES (?, ?)', k, json);
        this.written.set(k, json);
    }
    drop(k) { this.sql.exec('DELETE FROM parts WHERE k = ?', k); this.written.delete(k); }

    persist() {
        const { room, clients } = this.table;
        const { phase, settings, customRules, chat } = room;
        this.put('room', { phase, settings, customRules, chat, seats: room.seats.map(({ token, name, school, bot }) => ({ token, name, school, bot })) });
        if (room.state) this.put('state', room.state); else if (this.written.has('state')) this.drop('state');
        for (const [seat, plan] of room.plans) this.put('plan:' + seat, plan);
        for (const k of [...this.written.keys()]) if (k.startsWith('plan:') && !room.plans.has(Number(k.slice(5)))) this.drop(k);

        const kept = new Set(room.undo);
        for (const [entry, id] of this.undoIds) if (!kept.has(entry)) { this.sql.exec('DELETE FROM undo WHERE id = ?', id); this.undoIds.delete(entry); }
        for (const e of room.undo) if (!this.undoIds.has(e)) {
            this.sql.exec('INSERT INTO undo (id, seat, label, self, json) VALUES (?, ?, ?, ?, ?)', this.nextUndo, e.seat, String(e.label), e.self ? 1 : 0, e.json);
            this.undoIds.set(e, this.nextUndo++);
        }
        for (const sock of clients) {
            const token = room.seats.find(s => s.socket === sock)?.token ?? null;
            if (token !== sock.token) { sock.token = token; sock.ws.serializeAttachment({ token }); }
        }
    }
    /** Run one event of the table, then store the outcome and arm the alarm: a bot step, or the clean-up. */
    async run(fn) {
        this.botAt = undefined;
        try { fn(); } catch (e) { console.error('table error', e); }
        this.persist();
        if (this.botAt) await this.ctx.storage.setAlarm(this.botAt);
        else if (!this.table.clients.size && (await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + FORGET_AFTER);
    }

    // ---- platform events -----------------------------------------------------------------------
    async fetch() {
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        this.attach(server);
        await this.ctx.storage.put('seen', Date.now());
        return new Response(null, { status: 101, webSocket: client });
    }
    async webSocketMessage(ws, data) {
        if (typeof data !== 'string' || data.length > MAX_MESSAGE) return;
        let m;
        try { m = JSON.parse(data); } catch { return; }
        if (!m || typeof m !== 'object') return;
        const sock = this.sockets.get(ws) || this.attach(ws);
        if (sock.alive) await this.run(() => sock.onmessage(m));
    }
    async webSocketClose(ws) {
        const sock = this.sockets.get(ws) || this.attach(ws);
        await this.run(() => sock.close());
        this.sockets.delete(ws);
    }
    async webSocketError(ws) { await this.webSocketClose(ws); }
    async alarm() {
        const { clients, runBots } = this.table;
        const forgetAt = (await this.ctx.storage.get('seen') || 0) + FORGET_AFTER;
        if (!clients.size && Date.now() >= forgetAt) {
            await this.ctx.storage.deleteAlarm();
            await this.ctx.storage.deleteAll();
            this.open();   // an empty table, in case someone comes back
            return;
        }
        await this.run(runBots);
    }
}
