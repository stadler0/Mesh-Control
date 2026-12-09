// Tests der Funktionen aus v0.2 (Weiterleitung für die Handy-App, Export, Benachrichtigungen, PWA-Dateien, Versionsabfrage)
// und v0.3 (Auswertung, Traceroutes, Abdeckung, Suche, Datenbank-Backup)
// und v0.4 (Aufbewahrung, Warnungen, Antworten/Reaktionen, Wegpunkte, Konfiguration sichern/wiederherstellen).
// Läuft nach panel-test.js gegen denselben Server und dieselbe Mock-Node (siehe test/run.sh).
'use strict';
const net = require('net');
const http = require('http');
const pb = require('protobufjs/light');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK = process.env.MOCK_URL || 'http://mocknode:80';
const RELAY_PORT = Number(process.env.RELAY_PORT || 14500);
const root = pb.Root.fromJSON(require('../app/mesh.json'));
const ToRadio = root.lookupType('meshtastic.ToRadio');
const FromRadio = root.lookupType('meshtastic.FromRadio');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let COOKIE = '';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
async function call(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method, headers: { ...(COOKIE ? { Cookie: COOKIE } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, headers: r.headers, text, json };
}
const frame = (obj) => { const b = Buffer.from(ToRadio.encode(ToRadio.fromObject(obj)).finish()); return Buffer.concat([Buffer.from([0x94, 0xc3, b.length >> 8, b.length & 255]), b]); };

function relayClient() {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port: RELAY_PORT }, () => resolve(s));
    s.frames = []; let rx = Buffer.alloc(0);
    s.on('data', (d) => {
      rx = Buffer.concat([rx, d]);
      while (rx.length >= 4 && rx[0] === 0x94 && rx[1] === 0xc3) {
        const len = (rx[2] << 8) | rx[3]; if (rx.length < 4 + len) break;
        try { s.frames.push(FromRadio.decode(rx.subarray(4, 4 + len))); } catch { /* egal */ }
        rx = rx.subarray(4 + len);
      }
    });
    s.on('error', reject);
  });
}
async function until(fn, ms = 15000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } }

