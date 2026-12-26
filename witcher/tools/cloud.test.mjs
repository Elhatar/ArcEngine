// The cloud table (cloud/table.mjs) on a fake platform: everything the room holds must survive
// the object being unloaded from memory while the players stay connected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudTable } from '../cloud/table.mjs';
import { botCommand } from '../shared/bots.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node < 22.5 */ }
const skip = DatabaseSync ? false : 'нужен Node 22.5+ (node:sqlite)';
globalThis.WebSocketRequestResponsePair ??= class { };

function platform() {
    const db = new DatabaseSync(':memory:');
    const kv = new Map(), sockets = [];
    const ctx = {
        alarm: null, writes: 0,
        setWebSocketAutoResponse() { }, getWebSockets: () => sockets.filter(s => !s.closed),
        storage: {
            sql: {
                exec(q, ...args) {
                    if (/^(INSERT|DELETE)/.test(q)) ctx.writes++;
                    const rows = db.prepare(q).all(...args);
                    return { toArray: () => rows, one: () => rows[0] };
                },
            },
            get: async (k) => kv.get(k), put: async (k, v) => { kv.set(k, v); },
            getAlarm: async () => ctx.alarm, setAlarm: async (t) => { ctx.alarm = t; }, deleteAlarm: async () => { ctx.alarm = null; },
            deleteAll: async () => { kv.clear(); for (const t of ['parts', 'undo', 'saves']) db.exec('DROP TABLE ' + t); },
        },
    };
    const wake = () => new CloudTable(ctx, { build: 'b1', sandboxes: {} });
    const join = async (table, name) => {
        const ws = {
            got: {}, closed: false, att: null, send(s) { const m = JSON.parse(s); this.got[m.t] = m; }, close() { this.closed = true; },
            serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; },
        };
        sockets.push(ws); table.attach(ws);
        await table.webSocketMessage(ws, JSON.stringify({ t: 'join', name }));
        return ws;
    };
    return { ctx, wake, join };
}
const say = (table, ws, m) => table.webSocketMessage(ws, JSON.stringify(m));
const step = (table, ws) => say(table, ws, { t: 'cmd', label: 'шаг', cmd: botCommand(ws.got.state.view, { options: ws.got.state.options }) });

test('облако: партия, места, отмена, заготовка и чат переживают выгрузку из памяти', { skip }, async () => {
    const { ctx, wake, join } = platform();
    let table = wake();
    const a = await join(table, 'Аня'), b = await join(table, 'Борис');
    await say(table, a, { t: 'start' });
    await say(table, b, { t: 'chat', text: 'привет' });
    for (let i = 0; i < 12; i++) { table = wake(); for (const ws of [a, b]) if (ws.got.state.options?.acting || ws.got.state.view.prompt?.seat === ws.got.state.you) await step(table, ws); }
    const { room } = table.table;
    assert.ok(room.undo.length >= 6, 'ходы сделаны: ' + room.undo.length);
    room.plans.set(1, { marker: 1 }); table.persist();

    table = wake();
    const after = table.table.room;
    assert.deepEqual(after.state, JSON.parse(JSON.stringify(room.state)));
    assert.deepEqual(after.undo.map(u => ({ ...u })), room.undo.map(u => ({ ...u })));
    assert.deepEqual([...after.plans], [[1, { marker: 1 }]]);
    assert.equal(after.chat[0].text, 'привет');
    assert.deepEqual(after.seats.map(s => [s.name, !!s.socket]), [['Аня', true], ['Борис', true]]);

    const depth = after.undo.length;
    await say(table, a, { t: 'undo' });
    assert.ok(wake().table.room.undo.length < depth, 'отмена записана');
    ctx.writes = 0;
    wake().persist();
    assert.equal(ctx.writes, 0, 'без изменений ничего не пишется');
});

test('облако: боты ходят по будильнику, свои сохранения загружаются, заброшенный стол удаляется', { skip }, async () => {
    const { ctx, wake, join } = platform();
    let table = wake();
    const a = await join(table, 'Аня');
    await say(table, a, { t: 'lobby', addBot: 1 });
    await say(table, a, { t: 'start' });
    await say(table, a, { t: 'away', on: true });
    assert.ok(ctx.alarm, 'шаг бота назначен');
    for (let i = 0; i < 5; i++) { ctx.alarm = null; table = wake(); await table.alarm(); assert.ok(ctx.alarm, 'и следующий тоже'); }
    assert.ok(table.table.room.undo.length >= 5);
    await say(table, a, { t: 'away', on: false });
    await say(table, a, { t: 'save', name: 'моя' });
    await say(table, a, { t: 'newGame' });
    table = wake();
    assert.equal(table.table.room.phase, 'lobby');
    assert.ok(a.got.lobby.saves.includes('моя'));
    await say(table, a, { t: 'load', name: 'моя' });
    assert.equal(table.table.room.phase, 'playing');

    a.closed = true; ctx.alarm = null;
    await say(table, a, { t: 'away', on: false });
    await table.webSocketClose(a);
    assert.equal(wake().table.room.seats[0].name, 'Аня', 'место ждёт игрока');
    const now = Date.now;
    Date.now = () => now() + 61 * 24 * 3600 * 1000;
    try { await table.alarm(); } finally { Date.now = now; }
    assert.equal(wake().table.room.phase, 'lobby');
    assert.equal(wake().listSaves().length, 0);
});
