// Kaputte und unsinnige Anfragen dürfen den Server weder beenden noch als "Interner Fehler" (500) enden.
// Läuft nach team-test.js gegen denselben Server (siehe test/run.sh).
'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080', PW = process.env.PANEL_PASSWORD, PORT = Number(new URL(BASE).port || 80);
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${String(detail).slice(0, 700)}`); } };
const alive = () => fetch(BASE + '/api/health').then((r) => r.ok, () => false);
// Rohe Anfrage (fetch räumt solche Adressen vorher auf); Ergebnis: Statuscode
const raw = (text) => new Promise((resolve) => {
  let d = '';
  const s = net.connect(PORT, '127.0.0.1', () => s.write(text));
  s.setTimeout(3000, () => s.destroy());
  s.on('data', (c) => { d += c; }); s.on('error', () => {}); s.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(d)?.[1]) || 0));
});
const get = (target, extra = '') => raw(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${extra || 'Connection: close\r\n'}\r\n`);

(async () => {
  console.log('Ohne Anmeldung');
  const WS = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';
  for (const t of ['//', 'http://', '/%', '*']) {
    const c = await get(t, WS);
    check(`WebSocket-Anfrage an „${t}“ beendet den Server nicht`, c >= 400 && c < 500 && await alive(), c);
  }
  check('Adresse „//“: abgelehnt', (await get('//')) === 400);
  check('Kaputter Cookie: nicht angemeldet statt Fehler', (await fetch(BASE + '/api/connections', { headers: { Cookie: 'mc_session=%' } })).status === 401);
  for (const p of ['login', 'mfa', 'setup']) for (const body of ['null', '[]', '5', '{"name":{},"password":[],"ticket":7}']) {
    const r = await fetch(`${BASE}/api/auth/${p}`, { method: 'POST', headers: { 'X-Panel-UI': '1' }, body });
    if (r.status >= 500) check(`auth/${p} mit ${body}`, false, await r.text());
  }
  check('Anmeldung mit unsinnigem Inhalt: kein interner Fehler', true);

  console.log('Angemeldet');
  const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  const Cookie = (l.headers.get('set-cookie') || '').split(';')[0];
  // Alle Wege aus dem Quelltext, neue sind damit automatisch dabei
  const src = ['panel.js', 'server.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', 'app', f), 'utf8')).join('\n');
  const all = [...src.matchAll(/p === '(\/api\/[\w/-]+)' && req\.method === '(GET|POST)'/g)].map((m) => [m[2], m[1]]);
  const gets = [...all.filter(([m, p]) => m === 'GET' && !/events|discover|download|serial/.test(p)).map((x) => x[1]), '/api/panel/nodes/99999999999999999999', '/api/panel/remote/99999999999999999999', '/api/team', '/api/team/coverage'];
  const keys = ['num', 'kind', 'range', 'before', 'after', 'limit', 'conv', 'key', 'target', 'q', 'hops', 'maxPrecision', 'fixed', 'all', 'src', 'level', 'format', 'from', 'to'];
  const junk = ['', 'abc', '-1', '1e400', '99999999999999999999', '%00', "';--", 'NaN', '2026-13-45'];
  const jobs = [];
  for (const p of gets) for (const j of junk) jobs.push(['GET', `${p}?${keys.map((k) => `${k}=${j}`).join('&')}`]);
  for (const p of gets) for (const k of keys) if (new RegExp(`'${k}'|\\b${k}\\b`).test(src)) jobs.push(['GET', `${p}?num=2119630849&kind=deviceMetrics&conv=ch:0&${k}=${junk[(jobs.length % (junk.length - 1)) + 1]}`]);
  // Schreiben: nur Inhalte, die nie etwas auslösen können
  const posts = all.filter(([m, p]) => m === 'POST' && !/reboot|\/run|create|check|disconnect|reconnect|logout|resync|envpoll|clear|report\/send|notify\/test/.test(p)).map((x) => x[1]);
  for (const p of posts) for (const b of ['null', '[]', '"x"', '5']) jobs.push(['POST', p, b]);
  const bad = [];
  let i = 0;
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (i < jobs.length) {
      const [method, p, body] = jobs[i++];
      const r = await fetch(BASE + p, { method, body, headers: { Cookie, ...(body ? { 'X-Panel-UI': '1' } : {}) } });
      const t = await r.text();
      if (r.status === 500 || (body && r.status < 400)) bad.push(`${method} ${p.slice(0, 90)} ${body || ''} -> ${r.status} ${t.slice(0, 120)}`);
    }
  }));
  check(`${jobs.length} unsinnige Anfragen an ${gets.length + posts.length} Wege ohne internen Fehler`, gets.length > 40 && posts.length > 30 && !bad.length, `${gets.length}/${posts.length} ${bad.slice(0, 5).join(' | ')}`);
  const sub = (endpoint) => fetch(BASE + '/api/notify/subscribe', { method: 'POST', headers: { Cookie, 'X-Panel-UI': '1' }, body: JSON.stringify({ endpoint, keys: { p256dh: 'x', auth: 'x' } }) }).then((r) => r.status);
  check('Push-Abo mit Adresse im eigenen Netz abgelehnt', (await Promise.all(['https://192.168.1.1/x', 'https://127.0.0.1/', 'https://[::1]/', 'https://nas/x', 'https://router.local/x', 'https://0x7f000001/'].map(sub))).every((s) => s === 400));
  check('Server läuft noch', await alive());
  console.log(`\n${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
