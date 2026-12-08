// Tests der Funktionen aus v0.2: Weiterleitung für die Handy-App, Export, Benachrichtigungen (ntfy), PWA-Dateien, Versionsabfrage.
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

  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('Testfehler', e); process.exit(1); });
