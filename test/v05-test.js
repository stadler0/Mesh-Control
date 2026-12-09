// Tests der Funktionen aus v0.5: Erreichbarkeit je Node, Ratenbegrenzung der Weiterleitung, automatische Antworten und
// geplante Nachrichten, Netzwerk-Graph, Berichte, /metrics.
// Läuft nach features-test.js gegen denselben Server und dieselbe Mock-Node (siehe test/run.sh).
'use strict';
const net = require('net');
const pb = require('protobufjs/light');
const { Pool } = require('pg');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK = process.env.MOCK_URL || 'http://mocknode:80';
const RELAY_PORT = Number(process.env.RELAY_PORT || 14500);
const METRICS_TOKEN = process.env.METRICS_TOKEN || '';
const root = pb.Root.fromJSON(require('../app/mesh.json'));
const ToRadio = root.lookupType('meshtastic.ToRadio');
const FromRadio = root.lookupType('meshtastic.FromRadio');
const Routing = root.lookupType('meshtastic.Routing');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SENDER = 3000000042, BROADCAST = 0xffffffff;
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
const received = async () => (await fetch(MOCK + '/_received')).json();
const text = (body) => fetch(MOCK + '/_text', { method: 'POST', body: JSON.stringify(body) });

(async () => {
  const lr = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
  COOKIE = (lr.headers.get('set-cookie') || '').split(';')[0];
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const me = (await call('GET', '/api/panel/nodes')).json?.me;
  const schema = `node_${(me >>> 0).toString(16).padStart(8, '0')}`;
  const q = async (sql, a) => { const c = await db.connect(); try { await c.query(`SET search_path TO ${schema}, public`); return await c.query(sql, a); } finally { c.release(); } };
  const nodeOf = async (num) => (await call('GET', '/api/panel/nodes')).json?.nodes?.find((n) => n.num === num);
  let r;

  console.log('[14] Erreichbarkeit je Node');
  const OLD = 0x7e57b001, FL = 0x7e57b002;
  await q("INSERT INTO nodes (num, node_id, long_name, short_name, last_heard) VALUES ($1, '!7e57b001', 'Alt Node', 'ALT', now() - interval '3 hours') ON CONFLICT (num) DO UPDATE SET last_heard = EXCLUDED.last_heard", [OLD]);
  await q("INSERT INTO nodes (num, node_id, long_name, short_name, last_heard) VALUES ($1, '!7e57b002', 'Fehl Node', 'FEH', now() - interval '1 hour') ON CONFLICT (num) DO UPDATE SET last_heard = EXCLUDED.last_heard", [FL]);
  await q("INSERT INTO panel_out (kind, to_num, channel, text, packet_id, status, detail, time) VALUES ('text', $1, 0, 'Hallo?', 123456, 'failed', 'MAX_RETRANSMIT', now() - interval '10 minutes')", [FL]);
  let n = await nodeOf(me);
  check('Eigene Node: erreichbar', n?.reach?.state === 'ok', JSON.stringify(n?.reach));
  n = await nodeOf(OLD);
  check('3 Std. nicht gehört, Schwelle 24 Std.: erreichbar', n?.reach?.state === 'ok', JSON.stringify(n?.reach));
  n = await nodeOf(FL);
  check('Letzte Sendung mit MAX_RETRANSMIT, seitdem nicht gehört: nicht erreichbar (failed)', n?.reach?.state === 'failed' && n.reach.why === 'MAX_RETRANSMIT', JSON.stringify(n?.reach));
  r = await call('POST', '/api/panel/reach', { hours: 2 });
  check('Schwelle auf 2 Std. setzen', r.status === 200 && r.json?.hours === 2, r.text);
  n = await nodeOf(OLD);
  check('… dann ist die 3 Std. alte Node nicht erreichbar (stale)', n?.reach?.state === 'stale' && n.reach.hours === 2, JSON.stringify(n?.reach));
  check('… und die Liste meldet die Schwelle', (await call('GET', '/api/panel/nodes')).json?.reachHours === 2);
  r = await call('POST', '/api/panel/reach', { hours: 5 });
  check('Ungültige Schwelle -> 400', r.status === 400);
  await q("UPDATE panel_out SET status = 'acked', detail = NULL, time = now() WHERE packet_id = 123456");
  n = await nodeOf(FL);
  check('Spätere Zustellung hebt "nicht erreichbar" auf', n?.reach?.state === 'ok', JSON.stringify(n?.reach));
  await q("UPDATE panel_out SET status = 'failed', detail = 'Dienst wurde neu gestartet' WHERE packet_id = 123456");
  n = await nodeOf(FL);
  check('Kein Funkfehler (Neustart des Dienstes) zählt nicht', n?.reach?.state === 'ok', JSON.stringify(n?.reach));
  r = await call('GET', `/api/panel/nodes/${OLD}`);
  check('Vollansicht enthält den Zustand', r.json?.node?.reach?.state === 'stale', JSON.stringify(r.json?.node?.reach));
  await call('POST', '/api/panel/reach', { hours: 24 });

  console.log('\n[15] Ratenbegrenzung der Weiterleitung');
  const app = await relayClient();
  await sleep(2100); // Abstand zu früheren Texten
  const t0 = Date.now();
  app.write(frame({ packet: { to: BROADCAST, channel: 0, id: 880001, decoded: { portnum: 1, payload: Buffer.from('RL eins') } } }));
  app.write(frame({ packet: { to: BROADCAST, channel: 0, id: 880002, decoded: { portnum: 1, payload: Buffer.from('RL zwei') } } }));
  const both = await until(async () => { const l = await received(); return l.some((x) => x.text === 'RL eins') && l.some((x) => x.text === 'RL zwei') ? l : null; }, 8000);
  check('Zwei Texte kurz hintereinander kommen beide an', !!both);
  check('… der zweite erst nach etwa 2 s (zurückgehalten)', Date.now() - t0 >= 1800, `${Date.now() - t0} ms`);
  const before = (await received()).length;
  app.write(frame({ packet: { to: SENDER, channel: 0, id: 880011, wantAck: true, decoded: { portnum: 70, payload: Buffer.alloc(0), wantResponse: true } } }));
  app.write(frame({ packet: { to: SENDER, channel: 0, id: 880012, wantAck: true, decoded: { portnum: 70, payload: Buffer.alloc(0), wantResponse: true } } }));
  const refusal = await until(() => app.frames.find((f) => f.packet?.decoded?.portnum === 5 && f.packet.decoded.requestId === 880012), 5000);
  let reason = null;
  try { reason = Routing.toObject(Routing.decode(refusal.packet.decoded.payload), { enums: String }).errorReason; } catch { /* leer */ }
  check('Zweiter Traceroute innerhalb von 30 s: Routing-Fehler RATE_LIMIT_EXCEEDED an die App', reason === 'RATE_LIMIT_EXCEEDED', String(reason));
  await sleep(800);
  const tr = (await received()).slice(before).filter((x) => x.port === 70);
  check('… nur der erste Traceroute ging an die Node', tr.length === 1 && tr[0].id === 880011, JSON.stringify(tr.map((x) => x.id)));
  app.write(frame({ packet: { to: me, id: 880021, decoded: { portnum: 67, payload: Buffer.alloc(0), wantResponse: true } } }));
  app.write(frame({ packet: { to: me, id: 880022, decoded: { portnum: 67, payload: Buffer.alloc(0), wantResponse: true } } }));
  const local = await until(async () => { const l = await received(); return l.some((x) => x.id === 880021) && l.some((x) => x.id === 880022); }, 5000);
  check('Abfragen an die eigene Node sind nicht begrenzt', !!local);
  const ab = (await call('GET', '/api/about')).json?.relay;
  check('Zähler der Ratenbegrenzung in /api/about', ab?.rateLimit === true && ab.limited >= 1 && ab.held >= 1, JSON.stringify(ab));
  app.destroy();

  console.log('\n[16] Automatische Antworten und geplante Nachrichten');
  r = await call('POST', '/api/automation', { replies: { enabled: true, dm: true, channels: [0], cooldownSecs: 30, rules: [{ match: 'Ping', mode: 'exact', reply: 'pong {hops} SNR {snr}' }, { match: 'wetter', mode: 'start', reply: 'kein Wetter hier' }] } });
  check('Regeln speichern', r.status === 200 && r.json?.config?.replies?.rules?.length === 2, r.text);
  r = await call('POST', '/api/automation', { replies: { rules: [{ match: 'x', reply: '' }] } });
  check('Leere Antwort -> 400', r.status === 400);
  r = await call('POST', '/api/automation', { schedules: [{ to: 'ch:0', at: '25:00', days: [1], text: 'x' }] });
  check('Ungültige Uhrzeit -> 400', r.status === 400);
  r = await call('POST', '/api/automation', { schedules: [{ to: 'xx', at: '10:00', days: [1], text: 'x' }] });
  check('Ungültiges Ziel -> 400', r.status === 400);
  r = await call('POST', '/api/automation/preview', { text: 'Hallo {name}, {hops}, {snr} dB, {unbekannt}' });
  check('Vorschau mit Platzhaltern', r.status === 200 && /1 Hop|1 hop/.test(r.json?.text) && /\{unbekannt\}/.test(r.json.text), r.text);
  await sleep(2600);
  let mark = (await received()).length;
  await text({ text: '  PING ', from: SENDER });
  const pong = await until(async () => (await received()).slice(mark).find((x) => /^pong /.test(x.text || '')), 10000);
  check('Kanal 0: "PING" wird mit "pong …" beantwortet', !!pong && pong.to === BROADCAST && pong.channel === 0, JSON.stringify(pong));
  check('… mit Weg und SNR eingesetzt', /pong (direkt|direct) SNR 5/.test(pong?.text || ''), pong?.text);
  const pingRow = (await q("SELECT packet_id FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND payload->>'text' = '  PING ' ORDER BY id DESC LIMIT 1")).rows[0];
  check('… als Antwort auf die Nachricht (replyId)', pong && pingRow && pong.replyId === Number(pingRow.packet_id), `${pong?.replyId} / ${pingRow?.packet_id}`);
  const msgs = (await call('GET', '/api/panel/messages?conv=ch:0')).json?.messages || [];
  check('Im Chat als "Bot" markiert', msgs.some((m) => m.source === 'bot' && /^pong/.test(m.text)));
  mark = (await received()).length;
  await text({ text: 'ping', from: SENDER });
  await sleep(4000);
  check('Wartezeit: derselbe Absender bekommt nicht gleich wieder eine Antwort', !(await received()).slice(mark).some((x) => /^pong/.test(x.text || '')));
  await text({ text: 'ping bitte', from: 0x7e57c0de });
  await sleep(3000);
  check('"genau": "ping bitte" passt nicht', !(await received()).slice(mark).some((x) => /^pong/.test(x.text || '')));
  await text({ text: 'Wetter morgen?', from: 0x7e57c0de, to: me });
  const wx = await until(async () => (await received()).slice(mark).find((x) => x.text === 'kein Wetter hier'), 10000);
  check('"am Anfang" in einer Direktnachricht: Antwort direkt an den Absender', wx?.to === 0x7e57c0de, JSON.stringify(wx));
  await call('POST', '/api/automation', { replies: { channels: [] } });
  mark = (await received()).length;
  await text({ text: 'wetter', from: 0x7e57c0d1 });
  await sleep(3500);
  check('Kanal nicht gewählt: keine Antwort', !(await received()).slice(mark).some((x) => x.text === 'kein Wetter hier'));
  // Geplante Nachricht: jetzt fällig (Zeitzone des Dienstes, im Test UTC)
  const hm = new Date().toISOString().slice(11, 16);
  r = await call('POST', '/api/automation', { schedules: [{ id: 'morgen', to: 'ch:0', at: hm, days: [0, 1, 2, 3, 4, 5, 6], text: 'Guten Morgen von {node}' }] });
  check('Geplante Nachricht speichern', r.status === 200 && r.json?.config?.schedules?.[0]?.id === 'morgen', r.text);
  mark = (await received()).length;
  const sch = await until(async () => (await received()).slice(mark).find((x) => /^Guten Morgen von /.test(x.text || '')), 30000);
  check('… wird zur Uhrzeit gesendet', !!sch && !/\{node\}/.test(sch.text), JSON.stringify(sch));
  await sleep(22000);
  check('… und am selben Tag nur einmal', (await received()).slice(mark).filter((x) => /^Guten Morgen/.test(x.text || '')).length === 1);
  r = await call('POST', '/api/automation/run', { id: 'morgen' });
  check('"Jetzt senden" sendet sofort', r.status === 200 && /^Guten Morgen/.test(r.json?.text), r.text);
  r = await call('GET', '/api/automation');
  check('Verlauf enthält Antworten und geplante Nachrichten', r.json?.log?.some((l) => l.kind === 'reply' && l.ok) && r.json.log.some((l) => l.kind === 'schedule' && l.ok), JSON.stringify(r.json?.log?.slice(0, 3)));
  check('… und zählt die Sendungen der letzten Stunde', r.json?.sentLastHour >= 3);
  await call('POST', '/api/automation', { replies: { enabled: false }, schedules: [] });

  console.log('\n[17] Netzwerk-Graph');
  const NA = 0x7e57d001, NB = 0x7e57d002, NC = 0x7e57d003;
  await q('INSERT INTO neighbors (num, neighbor, snr, time) VALUES ($1,$2,6.5,now() - interval \'1 hour\'), ($2,$3,-4,now() - interval \'2 hours\') ON CONFLICT DO NOTHING', [NA, NB, NC]);
  await q("INSERT INTO traceroutes (target, time, towards, back, snr_towards, snr_back) VALUES ($1, now() - interval '30 minutes', $2, '{}', $3, '{}') ON CONFLICT DO NOTHING", [NC, [me, NC], [-7.5]]);
  r = await call('GET', '/api/panel/links?range=7d');
  const edges = r.json?.edges || [];
  const edge = (a, b) => edges.find((e) => (e.a === Math.min(a, b) && e.b === Math.max(a, b)));
  check('Verbindung aus Nachbar-Info', edge(NA, NB)?.src.includes('nb') && edge(NA, NB).best === 6.5, JSON.stringify(edge(NA, NB)));
  check('Verbindung aus direkt Gehörtem (eigene Node ↔ Absender)', edge(me, SENDER)?.src.includes('direct'), JSON.stringify(edge(me, SENDER)));
  check('Verbindung aus Traceroute mit SNR', edge(me, NC)?.src.includes('trace') && edge(me, NC).best === -7.5, JSON.stringify(edge(me, NC)));
  check('Schlüssel-Node: ohne NC zerfällt die Kette eigene Node – NC – NB – NA', r.json?.nodes?.[NC]?.cut === true && r.json.nodes[NB]?.cut === true && !r.json.nodes[NA]?.cut,
    JSON.stringify([r.json?.nodes?.[NA]?.cut, r.json?.nodes?.[NB]?.cut, r.json?.nodes?.[NC]?.cut]));
  check('Grad je Node', r.json?.nodes?.[NB]?.degree === 2);

  console.log('\n[18] Berichte');
  const SO = 0x7e57e001;
  await q("INSERT INTO nodes (num, node_id, long_name, short_name, last_heard, battery, voltage) VALUES ($1, '!7e57e001', 'Solar Node', 'SOL', now(), 15, 3.85) ON CONFLICT (num) DO UPDATE SET last_heard = now(), battery = 15, voltage = 3.85", [SO]);
  const volts = [[4, 4.05, 3.9, 80], [3, 4.0, 3.85, 70], [2, 3.95, 3.8, 50], [1, 3.9, 3.75, 30], [0, 3.85, 3.7, 15]];
  for (const [d, hi, lo, b] of volts) {
    for (const [h, v] of [[10, lo], [14, hi]]) {
      // Tage in UTC (der Dienst läuft im Test ohne TZ)
      await q("INSERT INTO telemetry (num, time, kind, data) VALUES ($1, (date_trunc('day', now() AT TIME ZONE 'UTC') - make_interval(days => $2) + make_interval(hours => $3)) AT TIME ZONE 'UTC', 'deviceMetrics', $4) ON CONFLICT DO NOTHING",
        [SO, d, d === 0 ? 0 : h, JSON.stringify({ batteryLevel: d === 0 ? b : b + (h === 14 ? 5 : 0), voltage: v })]);
    }
  }
  r = await call('GET', '/api/panel/report?range=7d');
  const rep = r.json || {};
  const sol = rep.solar?.find((x) => x.num === SO);
  check('Bericht: Solar-Node mit Tageswerten', sol && sol.days.length >= 4, JSON.stringify(sol)?.slice(0, 300));
  check('… Tage ohne volle Ladung in Folge', sol?.noFullStreak >= 3, String(sol?.noFullStreak));
  check('… sinkender Trend der Tageshöchstspannung', sol?.slope != null && sol.slope < -0.02, String(sol?.slope));
  const probs = (rep.problems || []).filter((p) => p.num === SO).map((p) => p.kind);
  check('… als Problem-Node (Akku, ohne volle Ladung, Spannung sinkt)', probs.includes('battery') && probs.includes('nofull') && probs.includes('falling'), probs.join(','));
  check('Erreichbarkeit enthält den Absender', rep.reach?.some((x) => x.num === SENDER && x.pct > 0));
  check('Abdeckung zählt direkt gehörte Nodes', rep.coverage?.direct >= 1);
  check('Zeitraum 24h ist erlaubt (Tagesbericht)', (await call('GET', '/api/panel/report?range=24h')).json?.days === 1);
  r = await call('POST', '/api/report', { enabled: true, every: 'week', weekday: 3, hour: 7 });
  check('Bericht-Einstellungen speichern', r.status === 200 && r.json?.config?.weekday === 3 && r.json.config.hour === 7, r.text);
  r = await call('POST', '/api/report', { hour: 24 });
  check('Ungültige Stunde -> 400', r.status === 400);
  r = await call('POST', '/api/report/send', {});
  check('Bericht jetzt senden (Text gebaut)', r.status === 200 && /Solar Node|!7e57e001/.test(r.json?.sent?.body || '') && r.json.last > 0, r.text.slice(0, 400));
  await call('POST', '/api/report', { enabled: false });

  console.log('\n[19] /metrics');
  if (!METRICS_TOKEN) check('METRICS_TOKEN für den Test gesetzt', false);
  else {
    let m = await fetch(BASE + '/metrics');
    check('Ohne Token -> 401', m.status === 401);
    m = await fetch(BASE + '/metrics', { headers: { Authorization: 'Bearer falsch' } });
    check('Falscher Token -> 401', m.status === 401);
    m = await fetch(BASE + '/metrics', { headers: { Authorization: `Bearer ${METRICS_TOKEN}` } });
    const body = await m.text();
    check('Mit Token -> 200, Prometheus-Text', m.status === 200 && /^text\/plain; version=0\.0\.4/.test(m.headers.get('content-type')), m.headers.get('content-type'));
    check('… Verbindung, Nodes, Pakete', /meshcontrol_node_connected 1/.test(body) && /meshcontrol_nodes_known\{/.test(body) && /meshcontrol_packets_stored_total\{/.test(body), body.slice(0, 400));
    check('… Werte je Node mit Namen', /meshcontrol_node_voltage_volts\{node_id="!7e57e001",name="Solar Node",short="SOL"\} 3\.85/.test(body), body.split('\n').filter((l) => l.includes('voltage')).join(' | '));
    check('… Zähler der Ratenbegrenzung', /meshcontrol_relay_limited_total [1-9]/.test(body));
    check('/api/about meldet /metrics als aktiv', (await call('GET', '/api/about')).json?.metrics === true);
  }
  await db.end();

  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('Testfehler', e); process.exit(1); });
