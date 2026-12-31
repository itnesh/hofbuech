// Stündlicher Hintergrund-Job (GitHub Actions): akenza-Füllstände und Agrometeo-Wetterdaten nach Firestore.
// Zugangsdaten stehen in hoefe/{HOF}/einstellungen/main (in der App unter Einstellungen > Sensoren erfasst).
import admin from 'firebase-admin';

const HOF = process.env.HB_HOF || 'bannhalde';
// Das Repo ist öffentlich, also auch die Logs der GitHub-Jobs: Hofdaten nur lokal mit DETAIL_LOG=1 ausgeben, nie im Workflow setzen.
const detail = process.env.DETAIL_LOG === '1' ? console.log : () => { };
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const base = db.collection('hoefe').doc(HOF);
const set = (await base.collection('einstellungen').doc('main').get()).data() || {};
const now = Date.now();

async function push(title, body, url = './#/kalender') {
  const g = (await base.collection('geraete').get()).docs.map(d => ({ id: d.id, ...d.data() }));
  for (const x of g) {
    try { await admin.messaging().send({ token: x.token, data: { title, body, url, tag: 'sensor-' + title }, webpush: { headers: { Urgency: 'high', TTL: '21600' } } }); }
    catch (e) { console.log('Push-Fehler', e.code); detail(x.id); }
  }
}

