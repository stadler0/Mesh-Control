// Tests der Funktionen aus v0.10: Passwortregel, Pflicht zum Passwortwechsel bei schwachem Passwort, Zwei-Faktor-Anmeldung
// (TOTP, Schutz gegen doppelte Codes, Wiederherstellungscodes) und der öffentliche Modus (LAN_ONLY=false: nur HTTPS,
// Zwei-Faktor Pflicht, erstes Passwort nur aus dem LAN, Start ohne AUTH verweigert).
// Läuft als LETZTER Test nach v09-test.js gegen denselben Server (siehe test/run.sh): Er trennt am Ende alle Nodes und
// startet einen zweiten Server im öffentlichen Modus auf derselben Datenbank.
'use strict';
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Pool } = require('pg');
const mfa = require('../app/mfa.js');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const PW = process.env.PANEL_PASSWORD;
const PUB_PORT = Number(process.env.PUBLIC_PORT || 18084);
const PUB = `http://127.0.0.1:${PUB_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
// Anfrage mit eigenem Cookie und optional Proxy-Headern; gibt { status, json, cookie, location }
async function req(base, method, p, body, { cookie = '', headers = {} } = {}) {
  const r = await fetch(base + p, { method, redirect: 'manual',
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, json, text, cookie: (r.headers.get('set-cookie') || '').split(';')[0], setCookie: r.headers.get('set-cookie') || '', location: r.headers.get('location') };
}
// Passwort-Hash wie in server.js (für ein absichtlich schwaches Passwort aus früheren Versionen)
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}
// Nächster gültiger TOTP-Code, der noch nicht verbraucht ist (wartet notfalls auf den nächsten Zeitschritt)
async function freshCode(secret) {
  const last = Number((await db.query('SELECT totp_last FROM app_auth WHERE id = 1')).rows[0].totp_last);
  while (mfa.stepOf() <= last) await sleep(1000);
  return mfa.totp(secret);
}
const secretNow = async () => (await db.query('SELECT totp_secret FROM app_auth WHERE id = 1')).rows[0].totp_secret;

(async () => {
  let r, cookie;

  console.log('Kaputte Anfragen ohne Anmeldung');
  for (const t of ['//', 'http://', '/%', '*']) {
    const code = await new Promise((resolve) => {
      let d = '';
      const s = require('net').connect(Number(new URL(BASE).port), '127.0.0.1', () => s.write(`GET ${t} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      s.setTimeout(3000, () => s.destroy()); s.on('data', (c) => { d += c; }); s.on('error', () => {}); s.on('close', () => resolve(Number(/ (\d+)/.exec(d)?.[1]) || 0));
    });
    check(`WebSocket-Anfrage an „${t}“ beendet den Server nicht`, code >= 400 && code < 500 && await fetch(BASE + '/api/health').then((x) => x.ok, () => false), code);
  }
  check('Kaputter Cookie: nicht angemeldet statt Fehler', (await fetch(BASE + '/api/connections', { headers: { Cookie: 'mc_session=%' } })).status === 401);

  console.log('Passwortregel (Funktionen)');
  check('Regel: zu kurz, ohne Großbuchstabe, ohne Sonderzeichen abgelehnt', !!mfa.passwordProblem('Ab1!xyz') && !!mfa.passwordProblem('abcdefgh1!') && !!mfa.passwordProblem('Abcdefghi1'));
  check('Regel: 10 Zeichen mit allen Klassen erlaubt (auch Umlaute)', !mfa.passwordProblem('Abcdefgh1!') && !mfa.passwordProblem('Äöüßqwer7#'));
  check('TOTP: Testwerte aus RFC 4226', ['755224', '287082', '359152'].every((c, i) => mfa.hotp(mfa.base32Encode(Buffer.from('12345678901234567890')), i) === c));
  check('Wiederherstellungscodes: 10 Stück, Form xxxxx-xxxxx', (() => { const c = mfa.newRecoveryCodes(); return c.length === 10 && c.every((x) => /^[a-z0-9]{5}-[a-z0-9]{5}$/.test(x)) && new Set(c).size === 10; })());

  console.log('Anmeldung im LAN-Modus');
  r = await req(BASE, 'POST', '/api/auth/login', { password: PW });
  cookie = r.cookie;
  check('Anmeldung mit regelkonformem Passwort ohne Auflagen', r.status === 200 && r.json?.restrict === null && !!cookie, r.text);
  r = await req(BASE, 'GET', '/api/auth/status', undefined, { cookie });
  check('Status: nicht öffentlich, Zwei-Faktor aus', r.json?.public === false && r.json?.mfa === false && r.json?.restrict === null, r.text);
  r = await req(BASE, 'POST', '/api/auth/password', { old: PW, password: 'zu-schwach1' }, { cookie });
  check('Neues Passwort gegen die Regel abgelehnt', r.status === 400 && /10 Zeichen/.test(r.json?.error || ''), r.text);
  r = await req(BASE, 'POST', '/api/auth/password', { old: PW, password: PW }, { cookie });
  check('Gleiches Passwort als neues abgelehnt', r.status === 400, r.text);

  console.log('Schwaches Passwort aus älterer Version: Wechsel ist Pflicht');
  const WEAK = 'weakpass1';
  await db.query('UPDATE app_auth SET pw_hash = $1 WHERE id = 1', [hashPassword(WEAK)]);
  r = await req(BASE, 'POST', '/api/auth/login', { password: WEAK });
  cookie = r.cookie;
  check('Anmeldung klappt, verlangt aber Passwortwechsel', r.status === 200 && r.json?.restrict === 'password', r.text);
  r = await req(BASE, 'GET', '/api/connections', undefined, { cookie });
  check('API gesperrt bis zum Wechsel (403, restrict)', r.status === 403 && r.json?.restrict === 'password', r.text);
  r = await req(BASE, 'GET', '/panel', undefined, { cookie });
  check('Panel leitet zur Anmeldeseite', r.status === 302 && r.location === '/login', `${r.status} ${r.location}`);
  r = await req(BASE, 'GET', '/api/auth/status', undefined, { cookie });
  check('Status meldet restrict=password', r.json?.restrict === 'password' && r.json?.loggedIn === true, r.text);
  r = await req(BASE, 'POST', '/api/auth/password', { old: WEAK, password: PW }, { cookie });
  cookie = r.cookie;
  check('Wechsel auf regelkonformes Passwort hebt die Sperre auf', r.status === 200 && r.json?.restrict === null, r.text);
  r = await req(BASE, 'GET', '/api/connections', undefined, { cookie });
  check('API danach wieder frei', r.status === 200, r.text);

  console.log('Zwei-Faktor einrichten');
  r = await req(BASE, 'POST', '/api/auth/mfa/setup', {}, { cookie });
  const secret = r.json?.secret;
  check('Einrichtung liefert Schlüssel und otpauth-Link', r.status === 200 && /^[A-Z2-7]{32}$/.test(secret || '') && r.json.uri.startsWith('otpauth://totp/') && r.json.uri.includes(`secret=${secret}`), r.text);
  r = await req(BASE, 'GET', '/api/auth/status', undefined, { cookie });
  check('Noch nicht aktiv, solange nicht bestätigt', r.json?.mfa === false, r.text);
  const wrong = String((Number(mfa.totp(secret)) + 1) % 1e6).padStart(6, '0');
  r = await req(BASE, 'POST', '/api/auth/mfa/enable', { password: PW, code: wrong }, { cookie });
  check('Falscher Code bei der Einrichtung abgelehnt', r.status === 400, r.text);
  r = await req(BASE, 'POST', '/api/auth/mfa/enable', { password: 'falsch', code: mfa.totp(secret) }, { cookie });
  check('Falsches Passwort bei der Einrichtung abgelehnt', r.status === 401, r.text);
  const oldCookie = cookie;
  r = await req(BASE, 'POST', '/api/auth/mfa/enable', { password: PW, code: await freshCode(secret) }, { cookie });
  cookie = r.cookie;
  let codes = r.json?.codes || [];
  check('Einrichtung mit richtigem Code: 10 Wiederherstellungscodes, neue Sitzung', r.status === 200 && codes.length === 10 && !!cookie && cookie !== oldCookie, r.text);
  r = await req(BASE, 'GET', '/api/connections', undefined, { cookie: oldCookie });
  check('Alte Sitzungen sind abgemeldet', r.status === 401, r.text);
  check('Geheimnis gespeichert, Codes nur als Hash', (await secretNow()) === secret
    && (await db.query('SELECT count(*) FROM app_recovery WHERE code_hash = $1', [mfa.hashRecovery(codes[0])])).rows[0].count === '1'
    && (await db.query("SELECT count(*) FROM app_recovery WHERE code_hash LIKE '%-%'")).rows[0].count === '0');
  r = await req(BASE, 'POST', '/api/auth/mfa/setup', {}, { cookie });
  check('Zweite Einrichtung abgelehnt (409)', r.status === 409, r.text);

  console.log('Anmelden mit Zwei-Faktor');
  r = await req(BASE, 'POST', '/api/auth/login', { password: PW });
  let ticket = r.json?.ticket;
  check('Passwort allein gibt keine Sitzung, nur ein Ticket', r.status === 200 && r.json?.mfa === true && !!ticket && !r.cookie, r.text);
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket: 'erfunden', code: '123456' });
  check('Unbekanntes Ticket abgelehnt', r.status === 401 && r.json?.expired === true, r.text);
  const code1 = await freshCode(secret);
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket, code: code1 });
  check('Richtiger Code gibt Sitzung', r.status === 200 && !!r.cookie && r.json?.recovery === false, r.text);
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket, code: code1 });
  check('Ticket ist nur einmal gültig', r.status === 401 && r.json?.expired === true, r.text);
  ticket = (await req(BASE, 'POST', '/api/auth/login', { password: PW })).json?.ticket;
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket, code: code1 });
  check('Derselbe Code geht nicht zweimal durch', r.status === 401 && !r.cookie, r.text);
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket, code: codes[0].toUpperCase() });
  cookie = r.cookie;
  check('Wiederherstellungscode gibt Sitzung (Groß-/Kleinschreibung egal), 9 übrig', r.status === 200 && r.json?.recovery === true && r.json?.recoveryLeft === 9 && !!cookie, r.text);
  ticket = (await req(BASE, 'POST', '/api/auth/login', { password: PW })).json?.ticket;
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket, code: codes[0] });
  check('Wiederherstellungscode nur einmal verwendbar', r.status === 401, r.text);
  r = await req(BASE, 'GET', '/api/auth/status', undefined, { cookie });
  check('Status: Zwei-Faktor an, 9 Codes übrig', r.json?.mfa === true && r.json?.recoveryLeft === 9, r.text);

  console.log('Wiederherstellungscodes erneuern');
  r = await req(BASE, 'POST', '/api/auth/mfa/recovery', { password: PW, code: codes[1] }, { cookie });
  const codes2 = r.json?.codes || [];
  check('Neue Codes mit Passwort und Code', r.status === 200 && codes2.length === 10 && !codes2.includes(codes[2]), r.text);
  ticket = (await req(BASE, 'POST', '/api/auth/login', { password: PW })).json?.ticket;
  r = await req(BASE, 'POST', '/api/auth/mfa', { ticket, code: codes[2] });
  check('Alte Codes gelten danach nicht mehr', r.status === 401, r.text);
  codes = codes2;
  // Fehlversuche zurücksetzen geht nur über die Zeit: der Rest dieses Tests kommt mit wenigen weiteren aus

  console.log('Öffentlicher Modus (zweiter Server, LAN_ONLY=false)');
  // Erst alle Nodes am Test-Server trennen, damit der zweite Server sich nicht zusätzlich mit der Mock-Node verbindet
  r = await req(BASE, 'POST', '/api/connections/disconnect', {}, { cookie });
  check('Alle Nodes am Test-Server getrennt', r.status === 200, r.text);
  const env = { ...process.env, PORT: String(PUB_PORT), LAN_ONLY: 'false', TRUST_PROXY: 'true', RELAY_PORT: '0', SYSLOG_PORT: '0', UPDATE_CHECK: 'false', ADMIN_PASSWORD: '', NODE_HOST: '', NODE_SERIAL: '', METRICS_TOKEN: '' };
  const app = path.join(__dirname, '..', 'app');
  // Ohne Anmeldung darf der öffentliche Modus nicht starten
  const bad = spawn(process.execPath, ['server.js'], { cwd: app, env: { ...env, AUTH: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let badOut = ''; bad.stdout.on('data', (d) => { badOut += d; }); bad.stderr.on('data', (d) => { badOut += d; });
  const badCode = await new Promise((resolve) => { const t = setTimeout(() => { bad.kill(); resolve('läuft noch'); }, 20000); bad.on('exit', (c) => { clearTimeout(t); resolve(c); }); });
  check('Start mit LAN_ONLY=false und AUTH=false verweigert', badCode === 1 && /AUTH=true/.test(badOut), `${badCode} ${badOut.slice(-300)}`);

  const srv = spawn(process.execPath, ['server.js'], { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let srvOut = ''; srv.stdout.on('data', (d) => { srvOut += d; }); srv.stderr.on('data', (d) => { srvOut += d; });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(PUB + '/api/health')).ok) break; } catch { /* startet */ } await sleep(500); }
    const proxyHttp = { 'X-Forwarded-For': '203.0.113.7' };
    const proxyHttps = { 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https' };
    r = await req(PUB, 'GET', '/api/auth/status', undefined, { headers: proxyHttp });
    check('Über den Proxy ohne HTTPS gesperrt', r.status === 403 && /HTTPS/.test(r.json?.error || ''), r.text);
    r = await req(PUB, 'GET', '/login', undefined, { headers: proxyHttp });
    check('Auch die Anmeldeseite nur über HTTPS', r.status === 403, String(r.status));
    r = await req(PUB, 'GET', '/api/health', undefined, { headers: proxyHttp });
    check('Lebenszeichen bleibt ohne HTTPS erreichbar', r.status === 200, r.text);
    r = await req(PUB, 'GET', '/api/auth/status', undefined, { headers: proxyHttps });
    check('Über den Proxy mit HTTPS erreichbar, Status meldet public', r.status === 200 && r.json?.public === true && r.json?.mfa === true, r.text);
    r = await req(PUB, 'GET', '/api/auth/status');
    check('Direkt aus dem LAN auch per HTTP erreichbar', r.status === 200, r.text);

    r = await req(PUB, 'POST', '/api/auth/login', { password: PW }, { headers: proxyHttps });
    ticket = r.json?.ticket;
    check('Anmeldung über HTTPS verlangt den Code', r.json?.mfa === true && !!ticket, r.text);
    r = await req(PUB, 'POST', '/api/auth/mfa', { ticket, code: codes[0] }, { headers: proxyHttps });
    const pubCookie = r.cookie;
    check('Sitzungs-Cookie über HTTPS mit Secure', r.status === 200 && /;\s*Secure/i.test(r.setCookie), r.setCookie);
    r = await req(PUB, 'POST', '/api/auth/mfa/disable', { password: PW, code: codes[1] }, { cookie: pubCookie, headers: proxyHttps });
    check('Zwei-Faktor lässt sich im öffentlichen Modus nicht abschalten', r.status === 400 && /Pflicht/.test(r.json?.error || ''), r.text);

    // Im LAN-Modus abschalten: danach verlangt der öffentliche Server die Einrichtung, bevor das Panel frei ist
    r = await req(BASE, 'POST', '/api/auth/mfa/disable', { password: PW, code: codes[1] }, { cookie });
    check('Im LAN-Modus lässt sich Zwei-Faktor abschalten', r.status === 200, r.text);
    r = await req(PUB, 'POST', '/api/auth/login', { password: PW }, { headers: proxyHttps });
    const c2 = r.cookie;
    check('Öffentlich ohne Zwei-Faktor: Anmeldung verlangt Einrichtung', r.status === 200 && r.json?.restrict === 'mfa' && !!c2, r.text);
    r = await req(PUB, 'GET', '/api/connections', undefined, { cookie: c2, headers: proxyHttps });
    check('API gesperrt bis zur Einrichtung', r.status === 403 && r.json?.restrict === 'mfa', r.text);
    r = await req(PUB, 'POST', '/api/auth/mfa/setup', {}, { cookie: c2, headers: proxyHttps });
    const s2 = r.json?.secret;
    r = await req(PUB, 'POST', '/api/auth/mfa/enable', { password: PW, code: await freshCode(s2) }, { cookie: c2, headers: proxyHttps });
    const c3 = r.cookie;
    check('Nach der Einrichtung ist das Panel frei', r.status === 200 && r.json?.restrict === null && (await req(PUB, 'GET', '/api/connections', undefined, { cookie: c3, headers: proxyHttps })).status === 200, r.text);

    // Erstes Passwort: im öffentlichen Modus nur direkt aus dem LAN
    await db.query('DELETE FROM app_sessions');
    await db.query('DELETE FROM app_auth');
    r = await req(PUB, 'POST', '/api/auth/setup', { password: 'Neu-Passwort1!' }, { headers: proxyHttps });
    check('Erstes Passwort über den Proxy abgelehnt', r.status === 403 && /lokalen Netz/.test(r.json?.error || ''), r.text);
    r = await req(PUB, 'POST', '/api/auth/setup', { password: 'schwach' });
    check('Erstes Passwort aus dem LAN: Regel gilt', r.status === 400, r.text);
    r = await req(PUB, 'POST', '/api/auth/setup', { password: 'Neu-Passwort1!' });
    check('Erstes Passwort direkt aus dem LAN erlaubt, danach Zwei-Faktor einrichten', r.status === 200 && r.json?.restrict === 'mfa', r.text);
  } finally {
    srv.kill();
    await db.end();
  }
  if (fail) console.log(srvOut.split('\n').slice(-15).join('\n'));
  console.log(`\n${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
