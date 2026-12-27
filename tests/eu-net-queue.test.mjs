import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadScripts} from './browser-scripts.mjs';

test('room creation queued during socket startup remains a protocol create message', () => {
    let socket;
    class WS {
        constructor(){socket=this;this.readyState=0;this.events={};this.sent=[];}
        addEventListener(name,fn){this.events[name]=fn;}
        send(data){this.sent.push(JSON.parse(data));}
        close(){this.readyState=3;}
    }
    const e=loadScripts(['js/eu/EUNet.js'],{WebSocket:WS,location:{protocol:'http:',host:'example.test'}});
    const net=e.get('EUNet'); net.create('Анна','S2-01');
    assert.equal(net.queue.length,1); assert.equal(socket.sent.length,0);
    socket.readyState=1; socket.events.open();
    assert.deepEqual(JSON.parse(JSON.stringify(socket.sent)),[{t:'create',name:'Анна',scenario:'S2-01'}]);
    assert.equal(net.queue.length,0);
});

test('closing the network connection discards unsent room creation', () => {
    class WS { constructor(){this.readyState=0;} addEventListener(){} close(){this.readyState=3;} }
    const e=loadScripts(['js/eu/EUNet.js'],{WebSocket:WS,location:{protocol:'http:',host:'example.test'}});
    const net=e.get('EUNet'); net.create('Анна','S2-01'); net.close(); assert.equal(net.queue.length,0);
});

/** One browser tab: its sessionStorage outlives the page, the scripts do not. */
function tab(tabStore = new Map(), search = '') {
    let socket;
    class WS {
        constructor(){socket=this;this.readyState=0;this.events={};this.sent=[];}
        addEventListener(name,fn){this.events[name]=fn;}
        send(data){this.sent.push(JSON.parse(data));}
        close(){this.readyState=3;}
    }
    const sessionStorage = { getItem: k => tabStore.get(k) ?? null, setItem: (k, v) => tabStore.set(k, v), removeItem: k => tabStore.delete(k) };
    const e = loadScripts(['js/Constants.js','js/eu/EUNet.js'], { WebSocket: WS, sessionStorage, URLSearchParams,
        location: { protocol: 'http:', host: 'example.test', search } });
    const net = e.get('EUNet'), restored = net.restore();
    net.open(); socket.readyState = 1; socket.events.open();
    return { net, restored, sent: JSON.parse(JSON.stringify(socket.sent)), tabStore, say: m => socket.events.message({ data: JSON.stringify(m) }) };
}
const joined = { t: 'joined', code: 'ABCD', seat: 2, token: 'ABCD.2.key' };

test('F5 returns this tab to its seat; another tab starts from the lobby', () => {
    const a = tab(); assert.equal(a.restored, false); assert.deepEqual(a.sent, []);
    a.say(joined);
    const b = tab(a.tabStore);
    assert.equal(b.restored, true);
    assert.deepEqual(b.sent, [{ t: 'join', code: 'ABCD', token: 'ABCD.2.key' }]);
    b.say(joined); assert.equal(b.net.seat, 2);
    assert.equal(tab().restored, false);
    assert.equal(tab(a.tabStore, '?room=ABCD').restored, true);
    assert.equal(tab(a.tabStore, '?room=WXYZ').restored, false, 'an invitation elsewhere wins');
});

test('F5 opens the lobby when the party is gone, left or over', () => {
    const gone = tab(); gone.say(joined);
    const back = tab(gone.tabStore); back.say({ t: 'error', message: 'нет партии с кодом ABCD' });
    assert.equal(back.net.code, null); assert.equal(back.net.token, null); assert.equal(tab(gone.tabStore).restored, false);
    const left = tab(); left.say(joined); left.net.leave(); assert.equal(tab(left.tabStore).restored, false);
    const over = tab(); over.say(joined); over.say({ t: 'view', view: { phase: 'over' } }); assert.equal(tab(over.tabStore).restored, false);
    over.say({ t: 'view', view: { phase: 'play' } }); assert.equal(tab(over.tabStore).restored, true, 'the last move was undone');
});
