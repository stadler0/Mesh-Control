// Tests der Funktionen aus v0.6: mehrere Nodes gleichzeitig verbunden, Syslog der Funkgeräte, Funkwetter, Hinweis
// "vermutlich unbeaufsichtigt" (is_unmessagable fehlt, Infrastruktur-Rolle).
// Läuft nach v05-test.js gegen denselben Server (siehe test/run.sh). Braucht eine zweite Mock-Node (MOCK2_PORT) und einen
// Ersatz für Open-Meteo (OPEN_METEO_PORT, hier im Test gestartet).
'use strict';
const http = require('http');
const dgram = require('dgram');
const { Pool } = require('pg');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK2_PORT = Number(process.env.MOCK2_PORT || 14404);
const SYSLOG_PORT = Number(process.env.SYSLOG_PORT || 15514);
const OM_PORT = Number(process.env.OPEN_METEO_PORT || 18090);
const METRICS_TOKEN = process.env.METRICS_TOKEN || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MOCK2_NUM = 0x7e570002;
let COOKIE = '';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
async function call(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method, headers: { ...(COOKIE ? { Cookie: COOKIE } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, headers: r.headers, text, json };
}
async function until(fn, ms = 15000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } }

// Syslog-Zeile wie die Firmware schicken
function syslog(lines, host = 'Meshtastic_test', from = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.bind(0, from);
    let i = 0;
    const next = () => {
      if (i >= lines.length) { s.close(); resolve(); return; }
      const [pri, lvl, msg] = lines[i++];
      s.send(Buffer.from(`<${pri}>1 - ${host} meshtastic - - - ﻿[100]: ${lvl} | 12:00:00 100 ${msg}`), SYSLOG_PORT, '127.0.0.1', () => setTimeout(next, 5));
    };
    next();
  });
}

// Ersatz für Open-Meteo: stündliche Werte für 3 Tage zurück und 2 Tage voraus. In 925 hPa sehr feucht und warm -> starke Brechung.
let omCalls = 0, omLastUrl = '', omFail = false;
const om = http.createServer((req, res) => {
  omCalls++; omLastUrl = req.url;
  if (omFail) { res.writeHead(500); res.end('{}'); return; } // Open-Meteo nicht erreichbar
  const now = Math.floor(Date.now() / 3600e3) * 3600;
  const time = [], o = {};
  const keys = ['temperature_2m', 'relative_humidity_2m', 'surface_pressure', 'precipitation', 'cloud_cover', 'temperature_925hPa', 'relative_humidity_925hPa',
    'geopotential_height_925hPa', 'temperature_850hPa', 'relative_humidity_850hPa', 'geopotential_height_850hPa'];
  for (const k of keys) o[k] = [];
  for (let t = now - 72 * 3600; t <= now + 48 * 3600; t += 3600) {
    time.push(t);
    const duct = t > now; // Zukunft: flache, warme und trockene Schicht über feuchtem Boden -> Ducting
    o.temperature_2m.push(10); o.relative_humidity_2m.push(80); o.surface_pressure.push(1000); o.precipitation.push(0); o.cloud_cover.push(50);
    o.temperature_925hPa.push(duct ? 16 : 5); o.relative_humidity_925hPa.push(duct ? 10 : 70); o.geopotential_height_925hPa.push(duct ? 350 : 700);
    o.temperature_850hPa.push(0); o.relative_humidity_850hPa.push(50); o.geopotential_height_850hPa.push(1450);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ elevation: 100, hourly: { time, ...o } }));
});