(async () => {
  const lr = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
  COOKIE = (lr.headers.get('set-cookie') || '').split(';')[0];

  console.log('[1] Weiterleitung für die Handy-App');
  const app = await relayClient();
  app.write(frame({ wantConfigId: 4242 }));
  const got = await until(() => app.frames.some((f) => f.payloadVariant === 'configCompleteId' && f.configCompleteId === 4242), 20000);
  check('App bekommt über die Weiterleitung die Konfiguration der Node', !!got, `${app.frames.length} Frames`);
  check('… inklusive myInfo', app.frames.some((f) => f.payloadVariant === 'myInfo'));
  app.write(frame({ packet: { to: 0xffffffff, channel: 0, id: 777001, wantAck: true, decoded: { portnum: 1, payload: Buffer.from('Hallo aus der App') } } }));
  const rec = await until(async () => (await (await fetch(MOCK + '/_received')).json()).find((x) => x.text === 'Hallo aus der App'), 10000);
  check('Paket der App kommt bei der Node an', !!rec);
  const ab = await call('GET', '/api/about');
  check('Weiterleitung zeigt eine verbundene App', ab.json?.relay?.clients?.length === 1, JSON.stringify(ab.json?.relay));
  app.write(frame({ disconnect: true }));
  const closed = await until(() => app.destroyed || app.readableEnded, 5000);
  check('"disconnect" der App trennt nur die App', !!closed);
  const st = await call('GET', '/api/panel/state');
  check('… und Mesh Control bleibt mit der Node verbunden', st.json?.link?.bridgeConnected === true, JSON.stringify(st.json?.link?.bridge?.connected));

  console.log('\n[2] Export');
  let r = await call('GET', '/api/panel/export?what=messages&format=csv&days=0');
  check('Nachrichten als CSV', r.status === 200 && /text\/csv/.test(r.headers.get('content-type')) && /attachment; filename="mesh-control-messages-/.test(r.headers.get('content-disposition')), String(r.status));
  check('CSV hat Kopfzeile und Daten', r.text.replace(/^﻿/, '').startsWith('time,direction,from_id') && r.text.split('\r\n').length > 2);
  r = await call('GET', '/api/panel/export?what=nodes&format=json');
  check('Node-Liste als JSON', r.status === 200 && Array.isArray(r.json?.rows) && r.json.rows.length > 0, r.text.slice(0, 100));
  r = await call('GET', '/api/panel/export?what=telemetry&format=json&days=30');
  check('Messwerte als JSON', r.status === 200 && Array.isArray(r.json?.rows));
  r = await call('GET', '/api/panel/export?what=positions&format=csv');
  check('Positionen als CSV', r.status === 200);
  r = await call('GET', '/api/panel/export?what=geheim');
  check('Unbekannte Exportart -> 400', r.status === 400);
  r = await fetch(BASE + '/api/panel/export?what=nodes');
  check('Export ohne Anmeldung gesperrt', r.status === 401);

  console.log('\n[3] Benachrichtigungen (ntfy)');
  const hits = [];
  const fake = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { hits.push({ path: q.url, title: q.headers.title, auth: q.headers.authorization, body: b }); s.end('{}'); }); });
  await new Promise((res) => fake.listen(0, '127.0.0.1', res));
  const fport = fake.address().port;
  r = await call('POST', '/api/notify', { ntfy: { enabled: true, url: `http://127.0.0.1:${fport}`, topic: 'mc test' } });
  check('Ungültiges Thema -> 400', r.status === 400, r.text);
  r = await call('POST', '/api/notify', { dm: true, channels: false, ntfy: { enabled: true, url: `http://127.0.0.1:${fport}`, topic: 'mc-test', token: 'geheimes-token' } });
  check('Einstellungen gespeichert, Token nie im Klartext', r.status === 200 && r.json?.ntfy?.tokenSet === true && !r.text.includes('geheimes-token'), r.text);
  r = await call('POST', '/api/notify/test', {});
  check('Test-Benachrichtigung an ntfy', r.json?.ntfy === 'ok' && hits.some((h) => h.path === '/mc-test' && h.auth === 'Bearer geheimes-token'), JSON.stringify(r.json));
  hits.length = 0;
  await call('POST', '/api/panel/resync', {}); // die Mock-Node schickt danach eine Direktnachricht
  const dm = await until(() => hits.find((h) => h.body === 'Hallo vom Mock'), 20000);
  check('Neue Direktnachricht löst ntfy aus', !!dm, JSON.stringify(hits));
  check('… mit Absender im Titel', dm?.title === 'Mock Tester', dm?.title);
  r = await call('POST', '/api/notify/subscribe', { endpoint: 'http://unsicher', keys: {} });
  check('Ungültiges Push-Abo -> 400', r.status === 400);
  await call('POST', '/api/notify', { ntfy: { enabled: false } });
  fake.close();

  console.log('\n[4] App-Dateien (PWA) und Version');
  for (const f of ['/manifest.webmanifest', '/sw.js', '/icons/icon-192.png', '/icons/icon-512.png', '/favicon.ico']) {
    const x = await fetch(BASE + f);
    check(`${f} ohne Anmeldung abrufbar`, x.status === 200, String(x.status));
  }
  const mf = await (await fetch(BASE + '/manifest.webmanifest')).json();
  check('Manifest: Start /panel, eigenständige App', mf.start_url === '/panel' && mf.display === 'standalone');
  r = await call('GET', '/panel/vendor/qrcode.js');
  check('QR-Bibliothek wird ausgeliefert', r.status === 200 && r.text.includes('qrcode'));
  r = await call('GET', '/api/about');
  check('Versionsabfrage nennt die installierte Version', r.json?.version === require('../app/package.json').version, JSON.stringify(r.json));
  check('Update-Prüfung im Test abgeschaltet', r.json?.update?.enabled === false);

  console.log('\n[5] Auswertung, Traceroutes, Abdeckung, Suche (v0.3)');
  // Testdaten direkt in das Schema der verbundenen Node schreiben
  const { Pool } = require('pg');
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const sch = (await db.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'node\\_%' ORDER BY nspname")).rows.map((x) => x.nspname);
  const st0 = (await call('GET', '/api/panel/state')).json;
  const me = st0?.me?.num;
  const schema = `node_${(me >>> 0).toString(16).padStart(8, '0')}`;
  check('Schema der Node gefunden', sch.includes(schema), sch.join(','));
  const q = async (sql, a) => { const c = await db.connect(); try { await c.query(`SET search_path TO ${schema}, public`); return await c.query(sql, a); } finally { c.release(); } };
  const A = 0x7e57a001, B = 0x7e57a002, C2 = 0x7e57a003;
  const now = Date.now();
  // Positionspakete: A direkt (genau), A ungenau (precisionBits 13 = ca. 2,9 km), B über 2 Hops, A über MQTT, A mit falscher Uhr
  const pos = (id, from, mins, lat, lon, extra = {}) => q(`INSERT INTO packets (from_num, packet_id, to_num, channel, port, rx_time, snr, rssi, hops, via_mqtt, payload)
    VALUES ($1,$2,4294967295,0,'POSITION_APP',$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [from, id, new Date(now - mins * 60e3), extra.snr ?? 6.5, extra.rssi ?? -90, extra.hops ?? 0, !!extra.mqtt,
    JSON.stringify({ latitudeI: Math.round(lat * 1e7), longitudeI: Math.round(lon * 1e7), precisionBits: extra.bits ?? 32, time: extra.ptime ?? Math.round((now - mins * 60e3) / 1000) })]);
  await pos(9100001, A, 30, 47.6601, 9.1801);
  await pos(9100002, A, 25, 47.6602, 9.1802, { snr: -3 });
  await pos(9100003, A, 20, 47.6603, 9.1803, { snr: 2 });
  await pos(9100004, A, 15, 47.70, 9.20, { bits: 13 });
  await pos(9100005, B, 10, 47.68, 9.25, { hops: 2, snr: -12 });
  await pos(9100006, A, 9, 47.66, 9.18, { mqtt: true });
  await pos(9100007, A, 8, 47.6604, 9.1804, { ptime: Math.round(now / 1000) - 86400 });
  // weitere direkt gehörte Pakete von A (für "feste Nodes")
  for (let i = 0; i < 3; i++) await q(`INSERT INTO packets (from_num, packet_id, to_num, channel, port, rx_time, snr, rssi, hops, payload) VALUES ($1,$2,4294967295,0,'TELEMETRY_APP',$3,4,-95,0,'{}') ON CONFLICT DO NOTHING`, [A, 9100100 + i, new Date(now - (5 + i) * 60e3)]);
  // Textnachricht für die Suche
  await q(`INSERT INTO packets (from_num, packet_id, to_num, channel, port, rx_time, snr, hops, payload) VALUES ($1,9100200,4294967295,0,'TEXT_MESSAGE_APP',$2,5,0,$3) ON CONFLICT DO NOTHING`,
    [A, new Date(now - 60e3), JSON.stringify({ text: 'Treffpunkt am Leuchtturm um 8' })]);
  // Traceroute: eigene Node -> B -> C2 und zurück
  await q(`INSERT INTO nodes (num, long_name, short_name, lat, lon) VALUES ($1,'Test A','TA',47.6601,9.1801),($2,'Test B','TB',47.68,9.25),($3,'Test C','TC',47.70,9.30)
    ON CONFLICT (num) DO UPDATE SET lat = EXCLUDED.lat, lon = EXCLUDED.lon`, [A, B, C2]);
  await q(`INSERT INTO traceroutes (target, time, towards, back, snr_towards, snr_back) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [C2, new Date(now - 120e3), [me, B, C2], [C2, B, me], [5.25, -2.5], [-3, 4]]);
  // Netzstatistik der eigenen Node: Zähler mit Neustart dazwischen
  const ls = (mins, d) => q(`INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,'localStats',$3) ON CONFLICT DO NOTHING`, [me, new Date(now - mins * 60e3), JSON.stringify(d)]);
  await ls(200, { numPacketsRx: 100, numPacketsRxBad: 2, numRxDupe: 10, numPacketsTx: 5, noiseFloor: -110, numOnlineNodes: 5, numTotalNodes: 20 });
  await ls(100, { numPacketsRx: 300, numPacketsRxBad: 6, numRxDupe: 30, numPacketsTx: 9, noiseFloor: -108, numOnlineNodes: 6, numTotalNodes: 20 });
  await ls(50, { numPacketsRx: 50, numPacketsRxBad: 1, numRxDupe: 5, numPacketsTx: 2, noiseFloor: -112, numOnlineNodes: 7, numTotalNodes: 21 });

  r = await call('GET', '/api/panel/dashboard?range=24h');
  check('Dashboard antwortet', r.status === 200 && r.json?.kpi, r.text.slice(0, 200));
  const k = r.json?.kpi || {};
  check('… zählt empfangene Pakete und Nodes', k.packets >= 11 && k.nodes >= 2, JSON.stringify(k));
  check('… Paketzähler über einen Neustart (200 + 50 empfangen)', k.counters?.rx === 250, JSON.stringify(k.counters));
  check('… Fehlerquote aus den Zählern', k.badPct === 2, String(k.badPct));
  check('… Rauschpegel und Nodes online vom letzten Stand', k.noiseFloor === -112 && k.onlineNodes === 7, JSON.stringify(k));
  check('… Hop-Verteilung enthält MQTT (-1) und 2 Hops', r.json.hops.some((x) => x.hops === -1) && r.json.hops.some((x) => x.hops === 2));
  check('… Zeitreihen vorhanden', r.json.series.packets.length > 0 && r.json.series.noise.length === 3);
  r = await call('GET', '/api/panel/dashboard?range=quatsch');
  check('Unbekannter Zeitraum fällt auf 24 Std. zurück', r.json?.range === '24h');

  r = await call('GET', '/api/panel/traceroutes?range=7d');
  const tr = r.json?.traces?.find((t) => t.target === C2);
  check('Traceroutes mit Hin- und Rückweg', tr && tr.towards.join() === [me, B, C2].join() && tr.back.length === 3, r.text.slice(0, 300));
  check('… SNR je Abschnitt', tr && tr.snrTowards[0] === 5.25 && tr.snrBack[1] === 4);
  check('… Positionen der beteiligten Nodes', r.json?.nodes?.[B]?.lat === 47.68 && r.json?.nodes?.[C2]?.lon === 9.3);
  check('… Zielliste', r.json?.targets?.some((t) => t.num === C2));
  r = await call('GET', `/api/panel/traceroutes?range=7d&target=${B}`);
  check('Filter nach Ziel', r.json?.traces?.length === 0);

  r = await call('GET', '/api/panel/coverage?range=24h&maxPrecision=500');
  const pts = r.json?.points || [];
  check('Abdeckung: nur direkt gehörte, genaue Positionen ohne MQTT', pts.length === 3 && pts.every((p) => p.num === A && p.hops === 0), JSON.stringify(pts));
  check('… zählt ungenaue und zeitlich unplausible Positionen', r.json?.skipped?.imprecise === 1 && r.json?.skipped?.time === 1, JSON.stringify(r.json?.skipped));
  r = await call('GET', '/api/panel/coverage?range=24h&maxPrecision=500&hops=all');
  check('… mit allen Hops kommt B dazu', (r.json?.points || []).some((p) => p.num === B));
  r = await call('GET', '/api/panel/coverage?range=24h&maxPrecision=500&fixed=1');
  check('… feste Nodes steuern weitere Pakete bei', r.json?.fixedNodes?.includes(A) && r.json.points.filter((p) => p.src === 'fixed').length >= 4, JSON.stringify(r.json?.fixedNodes));
  r = await call('GET', '/api/panel/coverage?range=24h&maxPrecision=5000');
  check('… gröbere Wabe nimmt die ungenaue Position mit', r.json?.points?.length === 4);

  r = await call('GET', '/api/panel/search?q=leuchtTURM');
  check('Suche findet Nachricht (Groß-/Kleinschreibung egal)', r.json?.results?.some((x) => x.text.includes('Leuchtturm') && x.conv === 'ch:0'), r.text.slice(0, 200));
  r = await call('GET', '/api/panel/search?q=100%25');
  check('Suche: % wird nicht als Platzhalter behandelt', r.status === 200 && r.json.results.length === 0, r.text.slice(0, 200));
  r = await call('GET', '/api/panel/search?q=x');
  check('Suche: zu kurzer Begriff -> 400', r.status === 400);
  const hit = (await call('GET', '/api/panel/search?q=Leuchtturm')).json.results[0];
  r = await call('GET', `/api/panel/messages?conv=ch:0&after=${encodeURIComponent(new Date(new Date(hit.time).getTime() - 1).toISOString())}&limit=5`);
  check('Verlauf ab einem Zeitpunkt (Sprung aus der Suche)', r.json?.messages?.[0]?.text === 'Treffpunkt am Leuchtturm um 8' && 'hasNewer' in r.json, r.text.slice(0, 200));

  console.log('\n[6] Datenbank-Backup');
  r = await call('GET', '/api/backup');
  check('Backup-Übersicht', r.status === 200 && r.json?.settings?.interval === 'off', r.text.slice(0, 200));
  r = await call('POST', '/api/backup/settings', { interval: 'daily', hour: 4, keep: 3 });
  check('Zeitplan speichern', r.json?.settings?.interval === 'daily' && r.json.settings.hour === 4 && r.json.settings.keep === 3 && r.json.next > 0, JSON.stringify(r.json?.settings));
  r = await call('POST', '/api/backup/settings', { interval: 'stündlich', keep: 0 });
  check('Ungültige Werte werden nicht übernommen', r.json?.settings?.interval === 'daily' && r.json.settings.keep === 3);
  await call('POST', '/api/backup/settings', { interval: 'off' });
  r = await call('GET', '/api/backup/download?name=../../etc/passwd');
  check('Download: fremder Pfad -> 400', r.status === 400);
  r = await call('POST', '/api/backup/delete', { name: 'server.js' });
  check('Löschen: fremder Name -> 400', r.status === 400);
  r = await fetch(BASE + '/api/backup');
  check('Backup ohne Anmeldung gesperrt', r.status === 401);
  const bv = (await call('GET', '/api/backup')).json;
  if (bv.tool) {
    r = await call('POST', '/api/backup/create', {});
    const f = r.json?.files?.[0];
    check('Backup erstellt', r.status === 200 && f && /^mesh-control-manual-/.test(f.name) && f.size > 1000, r.text.slice(0, 300));
    if (f) {
      const dl = await fetch(`${BASE}/api/backup/download?name=${encodeURIComponent(f.name)}`, { headers: { Cookie: COOKIE } });
      const buf = Buffer.from(await dl.arrayBuffer());
      check('Backup herunterladen (pg_dump-Format)', dl.status === 200 && buf.subarray(0, 5).toString() === 'PGDMP' && buf.length === f.size);
      r = await call('POST', '/api/backup/delete', { name: f.name });
      check('Backup löschen', r.status === 200 && !r.json.files.some((x) => x.name === f.name));
    }
  } else {
    console.log(`  (pg_dump fehlt hier: ${bv.toolError}; Erstellen wird nur auf Ablehnung geprüft)`);
    r = await call('POST', '/api/backup/create', {});
    check('Ohne pg_dump: verständliche Ablehnung', r.status === 503 && /pg_dump/.test(r.json?.error || ''), r.text);
  }

  console.log('\n[7] Aufbewahrungsdauer (v0.4)');
  r = await call('GET', '/api/retention');
  check('Standard: alles unbegrenzt', r.status === 200 && Object.values(r.json?.settings || {}).every((v) => v === 0) && r.json.sizes.total > 0, r.text.slice(0, 200));
  check('… zeigt die Größe je Node', r.json?.sizes?.nodes?.some((n) => n.schema === schema));
  r = await call('POST', '/api/retention', { packets: 3 });
  check('Zu kurze Aufbewahrung -> 400', r.status === 400);
  const old = new Date(now - 400 * 86400e3);
  await q(`INSERT INTO packets (from_num, packet_id, to_num, channel, port, rx_time, hops, payload) VALUES ($1,9200001,4294967295,0,'TELEMETRY_APP',$2,0,'{}'),
    ($1,9200002,4294967295,0,'TEXT_MESSAGE_APP',$2,0,'{"text":"uralt"}') ON CONFLICT DO NOTHING`, [A, old]);
  await q("INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,'deviceMetrics','{\"batteryLevel\":50}') ON CONFLICT DO NOTHING", [A, old]);
  r = await call('POST', '/api/retention', { packets: 30 });
  check('Aufbewahrung speichern', r.json?.settings?.packets === 30 && r.json.settings.messages === 0, JSON.stringify(r.json?.settings));
  r = await call('POST', '/api/retention/run', {});
  const left = (await q('SELECT packet_id FROM packets WHERE packet_id IN (9200001, 9200002)')).rows.map((x) => Number(x.packet_id));
  check('Aufräumen löscht alte Pakete, behält Nachrichten', !left.includes(9200001) && left.includes(9200002) && r.json?.lastRun?.deleted?.packets >= 1, JSON.stringify({ left, run: r.json?.lastRun }));
  check('… Messwerte bleiben (unbegrenzt)', (await q('SELECT 1 FROM telemetry WHERE num = $1 AND time = $2', [A, old])).rowCount === 1);
  await call('POST', '/api/retention', { packets: 0 });

  console.log('\n[8] Warnungen (v0.4)');
  const ahits = [];
  const afake = http.createServer((qq, s) => { let b = ''; qq.on('data', (c) => { b += c; }); qq.on('end', () => { ahits.push({ title: qq.headers.title, tags: qq.headers.tags, body: b }); s.end('{}'); }); });
  await new Promise((res) => afake.listen(0, '127.0.0.1', res));
  await call('POST', '/api/notify', { dm: false, channels: false, ntfy: { enabled: true, url: `http://127.0.0.1:${afake.address().port}`, topic: 'mc-alerts' } });
  r = await call('GET', '/api/alerts');
  check('Warnungen: Standard aus', r.status === 200 && r.json?.rules?.offline?.enabled === false && Array.isArray(r.json.log), r.text.slice(0, 200));
  r = await call('POST', '/api/alerts', { battery: { percent: 150 } });
  check('Ungültiger Schwellwert -> 400', r.status === 400);
  r = await call('POST', '/api/alerts', { offline: { scope: 'irgendwas' } });
  check('Ungültige Auswahl -> 400', r.status === 400);
  await q('UPDATE nodes SET last_heard = $2 WHERE num = $1', [A, new Date(now - 3 * 3600e3)]);
  await q("INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,'deviceMetrics','{\"batteryLevel\":12,\"voltage\":3.41}') ON CONFLICT DO NOTHING", [B, new Date(now - 600e3)]);
  r = await call('POST', '/api/alerts', { offline: { enabled: true, hours: 1, scope: 'selected', nodes: [A] }, battery: { enabled: true, percent: 20, scope: 'selected', nodes: [B] }, newNode: { enabled: true }, repeatHours: 12 });
  check('Regeln speichern', r.json?.rules?.offline?.enabled && r.json.rules.offline.nodes.join() === String(A) && r.json.rules.battery.percent === 20, JSON.stringify(r.json?.rules));
  r = await call('POST', '/api/alerts/check', {});
  const fr = r.json?.fired || [];
  check('Node nicht gehört -> Warnung', fr.some((f) => f.rule === 'offline' && f.target === A), JSON.stringify(fr));
  check('Akku schwach -> Warnung mit Wert', fr.some((f) => f.rule === 'battery' && f.target === B && /12/.test(f.text)), JSON.stringify(fr));
  check('… im Verlauf gespeichert', r.json?.log?.some((l) => l.rule === 'offline') && r.json.log.some((l) => l.rule === 'battery'));
  const agot = await until(() => ahits.length >= 2, 5000);
  check('… über ntfy zugestellt (Tag warning)', !!agot && ahits.every((x) => x.tags === 'warning'), JSON.stringify(ahits));
  r = await call('POST', '/api/alerts/check', {});
  check('Zweite Prüfung: keine Wiederholung', !(r.json?.fired || []).some((f) => f.rule === 'offline' || f.rule === 'battery'), JSON.stringify(r.json?.fired));
  // neue Node: erst nach dem ersten Lauf (Startmarke) gehörte Nodes zählen
  await q(`INSERT INTO packets (from_num, packet_id, to_num, channel, port, rx_time, snr, rssi, hops, payload) VALUES (2123456789, 9200100, 4294967295, 0, 'TELEMETRY_APP', now(), 3, -100, 1, '{}')`);
  // Bekannte Node, deren alte Pakete die Aufbewahrung schon gelöscht hat: nur noch in heard_nodes, darf nicht als neu gelten
  await q('INSERT INTO heard_nodes (num, first_id, first_heard) VALUES (2123456790, 1, $1) ON CONFLICT (num) DO UPDATE SET first_id = 1', [new Date(now - 60 * 86400e3)]);
  await q(`INSERT INTO packets (from_num, packet_id, to_num, channel, port, rx_time, snr, rssi, hops, payload) VALUES (2123456790, 9200101, 4294967295, 0, 'TELEMETRY_APP', now(), 3, -100, 1, '{}')`);
  const hn = await q('SELECT first_id FROM heard_nodes WHERE num = $1', [2123456789]);
  check('Trigger trägt neue Node in heard_nodes ein', hn.rows.length === 1, JSON.stringify(hn.rows));
  await q('UPDATE nodes SET last_heard = now() WHERE num = $1', [A]);
  r = await call('POST', '/api/alerts/check', {});
  const fr2 = r.json?.fired || [];
  check('Neue Node -> Warnung', fr2.some((f) => f.rule === 'newNode' && f.target === 2123456789 && /1 Hop|1 hops|über 1|via 1/.test(f.text)), JSON.stringify(fr2));
  check('Bekannte Node nach Aufbewahrung -> keine Warnung', !fr2.some((f) => f.rule === 'newNode' && f.target === 2123456790), JSON.stringify(fr2));
  check('Node wieder da -> Meldung', fr2.some((f) => f.rule === 'back' && f.target === A), JSON.stringify(fr2));
  await call('POST', '/api/alerts', { offline: { enabled: false }, battery: { enabled: false }, newNode: { enabled: false } });
  await call('POST', '/api/notify', { ntfy: { enabled: false } });
  afake.close();
  r = await fetch(BASE + '/api/alerts');
  check('Warnungen ohne Anmeldung gesperrt', r.status === 401);

  console.log('\n[9] Antworten und Reaktionen (v0.4)');
  r = await call('POST', '/api/panel/send', { to: 0xffffffff, channel: 0, text: 'Wer ist heute am Gipfel?' });
  const orig = r.json;
  check('Nachricht gesendet', r.status === 200 && orig?.packetId > 0, r.text);
  await sleep(2700);
  r = await call('POST', '/api/panel/send', { to: 0xffffffff, channel: 0, text: '👍', emoji: true });
  check('Reaktion ohne Bezug -> 400', r.status === 400);
  r = await call('POST', '/api/panel/send', { to: 0xffffffff, channel: 0, text: '👍', emoji: true, replyId: orig.packetId });
  check('Reaktion gesendet', r.status === 200 && r.json?.emoji === true, r.text);
  const recR = await until(async () => (await (await fetch(MOCK + '/_received')).json()).find((x) => x.text === '👍'), 8000);
  check('… kommt mit emoji und replyId bei der Node an', recR?.emoji === 1 && recR?.replyId === orig.packetId, JSON.stringify(recR));
  await sleep(2700);
  r = await call('POST', '/api/panel/send', { to: 0xffffffff, channel: 0, text: 'Ich, ab 10 Uhr', replyId: orig.packetId });
  check('Antwort gesendet', r.status === 200, r.text);
  // Reaktion und Antwort aus dem Funknetz auf unsere Nachricht
  await fetch(MOCK + '/_text', { method: 'POST', body: JSON.stringify({ text: '❤️', emoji: true, replyId: orig.packetId }) });
  await fetch(MOCK + '/_text', { method: 'POST', body: JSON.stringify({ text: 'Ich komme auch', replyId: orig.packetId }) });
  const thread = await until(async () => {
    const t = (await call('GET', '/api/panel/messages?conv=ch:0')).json;
    const o = t?.messages?.find((x) => x.packetId === orig.packetId);
    return o?.reactions?.length >= 2 && t.messages.some((x) => x.text === 'Ich komme auch') ? t : null;
  }, 10000);
  const om = thread?.messages?.find((x) => x.packetId === orig.packetId);
  check('Reaktionen hängen an der Nachricht (eigene und fremde)', om?.reactions?.some((x) => x.emoji === '👍' && x.mine) && om.reactions.some((x) => x.emoji === '❤️' && !x.mine && x.fromName === 'Mock Tester'), JSON.stringify(om?.reactions));
  check('… und stehen nicht als eigene Nachricht im Verlauf', thread && !thread.messages.some((x) => x.emoji && x.replyId === orig.packetId));
  check('Antworten zeigen die zitierte Nachricht', thread?.messages?.filter((x) => x.reply?.text === 'Wer ist heute am Gipfel?').length === 2, JSON.stringify(thread?.messages?.map((x) => [x.text, x.reply])));

  console.log('\n[10] Wegpunkte (v0.4)');
  r = await call('POST', '/api/panel/waypoint', { lat: 47.65, lon: 9.17, name: 'x'.repeat(40) });
  check('Zu langer Name -> 400', r.status === 400);
  r = await call('POST', '/api/panel/waypoint', { lat: 47.65, lon: 9.17, name: 'Gipfelkreuz', description: 'Treffpunkt', icon: '⛰️', expireHours: 24, channel: 0 });
  const wid = r.json?.id;
  check('Wegpunkt gesendet', r.status === 200 && wid > 0, r.text);
  const recW = await until(async () => (await (await fetch(MOCK + '/_received')).json()).find((x) => x.port === 8 && x.waypoint?.id === wid), 8000);
  check('… kommt als Wegpunkt-Paket bei der Node an', recW && recW.to === 0xffffffff && recW.waypoint.name === 'Gipfelkreuz' && recW.waypoint.icon === '⛰'.codePointAt(0) && recW.waypoint.expire > now / 1000, JSON.stringify(recW));
  r = await call('GET', '/api/panel/waypoints');
  const wme = r.json?.waypoints?.find((x) => x.id === wid);
  check('… steht in der Liste (eigener, änderbar)', wme && wme.mine && wme.editable && wme.icon === '⛰' && Math.abs(wme.lat - 47.65) < 1e-6, JSON.stringify(wme));
  r = await call('POST', '/api/panel/waypoint', { lat: 47.66, lon: 9.18, name: 'Zu schnell' });
  check('Zweiter Wegpunkt sofort danach -> 429', r.status === 429);
  // Wegpunkt einer anderen Node, gesperrt
  await fetch(MOCK + '/_waypoint', { method: 'POST', body: JSON.stringify({ id: 4242, latitudeI: 476600000, longitudeI: 91900000, name: 'Hütte', icon: 0x1f3e0, lockedTo: 3000000042 }) });
  const fw = await until(async () => (await call('GET', '/api/panel/waypoints')).json?.waypoints?.find((x) => x.id === 4242), 8000);
  check('Fremder Wegpunkt aus dem Funknetz erscheint', fw && fw.name === 'Hütte' && fw.icon === '🏠' && fw.fromName === 'Mock Tester', JSON.stringify(fw));
  check('… gesperrt: nicht änderbar', fw && fw.editable === false);
  await sleep(10200);
  r = await call('POST', '/api/panel/waypoint', { id: 4242, lat: 47.7, lon: 9.2, name: 'Meins' });
  check('Gesperrten Wegpunkt ändern -> 403', r.status === 403);
  r = await call('POST', '/api/panel/waypoint-delete', { id: wid });
  check('Eigenen Wegpunkt löschen', r.status === 200, r.text);
  const recD = await until(async () => (await (await fetch(MOCK + '/_received')).json()).find((x) => x.port === 8 && x.waypoint?.id === wid && x.waypoint.expire === 1), 8000);
  check('… geht mit abgelaufenem Datum ins Netz', !!recD);
  r = await call('GET', '/api/panel/waypoints');
  check('… und ist aus der Liste verschwunden', !r.json?.waypoints?.some((x) => x.id === wid) && r.json.waypoints.some((x) => x.id === 4242));

  console.log('\n[11] Konfiguration sichern und wiederherstellen (v0.4)');
  r = await call('GET', '/api/panel/config-export');
  const cfgFile = r.json;
  check('Konfiguration als Datei', r.status === 200 && /attachment; filename="mesh-control-config-/.test(r.headers.get('content-disposition')) && cfgFile?.format === 'mesh-control-node-config', r.text.slice(0, 200));
  check('… ohne Geheimnisse (WLAN, Schlüssel, Passwörter)', !/GEHEIM|R0VIRUlN/.test(r.text) && cfgFile?.config?.network?.wifiEnabled === true, r.text.match(/GEHEIM[^"]*/)?.[0]);
  check('… mit Kanälen, ohne Kanalschlüssel', cfgFile?.channels?.length >= 2 && cfgFile.channels.every((c) => !('psk' in (c.settings || {}))));
  r = await call('GET', '/api/panel/config-export?keys=1');
  check('Mit Kanalschlüsseln auf Wunsch', r.json?.channelKeys === true && r.json.channels.some((c) => c.settings?.psk === 'R0VIRUlNLUtBTkFMLVBTSw==') && !/GEHEIM/.test(r.text));
  const keyed = r.json;
  r = await call('POST', '/api/panel/config-restore', { file: { format: 'etwas-anderes' } });
  check('Fremde Datei -> 400', r.status === 400);
  r = await call('POST', '/api/panel/config-restore', { file: cfgFile });
  check('Gleiche Datei: keine Unterschiede', r.status === 200 && r.json?.sameNode === true && r.json.sections.length === 0, JSON.stringify(r.json?.sections));
  const mod = JSON.parse(JSON.stringify(keyed));
  mod.config.position.positionBroadcastSecs = 1200;
  mod.config.network.wifiEnabled = false;
  mod.modules.telemetry.deviceUpdateInterval = 3600;
  mod.config.device.nodeInfoBroadcastSecs = 60; // unter dem Minimum: wird übersprungen
  mod.channels.find((c) => c.index === 1).settings.name = 'Privat2';
  r = await call('POST', '/api/panel/config-restore', { file: JSON.stringify(mod) });
  const secs = r.json?.sections || [];
  const sp = secs.find((s) => s.key === 'config.position');
  check('Vergleich zeigt geänderte Werte', sp?.changes?.some((c) => c.k === 'positionBroadcastSecs' && String(c.old) === '900' && String(c.new) === '1200'), JSON.stringify(secs).slice(0, 400));
  check('… WLAN/Netzwerk wird nie übernommen', secs.find((s) => s.key === 'config.network')?.noRestore === true);
  check('… ungültige Werte werden übersprungen', secs.find((s) => s.key === 'config.device')?.skipped?.some((x) => x.k === 'nodeInfoBroadcastSecs'));
  check('… Kanal mit neuem Namen', secs.find((s) => s.key === 'channel.1')?.changes?.some((c) => c.new === 'Privat2'));
  r = await call('POST', '/api/panel/config-restore', { file: mod, sections: ['config.network'], apply: true, confirm: 'danger' });
  check('Nur Netzwerk ausgewählt -> 400', r.status === 400, r.text);
  r = await call('POST', '/api/panel/config-restore', { file: mod, sections: ['config.position', 'module.telemetry', 'channel.1'], apply: true });
  check('Ohne Bestätigung -> 428', r.status === 428, r.text);
  r = await call('POST', '/api/panel/config-restore', { file: mod, sections: ['config.position', 'module.telemetry', 'channel.1'], apply: true, confirm: true });
  check('Wiederherstellen gesendet (eine Transaktion, Neustart)', r.status === 200 && r.json?.restart === true, r.text);
  const ms = await until(async () => { const s2 = await (await fetch(MOCK + '/_state')).json(); return s2.config.position.positionBroadcastSecs === 1200 && s2.channels[1]?.settings?.name === 'Privat2' ? s2 : null; }, 15000);
  check('… Node hat die Werte übernommen', !!ms && ms.moduleConfig.telemetry.deviceUpdateInterval === 3600 && ms.config.network.wifiEnabled === true);
  check('… Kanalschlüssel blieb erhalten', ms?.channels?.[1]?.settings?.psk === 'R0VIRUlNLUtBTkFMLVBTSw==', JSON.stringify(ms?.channels?.[1]));
  const ver = await until(async () => { const a = (await call('GET', '/api/panel/audit?limit=5')).json; const e = a?.find((x) => x.action === 'config-restore'); return e && e.status !== 'sent' ? e : null; }, 40000);
  check('… und die Kontrolle bestätigt die Werte', ver?.status === 'verified', JSON.stringify(ver));
  const recTx = (await (await fetch(MOCK + '/_received')).json()).filter((x) => x.admin);
  const bi = recTx.findLastIndex((x) => x.admin.beginEditSettings), ci = recTx.findLastIndex((x) => x.admin.commitEditSettings);
  check('… in einer Transaktion (begin … commit)', bi >= 0 && ci > bi && recTx.slice(bi, ci).some((x) => x.admin.setChannel), `${bi}/${ci}`);

  console.log('\n[12] "Nicht ansprechbar", Infos zur Nachricht, GPS-Verlauf');
  const UN = 0x7e57c0df; // endet auf 0xDF: dient auch als Weiterleiter
  const ni = (user) => fetch(MOCK + '/_nodeinfo', { method: 'POST', body: JSON.stringify({ from: UN, user: { id: '!7e57c0df', longName: 'Relay RAK', shortName: 'RAK', ...user } }) });
  await ni({ isUnmessagable: true, role: 'ROUTER' });
  const un1 = await until(async () => { const x = (await call('GET', '/api/panel/nodes')).json?.nodes?.find((y) => y.num === UN); return x?.is_unmessagable ? x : null; }, 8000);
  check('NodeInfo mit "nicht ansprechbar" landet in der Node-Liste', !!un1);
  r = await call('POST', '/api/panel/send', { to: UN, text: 'Hallo Router' });
  check('Direktnachricht an "nicht ansprechbar" -> 409', r.status === 409 && /nicht ansprechbar/.test(r.json?.error || ''), r.text);
  check('… und geht nicht an die Node', !(await (await fetch(MOCK + '/_received')).json()).some((x) => x.text === 'Hallo Router'));
  await ni({}); // ältere Firmware: Feld fehlt ganz
  const un2 = await until(async () => { const x = (await call('GET', '/api/panel/nodes')).json?.nodes?.find((y) => y.num === UN); return x && x.is_unmessagable === false ? x : null; }, 8000);
  check('NodeInfo ohne das Feld setzt es in der Datenbank zurück', !!un2);
  await sleep(2600);
  r = await call('POST', '/api/panel/send', { to: UN, text: 'Jetzt geht es' });
  check('… danach sind Direktnachrichten wieder möglich', r.status === 200, r.text);
  // Weitergeleitete Nachricht: Infos mit Weiterleiter und Empfangszeit auf die Millisekunde
  const t0 = Date.now();
  await fetch(MOCK + '/_text', { method: 'POST', body: JSON.stringify({ text: 'Über den Relay', hops: 1, relay: 0xdf }) });
  const rm = await until(async () => (await call('GET', '/api/panel/messages?conv=ch:0')).json?.messages?.find((x) => x.text === 'Über den Relay'), 8000);
  r = await call('GET', `/api/panel/message-info?key=${rm?.key}`);
  const mi = r.json || {};
  check('Info: Weiterleiter mit Name und Byte', mi.relayByte === 0xdf && mi.relay?.num === UN && mi.relay?.name === 'Relay RAK' && mi.hops === 1, r.text);
  const rx = mi.receivedAt ? new Date(mi.receivedAt).getTime() : 0;
  check('Info: Empfangszeit auf die Millisekunde', rx >= t0 - 50 && rx <= t0 + 5000 && /\.\d{3}Z$/.test(mi.receivedAt), String(mi.receivedAt));
  check('Info: Zeit laut Node, Signal und Paket-ID', mi.nodeTime && mi.snr === 5 && mi.rssi === -90 && mi.packetId > 0);
  r = await call('GET', `/api/panel/message-info?key=${orig.key}`);
  check('Info zu einer eigenen Nachricht (Panel)', r.json?.dir === 'out' && r.json.packetId === orig.packetId && r.json.sentAt, r.text);
  r = await call('GET', '/api/panel/message-info?key=x1');
  check('Info: ungültiger Schlüssel -> 400', r.status === 400);
  // GPS-Verlauf: Positionen von A mit genauen Koordinaten, neueste zuerst, seitenweise
  for (let i = 0; i < 3; i++) await q("INSERT INTO positions (num, time, lat, lon, alt, precision, sats, source) VALUES ($1,$2,$3,9.1801234,400,0,7,'packet') ON CONFLICT DO NOTHING", [A, new Date(now - (i + 1) * 600e3), 47.6601234 + i / 1000]);
  r = await call('GET', `/api/panel/position-history?num=${A}&limit=2`);
  const gp = r.json;
  check('GPS-Verlauf: neueste zuerst, genaue Koordinaten', gp?.points?.length === 2 && gp.points[0].t >= gp.points[1].t && gp.total >= 2 && Number.isFinite(gp.points[0].lat), r.text.slice(0, 300));
  r = await call('GET', `/api/panel/position-history?num=${A}&limit=2&before=${new Date(gp.points[1].t).toISOString()}`);
  check('… nächste Seite schließt lückenlos an', r.json?.points?.every((x) => x.t < gp.points[1].t));
  r = await call('GET', '/api/panel/position-history');
  check('… ohne Node -> 400', r.status === 400);

  console.log('\n[13] Anfrage: Quittung, dann absichtlich keine Antwort (NO_RESPONSE)');
  r = await call('POST', '/api/panel/request', { to: UN, kind: 'user' });
  check('Anfrage gesendet', r.status === 200, r.text);
  const reqRow = await until(async () => (await q("SELECT packet_id FROM panel_out WHERE id = $1 AND packet_id IS NOT NULL", [r.json?.id])).rows[0], 5000);
  const rid = Number(reqRow?.packet_id);
  const statusOf = async () => (await q('SELECT status, detail FROM panel_out WHERE id = $1', [r.json.id])).rows[0];
  await fetch(MOCK + '/_routing', { method: 'POST', body: JSON.stringify({ from: UN, requestId: rid, error: 'NONE' }) });
  const s1 = await until(async () => { const s = await statusOf(); return s?.status === 'acked' ? s : null; }, 8000);
  check('Routing-Quittung: empfangen, noch ohne Vermerk', s1 && s1.detail == null, JSON.stringify(s1));
  await fetch(MOCK + '/_routing', { method: 'POST', body: JSON.stringify({ from: UN, requestId: rid, error: 'NO_RESPONSE' }) });
  const s2 = await until(async () => { const s = await statusOf(); return s?.detail === 'NO_RESPONSE' ? s : null; }, 8000);
  check('NO_RESPONSE nach der Quittung wird vermerkt', s2?.status === 'acked', JSON.stringify(await statusOf()));
  r = await call('GET', `/api/panel/nodes/${UN}`);
  check('… und steht in "Meine Anfragen"', r.json?.requests?.some((x) => x.kind === 'request' && x.detail === 'NO_RESPONSE'));
  await db.end();

  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('Testfehler', e); process.exit(1); });
