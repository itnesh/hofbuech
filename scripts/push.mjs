// Täglicher Push-Versand (GitHub Actions). Liest hoefe/{HOF} aus Firestore und schickt die Termine des Tages per FCM.
import admin from 'firebase-admin';

const HOF = process.env.HB_HOF || 'bannhalde';
const TEST = process.env.TEST === 'true';
// Das Repo ist öffentlich, also auch die Logs der GitHub-Jobs: Hofdaten nur lokal mit DETAIL_LOG=1 ausgeben, nie im Workflow setzen.
const detail = process.env.DETAIL_LOG === '1' ? console.log : () => { };
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();

const iso = d => d.toISOString().slice(0, 10);
const tz = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Zurich' }));
const today = `${tz.getFullYear()}-${String(tz.getMonth() + 1).padStart(2, '0')}-${String(tz.getDate()).padStart(2, '0')}`;
const addDays = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const diff = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);
const fmt = s => `${s.slice(8, 10)}.${s.slice(5, 7)}.`;

const load = async c => (await db.collection('hoefe').doc(HOF).collection(c).get()).docs.map(d => ({ id: d.id, ...d.data() }));
const [tiere, ev, beh, pz, aus, geraete, setDoc] = await Promise.all(['tiere', 'ereignisse', 'behandlungen', 'parzellen', 'auslauf', 'geraete'].map(load).concat([db.doc(`hoefe/${HOF}/einstellungen/main`).get()]));
const set = { tragzeit: 285, alpVon: '05-25', alpBis: '10-05', ...(setDoc.exists ? setDoc.data() : {}) };
if (set.alpVon === '06-15' && set.alpBis === '09-15') { set.alpVon = '05-25'; set.alpBis = '10-05'; }

const aktiv = t => (!t.zugang || t.zugang <= today) && (!t.geburt || t.geburt <= today) && (!t.abgang || t.abgang > today);
const evOf = (id, typ) => ev.filter(e => e.tierId === id && e.typ === typ).sort((a, b) => a.datum < b.datum ? -1 : 1);
const name = t => t.name || t.ohrmarke || '?';
const chk = await load('checklisten');
const msgs = [];
let ziel = './#/kalender';
const hit = (d, offsets, text) => { for (const o of offsets) if (diff(today, d) === o) { msgs.push(o === 0 ? text : `${text} (in ${o} T., ${fmt(d)})`); return; } };