// ---------- akenza ----------
// Tekelek: Fehlecho = SRSSI < 4, SRC 0 (kein Echo) oder SRC 1-2 mit schwachem Echo (SRSSI < 8)
const echoOk = d => { const c = typeof d.src === 'number' ? d.src : 10, r = typeof d.srssi === 'number' ? d.srssi : 10; return r >= 4 && c !== 0 && !(c <= 2 && r < 8); };
const pickKey = (keys, re, not) => keys.find(k => re.test(k) && !(not && not.test(k)));
async function batterie(deviceId) {
  for (const topic of ['lifecycle', 'default', 'battery']) {
    try {
      const r = await fetch(`https://api.akenza.io/v3/devices/${deviceId}/query?topic=${topic}&limit=1`, { headers: { 'x-api-key': set.akenzaKey, accept: 'application/json' } });
      if (!r.ok) continue;
      const j = await r.json(); const a = Array.isArray(j) ? j : (j.data || []);
      const d = a[0] && (a[0].data || a[0]); if (!d) continue;
      const k = Object.keys(d).find(k => /batt/i.test(k) && typeof d[k] === 'number');
      if (k) { detail('Batterie', topic, k, d[k]); return d[k]; }
    } catch (e) { }
  }
  return null;
}
// Ganzes Jahr aus der akenza DB: POST mit skip (GET liefert unabhängig vom Enddatum immer nur die neusten 2000 Messungen).
// Läuft einmal pro Gerät (Feld histVoll in Firestore), danach reicht stündlich die GET-Abfrage. Bei Fehler null, nächster Lauf versucht es wieder.
const HIST_VOLL = 1;
async function jahrLaden(deviceId, name, von = now - 366 * 864e5) {
  const gt = new Date(von).toISOString(), seen = new Set(), arr = [];
  for (let seite = 0, skip = 0; seite < 60; seite++) {
    const r = await fetch(`https://api.akenza.io/v3/devices/${deviceId}/query`, { method: 'POST', headers: { 'x-api-key': set.akenzaKey, accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'measurement', timestamp: { gt }, limit: 2000, skip }) });
    if (!r.ok) { console.log(name, 'Jahr laden HTTP', r.status, 'Seite', seite + 1); return null; }
    const j = await r.json(), a = Array.isArray(j) ? j : (j.data || j.items || j.results || []);
    const neu = a.filter(x => { const k = x.timestamp || x.time || x.createdAt; if (seen.has(k)) return false; seen.add(k); return true; });
    if (!neu.length) { console.log(name, 'Jahr geladen, Seiten', seite, 'Messungen', arr.length); return arr; }
    arr.push(...neu); skip += a.length;
  }
  console.log(name, 'Jahr laden: zu viele Seiten'); return null;
}
async function akenza(id, deviceId, name, leer, voll) {
  const vorher = (await base.collection('sensoren').doc(id).get()).data() || {};
  const jahr = vorher.histVoll === HIST_VOLL ? null : await jahrLaden(deviceId, name).catch(e => { console.log(name, 'Jahr laden', e.message); return null; });
  // Seitenweise rückwärts laden bis 365 Tage
  const von = now - 366 * 864e5; let ende = now + 3600e3, arr = jahr || [], j = null;
  for (let seite = 0; seite < 12 && !(jahr && jahr.length); seite++) {
    const qs = `topic=measurement&limit=2000&startDate=${encodeURIComponent(new Date(von).toISOString())}&endDate=${encodeURIComponent(new Date(ende).toISOString())}`;
    const r = await fetch(`https://api.akenza.io/v3/devices/${deviceId}/query?${qs}`, { headers: { 'x-api-key': set.akenzaKey, accept: 'application/json' } });
    if (!r.ok) { console.log(name, 'HTTP', r.status); detail((await r.text()).slice(0, 300)); if (!arr.length) return; break; }
    j = await r.json();
    const a = Array.isArray(j) ? j : (j.data || j.items || j.results || []);
    if (!a.length) break;
    arr = arr.concat(a);
    const ts = a.map(x => Date.parse(x.timestamp || x.time || x.createdAt)).filter(Boolean), min = Math.min(...ts);
    if (!isFinite(min) || min >= ende || min <= von || a.length < 2000) break;
    ende = min - 1;
  }
  const seen = new Set(); arr = arr.filter(x => { const k = x.timestamp || x.time || x.createdAt; if (seen.has(k)) return false; seen.add(k); return true; });
  const rows = arr.map(x => ({ t: Date.parse(x.timestamp || x.time || x.createdAt), d: x.data || x }))
    .filter(x => x.t && x.d && typeof x.d === 'object').sort((a, b) => a.t - b.t);
  if (!rows.length) { console.log(name, 'keine Daten'); detail(JSON.stringify(j).slice(0, 300)); return; }
  const keys = Object.keys(rows[rows.length - 1].d).filter(k => typeof rows[rows.length - 1].d[k] === 'number');
  const kW = set['sensKey_' + id] || pickKey(keys, /fill|level|percent|prozent|füll/i, /batt/i) || pickKey(keys, /.*/, /batt|temp|rssi|snr|signal/i);
  const kB = pickKey(keys, /batt/i);
  detail(name, 'Felder', keys.join(','), '-> Wert', kW, 'Batterie', kB);
  detail(name, 'Zeitraum', new Date(rows[0].t).toISOString(), 'bis', new Date(rows[rows.length - 1].t).toISOString(), 'letzte Werte', rows.slice(-3).map(x => x.d[kW]).join(', '));
  const pts = rows.filter(x => typeof x.d[kW] === 'number' && echoOk(x.d)).map(x => [x.t, Math.round(x.d[kW] * 10) / 10]);
  const echoFehler = rows.length - pts.length; if (echoFehler) console.log(name, 'Fehlecho ignoriert (SRC/SRSSI)', echoFehler);
  const last = rows[rows.length - 1];
  const serie48 = pts.filter(p => p[0] >= now - 48 * 3600e3);
  const serie30 = []; let lastT = 0;
  for (const p of pts.filter(p => p[0] >= now - 30 * 864e5)) if (p[0] - lastT >= 3 * 3600e3) { serie30.push(p); lastT = p[0]; }
  const ref = base.collection('sensoren').doc(id);
  const prev = vorher;
  detail(name, 'Vorher in Firestore: quelle', prev.quelle || 'job', 'aktualisiert', prev.aktualisiert ? new Date(prev.aktualisiert).toISOString() : '-', 'letzter Messwert', prev.last ? new Date(prev.last.zeit).toISOString() : '-');
  const wert = typeof last.d[kW] === 'number' ? last.d[kW] : null;
  const L = parseFloat(leer), V = parseFloat(voll);
  const ok = isFinite(L) && isFinite(V) && L !== V;
  const pct = x => ok ? Math.round((L - x) / (L - V) * 1000) / 10 : null;
  const gut = q => q !== null && q >= 0 && q <= 100; // ausserhalb 0-100% = Messfehler, wird ignoriert
  const lastOk = ok ? [...pts].reverse().find(p => gut(pct(p[1]))) : null;
  const prozent = ok ? (lastOk ? pct(lastOk[1]) : null) : null;
  const bat = kB ? last.d[kB] : await batterie(deviceId);
  const conv = p => { const q = pct(p[1]); return { 0: p[0], 1: q === null ? p[1] : q }; };
  const filt = a => ok ? a.filter(p => gut(pct(p[1]))) : a;
  const tag = {}; for (const p of filt(pts.filter(p => p[0] >= now - 365 * 864e5))) { const d = new Date(p[0] + 3600e3).toISOString().slice(0, 10); (tag[d] = tag[d] || []).push(p[1]); }
  const serie365x = Object.keys(tag).sort().map(d => { const v = tag[d]; const m = v.reduce((a, b) => a + b, 0) / v.length; const q = ok ? pct(m) : m; return { 0: Date.parse(d + 'T12:00:00Z'), 1: Math.round(q * 10) / 10 }; });
  // Stündlich kommen nur die neusten 2000 Messungen: ältere Tageswerte bleiben in Firestore, bis 365 Tage. Der älteste Tag der Abfrage ist angeschnitten und überschreibt keinen vorhandenen Wert
  const hm = {}; for (const p of (prev.serie365 || [])) if (p[0] >= now - 365 * 864e5) hm[p[0]] = p[1]; serie365x.forEach((p, i) => { if ((jahr && jahr.length) || i || hm[p[0]] === undefined) hm[p[0]] = p[1]; });
  const hist = Object.keys(hm).map(Number).sort((a, b) => a - b).map(t => ({ 0: t, 1: hm[t] }));
  const fehler = ok ? pts.filter(p => !gut(pct(p[1]))).length : 0; if (fehler) console.log(name, 'Messfehler ignoriert', fehler);
  const gT = lastOk ? lastOk[0] : pts.length ? pts[pts.length - 1][0] : 0, fr = rows.find(x => x.t > gT);
  const fehlerSeit = fr ? fr.t : null, fehlerInfo = fr ? { wert: last.d[kW] ?? null, src: last.d.src ?? null, srssi: last.d.srssi ?? null, zeit: last.t } : null;
  let fehlerPush = prev.fehlerPush || null;
  if (fehlerSeit && now - fehlerSeit > 6 * 3600e3 && fehlerPush !== fehlerSeit) { await push(`${name}: Sensor liefert Fehlmessungen`, `Seit ${new Date(fehlerSeit).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })} keine gültige Messung (SRC ${fehlerInfo.src}, SRSSI ${fehlerInfo.srssi}). Sensor prüfen.`, './#/journale/' + id); fehlerPush = fehlerSeit; }
  if (!fehlerSeit) fehlerPush = null;
  detail(name, 'Fehlmessungen seit', fehlerSeit ? new Date(fehlerSeit).toISOString() : '-', JSON.stringify(fehlerInfo));
  let alarm = prev.alarm ?? 100;
  if (prozent !== null) {
    const stufe = Math.ceil(prozent / 10) * 10; // 28 -> 30
    if (stufe < alarm && stufe <= 50) { await push(`${name}: unter ${stufe}%`, `Aktuell ${Math.round(prozent)}% (${new Date(lastOk[0]).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })})`, './#/journale/' + id); alarm = stufe; }
    if (stufe > alarm) alarm = stufe; // wieder gefüllt -> Alarmstufe zurücksetzen
  }
  await ref.set({ id, name, typ: 'fuellstand', einheit: prozent === null ? 'cm' : '%', keyWert: kW, keyBatterie: kB || null, last: { zeit: lastOk ? lastOk[0] : last.t, wert: lastOk ? lastOk[1] : wert, prozent, batterie: bat ?? null }, serie48: filt(serie48).map(conv), serie30: filt(serie30).map(conv), serie365: hist, alarm, fehlerSeit, fehlerInfo, fehlerPush, histVoll: jahr && jahr.length ? HIST_VOLL : prev.histVoll || null, aktualisiert: now, quelle: 'job' });
  // Mehrjahresvergleich: Tagesmittel je Kalenderjahr, eigenes Dokument (die App schreibt nur in die Sensor-Dokumente).
  // Beim ersten Lauf alles, was die akenza DB hergibt, danach laufend aus serie365 ergänzt.
  if (id === 'wasserstand' && ok) {
    const refJ = base.collection('sensoren').doc(id + '_jahre'), alt = (await refJ.get()).data() || {}, jahre = alt.jahre || {};
    const setz = (tag, v) => { const y = tag.slice(0, 4); if (!jahre[y]) jahre[y] = Array(366).fill(null); jahre[y][(Date.parse('2024' + tag.slice(4)) - Date.parse('2024-01-01')) / 864e5] = v; };
    let voll = alt.voll || null;
    if (!voll) {
      const alle = await jahrLaden(deviceId, name + ' alle Jahre', Date.parse('2015-01-01')).catch(e => { console.log(name, 'alle Jahre', e.message); return null; });
      if (alle && alle.length) {
        const T = {};
        for (const x of alle) { const t = Date.parse(x.timestamp || x.time || x.createdAt), d = x.data || x; if (!t || typeof d[kW] !== 'number' || !echoOk(d) || !gut(pct(d[kW]))) continue; const k = new Date(t + 3600e3).toISOString().slice(0, 10); (T[k] = T[k] || []).push(d[kW]); }
        for (const k of Object.keys(T)) setz(k, Math.round(pct(T[k].reduce((a, b) => a + b, 0) / T[k].length) * 10) / 10);
        voll = 1;
      }
    }
    for (const p of hist) setz(new Date(p[0]).toISOString().slice(0, 10), p[1]);
    await refJ.set({ id: id + '_jahre', typ: 'jahre', jahre, voll, aktualisiert: now });
    console.log(name, 'Jahre', Object.keys(jahre).sort().map(y => `${y}: ${jahre[y].filter(v => v !== null).length} Tage`).join(', '));
  }
  console.log(name, 'ok, Punkte', pts.length, 'Tage', hist.length); detail(name, 'Wert', wert);
}

