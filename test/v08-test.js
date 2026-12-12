// Tests der Funktionen aus v0.8: Weiterleitung für mehrere Apps (eigene Ports, Nachlieferung, Antworten nur an den
// Absender), Warnung bei gekappter Positionsgenauigkeit, Fernverwaltung anderer Nodes, Abdeckungs- und Sichtlinien-Planer.
// Läuft nach v07-test.js gegen denselben Server (siehe test/run.sh).
'use strict';
const net = require('net');
const http = require('http');
const pb = require('protobufjs/light');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18081';
const RELAY_PORT = Number(process.env.RELAY_PORT || 14500);
const EXTRA = String(process.env.RELAY_EXTRA_PORTS || '14501,14502').split(',').map(Number);
const root = pb.Root.fromJSON(require('../app/mesh.json'));
const ToRadio = root.lookupType('meshtastic.ToRadio');
const FromRadio = root.lookupType('meshtastic.FromRadio');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SENDER = 3000000042, BROADCAST = 0xffffffff;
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
const frame = (obj) => { const b = Buffer.from(ToRadio.encode(ToRadio.fromObject(obj)).finish()); return Buffer.concat([Buffer.from([0x94, 0xc3, b.length >> 8, b.length & 255]), b]); };
function relayClient(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => resolve(s));
    s.frames = []; s.gone = false; let rx = Buffer.alloc(0);
    s.on('data', (d) => {
      rx = Buffer.concat([rx, d]);
      while (rx.length >= 4 && rx[0] === 0x94 && rx[1] === 0xc3) {
        const len = (rx[2] << 8) | rx[3]; if (rx.length < 4 + len) break;
        try { s.frames.push(FromRadio.decode(rx.subarray(4, 4 + len))); } catch { /* egal */ }
        rx = rx.subarray(4 + len);
      }
    });
    s.on('close', () => { s.gone = true; });
    s.on('error', reject);
  });
}
const textOf = (f) => (f.packet?.decoded?.portnum === 1 ? Buffer.from(f.packet.decoded.payload).toString('utf8') : null);

