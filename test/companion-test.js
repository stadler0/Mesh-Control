// Tests der Companion-App-Anbindung (Prototyp, v0.10): Handy koppeln, WebSocket mit Token, Datenstrom einer Node
// über das "Handy" (hier ein Skript, das WebSocket und TCP einer eigenen Mock-Node verbindet), Token erneuern, löschen.
// Läuft nach v09-test.js und vor v10-test.js gegen denselben Server (siehe test/run.sh).
'use strict';
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const pb = require('protobufjs/light');
const root = pb.Root.fromJSON(require('../app/mesh.json'));
const FromRadio = root.lookupType('meshtastic.FromRadio'), ToRadio = root.lookupType('meshtastic.ToRadio');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const WS_BASE = BASE.replace(/^http/, 'ws');
const MOCK_PORT = Number(process.env.MOCK4_PORT || 14406), MOCK_HTTP = Number(process.env.MOCK4_HTTP || 18085);
const MOCK_NUM = 2119630852;
const MOCK5_PORT = Number(process.env.MOCK5_PORT || 14408), MOCK5_HTTP = Number(process.env.MOCK5_HTTP || 18087), MOCK5_NUM = 2119630854;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let COOKIE = '';
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
async function call(method, p, body, conn) {
  const r = await fetch(BASE + p, { method, headers: { ...(COOKIE ? { Cookie: COOKIE } : {}), ...(conn ? { 'X-Conn': String(conn) } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, text, json };
}
const get = (p, conn) => call('GET', p, undefined, conn), post = (p, b) => call('POST', p, b);
async function until(fn, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } }
// WebSocket öffnen; Ergebnis: { ws } oder { status } bei Ablehnung
function openWs(token, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_BASE + '/api/companion/ws', { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });
    ws.on('message', (d, bin) => { if (!bin) ws.notes = [...(ws.notes || []), String(d)]; });
    ws.on('open', () => resolve({ ws }));
    ws.on('unexpected-response', (req, res) => resolve({ status: res.statusCode, headers: res.headers }));
    ws.on('error', (e) => resolve({ error: e.message }));
  });
}
// "Handy": WebSocket <-> TCP der Mock-Node, wie die App es zwischen Mesh Control und der Bluetooth-Node tut
function bridge(ws, port = MOCK_PORT) {
  const tcp = net.connect({ host: '127.0.0.1', port });
  ws.on('message', (d, isBinary) => { if (isBinary) { tcp.write(d); ws.sent = [...(ws.sent || []), d]; } });
  tcp.on('data', (d) => { if (ws.readyState === 1) ws.send(d, { binary: true }); });
  ws.on('close', () => tcp.destroy());
  tcp.on('error', () => {});
  return tcp;
}