// ---------- Agrometeo / vitimeteo ----------
function reihen(j) {
  const out = [];
  const walk = x => {
    if (Array.isArray(x)) {
      if (x.length >= 2 && typeof x[0] === 'string' && /^\d{4}-\d{2}/.test(x[0]) && typeof x[1] === 'number') { out.push([x[0].slice(0, 7), x[1]]); return; }
      x.forEach(walk); return;
    }
    if (x && typeof x === 'object') {
      const dk = Object.keys(x).find(k => typeof x[k] === 'string' && /^\d{4}-\d{2}/.test(x[k]));
      const vk = Object.keys(x).find(k => typeof x[k] === 'number' && !/^(id|station|year|month)$/i.test(k));
      if (dk && vk) { out.push([x[dk].slice(0, 7), x[vk]]); return; }
      Object.values(x).forEach(walk);
    }
  };
  walk(j); return out;
}
async function vitimeteo(sensor, fn) {
  const st = set.agroStation || '177';
  const url = `https://vitimeteo.ch/api/stations/${st}/weatherdata.json?startdate=2004-01-01&enddate=2099-12-31&groupby=month&sen_list=[[${sensor},'${fn}']]&datastructure=json&cflag=0`;
  const r = await fetch(url, { headers: { Authorization: 'Basic ' + Buffer.from(`${set.agroUser}:${set.agroPass}`).toString('base64') } });
  if (!r.ok) { console.log('vitimeteo', sensor, 'HTTP', r.status); return null; }
  const j = await r.json();
  const rows = reihen(j);
  console.log('vitimeteo', sensor, fn, 'Zeilen', rows.length); detail(rows.slice(-2));
  if (!rows.length) detail('Antwort', JSON.stringify(j).slice(0, 500));
  return rows;
}
// Ausreisser: unplausible Werte und starke Abweichungen vom Monats-Median (über alle Jahre) entfernen
function bereinigen(rows, art) {
  const [lo, hi, floor] = art === 'regen' ? [0, 450, 400] : [-20, 32, 7];
  const med = a => { const b = [...a].sort((x, y) => x - y), n = b.length; return n ? (n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2) : 0; };
  const byM = {}; rows.forEach(([ym, v]) => { if (v >= lo && v <= hi) (byM[ym.slice(5, 7)] = byM[ym.slice(5, 7)] || []).push(v); });
  const out = [];
  for (const [ym, v] of rows) {
    const m = ym.slice(5, 7), a = byM[m] || [], md = med(a), mad = med(a.map(x => Math.abs(x - md)));
    const ok = v >= lo && v <= hi && Math.abs(v - md) <= Math.max(floor, 5 * mad);
    if (!ok) detail('Ausreisser entfernt', art, ym, v, 'Median', md); else out.push([ym, v]);
  }
  return out;
}
function jahresreihen(rows) {
  const y = new Date().getFullYear(), akt = Array(12).fill(null), vor = Array(12).fill(null), sum = Array(12).fill(0), n = Array(12).fill(0);
  let seit = 9999;
  for (const [ym, v] of rows) {
    const yy = +ym.slice(0, 4), m = +ym.slice(5, 7) - 1; if (m < 0 || m > 11) continue;
    seit = Math.min(seit, yy);
    if (yy === y) akt[m] = Math.round(v * 10) / 10;
    else { if (yy === y - 1) vor[m] = Math.round(v * 10) / 10; sum[m] += v; n[m]++; }
  }
  return { akt, vor, avg: sum.map((s, i) => n[i] ? Math.round(s / n[i] * 10) / 10 : null), seit };
}
async function agrometeo() {
  const ref = base.collection('sensoren').doc('agrometeo');
  const prev = (await ref.get()).data() || {};
  if (prev.aktualisiert && now - prev.aktualisiert < 20 * 3600e3 && !process.env.FORCE) return console.log('agrometeo: aktuell');
  const regen = await vitimeteo(6, 'sum');
  const temp = await vitimeteo(set.agroTempSensor || 1, 'avg');
  for (const [n, r] of [['regen', regen], ['temp', temp]]) if (r) detail(n, 'Mai:', r.filter(x => x[0].endsWith('-05')).map(x => x[0].slice(0, 4) + '=' + Math.round(x[1] * 10) / 10).join(' '));
  const R = regen && regen.length ? jahresreihen(bereinigen(regen, 'regen')) : null, T = temp && temp.length ? jahresreihen(bereinigen(temp, 'temp')) : null;
  await ref.set({ id: 'agrometeo', typ: 'agrometeo', station: set.agroStation || '177', jahr: new Date().getFullYear(), seit: (R || T || {}).seit || 2004, regen: R, temp: T, aktualisiert: now });
}

