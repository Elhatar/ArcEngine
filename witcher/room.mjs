// ============================================================================
//  Ведьмак: Старый мир — one table: lobby, seats, commands, bots, undo, chat, saves.
// ----------------------------------------------------------------------------
//  Platform-neutral: no Node or browser API, so the same rules of the table run in the LAN
//  server (server.mjs, one table) and in the cloud one (cloud/table.mjs, a table per link).
//  The platform is the `host` argument:
//    build                stamp of the client build
//    addresses(), port()  LAN addresses shown in the lobby
//    newToken()           random secret of a seat
//    saves                { list() -> names, read(name) -> json | null, write(name, json) }
//    botTimer(on)         (re)arm the timer that calls runBots(), or cancel it
// ============================================================================
import { createGame, apply, options, actingSeats } from './shared/engine/core.mjs';
import { viewFor } from './shared/view.mjs';
import { planStateOf, applyPlanStep, replayPlan } from './shared/plan.mjs';
import { botCommand } from './shared/bots.mjs';
import { SCHOOLS, SCHOOL_ORDER, BOT_NAMES, normalizeRules, normalizeExp, normalizeLobbyExp, normalizeBalance, normalizeMageName } from './shared/data/rules-data.mjs';
import { createTutorialGame, tutorialAfterCommand, tutorialScene } from './shared/tutorial.mjs';

const MAX_SEATS = 5;
const UNDO_LIMIT = 200;