(async () => {
  const lr = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
  COOKIE = (lr.headers.get('set-cookie') || '').split(';')[0];
  const mock = spawn(process.execPath, [path.join(__dirname, 'mock-node.js')], { env: { ...process.env, MOCK_PORT: String(MOCK_PORT), MOCK_HTTP_PORT: String(MOCK_HTTP), MOCK_NUM: String(MOCK_NUM), MOCK_NAME: 'Pocket Node', MOCK_SHORT: 'PKT4', MOCK_REBOOT: '0' }, stdio: 'ignore' });
  const mock5 = spawn(process.execPath, [path.join(__dirname, 'mock-node.js')], { env: { ...process.env, MOCK_PORT: String(MOCK5_PORT), MOCK_HTTP_PORT: String(MOCK5_HTTP), MOCK_NUM: String(MOCK5_NUM), MOCK_NAME: 'Foreign Node', MOCK_SHORT: 'FRN6', MOCK_REBOOT: '0' }, stdio: 'ignore' });
  let ws = null;
  try {
    await sleep(800);
    console.log('Koppeln');
    let r = await post('/api/connections', { name: 'x', kind: 'companion', host: 'phone-999' });
    check('Handy-Verbindung lässt sich nicht von Hand anlegen', r.status === 400, r.text);
    r = await post('/api/companion/pair', { name: 'Testhandy' });
    const conn = r.json?.id, token = r.json?.token;
    check('Kopplung gibt Verbindung, Token und Link', r.status === 200 && !!conn && /^[A-Za-z0-9_-]{40,}$/.test(token || '') && r.json.link.startsWith('meshcontrol://pair?u=') && r.json.link.includes(encodeURIComponent(token)), r.text);
    const list = (await get('/api/connections')).json.list;
    const row = list.find((c) => c.id === conn);
    check('Verbindung ist aktiv, Art companion', row?.kind === 'companion' && row.active === true && /^phone-\d+$/.test(row.host), JSON.stringify(row));
    r = await get('/api/companion');
    check('Liste der Handys: offline, Token nicht enthalten', r.status === 200 && r.json.list.some((x) => x.name === 'Testhandy' && x.online === false) && !r.text.includes(token), r.text);
    const st0 = await until(async () => { const s = (await get('/api/connections')).json.state; return s.connections?.find((c) => c.id === conn)?.link?.lastError ? s : null; }, 8000);
    check('Ohne Handy: Fehler „Handy nicht verbunden“', /Handy nicht verbunden/.test(JSON.stringify(st0?.connections?.find((c) => c.id === conn) || {})), JSON.stringify(st0?.connections?.find((c) => c.id === conn) || {}).slice(0, 300));

    console.log('WebSocket');
    r = await openWs('');
    check('Ohne Token abgelehnt (401)', r.status === 401, JSON.stringify(r));
    r = await openWs('x'.repeat(43));
    check('Falsches Token abgelehnt (401)', r.status === 401, JSON.stringify(r));
    r = await openWs(token);
    ws = r.ws;
    check('Richtiges Token: verbunden', !!ws, JSON.stringify(r));
    bridge(ws);
    const ready = await until(async () => { const c = (await get('/api/connections')).json.list.find((x) => x.id === conn); return c?.ready ? c : null; }, 25000);
    check('Node über das Handy verbunden (eigene Datenablage)', !!ready && ready.node_id === '!7e570004', JSON.stringify(ready));
    r = await until(async () => { const x = await get('/api/panel/nodes', conn); return x.json?.me === MOCK_NUM && x.json.nodes.length ? x : null; }, 15000);
    check('Node-Liste der Handy-Node lesbar', !!r, '');
    // In der App gesendeter Text: die App schickt ihn als Paket der eigenen Node (from = eigene Node) mit
    const txt = 'Gruß aus der App ' + Date.now();
    const fr = Buffer.from(FromRadio.encode(FromRadio.fromObject({ packet: { from: MOCK_NUM, to: 0xffffffff, id: 0x5a5a1234, channel: 0, rxTime: Math.floor(Date.now() / 1000), decoded: { portnum: 1, payload: Buffer.from(txt) } } })).finish());
    ws.send(Buffer.concat([Buffer.from([0x94, 0xc3, fr.length >> 8, fr.length & 255]), fr]), { binary: true });
    const own = await until(async () => { const x = await get('/api/panel/messages?conv=ch%3A0', conn); return (x.json?.messages || []).find((m) => m.text === txt) || null; }, 10000);
    check('In der App gesendeter Text erscheint im Panel als eigene Nachricht', !!own && own.dir === 'out', JSON.stringify(own));
    r = await get('/api/companion');
    check('Erste Node automatisch an das Handy gebunden', JSON.stringify(r.json?.list?.find((x) => x.name === 'Testhandy')?.nodes) === JSON.stringify([{ num: MOCK_NUM, id: '!7e570004', status: 'allowed', firstSeen: r.json.list.find((x) => x.name === 'Testhandy').nodes[0].firstSeen, decided: r.json.list.find((x) => x.name === 'Testhandy').nodes[0].decided }]), r.text.slice(0, 300));

    console.log('Bindung: zweite Node über dasselbe Handy');
    ws.close();
    await until(async () => ws.readyState === 3, 5000);
    const idle = await until(async () => { const c = (await get('/api/connections')).json.state.connections?.find((x) => x.id === conn); return c && !c.link?.connected ? c : null; }, 8000);
    check('Handy weg: kein Dauer-Neuverbinden (nextRetryAt 0)', !!idle && !idle.link?.nextRetryAt, JSON.stringify(idle?.link || {}).slice(0, 300));
    r = await openWs(token);
    ws = r.ws;
    bridge(ws, MOCK5_PORT);
    const blocked = await until(async () => { const c = (await get('/api/connections')).json.state.connections?.find((x) => x.id === conn); return c?.error && /nicht freigegeben/.test(c.error) ? c : null; }, 15000);
    check('Fremde Node wird nicht geöffnet (wartet auf Freigabe)', !!blocked && !(await get('/api/connections')).json.list.find((x) => x.id === conn)?.ready, JSON.stringify(blocked || {}).slice(0, 300));
    check('App bekommt den Hinweis', (ws.notes || []).some((t) => /wartet auf Freigabe/.test(t)), JSON.stringify(ws.notes || []));
    r = await get('/api/companion');
    check('Liste: Node wartet auf Freigabe', r.json?.list?.find((x) => x.name === 'Testhandy')?.nodes?.some((n) => n.num === MOCK5_NUM && n.status === 'pending'), r.text.slice(0, 300));
    r = await post(`/api/companion/${conn}/node`, { num: MOCK5_NUM, action: 'allow' });
    check('Freigabe im Panel', r.status === 200, r.text.slice(0, 200));
    const ok5 = await until(async () => { const c = (await get('/api/connections')).json.list.find((x) => x.id === conn); return c?.ready && c.node_id === '!7e570006' ? c : null; }, 20000);
    check('Nach der Freigabe sofort verbunden (ohne neues Koppeln)', !!ok5, '');
    r = await post(`/api/companion/${conn}/node`, { num: 123, action: 'kaputt' });
    check('Ungültige Aktion abgelehnt', r.status === 400, r.text);
    r = await get('/api/companion');
    check('Liste: Handy online', r.json?.list?.find((x) => x.name === 'Testhandy')?.online === true, r.text);

    console.log('Versionsabgleich');
    const phone = async () => (await get('/api/companion')).json.list.find((x) => x.name === 'Testhandy');
    const msgs = (type) => (ws.notes || []).map((t) => JSON.parse(t)).filter((m) => m.type === type);
    check('App ohne Versionsangabe gilt als Protokoll 1 und wird bedient', (await phone()).protocol === 1 && (await phone()).outdated === true && (await phone()).tooOld === false, JSON.stringify(await phone()));
    check('Begrüßung mit Protokoll, Version und Recht', msgs('hello').length === 1 && msgs('hello')[0].protocol === 2 && msgs('hello')[0].minProtocol === 1 && msgs('hello')[0].version === require('../app/package.json').version && msgs('hello')[0].access === 'data', JSON.stringify(ws.notes));
    check('Hinweis auf Freigabe mit Code und Node', msgs('notice').some((m) => m.code === 'node_pending' && m.node === '!7e570006'), JSON.stringify(ws.notes));
    ws.close();
    await until(async () => ws.readyState === 3, 5000);
    for (const v of ['0', 'abc']) {
      r = await openWs(token, { 'X-MeshControl-Protocol': v });
      check(`Zu alte oder ungültige Version (${v}): 426 mit Mindestversion`, r.status === 426 && r.headers['x-meshcontrol-min-protocol'] === '1', JSON.stringify(r));
    }
    check('Liste zeigt „App zu alt“', (await phone()).tooOld === true, JSON.stringify(await phone()));
    r = await openWs(token, { 'X-MeshControl-Protocol': '99', 'X-MeshControl-App': '9.9.9-mc.1 (42)<b>' });
    ws = r.ws;
    ws.close();
    check('Neuere App wird angenommen, Versionstext bereinigt', !!ws && (await phone()).app_version === '9.9.9-mc.1 (42)b' && (await phone()).outdated === false, JSON.stringify(await phone()));

    console.log('Empfangsbestätigung');
    const old1 = openWs(token);
    ws = (await old1).ws; // Protokoll 1
    bridge(ws);
    await sleep(2500);
    check('App mit Protokoll 1 bekommt keine Bestätigungen', msgs('ack').length === 0, JSON.stringify(ws.notes));
    ws.close();
    await until(async () => ws.readyState === 3, 5000);
    ws = (await openWs(token, { 'X-MeshControl-Protocol': '2', 'X-MeshControl-App': '2.8.6-mc.1' })).ws;
    // Sofort senden, noch bevor der Server den Datenstrom geöffnet hat, und dieselbe Nachricht doppelt (Nachlieferung)
    const again = 'Nachgeliefert ' + Date.now();
    const fr2 = Buffer.from(FromRadio.encode(FromRadio.fromObject({ packet: { from: MOCK_NUM, to: 0xffffffff, id: 0x5a5a4321, channel: 0, rxTime: Math.floor(Date.now() / 1000) - 60, decoded: { portnum: 1, payload: Buffer.from(again) } } })).finish());
    const framed = Buffer.concat([Buffer.from([0x94, 0xc3, fr2.length >> 8, fr2.length & 255]), fr2]);
    let count = 2;
    ws.send(framed, { binary: true }); ws.send(framed, { binary: true });
    const rawSend = ws.send.bind(ws);
    ws.send = (d, o) => { if (o?.binary) count++; return rawSend(d, o); };
    bridge(ws);
    await until(async () => msgs('ack').at(-1)?.n === count && count > 5, 15000);
    check('Bestätigung nennt alle Binärnachrichten der Verbindung', msgs('ack').at(-1)?.n === count && count > 5, `${count} ${JSON.stringify(msgs('ack'))}`);
    const twice = await until(async () => { const x = await get('/api/panel/messages?conv=ch%3A0', conn); const l = (x.json?.messages || []).filter((m) => m.text === again); return l.length ? l : null; }, 10000);
    check('Doppelt gelieferte Nachricht erscheint genau einmal', twice?.length === 1, JSON.stringify(twice));

    console.log('Rechte je Handy');
    await until(async () => { const c = (await get('/api/connections')).json.list.find((x) => x.id === conn); return c?.ready && c.node_id === '!7e570004' && c.connected; }, 20000);
    await until(async () => (await get('/api/panel/state', conn)).json?.config?.loaded, 20000);
    const sendTxt = (text) => fetch(BASE + '/api/panel/send', { method: 'POST', headers: { Cookie: COOKIE, 'X-Conn': String(conn), 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 0xffffffff, channel: 0, text }) }).then(async (x) => ({ status: x.status, text: await x.text() }));
    const reboot = () => fetch(BASE + '/api/panel/reboot', { method: 'POST', headers: { Cookie: COOKIE, 'X-Conn': String(conn), 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) }).then(async (x) => ({ status: x.status, text: await x.text() }));
    const ports = () => (ws.sent || []).map((d) => ToRadio.decode(d.subarray(4))).filter((m) => m.packet).map((m) => m.packet.decoded?.portnum);
    r = await sendTxt('verboten 1');
    check('Nur Daten: Senden mit Grund abgelehnt (403)', r.status === 403 && /nur Daten empfangen/.test(r.text), JSON.stringify(r));
    r = await get('/api/panel/state', conn);
    check('Zustand meldet die Sperre an die Oberfläche', /nur Daten/.test(r.json?.link?.blocked?.send || ''), JSON.stringify(r.json?.link?.blocked));
    r = await post(`/api/companion/${conn}/access`, { access: 'alles' });
    check('Unbekanntes Recht abgelehnt', r.status === 400, r.text);
    r = await post(`/api/companion/${conn}/access`, { access: 'send' });
    check('Recht geändert, App sofort benachrichtigt', r.status === 200 && !!(await until(async () => msgs('access').some((m) => m.access === 'send'), 3000)), r.text.slice(0, 200));
    ws.send(JSON.stringify({ type: 'state', access: 'data' }));
    await until(async () => (await phone()).app_access === 'data', 5000);
    r = await sendTxt('verboten 2');
    check('In der App nicht erlaubt: abgelehnt mit Hinweis auf die App', r.status === 403 && /in der App/.test(r.text), JSON.stringify(r));
    check('Bis hier kein Paket beim Handy angekommen', ports().length === 0, JSON.stringify(ports()));
    ws.send('kein json'); ws.send(JSON.stringify({ type: 'state', access: 'root' })); ws.send(JSON.stringify({ type: 'neu', x: 1 }));
    ws.send(JSON.stringify({ type: 'state', access: 'manage' }));
    await until(async () => (await phone()).app_access === 'manage', 5000);
    check('Unbekannte Steuernachrichten werden übergangen', ws.readyState === 1 && (await phone()).app_access === 'manage', JSON.stringify(await phone()));
    r = await sendTxt('erlaubt');
    check('Senden erlaubt: Paket kommt beim Handy an', r.status === 200 && !!(await until(async () => ports().includes(1), 8000)), JSON.stringify(r));
    r = await reboot();
    check('Nur Senden: Neustart der Node abgelehnt (403)', r.status === 403 && /Einstellungen/.test(r.text) && !ports().includes(6), JSON.stringify(r));
    await post(`/api/companion/${conn}/access`, { access: 'manage' });
    r = await fetch(BASE + `/api/panel/remote/${MOCK5_NUM}/read`, { method: 'POST', headers: { Cookie: COOKIE, 'X-Conn': String(conn), 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: '{}' });
    check('Fernverwaltung anderer Nodes über ein Handy abgelehnt', r.status === 403, String(r.status));
    r = await reboot();
    check('Verwalten erlaubt: Admin-Nachricht kommt beim Handy an', r.status === 200 && !!(await until(async () => ports().includes(6), 8000)), JSON.stringify(r));

    console.log('Token erneuern und Kopplung löschen');
    r = await post(`/api/companion/${conn}/renew`, {});
    const token2 = r.json?.token;
    check('Neuer Link enthält das Recht', /&a=manage$/.test(r.json?.link || ''), '');
    check('Neues Token', r.status === 200 && !!token2 && token2 !== token, r.text);
    const closed = await until(async () => ws.readyState === 3, 5000);
    check('Altes Handy wurde getrennt', !!closed);
    r = await openWs(token);
    check('Altes Token gilt nicht mehr', r.status === 401, JSON.stringify(r));
    r = await openWs(token2);
    check('Neues Token gilt', !!r.ws, JSON.stringify(r));
    ws = r.ws;
    r = await post(`/api/connections/${conn}/delete`, {});
    check('Verbindung gelöscht', r.status === 200, r.text);
    const closed2 = await until(async () => ws.readyState === 3, 5000);
    check('Handy beim Löschen getrennt', !!closed2);
    r = await openWs(token2);
    check('Token nach dem Löschen ungültig', r.status === 401, JSON.stringify(r));
    r = await get('/api/companion');
    check('Kopplung entfernt', !r.json?.list?.some((x) => x.name === 'Testhandy'), r.text);
  } finally {
    try { ws?.terminate(); } catch { /* egal */ }
    mock.kill(); mock5.kill();
  }
  console.log(`\nCompanion: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
