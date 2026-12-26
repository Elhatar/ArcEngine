// Cloudflare Worker: static files are served by the platform (assets in wrangler.jsonc), this
// code only opens connections: /ws?table=<code> goes to the Durable Object of that table.
import { CloudTable } from './table.mjs';
import { BUILD } from './dist/build.mjs';
import { SANDBOXES } from './dist/sandboxes.mjs';

export class Table extends CloudTable {
    constructor(ctx) { super(ctx, { build: BUILD, sandboxes: SANDBOXES }); }
}

export default {
    async fetch(req, env) {
        const url = new URL(req.url);
        if (url.pathname === '/') return Response.redirect(url.origin + '/client/' + url.search, 302);
        if (url.pathname !== '/ws') return new Response('404', { status: 404 });
        if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('WebSocket expected', { status: 426 });
        const code = url.searchParams.get('table') || '';
        if (!/^[a-z0-9]{10,32}$/.test(code)) return new Response('Bad table code', { status: 400 });
        return env.TABLES.get(env.TABLES.idFromName(code)).fetch(req);
    },
};