(async () => {
  const lr = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
  COOKIE = (lr.headers.get('set-cookie') || '').split(';')[0];
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  await new Promise((r) => om.listen(OM_PORT, '127.0.0.1', r));
  let r;

  // ==== 14: mehrere Nodes gleichzeitig ====================================================================================
  console.log('[14] Mehrere Nodes gleichzeitig verbunden');
  r = await call('GET', '/api/connections');
  const first = r.json.state.active;
  const me1 = r.json.state.session?.num;
  check('Ausgangslage: eine Node verbunden', r.json.state.connections.length === 1 && !!me1, JSON.stringify(r.json.state.connections));
  r = await call('POST', '/api/connections', { name: 'Zweite', host: '127.0.0.1', port: first.port, activate: true });
  check('Dieselbe Adresse zweimal -> 409', r.status === 409, `${r.status} ${r.text}`);
  const dupId = (await call('GET', '/api/connections')).json.list.find((c) => c.name === 'Zweite')?.id;
  if (dupId) await call('POST', `/api/connections/${dupId}/delete`, {});
  r = await call('POST', '/api/connections', { name: 'Garten', host: 'localhost', port: MOCK2_PORT, activate: true });
  check('Zweite Node hinzufügen und verbinden', r.status === 200 && r.json.state.connections.length === 2, r.text.slice(0, 300));
  const id2 = r.json.id;
  const both = await until(async () => { const c = (await call('GET', '/api/connections')).json; return c.state.connections.every((x) => x.session) ? c : null; }, 20000);
  // Die zweite Node braucht nach myInfo noch ihre eigene NodeInfo, bis "me" feststeht
  await until(async () => (await call('GET', '/api/panel/state', undefined, { 'X-Conn': String(id2) })).json?.me?.num === MOCK2_NUM, 20000);
  check('Beide Nodes haben eine Datenablage', !!both, JSON.stringify((await call('GET', '/api/connections')).json.state.connections.map((x) => [x.name, !!x.session, x.error])));
  check('Liste: beide aktiv, erste ist Haupt-Node', both?.list.filter((c) => c.active).length === 2 && both.list.find((c) => c.id === first.id)?.primary === true);
  let st1 = await call('GET', '/api/panel/state');
  let st2 = await call('GET', '/api/panel/state', undefined, { 'X-Conn': String(id2) });
  check('Ohne Auswahl: Daten der Haupt-Node', st1.json?.me?.num === me1, st1.text.slice(0, 200));
  check('Header X-Conn wählt die zweite Node', st2.json?.me?.num === MOCK2_NUM, st2.text.slice(0, 200));
  r = await call('GET', `/api/panel/state?conn=${id2}`);
  check('… ebenso ?conn= (für EventSource und Links)', r.json?.me?.num === MOCK2_NUM);
  r = await call('GET', '/api/panel/nodes', undefined, { 'X-Conn': String(id2) });
  check('Getrennte Datenablage (eigene Node-Liste)', r.json?.me === MOCK2_NUM && r.json.nodes.some((n) => n.num === MOCK2_NUM) && !r.json.nodes.some((n) => n.num === me1));
  r = await call('GET', '/api/panel/state', undefined, { 'X-Conn': '9999' });
  check('Unbekannte Verbindung -> Haupt-Node', r.json?.me?.num === me1);
  r = await call('GET', '/api/health');
  check('/api/health zählt beide Nodes', r.json?.nodes === 2 && r.json.connected === true, r.text);
  if (METRICS_TOKEN) {
    // /metrics speichert 10 s zwischen: warten, bis die zweite Node darin auftaucht
    const body = await until(async () => { const t = await (await fetch(BASE + '/metrics', { headers: { Authorization: `Bearer ${METRICS_TOKEN}` } })).text(); return t.includes('!7e570002') ? t : null; }, 15000)
      || await (await fetch(BASE + '/metrics', { headers: { Authorization: `Bearer ${METRICS_TOKEN}` } })).text();
    check('/metrics: beide Nodes mit eigenem Label', /meshcontrol_connections_active 2/.test(body) && body.includes('node_id="!7e570002"') && body.includes(`node_id="!${(me1 >>> 0).toString(16).padStart(8, '0')}"`)
      && /meshcontrol_node_connected\{connection="Garten"/.test(body), body.split('\n').filter((l) => /connected|connections/.test(l)).join(' | '));
    check('… HELP/TYPE je Metrik nur einmal', (body.match(/# TYPE meshcontrol_nodes_known /g) || []).length === 1);
  }
  r = await call('POST', `/api/connections/${id2}/primary`, {});
  check('Haupt-Node wechseln', r.status === 200 && r.json.primary === id2, r.text.slice(0, 200));
  r = await call('GET', '/api/panel/state');
  check('… ohne Auswahl jetzt die zweite Node', r.json?.me?.num === MOCK2_NUM);
  r = await call('POST', `/api/connections/${first.id}/primary`, {});
  check('… und zurück', r.json?.primary === first.id);
  r = await call('POST', '/api/connections/9999/primary', {});
  check('Haupt-Node nur aus verbundenen -> 409', r.status === 409);
  // Automatische Antwort über die Node, die die Nachricht empfangen hat: hier nur, dass beide Sitzungen laufen (Rest in v05)

  // ==== 27: Syslog ==========================================================================================================
  console.log('[27] Syslog der Funkgeräte');
  r = await call('GET', '/api/syslog');
  check('Empfang läuft', r.status === 200 && r.json.enabled === true && r.json.port === SYSLOG_PORT, r.text.slice(0, 200));
  await call('POST', '/api/syslog/clear', {});
  await syslog([[14, 'INFO ', '[Router] Received text msg'], [14, 'DEBUG', '[GPS] Took 1000ms'], [14, 'WARN ', '[RadioIf] busyRx'], [14, 'ERROR', '[Router] Alloc an err=4'],
    [11, 'INFO ', '[WiFi] Connected suchwort']]);
  r = await until(async () => { const x = await call('GET', '/api/syslog'); return x.json.lines.length >= 5 ? x : null; }, 5000);
  check('Fünf Zeilen gespeichert', r?.json.lines.length === 5, JSON.stringify(r?.json.stats));
  const L = r?.json.lines || [];
  check('Neueste zuerst', L[0]?.msg.includes('suchwort') && L[4]?.msg.includes('Received text'));
  check('Vorspann der Firmware entfernt', L.every((x) => !/^\[\d+\]/.test(x.msg) && !/^(INFO|WARN)/.test(x.msg)), L.map((x) => x.msg).join(' | '));
  check('Schweregrad aus dem Text (WARN=4, ERROR=3, DEBUG=7)', L.find((x) => x.msg.includes('busyRx'))?.severity === 4 && L.find((x) => x.msg.includes('Alloc'))?.severity === 3 && L.find((x) => x.msg.includes('GPS'))?.severity === 7);
  check('… PRI zählt, wenn schwerer (11 = Fehler)', L.find((x) => x.msg.includes('suchwort'))?.severity === 3);
  check('Hostname gespeichert', L[0]?.hostname === 'Meshtastic_test');
  const src = r?.json.sources.find((x) => x.src === '127.0.0.1');
  check('Quelle der Verbindung zugeordnet (127.0.0.1 = Mock-Node)', src?.conn === first.id && src.errors === 2, JSON.stringify(r?.json.sources));
  // Über ein Relay verbunden: Absender ist eine andere Adresse, Zuordnung über den Gerätenamen (Meshtastic_ + MAC-Ende)
  await syslog([[14, 'INFO ', 'ueber relay']], 'Meshtastic_0002', '127.0.0.2');
  r = await until(async () => { const x = await call('GET', '/api/syslog'); const s2 = x.json.sources.find((y) => y.src === '127.0.0.2'); return s2 ? s2 : null; }, 5000);
  check('Fremde Adresse über den Gerätenamen der zweiten Node zugeordnet', r?.conn === id2, JSON.stringify(r));
  await call('POST', '/api/syslog/clear', { src: '127.0.0.2' });
  r = await call('GET', '/api/syslog?level=4');
  check('Filter Schweregrad (Warnung und schlimmer)', r.json.lines.length === 3, r.json.lines.map((x) => x.severity).join(','));
  r = await call('GET', '/api/syslog?q=SUCHWORT');
  check('Suche ohne Groß/klein', r.json.lines.length === 1);
  r = await call('GET', '/api/syslog?q=%25');
  check('Suche: % ist kein Platzhalter', r.json.lines.length === 0);
  const lastId = L[0]?.id;
  await syslog([[14, 'INFO ', 'live eins'], [14, 'INFO ', 'live zwei']]);
  r = await until(async () => { const x = await call('GET', `/api/syslog?after=${lastId}`); return x.json.lines.length >= 2 ? x : null; }, 5000);
  check('Live (after=): nur neue, in zeitlicher Reihenfolge', r?.json.lines.length === 2 && r.json.lines[0].msg === 'live eins' && r.json.lines[1].id > r.json.lines[0].id, JSON.stringify(r?.json.lines));
  r = await call('GET', `/api/syslog?before=${lastId}&limit=2`);
  check('Ältere nachladen (before=, limit)', r.json.lines.length === 2 && r.json.lines.every((x) => x.id < lastId) && r.json.hasMore === true);
  r = await call('POST', '/api/syslog/settings', { days: 0 });
  check('Aufbewahrung 0 Tage -> 400', r.status === 400);
  r = await call('POST', '/api/syslog/settings', { days: 3 });
  check('Aufbewahrung speichern', r.status === 200 && r.json.settings.days === 3);
  r = await call('POST', '/api/syslog/clear', { src: '127.0.0.1' });
  check('Quelle leeren', r.status === 200 && (await call('GET', '/api/syslog')).json.lines.length === 0);
  r = await call('GET', '/api/about');
  check('/api/about meldet den Syslog-Port', r.json?.syslog?.port === SYSLOG_PORT);

  // ==== 5: Funkwetter =======================================================================================================
  console.log('[5] Funkwetter');
  const schema = `node_${(me1 >>> 0).toString(16).padStart(8, '0')}`;
  const q = async (sql, a) => { const c = await db.connect(); try { await c.query(`SET search_path TO ${schema}, public`); return await c.query(sql, a); } finally { c.release(); } };
  // Umweltwerte der eigenen Node (48 Std.) und direkt gehörte Pakete
  const now = Date.now();
  for (let i = 0; i < 48; i++) {
    const t = new Date(now - i * 3600e3 - 60e3);
    await q('INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [me1, t, 'environmentMetrics',
      JSON.stringify({ temperature: 10 + (i % 12), relativeHumidity: 60 + (i % 24), barometricPressure: 1010 + (i % 6) })]);
  }
  // Zwei direkt gehörte Nodes: A steht still, B (Tracker) ist in den letzten 3 Std. 2 km weg und viel schwächer
  const nA = 0x7e57a001, nB = 0x7e57a002;
  for (let i = 0; i < 30; i++) {
    const t = new Date(now - i * 3600e3 - 120e3), away = i < 3;
    for (const [num, snr, lat] of [[nA, 5, 47.66], [nB, away ? -18 : 5, away ? 47.678 : 47.661]]) {
      await q(`INSERT INTO packets (from_num, packet_id, port, rx_time, snr, hops) VALUES ($1,$2,'POSITION_APP',$3,$4,0)`, [num, 500000 + i * 10 + (num & 0xf), t, snr]);
      await q('INSERT INTO positions (num, time, lat, lon) VALUES ($1,$2,$3,9.17) ON CONFLICT DO NOTHING', [num, t, lat]);
    }
  }
  // Open-Meteo ist immer an (lässt sich nicht abwählen); hier zuerst nicht erreichbar -> nur Bodenwerte
  omFail = true;
  r = await call('POST', '/api/weather/settings', { sources: { own: true, nodes: false, openMeteo: false } });
  check('Einstellungen speichern, Open-Meteo bleibt an', r.status === 200 && r.json.settings.sources.openMeteo === true && r.json.settings.sources.nodes === false, r.text);
  r = await call('GET', '/api/weather?range=48h');
  const last3 = r.json.series.slice(-4).filter((x) => x.anom != null);
  check('Bewegte Node zählt nicht mit (kein SNR-Einbruch, Hinweis moved)', r.json.notes.includes('moved') && last3.length > 0 && last3.every((x) => Math.abs(x.anom) < 3),
    JSON.stringify(r.json.series.slice(-4).map((x) => [x.direct, x.anom])));
  check('Open-Meteo nicht erreichbar: Bodenwerte vom eigenen Sensor', r.status === 200 && r.json.sources.own?.num === me1 && r.json.current?.temp != null && r.json.current.measured === true, r.text.slice(0, 300));
  check('… Brechungsindex N plausibel (250–400)', r.json.current?.n > 250 && r.json.current.n < 400, String(r.json.current?.n));
  check('… ohne Höhenprofil keine Klasse, Hinweis noProfile', r.json.current?.cls == null && r.json.notes.includes('noProfile'));
  check('… Stundenreihe über 48 Std.', r.json.series.length >= 48 && r.json.series.length <= 50, String(r.json.series.length));
  r = await call('POST', '/api/weather/settings', { lat: 95, lon: 9 });
  check('Ungültiger Standort -> 400', r.status === 400);
  r = await call('POST', '/api/weather/settings', { apiKey: 'a b' });
  check('Ungültiger API-Key -> 400', r.status === 400);
  omFail = false;
  r = await call('POST', '/api/weather/settings', { lat: '47,6626', lon: '9.1755', apiKey: 'test-key_1' });
  const omBase = omCalls;
  check('Open-Meteo an, Standort mit Komma, Key gesetzt', r.status === 200 && r.json.settings.lat === 47.6626 && r.json.settings.keySet === true && !('apiKey' in r.json.settings), r.text);
  r = await call('GET', '/api/weather?range=48h');
  const w = r.json;
  check('Open-Meteo abgefragt (Ersatzserver), Key und Position im Aufruf', omCalls === omBase + 1 && /apikey=test-key_1/.test(omLastUrl) && /latitude=47\.66&/.test(omLastUrl) && /past_days=2/.test(omLastUrl), omLastUrl);
  check('… Höhenprofil: Gradient berechnet, Klasse gesetzt', w.current?.grad != null && !!w.current.cls, JSON.stringify(w.current));
  check('… gemessene Bodenwerte haben Vorrang (Modell sagt immer 10 °C)', w.current.measured === true && w.series.some((x) => x.measured && x.temp !== 10), JSON.stringify(w.current));
  check('… Vorhersage mit Ducting und Inversion', w.forecast.length > 20 && w.forecast.every((f) => f.cls === 'duct' && f.inversion === true), JSON.stringify(w.forecast[0]));
  check('… Quelle Open-Meteo ok, kommerziell', w.sources.openMeteo?.ok === true && w.sources.openMeteo.paid === true && w.sources.openMeteo.elevation === 100);
  r = await call('GET', '/api/weather?range=48h');
  check('Zwischenspeicher: kein zweiter Abruf', omCalls === omBase + 1, String(omCalls - omBase));
  // Node in der Nähe, die drinnen steht (30 °C) und nur alle 2 Std. sendet: früher sprang die Kurve stündlich
  const nIn = 0x7e57a003;
  await q(`INSERT INTO nodes (num, long_name, lat, lon) VALUES ($1, 'Indoor Sensor', 47.663, 9.176) ON CONFLICT (num) DO UPDATE SET lat = EXCLUDED.lat, lon = EXCLUDED.lon`, [nIn]);
  for (let i = 0; i < 48; i += 2) {
    await q('INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [nIn, new Date(now - i * 3600e3 - 90e3), 'environmentMetrics',
      JSON.stringify({ temperature: 30, relativeHumidity: 35, barometricPressure: 1013 })]);
  }
  r = await call('POST', '/api/weather/settings', { sources: { nodes: true } });
  r = await call('GET', '/api/weather?range=48h');
  check('Sensor drinnen erkannt (Hinweis indoor, Node markiert), Temperatur ohne Sprünge auf 30 °C',
    r.json.notes.includes('indoor') && r.json.sources.nodes.some((x) => x.num === nIn && x.indoor) && r.json.series.every((x) => x.temp == null || x.temp < 22),
    JSON.stringify({ notes: r.json.notes, nodes: r.json.sources.nodes, temps: r.json.series.slice(-6).map((x) => x.temp) }));
  r = await call('POST', '/api/weather/settings', { sources: { nodes: false } });
  await q('DELETE FROM telemetry WHERE num = $1', [nIn]);
  r = await call('GET', '/api/weather?range=48h', undefined, { 'X-Conn': String(id2) });
  check('Funkwetter je verbundener Node (zweite ohne Sensor)', r.status === 200 && r.json.sources.own == null, r.text.slice(0, 200));
  r = await call('POST', '/api/weather/settings', { apiKey: '', lat: '', lon: '' });
  check('Key und Standort löschen', r.json?.settings.keySet === false && r.json.settings.lat === null);

  // ==== 30: vermutlich unbeaufsichtigt ======================================================================================
  console.log('[30] Nicht ansprechbar nach Rolle (ältere Firmware)');
  require('../app/core.js');
  const pb = require('protobufjs/light');
  const root = pb.Root.fromJSON(require('../app/mesh.json'));
  const core = new globalThis.Mesh.MeshCore(root);
  const n1 = core.node(0x7e57f001), n2 = core.node(0x7e57f002), n3 = core.node(0x7e57f003);
  core.applyUser(n1, { longName: 'Alt', role: 'ROUTER' });
  core.applyUser(n2, { longName: 'Neu', role: 'ROUTER', isUnmessagable: true });
  core.applyUser(n3, { longName: 'Neu aus', role: 'ROUTER', isUnmessagable: false });
  check('Feld fehlt -> unmsgKnown false', n1.unmsgKnown === false && n1.unmessagable === false);
  check('Feld gesetzt -> unmsgKnown true', n2.unmsgKnown === true && n2.unmessagable === true && n3.unmsgKnown === true && n3.unmessagable === false);
  await q(`INSERT INTO nodes (num, node_id, long_name, short_name, role, is_unmessagable, unmsg_known, last_heard) VALUES
    ($1,'!7e57f001','Alter Router','ALT','ROUTER',false,false,now()), ($2,'!7e57f002','Neuer Router','NEU','ROUTER',false,true,now()),
    ($3,'!7e57f003','Alter Client','CLI','CLIENT',false,false,now()), ($4,'!7e57f004','Unbekannt','UNB','ROUTER',NULL,NULL,now())
    ON CONFLICT (num) DO UPDATE SET role = EXCLUDED.role, is_unmessagable = EXCLUDED.is_unmessagable, unmsg_known = EXCLUDED.unmsg_known`, [0x7e57f001, 0x7e57f002, 0x7e57f003, 0x7e57f004]);
  r = await call('GET', '/api/panel/nodes');
  const by = (num) => r.json.nodes.find((n) => n.num === num);
  check('Router ohne Feld -> unmsg_role ROUTER', by(0x7e57f001)?.unmsg_role === 'ROUTER', JSON.stringify(by(0x7e57f001)));
  check('Router mit Feld = false -> kein Hinweis (bewusst ansprechbar)', by(0x7e57f002)?.unmsg_role === null);
  check('Client ohne Feld -> kein Hinweis', by(0x7e57f003)?.unmsg_role === null);
  check('Noch keine NodeInfo seit v0.6 (NULL) -> kein Hinweis', by(0x7e57f004)?.unmsg_role === null);
  r = await call('GET', `/api/panel/nodes/${0x7e57f001}`);
  if (r.status === 200) check('Node-Details tragen den Hinweis', r.json.node?.unmsg_role === 'ROUTER');

  // ==== Aufräumen: zweite Verbindung trennen ================================================================================
  console.log('[14] Trennen');
  r = await call('POST', `/api/connections/${id2}/disconnect`, {});
  check('Zweite Node trennen', r.status === 200 && r.json.connections.length === 1, r.text.slice(0, 200));
  r = await call('GET', '/api/panel/state', undefined, { 'X-Conn': String(id2) });
  check('… danach zeigt die Auswahl wieder die Haupt-Node', r.json?.me?.num === me1);
  r = await call('POST', '/api/panel/read', { conv: 'ch:0' }, { 'X-Conn': String(id2) });
  check('… Schreiben an die getrennte Node landet nicht bei der Haupt-Node (409)', r.status === 409 && r.json?.connGone === true, r.text.slice(0, 200));
  r = await call('GET', '/api/connections');
  check('… erste bleibt verbunden, zweite nicht mehr aktiv', r.json.list.find((c) => c.id === first.id)?.active === true && r.json.list.find((c) => c.id === id2)?.active === false);
  await call('POST', `/api/connections/${id2}/delete`, {});

  om.close();
  await db.end();
  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('Testfehler', e); process.exit(1); });
