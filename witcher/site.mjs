// What the browser loads besides plain files: miniature meshes, the list of card art, the page
// with its build stamp. Used by the LAN server (on request) and by cloud/build.mjs (ahead of time).
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { SCHOOLS } from './shared/data/rules-data.mjs';
import { MONSTERS, LEGENDS } from './shared/data/gen-data.mjs';
import { TUTORIAL_MONSTERS, TUTORIAL_VAMPIRE } from './shared/data/tutorial-data.mjs';
import { objToMesh, objToTexturedMesh } from './tools/obj.mjs';

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

// ---------------------------------------------------------------------------------------------
// Models: OBJ -> decimated JSON mesh (memory cache)
// ---------------------------------------------------------------------------------------------
export const MODEL_FILES = {};
for (const [k, s] of Object.entries(SCHOOLS)) MODEL_FILES['w-' + k] = path.join(REPO, s.model);
for (const m of MONSTERS) MODEL_FILES[m.id] = path.join(REPO, 'Witcher', 'Миниатюры монстров', m.model);
for (const m of [...TUTORIAL_MONSTERS, TUTORIAL_VAMPIRE]) MODEL_FILES[m.id] = path.join(REPO, 'Witcher', 'Миниатюры монстров', m.model);
for (const m of LEGENDS) MODEL_FILES[m.id] = path.join(REPO, 'Witcher', 'Легендарные монстры', m.model);
MODEL_FILES.SHIP = path.join(REPO, 'Witcher', 'Прочее', 'Корабль.obj');
MODEL_FILES.DAGON = path.join(REPO, 'Witcher', 'Миниатюры монстров', 'Дагон.obj');   // «Скеллиге»
const modelCache = new Map();
export const MODEL_TRIS = 40000;
const TEXTURED_MODEL_TRIS = 160000; // keep painted miniature materials for detailed but reasonable OBJ meshes.
export function modelJson(key, tris = MODEL_TRIS) {
    const ck = key + '@' + tris;
    if (modelCache.has(ck)) return modelCache.get(ck);
    const file = MODEL_FILES[key];
    if (!file || !fs.existsSync(file)) return null;
    const source = fs.readFileSync(file, 'utf8');
    // Keep supplied paint textures for models that fit the existing triangle budget. Fall back
    // to the clustered, game-tinted mesh for unusually dense OBJ files instead of uploading an
    // unbounded textured mesh.
    const texture = path.join(HERE, 'client', 'assets', 'models', key + '.jpg');
    const textured = fs.existsSync(texture) ? objToTexturedMesh(source) : null;
    const mesh = textured && textured.i.length / 3 <= Math.max(tris, TEXTURED_MODEL_TRIS) ? textured : objToMesh(source, { targetTris: tris });
    if (mesh === textured) mesh.texture = '/client/assets/models/' + key + '.jpg';
    const json = JSON.stringify(mesh);
    modelCache.set(ck, json);
    return json;
}

/** Real card art dropped into client/art/<ID>.jpg|png|webp replaces the placeholder. */
export function artIndex() {
    const idx = {};
    try { for (const f of fs.readdirSync(path.join(HERE, 'client', 'art'))) { const mm = /^(.+)\.(jpe?g|png|webp|svg)$/i.exec(f); if (mm) idx[mm[1]] = f; } } catch { /* no art yet */ }
    return idx;
}
export function indexHtml(build, extra = '') {
    return fs.readFileSync(path.join(HERE, 'client', 'index.html'), 'utf8').replace('<script type="module" src="app.js"></script>',
        `<script>window.__BUILD='${build}';${extra}</script><script type="module" src="app.js?v=${build}"></script>`);
}