export function createRoom(host) {
    const room = {
        phase: 'lobby',
        seats: [],      // { token, name, school, bot, socket }
        settings: { randomFirst: false, exp: normalizeLobbyExp(['legendary'], 'custom'), balance: 'classic', ...normalizeRules('custom') },   // + mode, rules (house rules)
        state: null,
        undo: [],       // { json, seat, label, self }
        plans: new Map(),   // seat -> приватная копия партии для репетиции фазы I (заготовка хода)
        chat: [],
    };
    const clients = new Set();
    const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 20);
    const seatOf = (sock) => room.seats.findIndex(s => s.socket === sock);
    const hostIndex = () => { const i = room.seats.findIndex(s => s.socket && !s.bot); return i; };
    const isHost = (sock) => { const i = seatOf(sock); return i >= 0 && i === hostIndex(); };
    // Expansion heroes (Цири) can be picked only while their expansion is switched on.
    const schoolAllowed = (k) => !!SCHOOLS[k] && (!SCHOOLS[k].exp || (room.settings.exp || []).includes(SCHOOLS[k].exp));
    const freeSchool = () => [...SCHOOL_ORDER, ...Object.keys(SCHOOLS).filter(k => !SCHOOL_ORDER.includes(k))].find(k => schoolAllowed(k) && !room.seats.some(s => s.school === k)) || 'wolf';

    function lobbyMsg() {
        return {
            t: 'lobby', phase: room.phase, settings: room.settings, build: host.build, addresses: host.addresses(), port: host.port(),
            seats: room.seats.map((s, i) => ({ id: i, name: s.name, school: s.school, bot: s.bot, online: !!s.socket || !!s.bot, host: i === hostIndex() })),
            saves: host.saves.list(),
        };
    }
    function broadcastLobby() {
        const lobby = lobbyMsg();
        for (const c of clients) {
            // Lobby seats are compacted when a player disconnects or is kicked. Refresh the
            // browser's seat index along with the room view so it cannot act as the wrong player.
            if (room.phase === 'lobby') {
                const seat = seatOf(c);
                c.send({ t: 'welcome', token: seat >= 0 ? room.seats[seat].token : null, seat, build: host.build });
            }
            c.send(lobby);
        }
    }

    function sendState(sock) {
        if (!room.state) return;
        const seat = seatOf(sock);
        const st = room.state;
        const view = viewFor(st, seat >= 0 ? seat : -1);
        const opts = seat >= 0 ? options(st, seat) : null;
        sock.send({ t: 'state', you: seat, host: isHost(sock), view, options: opts, build: host.build, undo: undoInfo(seat), chat: room.chat.slice(-50) });
    }
    function broadcastState() { for (const c of clients) sendState(c); }
    /** Приватная копия партии, в которой игрок репетирует свою фазу I: видит её только он. */
    function sendPlanState(sock, seat) {
        const st = room.plans.get(seat);
        if (!st) return;
        sock.send({ t: 'planState', you: seat, view: viewFor(st, seat), options: options(st, seat) });
    }
    function notice(text) { for (const c of clients) c.send({ t: 'notice', text }); }

    /** Index of the step an undo returns to: the last person's command. Taking back only the bots' steps
     *  made after it is useless — the bots would repeat them at once. */
    function undoTarget() {
        for (let i = room.undo.length - 1; i >= 0; i--) if (!room.seats[room.undo[i].seat]?.bot) return i;
        return room.undo.length - 1;
    }
    function undoInfo(seat) {
        const i = undoTarget(), last = room.undo[i];
        return { depth: room.undo.length, self: !!(last && last.self && last.seat === seat && i === room.undo.length - 1), label: last ? last.label : '' };
    }

    /** Can the player take back their own command? Only if it revealed nothing: no RNG used and no deck shrank. */
    function revealedNothing(before, after) {
        if (before.rng !== after.rng) return false;
        if (before.actionDeck.length !== after.actionDeck.length || before.elixirDeck.length !== after.elixirDeck.length) return false;
        for (let i = 0; i < before.players.length; i++) if (before.players[i].deck.length !== after.players[i].deck.length) return false;
        // Exploration cards and location tokens (quests) are hidden until drawn.
        if (JSON.stringify(before.explore || null) !== JSON.stringify(after.explore || null)) return false;
        if (JSON.stringify(before.locPiles) !== JSON.stringify(after.locPiles)) return false;
        return true;
    }

    function runCommand(seat, cmd, label) {
        const st = room.state;
        const json = JSON.stringify(st);
        const before = JSON.parse(json);
        const r = apply(st, seat, cmd);
        if (!r.ok) return r;
        tutorialAfterCommand(st, before, seat, cmd);
        // A live combo draft only shows the chosen cards to the table: it is not a step to take back.
        if (cmd.t !== 'draft') room.undo.push({ json, seat, label, self: !room.seats[seat]?.bot && revealedNothing(before, st) });
        if (room.undo.length > UNDO_LIMIT) room.undo.shift();
        if (st.stage === 'over') saveGame('autosave-final');
        return r;
    }

    /** Seats whose next step belongs to a bot. */
    function botSeats() {
        const st = room.state;
        if (!st || st.stage === 'over') return [];
        // Turns run in parallel: a human who thinks in one of them must not stop the bots of the others.
        return actingSeats(st).filter(i => room.seats[i] && (room.seats[i].bot || st.players[i].away));
    }
    function scheduleBots() { host.botTimer(botSeats().length > 0); }
    /** One bot step. The host calls it when the timer armed by scheduleBots() goes off. */
    function runBots() {
        const st = room.state;
        const moved = botSeats().some(seat => {
            const cmd = botCommand(viewFor(st, seat), { options: options(st, seat) });
            if (!cmd) return false;
            const r = runCommand(seat, cmd, `${room.seats[seat].name}: бот`);
            if (!r.ok) console.error('bot command rejected', cmd, r.err);
            return r.ok;
        });
        if (!moved) return;
        broadcastState();
        scheduleBots();
    }

    // ---------------------------------------------------------------------------------------------
    // Saves
    // ---------------------------------------------------------------------------------------------
    function saveGame(name) {
        if (!room.state) return null;
        const n = (String(name || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim() || new Date().toISOString().replace(/[:.]/g, '-')).slice(0, 50);
        host.saves.write(n, JSON.stringify({ v: 1, seats: room.seats.map(s => ({ name: s.name, school: s.school, bot: s.bot })), state: room.state }));
        return n;
    }
    function loadGame(name) {
        const json = host.saves.read(String(name));
        if (!json) return false;
        const data = JSON.parse(json);
        // Connected humans take the save's human seats (same school first, then in order); the rest
        // of the human seats wait offline for a reconnect, bot seats stay bots.
        const humans = room.seats.filter(o => !o.bot && o.socket);
        const seats = data.seats.map(s => ({ token: host.newToken(), name: s.name, school: s.school, bot: s.bot ? 1 : 0, socket: null }));
        const place = (h, seat) => { seat.token = h.token; seat.socket = h.socket; seat.name = h.name; humans.splice(humans.indexOf(h), 1); };
        for (const seat of seats) { if (seat.bot) continue; const h = humans.find(x => x.school === seat.school); if (h) place(h, seat); }
        for (const seat of seats) { if (seat.bot || seat.socket || !humans.length) continue; place(humans[0], seat); }
        room.seats = seats;
        for (let i = 0; i < seats.length; i++) if (data.state.players[i]) { data.state.players[i].name = seats[i].name; data.state.players[i].bot = seats[i].bot; }
        room.state = data.state;
        room.phase = 'playing';
        room.undo = [];
        room.plans.clear();
        return true;
    }

    // ---------------------------------------------------------------------------------------------
    // Messages
    // ---------------------------------------------------------------------------------------------
    function onMessage(sock, m) {
        switch (m.t) {
            case 'join': {
                let idx = m.token ? room.seats.findIndex(s => s.token === m.token) : -1;
                if (idx < 0 && room.phase === 'playing') {
                    // Unknown browser during a game: take over the first human seat that is offline
                    // (a player who switched browser or cleared storage); otherwise spectate.
                    idx = room.seats.findIndex(s => !s.bot && !s.socket);
                }
                if (idx >= 0) {
                    const s = room.seats[idx];
                    const previous = s.socket;
                    // Replace the seat reference first: closing the old socket is synchronous, and
                    // its onclose callback must see that it no longer owns this seat.
                    s.socket = sock;
                    if (previous && previous !== sock) previous.close();
                }
                else if (room.phase === 'lobby' && room.seats.length < MAX_SEATS) {
                    room.seats.push({ token: host.newToken(), name: cleanName(m.name) || 'Ведьмак ' + (room.seats.length + 1), school: freeSchool(), bot: 0, socket: sock });
                    idx = room.seats.length - 1;
                }
                sock.send({ t: 'welcome', token: idx >= 0 ? room.seats[idx].token : null, seat: idx, build: host.build });
                broadcastLobby();
                if (room.state) sendState(sock);
                if (idx >= 0) notice(room.seats[idx].name + ' подключился');
                break;
            }
            case 'lobby': {
                const idx = seatOf(sock);
                if (idx < 0 || room.phase !== 'lobby') return;
                const s = room.seats[idx];
                if (typeof m.name === 'string') s.name = cleanName(m.name) || s.name;
                if (typeof m.school === 'string' && schoolAllowed(m.school) && !room.seats.some((o, i) => i !== idx && o.school === m.school)) {
                    s.name = normalizeMageName(s.name, m.school);
                    s.school = m.school;
                }
                if (isHost(sock)) {
                    if (m.settings) {
                        if (typeof m.settings.randomFirst === 'boolean') room.settings.randomFirst = m.settings.randomFirst;
                        if (typeof m.settings.balance === 'string') room.settings.balance = normalizeBalance(m.settings.balance);
                        if (m.settings.exp) {
                            room.settings.exp = normalizeLobbyExp(m.settings.exp, room.settings.mode);
                            for (const o of room.seats) if (!schoolAllowed(o.school)) { o.school = '-'; o.school = freeSchool(); }
                        }
                        if (typeof m.settings.mode === 'string' || (m.settings.rules && typeof m.settings.rules === 'object')) {
                            // The custom choice is remembered separately: MMR forces everything on, and switching back restores it.
                            const mode = typeof m.settings.mode === 'string' ? m.settings.mode : room.settings.mode;
                            if (mode === 'custom' && m.settings.rules) room.customRules = { ...(room.customRules || {}), ...m.settings.rules };
                            Object.assign(room.settings, normalizeRules(mode, room.customRules || {}));
                            room.settings.exp = normalizeLobbyExp(room.settings.exp, mode);
                        }
                        // Keep MMR invariants even if a stale client submits randomFirst=false by itself.
                        if (room.settings.mode === 'mmr') {
                            room.settings.randomFirst = true;
                            room.settings.exp = normalizeLobbyExp(room.settings.exp, 'mmr');
                        }
                    }
                    if (m.addBot && room.seats.length < MAX_SEATS) {
                        const school = freeSchool();
                        room.seats.push({ token: host.newToken(), name: BOT_NAMES[room.seats.length % BOT_NAMES.length], school, bot: 1, socket: null });
                    }
                    if (m.kick != null) {
                        const k = room.seats[m.kick];
                        if (k && m.kick !== idx) {
                            const kicked = k.socket;
                            // Detach before close(): its synchronous onclose handler must not remove
                            // the now-shifted seat at the same index a second time.
                            k.socket = null;
                            room.seats.splice(m.kick, 1);
                            if (kicked) kicked.close();
                        }
                    }
                    if (m.botSchool && room.seats[m.botSchool.id]?.bot && schoolAllowed(m.botSchool.school) && !room.seats.some(o => o.school === m.botSchool.school)) room.seats[m.botSchool.id].school = m.botSchool.school;
                }
                broadcastLobby();
                break;
            }
            case 'tutorialStart': {
                if (!isHost(sock) || room.phase !== 'lobby') return;
                const hostSeat = seatOf(sock);
                // The scripted mission is a solo campaign, not an extra player at the table.
                if (room.seats.length !== 1 || room.seats.some(s => s.bot)) { sock.send({ t: 'error', err: 'Для обучающей миссии начните одиночный стол без ботов.' }); return; }
                room.seats = [room.seats[hostSeat]];
                room.seats[0].school = 'wolf';
                for (const c of clients) { const i = seatOf(c); c.send({ t: 'welcome', token: i === 0 ? room.seats[0].token : null, seat: i === 0 ? 0 : -1, build: host.build }); }
                room.state = createTutorialGame(room.seats[0].name);
                room.settings.exp = room.state.exp.slice();
                room.phase = 'playing'; room.undo = []; room.plans.clear();
                console.log('Tutorial mission started:', room.seats[0].name);
                broadcastLobby(); broadcastState();
                break;
            }
            case 'tutorialScene': {
                const idx = seatOf(sock);
                if (idx < 0 || !room.state?.tutorial || room.phase !== 'playing') return;
                const json = JSON.stringify(room.state);
                const r = tutorialScene(room.state, idx, String(m.action || ''));
                if (!r.ok) { if (r.err) sock.send({ t: 'error', err: r.err }); return; }
                room.undo.push({ json, seat: idx, label: 'сюжет обучения', self: false });
                if (room.undo.length > UNDO_LIMIT) room.undo.shift();
                broadcastState();
                break;
            }
            case 'start': {
                if (!isHost(sock) || room.phase !== 'lobby') return;
                room.seats = room.seats.filter(s => s.socket || s.bot);
                if (!room.seats.length) return;
                // Solo is always the custom game: the MMR choice exists only for a table of several
                // players. A lone seat starts with the remembered house rules, never MMR's all-on set.
                const solo = room.seats.length === 1;
                const startMode = solo ? 'custom' : room.settings.mode;
                const startRules = solo && room.settings.mode === 'mmr' ? normalizeRules('custom', room.customRules || {}).rules : room.settings.rules;
                room.settings.exp = normalizeLobbyExp(room.settings.exp, startMode);
                if (startMode === 'mmr') {
                    room.settings.randomFirst = true;
                    room.settings.exp = normalizeLobbyExp(room.settings.exp, 'mmr');
                }
                const seed = Date.now() & 0x7fffffff;
                const order = room.seats.slice();
                if (room.settings.randomFirst) { for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; } }
                room.seats = order;
                // Random-first changes seat indices. Refresh each connected client's local seat before
                // sending the new game state, otherwise their own witcher appears as an opponent and
                // neither they nor the other player can issue the turn command.
                for (const c of clients) {
                    const idx = seatOf(c);
                    c.send({ t: 'welcome', token: idx >= 0 ? room.seats[idx].token : null, seat: idx, build: host.build });
                }
                room.state = createGame({ seed, players: room.seats.map(s => ({ name: s.name, school: s.school, bot: s.bot })), mode: startMode, rules: startRules, exp: room.settings.exp, balance: room.settings.balance });
                room.phase = 'playing'; room.undo = []; room.plans.clear();
                console.log('Game started:', room.seats.map(s => s.name + '/' + s.school).join(', '));
                broadcastLobby(); broadcastState(); scheduleBots();
                break;
            }
            case 'cmd': {
                const idx = seatOf(sock);
                if (idx < 0 || !room.state) return;
                const r = runCommand(idx, m.cmd, `${room.seats[idx].name}: ${m.label || m.cmd?.t}`);
                if (!r.ok) { sock.send({ t: 'error', err: r.err }); return; }
                broadcastState(); scheduleBots();
                break;
            }
            // ── Заготовка фазы I ────────────────────────────────────────────────────────────
            // Игрок репетирует свою фазу I, пока ход у другого: репетиция идёт на приватной копии
            // состояния. Сами шаги заготовки хранит клиент; здесь — только черновик для интерфейса.
            case 'plan': {
                const idx = seatOf(sock);
                if (idx < 0 || !room.state) return;
                if (!m.on) { room.plans.delete(idx); sendState(sock); break; }
                const st = planStateOf(room.state, idx);
                if (!st) { sock.send({ t: 'error', err: 'Заготовить ход можно только в идущей партии' }); return; }
                room.plans.set(idx, st);
                sendPlanState(sock, idx);
                break;
            }
            case 'planCmd': {
                const idx = seatOf(sock);
                const st = room.plans.get(idx);
                if (!st) { sock.send({ t: 'error', err: 'Заготовка не открыта' }); return; }
                // Шаг проверяется на копии копии: отклонённый шаг не портит уже собранную заготовку,
                // а шаг, которым фаза I заканчивается, в заготовку не входит вовсе.
                const r = applyPlanStep(st, idx, m.cmd);
                if (!r.ok) { sock.send({ t: 'error', err: r.err }); return; }
                room.plans.set(idx, r.state);
                sock.send({ t: 'planOk', cmd: m.cmd, label: m.label });
                sendPlanState(sock, idx);
                break;
            }
            // Отмена шага: черновик собирается заново из настоящего стола и присланного списка.
            case 'planReset': {
                const idx = seatOf(sock);
                if (idx < 0 || !room.state) return;
                const st = planStateOf(room.state, idx);
                if (!st) return;
                const cmds = Array.isArray(m.cmds) ? m.cmds : [];
                if (cmds.length > 100) { sock.send({ t: 'error', err: 'В заготовке слишком много шагов' }); return; }
                for (let i = 0; i < cmds.length; i++) {
                    const r = applyPlanStep(st, idx, cmds[i]);
                    if (!r.ok) { sock.send({ t: 'error', err: `Не удалось восстановить шаг ${i + 1}: ${r.err}` }); return; }
                    // applyPlanStep возвращает изолированную копию, следующий шаг идёт по ней.
                    Object.assign(st, r.state);
                }
                room.plans.set(idx, st);
                sendPlanState(sock, idx);
                break;
            }
            // Ход дошёл до меня и я согласился: заготовка разыгрывается целиком — или никак.
            case 'replay': {
                const idx = seatOf(sock);
                if (idx < 0 || !room.state) return;
                if (room.state.stage !== 'turn') { sock.send({ t: 'error', err: 'Партия уже окончена' }); return; }
                const r = replayPlan(room.state, idx, m.cmds);
                room.plans.delete(idx);
                if (!r.ok) { sock.send({ t: 'replayFail', at: r.at, err: r.err }); sendState(sock); return; }
                const before = JSON.parse(r.snapshot);
                room.undo.push({ json: r.snapshot, seat: idx, label: `${room.seats[idx].name}: заготовка фазы I`, self: !room.seats[idx].bot && revealedNothing(before, room.state) });
                if (room.undo.length > UNDO_LIMIT) room.undo.shift();
                if (room.state.stage === 'over') saveGame('autosave-final');
                notice(`${room.seats[idx].name} разыгрывает заготовку фазы I`);
                broadcastState(); scheduleBots();
                break;
            }
            case 'undo': {
                const idx = seatOf(sock);
                const target = undoTarget(), last = room.undo[target];
                if (!last || !room.state) return;
                const self = last.self && last.seat === idx && target === room.undo.length - 1;
                if (!self && !isHost(sock)) { sock.send({ t: 'error', err: 'Отменить чужое или открывшее скрытое действие может только хозяин стола' }); return; }
                room.undo.length = target;
                room.state = JSON.parse(last.json);
                room.state.events = [{ k: 'undo' }];
                notice(`Отмена: ${last.label}`);
                broadcastState(); scheduleBots();
                break;
            }
            case 'save': {
                if (!isHost(sock)) return;
                const n = saveGame(m.name);
                if (n) notice('Партия сохранена: ' + n);
                broadcastLobby();
                break;
            }
            case 'load': {
                if (!isHost(sock)) return;
                if (loadGame(m.name)) {
                    // Sandboxes take the lobby's current mode and house rules (to try them out).
                    if (/^Песочница/.test(m.name) && room.state) {
                        Object.assign(room.state, normalizeRules(room.settings.mode, room.settings.rules), { balance: normalizeBalance(room.settings.balance), exp: normalizeLobbyExp([...(room.state.exp || []), ...(room.settings.exp || [])], room.settings.mode) });
                    }
                    notice('Загружена партия: ' + m.name); for (const c of clients) { const i = seatOf(c); c.send({ t: 'welcome', token: i >= 0 ? room.seats[i].token : null, seat: i, build: host.build }); } broadcastLobby(); broadcastState(); scheduleBots();
                }
                break;
            }
            case 'newGame': {
                if (!isHost(sock)) return;
                host.botTimer(false);
                if (room.state && room.state.stage !== 'over') saveGame('Автосохранение');
                room.phase = 'lobby'; room.state = null; room.undo = []; room.plans.clear();
                room.seats = room.seats.filter(s => s.socket || s.bot);
                broadcastLobby();
                for (const c of clients) c.send({ t: 'reset' });
                break;
            }
            case 'chat': {
                const idx = seatOf(sock);
                const text = String(m.text || '').replace(/[<>]/g, '').trim().slice(0, 200);
                if (!text) return;
                const msg = { from: idx >= 0 ? room.seats[idx].name : 'Зритель', text, at: Date.now() };
                room.chat.push(msg); if (room.chat.length > 200) room.chat.shift();
                for (const c of clients) c.send({ t: 'chat', msg });
                break;
            }
            case 'away': {
                // A player may hand their seat to a bot (and take it back).
                const idx = seatOf(sock);
                if (idx < 0 || !room.state) return;
                room.state.players[idx].away = !!m.on;
                broadcastState(); scheduleBots();
                break;
            }
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Connections. A socket is anything with send(obj), close() and a synchronous onclose callback.
    // ---------------------------------------------------------------------------------------------
    function connect(sock) {
        clients.add(sock);
        sock.onmessage = (m) => onMessage(sock, m);
        sock.onclose = () => {
            clients.delete(sock);
            const i = seatOf(sock);
            if (i >= 0) {
                room.seats[i].socket = null;
                room.plans.delete(i);      // черновик заготовки живёт, пока игрок за столом
                if (room.phase === 'lobby') room.seats.splice(i, 1);
                else notice(room.seats[i].name + ' отключился');
                broadcastLobby();
            }
        };
    }

    return { room, clients, connect, runBots };
}