if (set.akenzaKey && process.env.CORS_TEST) {
  for (const m of ['OPTIONS', 'GET']) {
    const r = await fetch(`https://api.akenza.io/v3/devices/${set.sensWasser || '02bdf0b1b64b4c40'}/query?topic=measurement&limit=1`, { method: m, headers: m === 'OPTIONS' ? { Origin: 'https://itnesh.github.io', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-api-key,accept' } : { Origin: 'https://itnesh.github.io', 'x-api-key': set.akenzaKey, accept: 'application/json' } });
    console.log('CORS', m, r.status, [...r.headers].filter(([k]) => /access-control/i.test(k)).map(([k, v]) => k + '=' + v).join(' | ') || 'keine CORS-Header');
  }
}
if (set.akenzaKey) {
  if (set.sensWasser !== '') await akenza('wasserstand', set.sensWasser || '02bdf0b1b64b4c40', 'Wasserstand', set.wasserLeer || 214, set.wasserVoll || 56).catch(e => console.log('Wasserstand', e.message));
  if (set.sensFass !== '') await akenza('traenkefass', set.sensFass || '029412d5966ce1d4', 'Tränkefass', set.fassLeer || 83, set.fassVoll || 9.3).catch(e => console.log('Tränkefass', e.message));
} else console.log('akenza: kein API-Key in den Einstellungen');
// ---------- Wasserqualität (Dragino WQS-LB) ----------
async function wasserqualitaet() {
  await import('../wq.js'); const WQ = globalThis.WQ;
  const dev = set.sensWqs || WQ.DEVICE;
  const ref = base.collection('sensoren').doc('wasserqualitaet');
  const prev = (await ref.get()).data() || {};
  const jahr = prev.histVoll === HIST_VOLL ? null : await jahrLaden(dev, 'Wasserqualität').catch(e => { console.log('Wasserqualität Jahr laden', e.message); return null; });
  const voll = !!(jahr && jahr.length);
  const rows = voll ? jahr.map(x => ({ t: Date.parse(x.timestamp || x.time || x.createdAt), d: x.data || x })).filter(x => x.t && x.d && typeof x.d === 'object').sort((a, b) => a.t - b.t) : await WQ.laden(fetch, set.akenzaKey, dev, 366);
  const pts = WQ.punkte(rows);
  if (!pts.length) return console.log('Wasserqualität: keine Daten', rows.length);
  detail('WQ Rohdaten 48h (Zeit|O2|EC|Temp|BatV):\n' + pts.filter(p => p.t >= now - 48 * 3600e3).map(p => [new Date(p.t).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' }), p.do, p.ec, p.te, p.bat].join(' | ')).join('\n'));
  const r = WQ.auswerten(pts, set, prev, now, voll);
  console.log('Wasserqualität ok, Punkte', pts.length); detail('Wasserqualität', JSON.stringify(r.last), 'Basis', JSON.stringify(r.basis), 'Alarme', r.alarme.map(a => a.k).join(',') || '-');
  // Push nur bei neuer Alarmart, zurücksetzen wenn wieder normal
  const sig = r.alarme.map(a => a.k).sort().join(',');
  const neu = r.alarme.filter(a => !(prev.alarmSig || '').split(',').includes(a.k));
  if (neu.length) await push('Wasserqualität: starke Veränderung', neu.map(a => a.text).join(' · '), './#/journale/wasserqualitaet');
  // Keine Messung seit 6 Stunden: einmal melden
  let stillPush = prev.stillPush || null;
  if (r.last && now - r.last.zeit > 6 * 3600e3) { if (stillPush !== r.last.zeit) { await push('Wasserqualität: keine Messwerte', `Letzte Messung ${new Date(r.last.zeit).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })}. Funk/Batterie prüfen.`, './#/journale/wasserqualitaet'); stillPush = r.last.zeit; } }
  else stillPush = null;
  await ref.set({ ...r, alarmSig: sig, stillPush, histVoll: voll ? HIST_VOLL : prev.histVoll || null, quelle: 'job' });
}
if (set.akenzaKey && set.sensWqs !== '') await wasserqualitaet().catch(e => console.log('Wasserqualität', e.message));

if (set.agroUser && set.agroPass) await agrometeo().catch(e => console.log('agrometeo', e.message));
else console.log('agrometeo: keine Zugangsdaten');
process.exit(0);
