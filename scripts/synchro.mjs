// CIDR-Reminder (GitHub Actions). GitHub startet geplante Jobs oft Stunden zu spät: läuft darum in mehreren Workflows und sendet jede Nachricht pro Tag und Tageshälfte nur einmal (hoefe/{HOF}/pushlog).
// Morgen (04:30-15:00): Schritte von heute, Überfälliges, Besamungstermin noch nicht vereinbart. Vorabend (15:00-22:30): Injektion und Entfernen von morgen.
import { pathToFileURL } from 'node:url';

const addDays = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmt = s => `${['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'][new Date(s + 'T12:00:00Z').getUTCDay()]} ${s.slice(8, 10)}.${s.slice(5, 7)}.`;

const syZ = t => ({ Vormittag: 'früh morgens', Nachmittag: 'nachmittags', mittags: 'nachmittags', Abend: 'abends' })[t] || t || ''; // Werte bis 1.45

export function slotVon(jetzt) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(jetzt).map(x => [x.type, x.value]));
  const m = +p.hour * 60 + +p.minute;
  return { today: `${p.year}-${p.month}-${p.day}`, slot: m >= 270 && m < 900 ? 'morgen' : m >= 900 && m < 1350 ? 'abend' : null };
}
// [{ key, text }] für alle laufenden Synchronisationen (gleiche Logik wie syAktiv in app.js)
export function nachrichten(tiere, ev, today, slot) {
  const out = [], morgen = addDays(today, 1);
  for (const e of ev) {
    if (e.typ !== 'synchro' || e.stopp || !e.besD || today > addDays(e.besD, 14)) continue;
    const t = tiere.find(x => x.id === e.tierId); if (!t || (t.abgang && t.abgang <= today)) continue;
    if (ev.some(b => b.typ === 'besamung' && b.tierId === e.tierId && b.datum > e.datum)) continue;
    const n = t.name || t.ohrmarke || '?', add = (k, text) => out.push({ key: `${e.id}-${k}`, text });
    for (const [k, l] of [['inj', `Injektion${e.menge ? ' ' + e.menge : ''}`], ['ent', 'Spirale entfernen']]) {
      const d = e[k + 'D'], z = syZ(e[k + 'T']); if (e[k + 'Ok'] || !d) continue;
      if (slot === 'abend') { if (d === morgen) add(k, `Morgen ${z === 'früh morgens' ? 'früh' : z}: ${n}, ${l}`); }
      else if (d === today) add(k, `Heute ${z}: ${n}, ${l}`);
      else if (d < today) add(k, `Überfällig seit ${fmt(d)}: ${n}, ${l}`);
    }
    if (slot !== 'morgen') continue;
    if (e.besD === today) add('bes', `Heute ${syZ(e.besT)}: ${n} besamen${e.vereinbart ? '' : ' (Termin nicht vereinbart)'}`);
    else if (e.besD < today) add('bes', `${n}: Besamung vom ${fmt(e.besD)} noch nicht erfasst`);
    else if (!e.vereinbart) add('vb', `${n}: Besamung für ${fmt(e.besD)} ${syZ(e.besT)} vereinbaren`);
  }
  return out;
}

async function main() {
  const { today, slot } = slotVon(new Date()); if (!slot) return console.log('Nachtruhe');
  const { default: admin } = await import('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore(), hof = db.collection('hoefe').doc(process.env.HB_HOF || 'bannhalde');
  const load = async q => (await q.get()).docs.map(d => ({ ...d.data(), id: d.id }));
  const sy = await load(hof.collection('ereignisse').where('typ', '==', 'synchro'));
  if (!sy.length) return console.log('Keine Synchronisation');
  const [bes, tiere, geraete] = await Promise.all([load(hof.collection('ereignisse').where('typ', '==', 'besamung')), load(hof.collection('tiere')), load(hof.collection('geraete'))]);
  const alle = nachrichten(tiere, [...sy, ...bes], today, slot);
  if (!alle.length || !geraete.length) return console.log('Nichts zu senden');
  const log = hof.collection('pushlog').doc(`${today}-${slot}`);
  const neu = await db.runTransaction(async tx => { const d = await tx.get(log), k = (d.exists && d.data().keys) || [], n = alle.filter(x => !k.includes(x.key)); if (n.length) tx.set(log, { keys: [...k, ...n.map(x => x.key)] }); return n; });
  if (!neu.length) return console.log('Schon gesendet');
  // Öffentliches Repo: keine Hofdaten in die Logs
  let ok = 0;
  for (const g of geraete) {
    try { await admin.messaging().send({ token: g.token, data: { title: 'Hofpuls: Spirale', body: neu.map(x => x.text).join('\n'), url: './#/start', tag: `cidr-${today}-${slot}` }, webpush: { headers: { Urgency: 'high', TTL: '43200' } } }); ok++; }
    catch (e) { console.log('Push-Fehler', e.code); }
  }
  if (!ok) await log.set({ keys: admin.firestore.FieldValue.arrayRemove(...neu.map(x => x.key)) }, { merge: true });
  console.log('Nachrichten', neu.length, 'Geräte', ok);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();
