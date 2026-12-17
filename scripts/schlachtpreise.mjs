// Wöchentlicher Hintergrund-Job (GitHub Actions): QM-Wochenpreise Rindvieh von Proviande (Klasse T3, CHF/kg Schlachtgewicht) nach Firestore.
// Ablage: hoefe/{HOF}/sensoren/schlachtpreise, wochen = { 'JJJJ-KW': [Kuh VK, Rind RG, Kalb KV] }. Bestehende Wochen bleiben erhalten (Vorjahr).
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const XLSX = require('../vendor/xlsx.mini.min.js');

const SEITE = 'https://www.proviande.ch/de/wochenpreise-und-daten-zum-schlachtviehmarkt';
const HOF = process.env.HB_HOF || 'bannhalde';
const KAT = ['VK', 'RG', 'KV'];

export function parse(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames.find(n => /rind/i.test(n))];
  if (!ws) throw new Error('Blatt Rindvieh fehlt');
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true });
  const kopf = rows.findIndex(r => KAT.every(k => r.some(c => String(c).trim() === k)));
  if (kopf < 0) throw new Error('Spalten VK/RG/KV nicht gefunden');
  const ix = KAT.map(k => rows[kopf].findIndex(c => String(c).trim() === k)), out = {};
  for (const r of rows.slice(kopf + 1)) {
    const m = /^\s*(\d{1,2})\s*\/\s*(\d{4})\s*$/.exec(String(r[0] ?? '')); if (!m) continue;
    const v = ix.map(i => r[i]);
    if (!v.every(x => typeof x === 'number' && x > 3 && x < 40)) { console.log('Zeile ignoriert', r[0]); continue; }
    out[`${m[2]}-${m[1].padStart(2, '0')}`] = v;
  }
  if (!Object.keys(out).length) throw new Error('Keine Wochenpreise gefunden');
  return out;
}
export function link(html) {
  const l = [...html.matchAll(/href="([^"]+\.xlsx[^"]*)"/gi)].map(m => m[1].replace(/&amp;/g, '&'));
  const h = l.find(x => { let d = x; try { d = decodeURIComponent(x); } catch (e) { } return /\/Wochenpreise[^/]*aktuelles[^/]*Jahr/i.test(d); });
  if (!h) throw new Error('Excel-Link auf der Proviande-Seite nicht gefunden');
  return new URL(h, SEITE).href;
}
async function hole(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`Proviande HTTP ${r.status}`);
  return r;
}

if (process.argv[1] && import.meta.url.endsWith('/' + process.argv[1].split('/').pop())) {
  const url = link(await (await hole(SEITE)).text());
  const neu = parse(Buffer.from(await (await hole(url)).arrayBuffer()));
  const admin = (await import('firebase-admin')).default;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const ref = admin.firestore().collection('hoefe').doc(HOF).collection('sensoren').doc('schlachtpreise');
  const alt = ((await ref.get()).data() || {}).wochen || {};
  const archiv = JSON.parse(readFileSync(new URL('./schlachtpreise_2025.json', import.meta.url)));
  const wochen = { ...archiv, ...alt, ...neu };
  await ref.set({ id: 'schlachtpreise', typ: 'schlachtpreise', klasse: 'T3', wochen, aktualisiert: Date.now(), quelle: 'job' });
  const k = Object.keys(wochen).sort();
  console.log('Schlachtpreise ok, Wochen', k.length, 'neu', k.length - Object.keys(alt).length, 'letzte', k[k.length - 1], wochen[k[k.length - 1]].join(' / '));
  process.exit(0);
}
