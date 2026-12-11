// Tests der Funktionen aus v0.7: Notizen und Namensverlauf, Ausblenden und Löschen von Nodes, Null Island, Flieger,
// Erwähnungen und Benachrichtigung je Kanal, Kartenmarkierungen, gefilterter Export, Signatur, Beacons, Statusmeldung,
// Übertragungsweg (Funk/MQTT/UDP), automatisches Löschen nicht gehörter Nodes.
// Läuft nach v06-test.js gegen denselben Server (siehe test/run.sh) und schickt Pakete über die erste Mock-Node.
'use strict';
const path = require('path');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18081';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let COOKIE = '', CONN = '';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
async function call(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { ...(COOKIE ? { Cookie: COOKIE } : {}), ...(CONN ? { 'X-Conn': CONN } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, text, json };
}
const get = (p) => call('GET', p), post = (p, b) => call('POST', p, b);
async function mock(p, body) { const r = await fetch(MOCK + p, { method: 'POST', body: JSON.stringify(body) }); return r.ok; }
async function until(fn, ms = 15000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } }
const nodeOf = async (num) => (await get('/api/panel/nodes')).json?.nodes.find((n) => n.num === num);

(async () => {
  if (process.env.PANEL_PASSWORD) {
    const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
    COOKIE = (r.headers.get('set-cookie') || '').split(';')[0];
  }
  // Immer die erste Mock-Node ansprechen (nach v06 sind zwei verbunden)
  const conns = (await get('/api/connections')).json;
  CONN = String(conns.list.find((c) => c.name === 'Mock')?.id || '');
  const ME = (await get('/api/panel/nodes')).json.me;

  console.log('[1] Null Island, Statusmeldung, Übertragungsweg, Signatur');
  const A = 0x0a070001, B = 0x0a070002, C = 0x0a070003;
  await mock('/_packet', { from: A, port: 3, type: 'Position', payload: { latitudeI: 500000, longitudeI: 300000, time: Math.floor(Date.now() / 1000) } });
  await mock('/_packet', { from: A, port: 1, text: 'hallo' });
  const a = await until(async () => { const n = await nodeOf(A); return n && n; });
  check('Position bei 0,05/0,03 (Null Island) wird verworfen', a && a.lat == null, JSON.stringify(a));
  await mock('/_packet', { from: A, port: 3, type: 'Position', payload: { latitudeI: 476600000, longitudeI: 91700000, altitude: 9500, time: Math.floor(Date.now() / 1000) } });
  check('Echte Position wird übernommen', !!(await until(async () => (await nodeOf(A))?.lat > 47)));
  await mock('/_packet', { from: B, port: 36, type: 'StatusMessage', payload: { status: 'Bin bis Sonntag unterwegs' } });
  check('Statusmeldung (NODE_STATUS_APP) steht an der Node', !!(await until(async () => (await nodeOf(B))?.status_text === 'Bin bis Sonntag unterwegs')));
  await mock('/_packet', { from: B, port: 1, text: 'über UDP', transport: 6 });
  check('Weg UDP aus transport_mechanism', !!(await until(async () => (await nodeOf(B))?.last_transport === 'udp')));
  await mock('/_packet', { from: C, port: 1, text: 'über MQTT', viaMqtt: true });
  check('Weg MQTT', !!(await until(async () => (await nodeOf(C))?.last_transport === 'mqtt')));
  await mock('/_packet', { from: A, port: 1, text: 'signiert und an @TST1', signed: true });
  const msgs = await until(async () => { const m = (await get('/api/panel/messages?conv=ch:0')).json; return m?.messages.find((x) => x.text === 'signiert und an @TST1') && m; });
  const sm = msgs?.messages.find((x) => x.text === 'signiert und an @TST1');
  check('Nachricht trägt Signatur und Weg', sm?.signed === true && sm?.link === 'rf', JSON.stringify(sm));
  const um = msgs?.messages.find((x) => x.text === 'über UDP');
  check('Nachricht über UDP ist als udp markiert', um?.link === 'udp', JSON.stringify(um));
  const info = (await get(`/api/panel/message-info?key=${sm?.key}`)).json;
  check('Nachrichteninfo: signiert, Weg', info?.signed === true && info?.link === 'rf', JSON.stringify(info));

  console.log('\n[2] Flieger');
  let ns = await post('/api/panel/node-settings', { airAlt: 3000, airMap: 'recent' });
  check('Einstellung Flieger speichern', ns.json?.airAlt === 3000 && ns.json?.airMap === 'recent', ns.text);
  check('Ungültige Höhe abgelehnt', (await post('/api/panel/node-settings', { airAlt: 50 })).status === 400);
  check('Node in 9500 m ist ein Flieger (Liste)', (await nodeOf(A))?.air === true);
  const pos = (await get('/api/panel/positions?range=24h')).json;
  check('Karte: Flieger markiert, Einstellung mitgeliefert', pos.nodes.find((n) => n.num === A)?.air === true && pos.nodeSettings?.airMap === 'recent');
  await post('/api/panel/node-settings', { airAlt: 0 });
  check('Höhe 0 schaltet die Erkennung ab', (await nodeOf(A))?.air === false);
  await post('/api/panel/node-settings', { airAlt: 2000, airMap: 'show' });

  console.log('\n[3] Notiz und Namensverlauf');
  let r = await post('/api/panel/node-note', { num: A, note: 'Antenne auf dem Dach\r\nBesitzer: Max' });
  check('Notiz speichern', r.json?.note === 'Antenne auf dem Dach\nBesitzer: Max', r.text);
  check('Notiz in der Liste', (await nodeOf(A))?.note === 'Antenne auf dem Dach\nBesitzer: Max');
  check('Zu lange Notiz abgelehnt', (await post('/api/panel/node-note', { num: A, note: 'x'.repeat(4001) })).status === 400);
  await mock('/_nodeinfo', { from: A, user: { id: '!0a070001', longName: 'Alpha Eins', shortName: 'ALF1' } });
  await until(async () => (await nodeOf(A))?.long_name === 'Alpha Eins');
  await mock('/_nodeinfo', { from: A, user: { id: '!0a070001', longName: 'Alpha Zwei', shortName: 'ALF2' } });
  await until(async () => (await nodeOf(A))?.long_name === 'Alpha Zwei');
  const det = (await get(`/api/panel/nodes/${A}`)).json;
  check('Namensverlauf: neuester zuerst, beide Namen', det.names?.[0]?.long === 'Alpha Zwei' && det.names.some((x) => x.long === 'Alpha Eins'), JSON.stringify(det.names));
  check('Vollansicht liefert Notiz und Signatur-Zähler', det.note?.text?.startsWith('Antenne') && det.signatures?.signed >= 1, JSON.stringify({ note: det.note, s: det.signatures }));
  await post('/api/panel/node-note', { num: A, note: '' });
  check('Leere Notiz löscht', (await nodeOf(A))?.note == null);

  console.log('\n[4] Beacon');
  await mock('/_packet', { from: C, port: 37, type: 'MeshBeacon', payload: { message: 'Willkommen im Testnetz', offerChannel: { name: 'Testnetz', psk: Buffer.from([1]).toString('base64') }, offerRegion: 'EU_868', offerPreset: 'MEDIUM_FAST' } });
  const bc = await until(async () => (await get('/api/panel/beacons')).json?.beacons.find((x) => x.num === C));
  check('Beacon mit Text, Kanal (Standardschlüssel), Region und Preset', bc?.message === 'Willkommen im Testnetz' && bc.channel?.name === 'Testnetz' && bc.channel.defaultKey && bc.region === 'EU_868' && bc.preset === 'MEDIUM_FAST', JSON.stringify(bc));
  check('Beacon gibt den Schlüssel nicht heraus', !JSON.stringify(bc).includes('psk'));

  console.log('\n[5] Ausblenden und Löschen');
  await post('/api/panel/node-hide', { num: A, hidden: true });
  check('Ausgeblendet in der Liste markiert', (await nodeOf(A))?.is_hidden === true);
  const pos2 = (await get('/api/panel/positions?range=24h')).json;
  check('Ausgeblendete Node fehlt auf der Karte (Anzahl gemeldet)', !pos2.nodes.some((n) => n.num === A) && pos2.hidden >= 1);
  check('Eigene Node lässt sich nicht ausblenden', (await post('/api/panel/node-hide', { num: ME, hidden: true })).status === 400);
  await post('/api/panel/node-hide', { num: A, hidden: false });
  check('Wieder eingeblendet', (await nodeOf(A))?.is_hidden === false);
  r = await post('/api/panel/node-delete', { num: C, data: true, nodedb: true });
  check('Node löschen', r.json?.ok === true, r.text);
  check('Gelöschte Node fehlt in der Liste', !(await nodeOf(C)));
  const rec = await until(async () => (await (await fetch(MOCK + '/_received')).json()).find((x) => x.admin?.removeByNodenum === C));
  check('Auch aus der NodeDB der Node entfernt (Admin remove_by_nodenum)', !!rec);
  const aud = (await get('/api/panel/audit?limit=10')).json;
  check('Löschen steht im Protokoll', aud.some((x) => x.action === 'node-delete'));
  await mock('/_packet', { from: A, port: 71, type: 'NeighborInfo', payload: { nodeId: A, neighbors: [{ nodeId: C, snr: 5 }] } });
  await sleep(2000);
  check('Erwähnung in Nachbar-Infos holt die gelöschte Node nicht zurück', !(await nodeOf(C)));
  await mock('/_packet', { from: C, port: 1, text: 'wieder da' });
  check('Gelöschte Node erscheint beim nächsten Paket neu', !!(await until(async () => await nodeOf(C))));
  check('Eigene Node lässt sich nicht löschen', (await post('/api/panel/node-delete', { num: ME })).status === 400);

  console.log('\n[6] Kartenmarkierungen');
  r = await post('/api/panel/mark', { lat: 47.68, lon: 9.22, name: 'Repeater Kirchturm?', note: 'Höhe ca. 40 m' });
  const mk = r.json?.marks?.find((x) => x.name === 'Repeater Kirchturm?');
  check('Markierung anlegen', !!mk && mk.note === 'Höhe ca. 40 m', r.text);
  r = await post('/api/panel/mark', { id: mk?.id, lat: 47.69, lon: 9.23, name: 'Repeater Kirchturm', note: '' });
  check('Markierung ändern', r.json?.marks?.find((x) => x.id === mk?.id)?.name === 'Repeater Kirchturm' && r.json.marks.find((x) => x.id === mk?.id).note === null);
  check('Ohne Name abgelehnt', (await post('/api/panel/mark', { lat: 1, lon: 1, name: '' })).status === 400);
  check('Ungültige Koordinaten abgelehnt', (await post('/api/panel/mark', { lat: 91, lon: 1, name: 'x' })).status === 400);
  r = await post('/api/panel/mark-delete', { id: mk?.id });
  check('Markierung löschen', !r.json?.marks?.some((x) => x.id === mk?.id));

  console.log('\n[7] Gefilterter Export');
  const csv = async (q) => (await get(`/api/panel/export?what=messages&format=json&${q}`)).json;
  let ex = await csv('conv=ch:0&q=UDP');
  check('Export: Text enthält', ex.rows.length >= 1 && ex.rows.every((x) => /udp/i.test(x.text)), JSON.stringify(ex.rows.slice(0, 2)));
  check('Export: Spalten Weg und Signatur', ex.rows.find((x) => x.text === 'über UDP')?.transport === 'udp');
  ex = await csv(`from=${B}`);
  check('Export: nur ein Absender', ex.rows.length >= 1 && ex.rows.every((x) => x.from_id === '!0a070002'));
  ex = await csv('since=2000-01-01&until=2000-01-02');
  check('Export: Zeitraum ohne Treffer', ex.rows.length === 0);
  check('Export: falsches Datum abgelehnt', (await get('/api/panel/export?what=messages&format=json&since=gestern')).status === 400);
  ex = await csv('q=100%25');
  check('Export: % im Suchtext ist kein Platzhalter', ex.rows.every((x) => x.text.includes('100%')));

  console.log('\n[8] Erwähnungen und Benachrichtigung je Kanal');
  const { mentions } = require(path.join(__dirname, '..', 'app', 'notify.js'));
  check('Erwähnung erkannt (@Kurzname, Groß/klein, Satzzeichen)', mentions('hey @tst1, da?', ['TST1']) && mentions('@Test Base hallo', ['Test Base']));
  check('Keine Erwähnung in E-Mail-Adressen oder längeren Wörtern', !mentions('mail@TST1x', ['TST1']) && !mentions('a@TST1', ['TST1']) && !mentions('@TST10', ['TST1']));
  let nv = await post('/api/notify', { chanMode: { key: `${ME}:0`, mode: 'mention' } });
  check('Kanal auf „nur bei Erwähnung“', nv.json?.chanModes?.[`${ME}:0`] === 'mention', nv.text);
  check('Ungültiger Kanal abgelehnt', (await post('/api/notify', { chanMode: { key: 'x', mode: 'all' } })).status === 400);
  nv = await post('/api/notify', { chanMode: { key: `${ME}:0`, mode: 'default' } });
  check('Zurück auf „wie eingestellt“', !nv.json?.chanModes?.[`${ME}:0`]);
  nv = await post('/api/notify', { mentions: false });
  check('Erwähnungen immer melden abschaltbar', nv.json?.mentions === false);
  await post('/api/notify', { mentions: true });

  console.log('\n[9] Aufbewahrung: nicht gehörte Nodes, Region und Presets');
  const rt = await post('/api/retention', { nodes: 30 });
  check('Nodes nach 30 Tagen löschen speicherbar', rt.json?.settings?.nodes === 30, rt.text);
  await post('/api/retention', { nodes: 0 });
  const cfg = (await get('/api/panel/config')).json;
  check('Konfiguration enthält regionPresets (Mock: keine Angabe = null)', 'regionPresets' in cfg && cfg.regionPresets === null);

  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
