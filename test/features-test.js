// Tests der Funktionen aus v0.2 (Weiterleitung für die Handy-App, Export, Benachrichtigungen, PWA-Dateien, Versionsabfrage)
// und v0.3 (Auswertung, Traceroutes, Abdeckung, Suche, Datenbank-Backup).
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
  await db.end();

  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('Testfehler', e); process.exit(1); });