for (const t of tiere.filter(aktiv)) {
  if (t.geschlecht !== 'w') continue;
  const cal = evOf(t.id, 'abkalbung').filter(e => e.datum <= today).pop();
  const bes = evOf(t.id, 'besamung').filter(e => e.datum <= today && (!cal || e.datum > cal.datum)).pop();
  if (bes && !bes.leer) {
    hit(addDays(bes.datum, set.tragzeit), [7, 1, 0], `Gepl. Abkalbung: ${name(t)}`);
    // nur solange weder Brunst- noch Trächtigkeitskontrolle erfasst ist; Antwort über das Band auf der Startseite
    if (![...evOf(t.id, 'brunstkontrolle'), ...evOf(t.id, 'tkontrolle')].some(e => e.datum > bes.datum)) { const n0 = msgs.length; hit(addDays(bes.datum, 21), [2, 0], `Brunstkontrolle ${name(t)}: wieder brünstig?`); if (msgs.length > n0) ziel = './#/start'; }
    const st = (chk.find(c => c.id === bes.id) || {}).schritte || {}, da = k => st[k] && !st[k].skip;
    if (!['absondern', 'blase', 'teile', 'gekalbert'].some(da)) {
      const rind = !evOf(t.id, 'abkalbung').length && t.gekalbert !== 'ja', w = rind ? 6 : 3;
      if (addDays(bes.datum, +set.tragzeit + 10) === today) { msgs.push(`${name(t)}: 10 Tage über Termin, Tierarzt beiziehen`); ziel = './#/start'; }
      if (da('euter') && addDays(st.euter.z.slice(0, 10), w * 7) === today) { msgs.push(`${name(t)}: ${w} Wochen seit Aufeutern, Tierarzt beiziehen`); ziel = './#/start'; }
    }
    // Trächtigkeitskontrolle: Tag 38 (vor der zweiten Brunst an Tag 42, wie TK_TAG in app.js), nach "unsicher" 14 Tage später
    const alt = ((chk.find(c => c.id === bes.id) || {}).schritte || {}).us, tk = evOf(t.id, 'tkontrolle').filter(e => e.datum > bes.datum).pop() || (alt && { datum: (alt.z || '').slice(0, 10), resultat: alt.skip ? 'skip' : alt.w });
    const faellig = !tk ? addDays(bes.datum, 38) : tk.resultat === 'unsicher' ? addDays(tk.datum, 14) : null;
    if (faellig === today) { msgs.push(`Trächtigkeitskontrolle fällig: ${name(t)}`); ziel = './#/start'; }
  } else {
    const alle = [...evOf(t.id, 'brunst'), ...evOf(t.id, 'brunstkontrolle').filter(e => e.resultat === 'bruenstig')].sort((a, b) => a.datum < b.datum ? -1 : 1).filter(e => !cal || e.datum > cal.datum);
    // wie brunstBasis und zyklusTage in app.js: echte Zykluslänge (Besamung bis erste Brunst, 18-24 Tage), sonst 21
    const br = bes && !(alle.length && alle[alle.length - 1].datum >= bes.datum) ? bes : alle[alle.length - 1];
    if (br) {
      const b0 = evOf(t.id, 'besamung').filter(e => e.datum < br.datum).pop();
      const zl = b0 ? alle.filter(e => e.datum <= br.datum).map(e => diff(b0.datum, addDays(e.datum, { vor: 1, nach: -1 }[e.phase] || 0))).filter(n => n >= 18 && n <= 24) : [], zy = zl.length ? Math.min(...zl) : 21;
      let nx = addDays(br.datum, zy); while (nx < today) nx = addDays(nx, zy); hit(nx, [1, 0], `Gepl. Brunst: ${name(t)}`);
    }
  }
}
for (const b of beh) if (b.freiAb) hit(b.freiAb, [0], `Absetzfrist endet: ${(b.tierIds || []).map(id => name(tiere.find(t => t.id === id) || {})).concat(b.tierText || []).join(', ')} (${b.medikament || ''})`);
const y = today.slice(0, 4);
for (const z of pz) {
  if (z.schnittAb) hit(`${y}-${z.schnittAb}`, [3, 0], `Schnitt erlaubt ab heute: ${z.name}`);
  if (z.fruehBis) hit(`${y}-${z.fruehBis}`, [7, 2, 0], `Frühschnitt spätestens: ${z.name}`);
  if (z.schnitt2Ab) hit(`${y}-${z.schnitt2Ab}`, [0], `2. Schnitt erlaubt: ${z.name}`);
}
const [lab, auf] = await Promise.all(['labiola', 'aufgaben'].map(load));
for (const o of lab) if (o.szp) hit(`${y}-${o.szp}`, [3, 0], `Labiola Obj. ${o.nr} ${o.flurname || ''}: Schnitt erlaubt`);
// gleiche Auswahl wie die App (labAufg/aufgabeFaellig): ohne archivierte, ohne Duplikate (vid), nur im Vertragszeitraum
const seenVid = new Set();
const aufAktiv = auf.filter(a => !a.archiv && (!a.vid || (seenVid.has(a.vid) ? false : seenVid.add(a.vid))));
for (const a of aufAktiv) {
  if (a.art !== 'einmalig' && ((a.vonJahr && +y < a.vonJahr) || (a.bisJahr && +y > a.bisJahr))) continue;
  const due = a.art === 'einmalig' ? a.faellig : (a.faelligMT ? `${y}-${a.faelligMT}` : null);
  if (!due || !due.startsWith(y) || (a.erledigt || {})[y]) continue;
  hit(due, [14, 3, 0], `Labiola-Pendenz: ${a.titel}`);
  if (diff(due, today) > 0 && diff(due, today) % 7 === 0) msgs.push(`Überfällig: ${a.titel}`);
}
const alpIst = aus.some(a => a.typ === 'Alp' && a.datum.startsWith(y));
if (!alpIst) hit(`${y}-${set.alpVon}`, [7, 0], 'Alpauffahrt (geplant)');
hit(`${y}-${set.alpBis}`, [7, 0], 'Alpabfahrt (geplant)');

// 1. Januar: Journale des Vorjahres als PDF speichern (Band auf der Startseite, gleiche Schlüssel wie JPDF in app.js)
if (today.endsWith('-01-01')) {
  const ok = (set.journalPdf || {})[String(+y - 1)] || {};
  if (['beh', 'auslaufJahr', 'feld'].some(k => !ok[k])) { msgs.push(`Journale ${+y - 1} als PDF speichern: Behandlungsjournal, Auslaufjournal, Wiesenjournal`); ziel = './#/start'; }
}

if (TEST && !msgs.length) msgs.push('Test: Push funktioniert.');
console.log(today, 'Termine', msgs.length, 'Geräte', geraete.length); detail(msgs);
if (!msgs.length || !geraete.length) process.exit(0);

const title = msgs.length === 1 ? 'Hofpuls' : `Hofpuls: ${msgs.length} Termine`;
const body = msgs.join('\n');
for (const g of geraete) {
  try {
    await admin.messaging().send({ token: g.token, data: { title, body, url: ziel, tag: 'tag-' + today }, webpush: { headers: { Urgency: 'high', TTL: '43200' } } });
    console.log('gesendet'); detail(g.id);
  } catch (e) {
    console.log('Fehler', e.code); detail(g.id);
    if (['messaging/registration-token-not-registered', 'messaging/invalid-argument'].includes(e.code)) await db.doc(`hoefe/${HOF}/geraete/${g.id}`).delete();
  }
}
