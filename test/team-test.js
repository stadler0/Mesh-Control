// Tests für die Team-Ansicht (v0.11): Zusammenführen, Entdoppeln, Ladezustand (reine Rechnung) und die API mit zwei Nodes,
// auch mit eingeschränkten Rechten. Läuft nach users-test.js gegen denselben Server (siehe test/run.sh); räumt seine Daten auf.
'use strict';
const { Pool } = require('pg');
const T = require('../app/team.js');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080', PW = process.env.PANEL_PASSWORD, MOCK2_PORT = Number(process.env.MOCK2_PORT || 14404);
const NUM2 = 2119630850, X = 3111000001, Y = 3111000002;
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${String(detail).slice(0, 500)}`); } };
async function req(cookie, method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, text, json, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
async function until(fn, ms = 40000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 300)); } }

(async () => {
  console.log('Zusammenführen');
  const now = Date.now(), H = 3600e3, at = (h) => new Date(now - h * H);
  const M = [{ num: 1, conn: 11, name: 'Eins', short: 'E', connected: true, airAlt: 2000 }, { num: 2, conn: 12, name: 'Zwei', short: 'Z', connected: false, airAlt: 2000 }];
  const row = (num, o = {}) => ({ num: String(num), long_name: null, short_name: null, last_heard: null, ...o });
  const rows = new Map([
    [1, [row(1, { long_name: 'Eins', lat: 49, lon: 11, battery: 80, metrics_time: at(1) }), row(2, { long_name: 'Alter Name', last_heard: at(2), updated_at: at(0), battery: 5, metrics_time: at(0), hops_away: 0, last_snr: 3 }),
      row(9, { long_name: 'Alt', last_heard: at(1), updated_at: at(5), hops_away: 2, last_snr: 9, lat: 49.1, lon: 11, pos_time: at(9), note: 'Notiz' }), row(8, { last_heard: at(1), via_mqtt: true, last_snr: null, is_hidden: true })]],
    [2, [row(2, { long_name: 'Zwei', lat: 50, lon: 11, battery: 60, metrics_time: at(9), last_heard: at(3) }), row(9, { long_name: 'Neu', last_heard: at(3), updated_at: at(1), hops_away: 0, last_snr: -4, lat: 49.2, lon: 11, pos_time: at(2), is_hidden: true }), row(8, { last_heard: at(30), hops_away: 0, last_snr: 2 })]]]);
  const L = T.mergeNodes(M, rows, now), n = (x) => L.find((k) => k.num === x);
  check('Jede Node nur einmal, Team-Nodes zuerst', L.length === 4 && L.slice(0, 2).every((x) => x.member) && !L.some((x) => x.self), JSON.stringify(L.map((x) => x.num)));
  check('Neuester Name und neueste Position gelten', n(9).long_name === 'Neu' && n(9).lat === 49.2 && n(9).note === 'Notiz', JSON.stringify(n(9)));
  check('Direkt gehört geht vor weitergeleitet, mit Entfernung zu dieser Team-Node', n(9).heard.map((x) => x.num).join() === '2,1' && n(9).hops_away === 0 && n(9).last_snr === -4 && n(9).conn === 12 && Math.abs(n(9).meters - 88950) < 300, JSON.stringify(n(9)));
  check('Zuletzt gehört: der jüngste Zeitpunkt', new Date(n(9).last_heard).getTime() === at(1).getTime());
  check('Über sich selbst weiß die Team-Node es am besten', n(2).long_name === 'Zwei' && n(2).battery === 60 && n(2).conn === 12 && n(2).heard.length === 1 && n(2).heard[0].num === 1, JSON.stringify(n(2)));
  check('Seit über 24 Std. nicht mehr gehört zählt nach MQTT von heute', n(8).heard[0].num === 1 && n(8).via_mqtt === true);
  check('Ausgeblendet nur, wenn alle sie ausblenden', n(9).is_hidden === false && n(8).is_hidden === false && T.mergeNodes([M[0]], rows, now).find((x) => x.num === 8).is_hidden === true);
  const f = T.mergeNodes([...M, { num: 3, conn: 13, name: 'Neu verbunden', short: null, connected: true }], new Map([...rows, [3, []]]), now).find((x) => x.num === 3);
  check('Frisch verbundene Team-Node ohne Daten ist dabei', f?.member && f.long_name === 'Neu verbunden' && f.conn === 13 && !f.is_hidden && f.lat === null, JSON.stringify(f));
  const p = T.mergePoints([[{ num: 9, pid: 5, snr: 1, rx: 1 }, { num: 9, pid: 6, snr: 1, rx: 1 }], [{ num: 9, pid: 5, snr: 7, rx: 2 }, { num: 8, pid: 5, snr: 0, rx: 2 }, { num: 9, pid: 0, snr: 1, rx: 2 }]]);
  check('Gleiches Paket zählt einmal, mit dem besten Signal', p.points.length === 4 && p.dup === 1 && p.points.find((x) => x.snr === 7)?.rx === 2 && !p.points.some((x) => 'pid' in x), JSON.stringify(p));
  const v = (a, b) => [{ t: now - 0.5 * H, v: a }, { t: now - 4 * H, v: b }];
  check('Ladezustand', T.chargeState(70, v(4.0, 3.9), now) === 'up' && T.chargeState(70, v(3.9, 4.0), now) === 'down' && T.chargeState(70, v(4.0, 4.01), now) === 'flat' && T.chargeState(101, v(4, 3), now) === 'power' && T.chargeState(70, [v(4, 3)[0]], now) === null);

  console.log('API mit zwei Nodes');
  const A = (await req('', 'POST', '/api/auth/login', { password: PW })).cookie;
  const conns = async () => (await req(A, 'GET', '/api/connections')).json;
  let list = (await conns()).list, c2 = list.find((c) => c.node_num === NUM2 || c.port === MOCK2_PORT)?.id;
  if (!c2) c2 = (await req(A, 'POST', '/api/connections', { name: 'Zweite', host: '127.0.0.1', port: MOCK2_PORT })).json.id;
  if (!(await conns()).list.find((c) => c.id === c2)?.active) await req(A, 'POST', `/api/connections/${c2}/activate`, {});
  const both = await until(async () => { const s = (await conns()).state.connections; const b = s.find((c) => c.id === c2), a = s.find((c) => c.id !== c2 && c.session && c.kind === 'tcp'); return a && b?.session ? { a, b } : null; });
  if (!both) throw new Error('Die beiden Mock-Nodes sind nicht verbunden');
  const NUM1 = both.a.session.num;
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const sch = (num) => `node_${num.toString(16).padStart(8, '0')}`;
  const clean = async () => { for (const s of [sch(NUM1), sch(NUM2)]) { for (const [t, c] of [['packets', 'from_num'], ['positions', 'num'], ['nodes', 'num']]) await db.query(`DELETE FROM ${s}.${t} WHERE ${c} = ANY($1)`, [[X, Y]]); } await db.query(`DELETE FROM ${sch(NUM2)}.telemetry WHERE num = $1 AND data ? 'teamtest'`, [NUM2]); };
  await clean();
  const base = (await req(A, 'GET', '/api/team')).json, cov0 = (await req(A, 'GET', '/api/team/coverage?range=24h')).json;
  const put = async (num, who, pid, snr, lat) => {
    const s = sch(num);
    await db.query(`INSERT INTO ${s}.nodes (num, long_name, short_name, last_heard, hops_away, last_snr, via_mqtt, lat, lon, pos_time) VALUES ($1, 'Team-Test', 'TT', now(), 0, $2, false, $3, 11.7, now()) ON CONFLICT (num) DO NOTHING`, [who, snr, lat]);
    await db.query(`INSERT INTO ${s}.packets (from_num, packet_id, port, rx_time, snr, hops, payload) VALUES ($1, $2, 'POSITION_APP', now(), $3, 0, $4)`, [who, pid, snr, JSON.stringify({ latitudeI: Math.round(lat * 1e7), longitudeI: 117000000 })]);
    await db.query(`INSERT INTO ${s}.positions (num, time, lat, lon, source) VALUES ($1, now(), $2, 11.7, 'packet')`, [who, lat]);
  };
  await put(NUM1, X, 77, -3, 49.15); await put(NUM2, X, 77, 6, 49.15); await put(NUM2, Y, 78, 1, 49.2);
  for (const [h, volt] of [[0.3, 4.1], [4, 3.9]]) await db.query(`INSERT INTO ${sch(NUM2)}.telemetry (num, time, kind, data) VALUES ($1, now() - make_interval(secs => $2), 'deviceMetrics', $3)`, [NUM2, h * 3600, JSON.stringify({ voltage: volt, teamtest: 1 })]);

  let r = await req(A, 'GET', '/api/team/nodes');
  let x = r.json?.nodes?.filter((k) => k.num === X);
  check('Node-Liste: beide Team-Nodes, gemeinsame Node einmal, bestes Signal zuerst', r.status === 200 && r.json.members.length >= 2 && r.json.nodes.filter((k) => k.member).length === r.json.members.length && x.length === 1 && x[0].heard.map((k) => k.num).join() === `${NUM2},${NUM1}` && x[0].conn === c2, r.text.slice(0, 300) + JSON.stringify(x));
  r = await req(A, 'GET', '/api/team/positions?range=24h');
  x = r.json?.nodes?.filter((k) => k.num === X);
  check('Karte: gemeinsame Node einmal, Node der zweiten auch da', r.status === 200 && x.length === 1 && x[0].heard.length === 2 && typeof x[0].time === 'number' && r.json.nodes.some((k) => k.num === Y && k.conn === c2 && k.posConn === c2), r.text.slice(0, 400));
  check('Unbekannter Zeitraum fällt auf 24 Std. zurück', (await req(A, 'GET', '/api/team/positions?range=x')).json?.range === '24h');
  r = await req(A, 'GET', '/api/team/coverage?range=24h');
  x = r.json?.points?.filter((k) => k.num === X);
  check('Abdeckung: Messung einmal, der bessere Empfänger zählt', r.status === 200 && x.length === 1 && x[0].rx === NUM2 && x[0].snr === 6 && r.json.duplicates === cov0.duplicates + 1 && r.json.points.length === cov0.points.length + 2 && r.json.names[X]?.name === 'Team-Test', JSON.stringify(x) + r.json?.duplicates);
  check('Abdeckung einer einzelnen Node ohne Paketnummern', !/"pid"/.test((await req(A, 'GET', '/api/panel/coverage?range=24h')).text));
  r = await req(A, 'GET', '/api/team');
  const two = r.json?.members?.find((k) => k.num === NUM2), one = r.json?.members?.find((k) => k.num === NUM1);
  check('Übersicht: Summen zählen gemeinsam Gehörtes einmal', r.status === 200 && r.json.total.packets === base.total.packets + 2 && r.json.total.multi === base.total.multi + 1 && r.json.total.nodes === base.total.nodes + 2, JSON.stringify([base.total, r.json?.total]));
  check('Übersicht: Zustand je Node', two?.connected && one?.connected && two.packets === base.members.find((k) => k.num === NUM2).packets + 2 && two.only >= 1 && two.volts.length >= 2 && !two.warn.includes('offline'), JSON.stringify(two));
  check('Ohne Anmeldung zu', (await req('', 'GET', '/api/team')).status === 401 && (await req('', 'GET', '/api/team/nodes')).status === 401);
  check('Unbekannter Weg und Schreiben gibt es nicht', (await req(A, 'GET', '/api/team/x')).status === 404 && (await req(A, 'POST', '/api/team', {})).status === 404);

  console.log('Rechte');
  const u = (await req(A, 'POST', '/api/users', { name: 'Team Tester' })).json.created;
  let E = (await req('', 'POST', '/api/auth/login', { name: 'Team Tester', password: u.password })).cookie;
  E = (await req(E, 'POST', '/api/auth/password', { old: u.password, password: 'Team-Passwort-1' })).cookie;
  for (const w of ['', '/nodes', '/positions', '/coverage']) check(`Benutzer mit Leserecht: /api/team${w}`, (await req(E, 'GET', '/api/team' + w)).status === 200);
  await req(A, 'POST', '/api/users/node', { num: NUM2, level: 'none' });
  const all = await Promise.all(['', '/nodes', '/positions?range=all', '/coverage?range=all'].map((w) => req(E, 'GET', '/api/team' + w)));
  check('Unsichtbare Node fehlt mit allem, was nur sie gehört hat', all.every((k) => k.status === 200 && !k.text.includes(String(Y)) && !(k.json.members || []).some((m) => m.num === NUM2)), all.map((k) => k.status + (k.text.includes(String(Y)) ? ' Y' : '')).join());
  check('Gemeinsam gehörte Node bleibt, ohne Hinweis auf die unsichtbare', all[1].json.nodes.find((k) => k.num === X)?.heard.map((k) => k.num).join() === String(NUM1) && all[3].json.points.find((k) => k.num === X)?.rx === NUM1);
  await req(A, 'POST', '/api/users/node', { num: NUM1, level: 'none' });
  const none = await Promise.all(['', '/nodes', '/positions', '/coverage'].map((w) => req(E, 'GET', '/api/team' + w)));
  check('Ohne sichtbare Node: leer statt Fehler', none.every((k) => k.status === 200 && k.json.members.length === 0), none.map((k) => k.text.slice(0, 120)).join(' | '));
  for (const num of [NUM1, NUM2]) await req(A, 'POST', '/api/users/node', { num, level: 'read' });
  await req(A, 'POST', `/api/users/${u.id}/delete`, {});

  console.log('Node mit altem Datenbestand');
  const old = 'node_7e5700aa', all2 = [{ id: c2, nodeNum: NUM2, name: 'Zweite' }, { id: 99, nodeNum: 0x7e5700aa, name: 'Seit Langem aus' }];
  await db.query(`DROP SCHEMA IF EXISTS ${old} CASCADE; CREATE SCHEMA ${old}; CREATE TABLE ${old}.nodes (num BIGINT PRIMARY KEY)`);
  const t = T.createTeam({ dbUrl: process.env.DATABASE_URL, log: console.log });
  const got = await Promise.all([t.overview(all2), t.nodes(all2), t.positions(all2, '24h'), t.coverage(all2, { range: '24h' })]).catch((e) => e);
  check('Steht ohne Daten dabei, die anderen bleiben sichtbar', Array.isArray(got) && got.every((k) => k.members.length === 2) && got[0].members[1].warn.includes('offline') && got[1].nodes.some((k) => k.num === X) && got[2].nodes.some((k) => k.num === X) && got[3].points.some((k) => k.num === X), got.message || '');
  await t.close();
  await db.query(`DROP SCHEMA ${old} CASCADE`);
  await clean();
  await db.end();
  console.log(`\n${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