(async () => {
  if (process.env.PANEL_PASSWORD) {
    const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
    COOKIE = (r.headers.get('set-cookie') || '').split(';')[0];
  }
  const conns = (await get('/api/connections')).json;
  CONN = String(conns.list.find((c) => c.name === 'Mock')?.id || '');
  const ME = (await get('/api/panel/nodes')).json.me;
  let r;

  console.log('[1] Weiterleitung: eigene Ports, Nachlieferung, Antworten nur an den Absender');
  r = (await get('/api/about')).json?.relay;
  check('Zusätzliche Ports in /api/about', JSON.stringify(r?.extraPorts) === JSON.stringify(EXTRA), JSON.stringify(r?.extraPorts));
  let A = await relayClient(EXTRA[0]);
  const B = await relayClient(RELAY_PORT);
  await sleep(300);
  A.write(frame({ wantConfigId: 4242 }));
  let done = await until(() => A.frames.find((f) => f.configCompleteId === 4242), 8000);
  check('App A (Zusatzport) bekommt ihre Konfiguration', !!done && A.frames.some((f) => f.myInfo?.myNodeNum === ME));
  check('App B (Hauptport) bekommt die Konfiguration von A nicht', !B.frames.some((f) => ['myInfo', 'configCompleteId', 'config', 'nodeInfo'].includes(f.payloadVariant)), JSON.stringify(B.frames.map((f) => f.payloadVariant)));
  const A2 = await relayClient(EXTRA[0]);
  check('Zweite App am selben Zusatzport wird abgewiesen', !!(await until(() => A2.gone, 3000)));
  r = (await get('/api/about')).json?.relay;
  check('Verbundene Apps mit Port', r?.clients?.length === 2 && r.clients.some((c) => c.port === EXTRA[0]) && r.clients.some((c) => c.port === RELAY_PORT), JSON.stringify(r?.clients));

  await sleep(2100); // Ratenbegrenzung für Texte
  A.write(frame({ packet: { to: BROADCAST, channel: 0, id: 880101, decoded: { portnum: 1, payload: Buffer.from('Von App A') } } }));
  const mir = await until(() => B.frames.find((f) => f.packet?.id === 880101), 5000);
  check('Text von A wird B gespiegelt (Absender: eigene Node)', mir && mir.packet.from === ME && textOf(mir) === 'Von App A', JSON.stringify(mir?.packet));
  const qs = await until(() => A.frames.find((f) => f.queueStatus?.meshPacketId === 880101), 5000);
  check('Warteschlangen-Meldung nur an A', !!qs && !B.frames.some((f) => f.queueStatus?.meshPacketId === 880101));
  check('A bekommt den eigenen Text nicht zurück', !A.frames.some((f) => f.packet?.id === 880101));

  await sleep(2100);
  A.write(frame({ packet: { to: SENDER, channel: 0, id: 880102, wantAck: true, decoded: { portnum: 1, payload: Buffer.from('DM von A') } } }));
  const ack = await until(() => A.frames.find((f) => f.packet?.decoded?.portnum === 5 && f.packet.decoded.requestId === 880102), 6000);
  await sleep(300);
  check('Quittung der Direktnachricht nur an A', !!ack && !B.frames.some((f) => f.packet?.decoded?.requestId === 880102));

  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: 'Vom Panel' });
  check('Panel sendet', r.status === 200, r.text);
  const pm = await until(() => A.frames.some((f) => textOf(f) === 'Vom Panel') && B.frames.some((f) => textOf(f) === 'Vom Panel'), 5000);
  check('Text des Panels wird beiden Apps gespiegelt', !!pm);

  A.destroy();
  await sleep(500);
  await mock('/_text', { text: 'Verpasst eins' });
  check('B bekommt den Text sofort', !!(await until(() => B.frames.some((f) => textOf(f) === 'Verpasst eins'), 5000)));
  A = await relayClient(EXTRA[0]);
  await sleep(200);
  check('Vor der Konfiguration keine Nachlieferung', !A.frames.some((f) => textOf(f) === 'Verpasst eins'));
  A.write(frame({ wantConfigId: 4243 }));
  done = await until(() => A.frames.find((f) => f.configCompleteId === 4243), 8000);
  const missed = await until(() => A.frames.find((f) => textOf(f) === 'Verpasst eins'), 5000);
  check('Nach dem Neuverbinden bekommt A den verpassten Text', !!missed && A.frames.indexOf(missed) > A.frames.indexOf(done));
  check('… aber nicht die Texte von vor der Trennung', !A.frames.some((f) => textOf(f) === 'Vom Panel'));
  check('B bekam keine Konfiguration (auch nicht die zweite)', !B.frames.some((f) => ['myInfo', 'configCompleteId', 'config', 'nodeInfo'].includes(f.payloadVariant)));
  r = (await get('/api/about')).json?.relay;
  check('Zähler: nachgeliefert, gespiegelt, Verlauf', r?.replayed >= 1 && r.mirrored >= 2 && r.backlog >= 1, JSON.stringify(r));
  A.destroy(); B.destroy();
  await sleep(300);

  console.log('\n[2] Öffentlicher Kanal: Schlüssellänge für die Warnung zur Positionsgenauigkeit');
  const secs = (await get('/api/panel/config')).json?.sections || [];
  const ch0 = secs.find((x) => x.key === 'channel.0'), ch1 = secs.find((x) => x.key === 'channel.1');
  check('Kanal 0 (Standardschlüssel AQ==): 1 Byte', ch0?.keyBytes === 1, JSON.stringify(ch0?.keyBytes));
  check('Kanal 1 (eigener Schlüssel): 16 Byte', ch1?.keyBytes === 16, JSON.stringify(ch1?.keyBytes));
  check('Andere Abschnitte ohne Schlüssellänge', secs.filter((x) => !/^channel\./.test(x.key)).every((x) => x.keyBytes == null));

  console.log('\n[3] Fernverwaltung anderer Nodes (Admin-Schlüssel, PKI)');
  const remoteState = async () => (await fetch(MOCK + '/_remote_state')).json();
  const received = async () => (await fetch(MOCK + '/_received')).json();
  const view = async () => (await get(`/api/panel/remote/${SENDER}`)).json;
  r = await get(`/api/panel/remote/${SENDER}`);
  check('Ansicht: noch nichts geladen, alle Bereiche wählbar, eigener Schlüssel', r.status === 200 && r.json.sections.length === 0 && r.json.available.length > 25 && !!r.json.myKey, r.text.slice(0, 300));
  check('… Hinweis: Schlüssel der Ziel-Node unbekannt', r.json?.theirKey === false);
  r = await get('/api/panel/remote');
  check('Liste der verwalteten Nodes anfangs leer', r.status === 200 && Array.isArray(r.json?.list) && r.json.list.length === 0, r.text);
  r = await post('/api/panel/remote/list', { num: SENDER, add: true });
  check('Node zur Liste hinzufügen', r.status === 200);
  await post('/api/panel/remote/list', { num: SENDER, add: true });
  r = await get('/api/panel/remote');
  check('… steht einmal in der Liste, mit Name', r.json?.list?.length === 1 && r.json.list[0].num === SENDER && r.json.list[0].name === 'Mock Tester', JSON.stringify(r.json?.list));
  check('… Ansicht meldet „in der Liste“', (await get(`/api/panel/remote/${SENDER}`)).json?.listed === true);
  r = await post('/api/panel/remote/list', { num: ME, add: true });
  check('Eigene Node nicht in die Liste -> 400', r.status === 400);
  r = await post(`/api/panel/remote/${ME}/read`, { keys: 'basic' });
  check('Eigene Node über die Fernverwaltung -> 400', r.status === 400);
  r = await post(`/api/panel/remote/${SENDER}/read`, { keys: ['config.gibtsnicht'] });
  check('Unbekannter Bereich -> 400', r.status === 400);
  r = await get('/api/panel/remote/12345');
  check('Unbekannte Node -> 404', r.status === 404);
  let mark = (await received()).length;
  r = await post(`/api/panel/remote/${SENDER}/read`, { keys: 'basic' });
  check('Grundlagen anfordern', r.status === 200 && r.json?.sent === 5, r.text);
  let v = await until(async () => { const x = await view(); return x.metadata && ['owner', 'config.device', 'config.lora', 'channel.0'].every((k) => x.sections.some((s) => s.key === k)) && !x.loading.length ? x : null; }, 20000);
  check('Grundlagen geladen (Gerät, Name, Funk, Kanal 0, Metadaten)', !!v, JSON.stringify((await view())?.loading));
  check('… Firmware der Ziel-Node', v?.metadata?.firmwareVersion === '2.7.15.mock');
  check('… Sitzungsschlüssel gültig', v?.session > 200, String(v?.session));
  const reqs = (await received()).slice(mark).filter((x) => x.port === 6 && x.to === SENDER);
  check('Abfragen gingen PKI-verschlüsselt mit Antwortwunsch an die Ziel-Node', reqs.length === 5 && reqs.every((x) => x.pki && x.wantResponse && x.wantAck), JSON.stringify(reqs.map((x) => [x.pki, x.wantResponse])));
  const lora = v?.sections.find((s) => s.key === 'config.lora');
  check('Felder mit Werten (Funk: Hop-Limit 3)', lora?.fields.find((f) => f.k === 'hopLimit')?.value === 3);
  check('Kanal 0 mit Schlüssellänge', v?.sections.find((s) => s.key === 'channel.0')?.keyBytes === 1);

  r = await post(`/api/panel/remote/${SENDER}/write`, { target: 'config.lora', changes: { hopLimit: 4 } });
  check('Änderung am Funk ohne Bestätigung -> 428', r.status === 428 && r.json?.needConfirm === 3, r.text);
  r = await post(`/api/panel/remote/${SENDER}/write`, { target: 'config.lora', changes: { hopLimit: 4 }, confirm: 'danger' });
  check('Mit Bestätigung gesendet (Sitzung noch gültig)', r.status === 200 && r.json?.waitingForKey === false, r.text);
  check('Ziel-Node übernimmt den Wert', !!(await until(async () => (await remoteState()).config.lora.hopLimit === 4, 10000)));
  const setPkt = (await received()).reverse().find((x) => x.to === SENDER && x.admin?.setConfig);
  check('… mit Sitzungsschlüssel und PKI', setPkt?.admin?.sessionPasskey === 'c2Vzc2lvbjE=' && setPkt.pki === true, JSON.stringify(setPkt?.admin));
  let au = await until(async () => (await get('/api/panel/audit?limit=10')).json?.find((a) => a.action === 'remote-config' && /hopLimit|Hop/.test(JSON.stringify(a.new)) && a.status === 'verified'), 20000);
  check('Kontrolle durch erneutes Lesen: im Änderungsprotokoll bestätigt', !!au, JSON.stringify((await get('/api/panel/audit?limit=3')).json));
  r = await post(`/api/panel/remote/${SENDER}/write`, { target: 'config.lora', changes: { hopLimit: 4 }, confirm: 'danger' });
  check('Unveränderter Wert -> 400', r.status === 400);
  r = await post(`/api/panel/remote/${SENDER}/write`, { target: 'config.position', changes: { positionBroadcastSecs: 1800 } });
  check('Nicht geladener Bereich -> 409', r.status === 409);

  await mock('/_remote', { passkey: Buffer.from('session2').toString('base64') });
  r = await post(`/api/panel/remote/${SENDER}/write`, { target: 'owner', changes: { longName: 'Fern Name' } });
  check('Name ändern (unkritisch, ohne Bestätigung)', r.status === 200, r.text);
  v = await until(async () => { const x = await view(); return x.error ? x : null; }, 10000);
  check('Abgelaufene Sitzung: verständlicher Fehler', /Sitzung/.test(v?.error || ''), v?.error);
  au = await until(async () => (await get('/api/panel/audit?limit=10')).json?.find((a) => a.action === 'remote-config' && a.target.endsWith(' owner') && a.status === 'failed'), 5000);
  check('… im Änderungsprotokoll fehlgeschlagen', !!au);
  r = await post(`/api/panel/remote/${SENDER}/write`, { target: 'owner', changes: { longName: 'Fern Name' } });
  check('Erneut: holt erst einen neuen Sitzungsschlüssel', r.status === 200 && r.json?.waitingForKey === true, r.text);
  check('… und sendet die Änderung danach', !!(await until(async () => (await remoteState()).owner.longName === 'Fern Name', 10000)));

  r = await post(`/api/panel/remote/${SENDER}/reboot`, {});
  check('Neustart ohne Bestätigung -> 428', r.status === 428);
  r = await post(`/api/panel/remote/${SENDER}/reboot`, { confirm: 'danger' });
  check('Neustart mit Bestätigung', r.status === 200, r.text);
  check('… kommt an', !!(await until(async () => (await remoteState()).reboots === 1, 10000)));

  r = await post(`/api/panel/remote/${SENDER}/flag`, { node: ME, flag: 'favorite', value: true });
  check('Auf der Ziel-Node Favorit setzen', r.status === 200, r.text);
  check('… kommt an', !!(await until(async () => ((await remoteState()).favorites || []).includes(ME), 10000)));
  r = await post(`/api/panel/remote/${SENDER}/flag`, { node: ME, flag: 'favorite', value: false });
  check('… und wieder entfernen', r.status === 200 && !!(await until(async () => !((await remoteState()).favorites || []).includes(ME), 10000)));
  r = await post(`/api/panel/remote/${SENDER}/flag`, { node: SENDER, flag: 'ignored', value: true });
  check('Ziel-Node sich selbst ignorieren lassen -> 400', r.status === 400);
  await mock('/_remote', { deny: true });
  r = await post(`/api/panel/remote/${SENDER}/read`, { keys: ['config.position'] });
  v = await until(async () => { const x = await view(); return /Admin-Schlüssel/.test(x.error || '') ? x : null; }, 10000);
  check('Ziel-Node kennt unseren Schlüssel nicht: verständlicher Fehler', !!v, JSON.stringify((await view())?.error));
  check('… Bereich nicht mehr „wird geladen“', v && !v.loading.includes('config.position'));
  await mock('/_remote', { deny: false });
  r = await post('/api/panel/remote/list', { num: SENDER, add: false });
  check('Node aus der Liste entfernen', r.status === 200 && (await get('/api/panel/remote')).json?.list?.length === 0);

  console.log('\n[4] Planer: Geländeprofil, Linkbudget, Abdeckung (Höhendaten vom Test-Server)');
  // Höhendienst wie Open-Meteo: überall 100 m, ein Hügel (400 m) um 49.0/11.05
  let elevReqs = 0, fail429 = 0;
  const HILL = { lat: 49.0, lon: 11.05 };
  const elevSrv = http.createServer((req, res) => {
    elevReqs++;
    if (fail429 > 0) { fail429--; res.writeHead(429, { 'Retry-After': '1' }); res.end('{"error":true,"reason":"Too many"}'); return; }
    const u = new URL(req.url, 'http://x');
    const la = u.searchParams.get('latitude').split(',').map(Number), lo = u.searchParams.get('longitude').split(',').map(Number);
    const el = la.map((lat, i) => (Math.hypot((lat - HILL.lat) * 111e3, (lo[i] - HILL.lon) * 73e3) < 400 ? 400 : 100));
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ elevation: el }));
  }).listen(Number(process.env.ELEVATION_PORT || 18091));
  await sleep(200);
  r = await get('/api/panel/plan');
  check('Vorgaben der eigenen Node (LongFast, EU 868)', r.json?.enabled === true && r.json.defaults.sf === 11 && r.json.defaults.bw === 250 && r.json.defaults.freq === 869.525, r.text);
  check('… Empfindlichkeit LongFast ca. -131,5 dBm', Math.abs(r.json?.defaults?.sensitivity + 131.5) < 0.2, String(r.json?.defaults?.sensitivity));
  const PA = { lat: 49.0, lon: 11.0 }, Bh = { lat: 49.0, lon: 11.1 }, Cn = { lat: 49.03, lon: 11.0 };
  r = await post('/api/panel/plan/profile', { a: PA, b: Cn, hA: 25, hB: 25 });
  check('Freie Strecke (3,3 km, flach): Sichtlinie frei', r.status === 200 && r.json.verdict === 'clear' && Math.abs(r.json.distance - 3336) < 15, r.text.slice(0, 300));
  check('… Freiraumdämpfung ca. 101,7 dB, keine Beugung', Math.abs(r.json?.fspl - 101.7) < 0.3 && r.json.diffraction === 0, `${r.json?.fspl} ${r.json?.diffraction}`);
  check('… Reserve = Sendeleistung + Gewinne − Dämpfung − Empfindlichkeit', Math.abs(r.json?.margin - (r.json.radio.txPower + 2 + 2 - r.json.fspl - r.json.sensitivity)) < 0.2, String(r.json?.margin));
  check('… Profil mit Gelände, Sichtlinie und Fresnelzone', r.json?.points?.length > 30 && r.json.points.every((x) => x.ground === 100) && r.json.points[1].f1 > 0);
  r = await post('/api/panel/plan/profile', { a: PA, b: Cn, hA: 10, hB: 10 });
  check('… mit 10-m-Masten: Sicht frei, aber Fresnelzone angeschnitten', r.json?.verdict === 'fresnel' && r.json.fresnelRatio < 0.6 && r.json.minClearance > 0, `${r.json?.verdict} ${r.json?.fresnelRatio}`);
  const before = elevReqs;
  r = await post('/api/panel/plan/profile', { a: PA, b: Cn, hA: 25, hB: 25 });
  check('Gleiche Strecke noch einmal: Höhen aus dem Speicher', r.status === 200 && elevReqs === before, `${before} -> ${elevReqs}`);
  r = await post('/api/panel/plan/profile', { a: PA, b: Bh, hA: 10, hB: 10 });
  check('Strecke über den Hügel: blockiert, Hindernis in der Mitte', r.json?.verdict === 'blocked' && Math.abs(r.json.obstacle.d - r.json.distance / 2) < 600 && r.json.obstacle.height > 250, JSON.stringify(r.json?.obstacle));
  check('… mit Beugungsverlust', r.json?.diffraction > 20, String(r.json?.diffraction));
  r = await post('/api/panel/plan/profile', { a: { lat: 100, lon: 0 }, b: Cn });
  check('Ungültige Koordinaten -> 400', r.status === 400);
  r = await post('/api/panel/plan/profile', { a: PA, b: Cn, txPower: 99 });
  check('Unplausible Sendeleistung -> 400', r.status === 400);
  r = await post('/api/panel/plan/profile', { a: { num: 12345 }, b: Cn });
  check('Node ohne Position -> 400', r.status === 400);
  r = await post('/api/panel/plan/coverage', { center: PA, radius: 100000 });
  check('Radius über 50 km -> 400', r.status === 400);
  r = await post('/api/panel/plan/coverage', { center: PA, radius: 50000, rays: 72, steps: 40 });
  check('Abdeckung mit mehr Höhenpunkten als eine Stunde erlaubt -> 429 mit Hinweis', r.status === 429 && /kleineren Radius/.test(r.json?.error || ''), r.text.slice(0, 200));
  fail429 = 1;
  const t429 = Date.now();
  r = await post('/api/panel/plan/coverage', { center: PA, radius: 10000, rays: 8, steps: 10, hA: 10, hB: 2 });
  check('Abdeckung startet als Auftrag (fehlende Höhenpunkte gemeldet)', r.status === 200 && r.json?.need > 50, r.text);
  r = await post('/api/panel/plan/profile', { a: PA, b: Cn });
  check('Während der Abdeckung keine zweite Berechnung -> 409', r.status === 409, String(r.status));
  const job = await until(async () => { const j = (await get('/api/panel/plan/coverage')).json; return j?.state === 'done' || j?.state === 'error' ? j : null; }, 20000);
  check('Open-Meteo meldet einmal 429: Pause laut Retry-After, dann fertig', job?.state === 'done' && Date.now() - t429 >= 900 && fail429 === 0, JSON.stringify(job?.error || job?.state));
  r = { json: job?.result };
  check('Abdeckung: 8 Strahlen mit je 10 Stücken', r.json?.cells?.length === 8 && r.json.cells.every((row) => row.length === 10));
  const north = r.json?.cells?.[0], east = r.json?.cells?.[2];
  check('… nach Norden (flach) nah gut erreichbar', north?.[0]?.[0] === 2, JSON.stringify(north));
  check('… nach Osten hinter dem Hügel schlechter als nach Norden', east && east[6][0] < north[6][0] && east[6][1] < north[6][1] - 15, JSON.stringify([east?.[6], north?.[6]]));
  elevSrv.close();

  console.log(`\n${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
