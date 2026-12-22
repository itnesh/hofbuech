"""
Alarme der Abkalbe-Checkliste (Hofpuls) als Push aufs Handy.

Hofpuls legt kuenftige Alarme unter alarme/<besamung>_<regel> ab (um in ms, titel, text, url) und loescht sie,
sobald der Schritt erfasst ist. Dieses Modul schickt faellige Alarme und loescht sie danach.
Aufruf aus fressgitter.anfrage() (alle 10 s), damit ein Update ohne Dienst-Neustart greift.
"""
import time

ALLE_S = 20           # Abfrage-Intervall
ALT_H = 6             # aeltere Alarme (Laptop war aus) nicht mehr schicken, nur loeschen
PULS_S = 900          # Lebenszeichen fuer die Anzeige "Handy-Alarme aktiv"
_zuletzt = _puls = 0
_gesendet = {}        # Dokumentname -> um: kein zweiter Push, falls das Loeschen scheitert


def _wert(f, k):
    v = f.get(k, {})
    if 'integerValue' in v:
        return int(v['integerValue'])
    return v.get('doubleValue', v.get('stringValue', ''))


def lauf(log, s, fs_url, fs_wert, push, jetzt=None):
    global _zuletzt, _puls
    t = jetzt or time.time()
    if t - _zuletzt < ALLE_S:
        return 0
    _zuletzt = t
    r = s.post(fs_url('').rstrip('/') + ':runQuery', timeout=20, json={'structuredQuery': {
        'from': [{'collectionId': 'alarme'}],
        'where': {'fieldFilter': {'field': {'fieldPath': 'um'}, 'op': 'LESS_THAN_OR_EQUAL', 'value': fs_wert(int(t * 1000))}},
        'orderBy': [{'field': {'fieldPath': 'um'}}], 'limit': 20}})
    r.raise_for_status()
    n = 0
    for z in r.json():
        d = z.get('document')
        if not d:
            continue
        f, name = d.get('fields', {}), d['name']
        um = _wert(f, 'um')
        if _gesendet.get(name) != um and t - um / 1000 <= ALT_H * 3600:
            g = push(_wert(f, 'titel') or 'Hofpuls', _wert(f, 'text'), _wert(f, 'url') or './#/start', name.rsplit('/', 1)[-1])
            if not g:
                log.warning('Abkalbe-Alarm: kein Geraet erreicht, neuer Versuch')
                continue
            _gesendet[name] = um
            n += 1
            log.info('Abkalbe-Alarm gesendet an %d Geraet(e)', g)
        # nur loeschen, wenn unveraendert (Hofpuls kann den Alarm inzwischen neu gesetzt haben)
        s.delete('https://firestore.googleapis.com/v1/' + name, params={'currentDocument.updateTime': d['updateTime']}, timeout=20)
    if t - _puls >= PULS_S:
        s.patch(fs_url('sensoren/alarme'), json={'fields': {'aktualisiert': fs_wert(int(t * 1000))}}, timeout=20).raise_for_status()
        _puls = t
    return n
