// Tests für Benutzer, Rollen und Rechte je Node (v0.11): Rechnung der Stufen, Umstieg von einem Zugang auf Benutzer, API als Admin
// und als Benutzer, Besitzer, Ausnahmen, Live-Verbindungen, Gelesen-Stand je Benutzer.
// Läuft nach companion-test.js und vor v10-test.js gegen denselben Server (siehe test/run.sh); löscht am Ende seine Benutzer.
'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const U = require('../app/users.js');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const PW = process.env.PANEL_PASSWORD;
const MOCK2_PORT = Number(process.env.MOCK2_PORT || 14404);
const NUM2 = 2119630850;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${String(detail).slice(0, 400)}`); } };
async function req(cookie, method, p, body, conn) {
  const r = await fetch(BASE + p, { method, redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(conn != null ? { 'X-Conn': String(conn) } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, text, json, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
async function until(fn, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } }
// Live-Verbindung öffnen; closed wird true, sobald der Server sie beendet
async function stream(cookie, conn) {
  const ac = new AbortController();
  const r = await fetch(`${BASE}/api/panel/events?conn=${conn}`, { headers: { Cookie: cookie }, signal: ac.signal });
  const s = { status: r.status, closed: false, stop: () => ac.abort() };
  (async () => { try { for await (const c of r.body) void c; s.closed = true; } catch { /* abgebrochen */ } })();
  return s;
}

(async () => {
  console.log('Rechnung der Stufen');
  const u = (x = {}) => ({ id: 5, role: 'user', disabled: false, max_level: 'manage', own_only: false, ...x });
  const n = (x = {}) => ({ level: 'read', owner_id: null, owner_manage: true, ...x });
  const L = U.levelFor;
  check('Admin darf alles, auch bei "nicht sehen"', L(u({ role: 'admin' }), n({ level: 'none' })) === 'manage');
  check('Gesperrt darf nichts, auch als Admin', L(u({ role: 'admin', disabled: true }), n()) === 'none' && L(null, n()) === 'none');
  check('Node ohne Eintrag: nur lesen', L(u(), undefined) === 'read');
  check('Stufe der Node gilt für alle', U.LEVELS.every((l) => L(u(), n({ level: l })) === l));
  check('Besitzer: ändern bzw. nur senden', L(u(), n({ owner_id: 5 })) === 'manage' && L(u(), n({ owner_id: 5, owner_manage: false })) === 'send' && L(u(), n({ owner_id: 6 })) === 'read');
  check('Besitzer sieht seine Node auch bei "nicht sehen"', L(u(), n({ owner_id: 5, owner_manage: false, level: 'none' })) === 'send');
  check('Besitzer hat nie weniger als alle', L(u(), n({ owner_id: 5, owner_manage: false, level: 'manage' })) === 'manage');
  check('Ausnahme geht Besitz und Stufe vor', L(u(), n({ owner_id: 5 }), 'read') === 'read' && L(u(), n({ level: 'none' }), 'send') === 'send' && L(u(), n({ level: 'manage' }), 'none') === 'none');
  check('Nur eigene Nodes: fremde unsichtbar, eigene und Ausnahmen nicht', L(u({ own_only: true }), n({ level: 'manage' })) === 'none' && L(u({ own_only: true }), n({ owner_id: 5 })) === 'manage' && L(u({ own_only: true }), n(), 'send') === 'send');
  check('Obergrenze des Benutzers gilt überall', L(u({ max_level: 'read' }), n({ owner_id: 5 })) === 'read' && L(u({ max_level: 'send' }), n(), 'manage') === 'send');

  // Jeder Weg aus panel.js muss bewusst eingeordnet sein: Diese Listen ändern sich nur mit Absicht
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'panel.js'), 'utf8');
  const routes = [...src.matchAll(/p === '\/api\/panel\/([a-z-/]+)'(?: \|\| p === '\/api\/panel\/([a-z-/]+)'\))? && req\.method === '(GET|POST)'/g)].flatMap((m) => [m[1], m[2]].filter(Boolean).map((w) => [m[3], w]));
  const by = (lv) => routes.filter(([m, w]) => U.needOf(m, '/api/panel/' + w) === lv).map(([m, w]) => `${m} ${w}`).sort().join(', ');
  const MANAGE = 'GET audit, GET config, GET config-export, GET remote, POST channel-add, POST channel-remove, POST channel-share, POST config, POST config-restore, POST fixed-position, POST node-delete, POST node-flag, POST node-settings, POST reboot, POST remote/list, POST resync';
  check('Wege mit Recht „ändern“ vollständig', by('manage') === MANAGE, by('manage'));
  check('Schreiben mit Leserecht: nur „gelesen“', routes.filter(([m, w]) => m === 'POST' && U.needOf(m, '/api/panel/' + w) === 'read').map((x) => x[1]).join() === 'read');
  check('Unbekannte Wege und Fernverwaltung sind zu', ['GET', 'POST', 'DELETE'].every((m) => U.needOf(m, '/api/panel/neu') === 'manage') && U.needOf('GET', '/api/panel/remote/123') === 'manage' && U.needOf('POST', '/api/panel/remote/123/reboot') === 'manage' && U.needOf('GET', '/api/panel/nodes/12') === 'read');

  console.log('Umstieg von einem Zugang auf Benutzer');
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await db.query('DROP SCHEMA IF EXISTS migtest CASCADE; CREATE SCHEMA migtest');
  const mig = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, options: '-c search_path=migtest' });
  const sql = fs.readFileSync(path.join(__dirname, '..', 'app', 'app-schema.sql'), 'utf8');
  await mig.query(sql.slice(0, sql.indexOf('-- v0.11: mehrere Benutzer'))); // Stand v0.10
  await mig.query(`INSERT INTO app_auth (id, pw_hash, totp_secret, totp_last) VALUES (1, 'scrypt$alt', 'GEHEIM', 42);
    INSERT INTO app_sessions (token_hash) VALUES ('s1'); INSERT INTO app_recovery (code_hash) VALUES ('c1')`);
  await mig.query(sql); await mig.query(sql);
  const m1 = (await mig.query('SELECT id, name, role, pw_hash, totp_secret, totp_last, must_change FROM app_users')).rows;
  check('Bisheriger Zugang wird Admin mit Passwort und Zwei-Faktor', m1.length === 1 && m1[0].id === 1 && m1[0].name === 'admin' && m1[0].role === 'admin' && m1[0].pw_hash === 'scrypt$alt' && m1[0].totp_secret === 'GEHEIM' && Number(m1[0].totp_last) === 42 && !m1[0].must_change, JSON.stringify(m1));
  check('Sitzungen und Wiederherstellungscodes bleiben', (await mig.query('SELECT user_id FROM app_sessions')).rows[0].user_id === 1 && (await mig.query('SELECT user_id FROM app_recovery')).rows[0].user_id === 1);
  check('Nächster Benutzer bekommt eine freie Nummer', (await mig.query("INSERT INTO app_users (name, pw_hash) VALUES ('zwei', 'x') RETURNING id")).rows[0].id === 2);
  await mig.query('DELETE FROM app_users'); await mig.query(sql);
  check('Altes Passwort lebt nicht wieder auf', (await mig.query('SELECT count(*)::int AS n FROM app_users')).rows[0].n === 0);
  await mig.end();
  await db.query('DROP SCHEMA migtest CASCADE');

  console.log('Benutzer anlegen');
  let r = await req('', 'POST', '/api/auth/login', { password: PW });
  const A = r.cookie;
  check('Mit einem einzigen Benutzer reicht das Passwort', r.status === 200 && !!A, r.text);
  r = await req('', 'GET', '/api/auth/status');
  check('Anmeldeseite fragt noch nicht nach dem Namen', r.json?.names === false && r.json?.user === null, r.text);
  // Zwei Nodes nötig: die Mock-Node aus run.sh und die zweite
  const conns = async (c) => (await req(c, 'GET', '/api/connections')).json;
  let list = (await conns(A)).list;
  let c2 = list.find((c) => c.node_num === NUM2 || c.port === MOCK2_PORT)?.id;
  if (!c2) c2 = (await req(A, 'POST', '/api/connections', { name: 'Zweite', host: '127.0.0.1', port: MOCK2_PORT })).json.id;
  if (!list.find((c) => c.id === c2)?.active) await req(A, 'POST', `/api/connections/${c2}/activate`, {});
  const both = await until(async () => { const s = (await conns(A)).state.connections; const b = s.find((c) => c.id === c2), a = s.find((c) => c.id !== c2 && c.session && c.kind === 'tcp'); return a && b?.session ? { a, b } : null; }, 40000);
  if (!both) throw new Error('Die beiden Mock-Nodes sind nicht verbunden');
  const c1 = both.a.id, NUM1 = both.a.session.num;
  r = await req(A, 'GET', '/api/users');
  check('Übersicht: ein Admin, beide Nodes auf „nur lesen“', r.json?.users.length === 1 && r.json.users[0].role === 'admin' && [NUM1, NUM2].every((x) => r.json.nodes.find((k) => k.num === x)?.level === 'read') && !/pw_hash|scrypt|totp/.test(r.text), r.text);
  r = await req(A, 'POST', '/api/users', { name: 'a' });
  check('Zu kurzer Name abgelehnt', r.status === 400, r.text);
  check('Name mit @ abgelehnt', (await req(A, 'POST', '/api/users', { name: 'eva@home' })).status === 400);
  check('Ungültige Rolle abgelehnt', (await req(A, 'POST', '/api/users', { name: 'eva', role: 'root' })).status === 400);
  r = await req(A, 'POST', '/api/users', { name: 'Eva Muster' });
  const eva = r.json?.created;
  check('Benutzer angelegt, Einmal-Passwort erfüllt die Regel', r.status === 200 && /^.{4}-.{4}-.{4}$/.test(eva?.password || '') && !require('../app/mfa.js').passwordProblem(eva.password), r.text);
  check('Gleicher Name (andere Schreibweise) abgelehnt', (await req(A, 'POST', '/api/users', { name: 'EVA muster' })).status === 409);

  console.log('Anmelden als Benutzer');
  check('Anmeldeseite fragt jetzt nach dem Namen', (await req('', 'GET', '/api/auth/status')).json?.names === true);
  r = await req('', 'POST', '/api/auth/login', { password: PW });
  check('Ohne Namen geht es nicht mehr', r.status === 401, r.text);
  r = await req('', 'POST', '/api/auth/login', { name: 'admin', password: PW });
  check('Admin mit Namen', r.status === 200, r.text);
  r = await req('', 'POST', '/api/auth/login', { name: 'eva muster', password: eva.password });
  let E = r.cookie;
  check('Einmal-Passwort verlangt ein eigenes', r.status === 200 && r.json?.restrict === 'password' && r.json?.mustChange === true, r.text);
  check('Bis dahin ist die API zu', (await req(E, 'GET', '/api/connections')).status === 403);
  const EPW = 'Evas-Passwort-1';
  r = await req(E, 'POST', '/api/auth/password', { old: eva.password, password: EPW });
  E = r.cookie;
  check('Eigenes Passwort gesetzt, Panel frei', r.status === 200 && r.json?.restrict === null, r.text);
  check('Die Sitzung des Admins bleibt bestehen', (await req(A, 'GET', '/api/connections')).status === 200);
  r = await req(E, 'GET', '/api/auth/status');
  check('Status nennt Benutzer und Rolle', r.json?.user?.name === 'Eva Muster' && r.json.user.role === 'user', r.text);

  console.log('Nur für Admins');
  const closed = [['GET', '/api/users'], ['POST', '/api/users'], ['POST', '/api/users/1'], ['POST', '/api/users/1/reset'], ['POST', '/api/users/1/delete'], ['POST', '/api/users/node'], ['POST', '/api/users/node-user'],
    ['POST', '/api/connections'], ['POST', `/api/connections/${c1}`], ['POST', `/api/connections/${c1}/delete`], ['POST', `/api/connections/${c1}/primary`], ['POST', '/api/connections/disconnect'], ['POST', '/api/connections/reconnect'],
    ['GET', '/api/discover'], ['GET', '/api/serial/ports'], ['GET', '/api/companion'], ['POST', '/api/companion/pair'], ['POST', '/api/notify'], ['POST', '/api/about/check'], ['GET', '/api/backup'], ['POST', '/api/backup/create'], ['GET', '/api/backup/download?name=x'],
    ['GET', '/api/retention'], ['POST', '/api/retention/run'], ['GET', '/api/alerts'], ['POST', '/api/alerts'], ['GET', '/api/automation'], ['POST', '/api/automation/run'], ['GET', '/api/report'], ['POST', '/api/report/send'],
    ['GET', '/api/syslog'], ['POST', '/api/syslog/clear'], ['POST', '/api/weather/settings'], ['GET', '/api/gibtsnicht']];
  const open = [];
  for (const [m, p] of closed) { const x = await req(E, m, p, m === 'POST' ? {} : undefined); if (x.status !== 403) open.push(`${m} ${p}: ${x.status}`); }
  check(`${closed.length} Wege für Benutzer gesperrt`, !open.length, open.join('; '));
  r = await req(E, 'GET', '/api/notify');
  check('Benachrichtigungen: nichts über ntfy', r.status === 200 && r.json.ntfy === null, r.text);
  r = await req(E, 'GET', '/api/about');
  check('Version ohne Adressen der Apps', r.status === 200 && r.json.relay === null && r.json.syslog === null, r.text);

  console.log('Rechte je Node');
  const setNode = (d) => req(A, 'POST', '/api/users/node', d), setEx = (num, level) => req(A, 'POST', '/api/users/node-user', { num, userId: eva.id, level });
  r = await conns(E);
  check('Leserecht: beide Nodes sichtbar', [c1, c2].every((id) => r.state.connections.find((c) => c.id === id)?.level === 'read'), JSON.stringify(r.state.connections.map((c) => [c.id, c.level])));
  check('Lesen geht', (await req(E, 'GET', '/api/panel/conversations', undefined, c1)).status === 200 && (await req(E, 'GET', '/api/panel/nodes', undefined, c1)).status === 200);
  r = await req(E, 'GET', '/api/panel/state', undefined, c1);
  check('Zustand nennt den Grund für das gesperrte Senden', /nur lesen/.test(r.json?.link?.blocked?.send || ''), JSON.stringify(r.json?.link?.blocked));
  r = await req(E, 'POST', '/api/panel/send', { to: 0xffffffff, channel: 0, text: 'darf nicht' }, c1);
  check('Senden mit Leserecht abgelehnt', r.status === 403, r.text);
  check('Einstellungen und Protokoll mit Leserecht zu', (await req(E, 'GET', '/api/panel/config', undefined, c1)).status === 403 && (await req(E, 'GET', '/api/panel/audit', undefined, c1)).status === 403 && (await req(E, 'GET', '/api/panel/config-export?keys=1', undefined, c1)).status === 403);

  await setNode({ num: NUM2, level: 'none' });
  r = await conns(E);
  check('„Nicht sehen“: Node fehlt überall', !r.state.connections.some((c) => c.id === c2) && !r.list.some((c) => c.id === c2) && !JSON.stringify(r).includes(String(NUM2)), JSON.stringify(r).slice(0, 300));
  r = await req(E, 'GET', '/api/panel/state', undefined, c2);
  check('Lesen einer unsichtbaren Node zeigt die erlaubte', r.status === 200 && r.json.me.num === NUM1, r.text.slice(0, 200));
  r = await req(E, 'POST', '/api/panel/read', { conv: 'ch:0' }, c2);
  check('Schreiben auf eine unsichtbare Node abgelehnt', r.status === 403 && r.json?.connGone === true, r.text);
  check('Funkwetter nur zur erlaubten Node', (await req(E, 'GET', '/api/weather?range=48h', undefined, c2)).status === 200);

  let s = await stream(E, c1);
  const sa = await stream(A, c1);
  check('Live-Verbindung mit Leserecht', s.status === 200, s.status);
  await setNode({ num: NUM1, level: 'none' });
  check('Recht entzogen: Live-Verbindung endet sofort', !!(await until(() => s.closed, 3000)));
  check('Die Live-Verbindung des Admins läuft weiter', !sa.closed);
  sa.stop();
  r = await req(E, 'GET', '/api/panel/state');
  check('Ohne erlaubte Node: klare Meldung', r.status === 503 && r.json?.noSession === true && !r.text.includes(String(NUM1)), r.text);
  check('Und keine neue Live-Verbindung', (await fetch(`${BASE}/api/panel/events?conn=${c1}`, { headers: { Cookie: E } })).status === 503);

  console.log('Besitzer und Ausnahmen');
  r = await setNode({ num: NUM1, ownerId: eva.id, ownerManage: false });
  check('Besitzer zugewiesen, Antwort ist die ganze Übersicht', r.status === 200 && r.json.auth === true && r.json.me != null && r.json.users.length === 2 && r.json.nodes.find((x) => x.num === NUM1)?.ownerId === eva.id, r.text.slice(0, 200));
  r = await conns(E);
  check('Besitzer: darf senden, steht dabei', r.state.level === 'send' && r.state.connections[0].owner?.name === 'Eva Muster', JSON.stringify(r.state.connections[0]).slice(0, 300));
  await sleep(2500);
  r = await until(async () => { const x = await req(E, 'POST', '/api/panel/send', { to: 0xffffffff, channel: 0, text: 'Hallo von Eva' }, c1); return x.status === 429 ? null : x; });
  check('Besitzer sendet, Nachricht trägt den Namen', r?.status === 200 && r.json.by === 'Eva Muster', r?.text);
  r = await req(A, 'GET', '/api/panel/messages?conv=ch:0', undefined, c1);
  const msg = r.json?.messages.find((m) => m.text === 'Hallo von Eva');
  check('Admin sieht, wer gesendet hat', msg?.by === 'Eva Muster', JSON.stringify(msg));
  r = await req(A, 'GET', `/api/panel/message-info?key=${msg?.key}`, undefined, c1);
  check('Auch in den Details, ohne Adresse', r.json?.by === 'Eva Muster' && !/127\.0\.0\.1/.test(r.text), r.text);
  check('Einstellungen bleiben zu, bis der Admin sie erlaubt', (await req(E, 'GET', '/api/panel/config', undefined, c1)).status === 403);
  await setNode({ num: NUM1, ownerManage: true });
  check('Besitzer darf jetzt die Einstellungen sehen', (await req(E, 'GET', '/api/panel/config', undefined, c1)).status === 200);
  r = await req(E, 'POST', '/api/panel/node-settings', { airAlt: 3000 }, c1);
  check('... und ändern', r.status === 200, r.text);
  await setEx(NUM1, 'read');
  check('Ausnahme „nur lesen“ geht dem Besitz vor', (await conns(E)).state.level === 'read');
  await setEx(NUM1, null); await setEx(NUM2, 'send');
  r = await conns(E);
  check('Ausnahme öffnet eine unsichtbare Node', r.state.connections.find((c) => c.id === c2)?.level === 'send' && r.state.connections.find((c) => c.id === c1)?.level === 'manage', JSON.stringify(r.state.connections.map((c) => [c.id, c.level])));
  await req(A, 'POST', `/api/users/${eva.id}`, { maxLevel: 'read' });
  check('Obergrenze „nur lesen“ gilt für alle Nodes', (await conns(E)).state.connections.every((c) => c.level === 'read'));
  await setEx(NUM2, null); await setNode({ num: NUM2, level: 'read' });
  await req(A, 'POST', `/api/users/${eva.id}`, { maxLevel: 'manage', ownOnly: true });
  r = await conns(E);
  check('Nur eigene Nodes', r.state.connections.length === 1 && r.state.connections[0].id === c1, JSON.stringify(r.state.connections.map((c) => c.id)));
  check('Ungültige Eingaben abgelehnt', (await setNode({ num: -1, level: 'read' })).status === 400 && (await setNode({ num: NUM1, level: 'alles' })).status === 400 && (await setNode({ num: NUM1, ownerId: 9999 })).status === 404 && (await req(A, 'POST', '/api/users/node-user', { num: NUM1, userId: 9999, level: 'read' })).status === 404);

  console.log('Gelesen-Stand und Sprache je Benutzer');
  const unread = async (c) => (await req(c, 'GET', '/api/panel/conversations', undefined, c1)).json.unreadTotal;
  const before = await unread(A);
  for (const c of (await req(E, 'GET', '/api/panel/conversations', undefined, c1)).json.conversations) await req(E, 'POST', '/api/panel/read', { conv: c.key }, c1);
  check('Eva liest: beim Admin bleibt der Zähler', (await unread(E)) === 0 && (await unread(A)) >= before, `${before} -> ${await unread(A)}`);
  const lang = (await req('', 'GET', '/api/auth/status')).json.lang, other = lang === 'de' ? 'en' : 'de';
  await req(E, 'POST', '/api/settings/lang', { lang: other });
  check('Sprache gilt nur für Eva', (await req(E, 'GET', '/api/auth/status')).json.lang === other && (await req('', 'GET', '/api/auth/status')).json.lang === lang && (await req(A, 'GET', '/api/auth/status')).json.lang === lang);

  console.log('Sperren, zurücksetzen, löschen');
  s = await stream(E, c1);
  r = await req(A, 'POST', `/api/users/${eva.id}`, { disabled: true });
  check('Gesperrt: sofort abgemeldet, Live-Verbindung zu', r.status === 200 && (await req(E, 'GET', '/api/connections')).status === 401 && !!(await until(() => s.closed, 3000)), r.text.slice(0, 200));
  r = await req('', 'POST', '/api/auth/login', { name: 'Eva Muster', password: EPW });
  check('Gesperrt: keine Anmeldung', r.status === 403 && !r.cookie, r.text);
  await req(A, 'POST', `/api/users/${eva.id}`, { disabled: false });
  r = await req(A, 'POST', `/api/users/${eva.id}/reset`, {});
  const again = r.json?.created;
  check('Zurücksetzen gibt ein neues Einmal-Passwort', r.status === 200 && !!again?.password && again.password !== eva.password, r.text.slice(0, 200));
  r = await req('', 'POST', '/api/auth/login', { name: 'Eva Muster', password: again.password });
  check('Anmeldung damit, Wechsel ist Pflicht', r.status === 200 && r.json?.mustChange === true, r.text);
  const me = (await req(A, 'GET', '/api/users')).json.me;
  check('Admin kann sich nicht selbst sperren, herabstufen, löschen', (await req(A, 'POST', `/api/users/${me}`, { disabled: true })).status === 409 && (await req(A, 'POST', `/api/users/${me}`, { role: 'user' })).status === 409 && (await req(A, 'POST', `/api/users/${me}/delete`, {})).status === 409);
  // Zwei Admins sperren sich gleichzeitig gegenseitig: einer muss übrig bleiben
  r = await req(A, 'POST', '/api/users', { name: 'Zweitadmin', role: 'admin' });
  const adm = r.json.created;
  let B = (await req('', 'POST', '/api/auth/login', { name: 'zweitadmin', password: adm.password })).cookie;
  B = (await req(B, 'POST', '/api/auth/password', { old: adm.password, password: 'Zweit-Admin-Pw1' })).cookie;
  const race = await Promise.all([req(A, 'POST', `/api/users/${adm.id}`, { disabled: true }), req(B, 'POST', `/api/users/${me}`, { disabled: true })]);
  const left = Number((await db.query("SELECT count(*) FROM app_users WHERE role = 'admin' AND NOT disabled")).rows[0].count);
  check('Gleichzeitig gegenseitig gesperrt: ein Admin bleibt', left === 1 && race.filter((x) => x.status === 200).length === 1, `${left} ${race.map((x) => x.status)}`);
  await db.query('UPDATE app_users SET disabled = false WHERE id = $1', [me]);
  const C = (await req('', 'POST', '/api/auth/login', { name: 'admin', password: PW })).cookie;
  await req(C, 'POST', `/api/users/${adm.id}/delete`, {});
  r = await req(C, 'POST', `/api/users/${eva.id}/delete`, {});
  check('Benutzer gelöscht, Node hat keinen Besitzer mehr', r.status === 200 && r.json.users.length === 1 && r.json.nodes.find((x) => x.num === NUM1)?.ownerId === null, r.text.slice(0, 300));
  for (const num of [NUM1, NUM2]) await req(C, 'POST', '/api/users/node', { num, level: 'read' });
  check('Danach wieder Anmeldung nur mit Passwort', (await req('', 'GET', '/api/auth/status')).json?.names === false);

  await db.end();
  console.log(`\n${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
