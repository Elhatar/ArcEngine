// Assembles the cloud version into cloud/dist (not in git): node witcher/cloud/build.mjs
//   dist/site/        everything the browser loads, laid out at the addresses of server.mjs
//   dist/build.mjs    stamp of the client build     dist/sandboxes.mjs   the sandbox saves
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { MODEL_FILES, modelJson, artIndex, indexHtml } from '../site.mjs';
import { buildScenarios } from '../tools/scenarios.mjs';

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const WITCHER = path.resolve(HERE, '..');
const DIST = path.join(HERE, 'dist');
const SITE = path.join(DIST, 'site');
const MAX_FILE = 25 * 1024 * 1024;   // Cloudflare refuses a larger static file

const put = (rel, data) => { const f = path.join(SITE, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

fs.rmSync(DIST, { recursive: true, force: true });
fs.cpSync(path.join(WITCHER, 'client'), path.join(SITE, 'client'), { recursive: true });
fs.cpSync(path.join(WITCHER, 'shared'), path.join(SITE, 'shared'), { recursive: true });
fs.mkdirSync(path.join(SITE, 'libs'), { recursive: true });
fs.copyFileSync(path.resolve(WITCHER, '..', 'libs', 'babylon.js'), path.join(SITE, 'libs', 'babylon.js'));

const hash = crypto.createHash('sha1');
for (const f of [...walk(path.join(SITE, 'client')), ...walk(path.join(SITE, 'shared'))]) if (/\.(js|mjs|css|html)$/.test(f)) hash.update(path.relative(SITE, f).replaceAll('\\', '/')).update(fs.readFileSync(f));
const build = hash.digest('hex').slice(0, 10);

put('client/index.html', indexHtml(build, 'window.__CLOUD=true;'));
put('art-index.json', JSON.stringify(artIndex()));
for (const key of Object.keys(MODEL_FILES)) { const json = modelJson(key); if (json) put(`models/${key}.json`, json); else console.warn('  нет модели', key); }
// Code is revalidated on every load (the platform's default); pictures and meshes are kept for a day.
put('_headers', ['/*', '  X-Robots-Tag: noindex', ...['/client/art/*', '/client/assets/*', '/client/fonts/*', '/libs/*', '/models/*'].flatMap(p => [p, '  Cache-Control: public, max-age=86400']), ''].join('\n'));
fs.writeFileSync(path.join(DIST, 'build.mjs'), `export const BUILD = ${JSON.stringify(build)};\n`);
fs.writeFileSync(path.join(DIST, 'sandboxes.mjs'), `export const SANDBOXES = ${JSON.stringify(Object.fromEntries(buildScenarios().map(s => [s.name, s.json])))};\n`);

const files = walk(SITE);
const big = files.filter(f => fs.statSync(f).size > MAX_FILE);
if (big.length) { console.error('  [x] Больше 25 МБ, Cloudflare не примет:\n    ' + big.join('\n    ')); process.exit(1); }
console.log(`  Собрано: ${files.length} файлов, ${(files.reduce((n, f) => n + fs.statSync(f).size, 0) / 1048576).toFixed(0)} МБ, сборка ${build}`);
