// Which table this tab sits at. The LAN server has a single table and no code; in the cloud
// (window.__CLOUD, set by cloud/build.mjs) every table is a link: /client/?table=<code>.
import { Store } from './store.js';

const VALID = /^[a-z0-9]{10,32}$/;
const newCode = () => [...crypto.getRandomValues(new Uint8Array(12))].map(b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

function currentTable() {
    if (!window.__CLOUD) return '';
    const asked = new URLSearchParams(location.search).get('table');
    const last = Store.get('table', null);
    const code = VALID.test(asked || '') ? asked : VALID.test(last || '') ? last : newCode();
    Store.set('table', code);
    if (asked !== code) history.replaceState(null, '', '?table=' + code);
    return code;
}
export const TABLE = currentTable();
/** Storage key of something that belongs to one table (the seat token, the prepared turn). */
export const tableKey = (key) => (TABLE ? key + '.' + TABLE : key);
export const tableLink = () => location.origin + '/?table=' + TABLE;
export function newTable() { location.search = '?table=' + newCode(); }
