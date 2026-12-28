// Integrationstest des Panels gegen eine simulierte Node (test/mock-node.js), ohne Funk.
// Voraussetzung: Server läuft mit PANEL_RESYNC_MS=6000 PANEL_RESYNC_GAP_MS=3000, ist mit der Mock-Node verbunden
// (Verbindung angelegt und aktiv) und hat ein Passwort. Aufruf siehe test/run.sh.
//   PANEL_URL=http://127.0.0.1:18080 MOCK_URL=http://127.0.0.1:18081 PANEL_PASSWORD=... DATABASE_URL=... node test/panel-test.js
'use strict';
const http = require('http');
const crypto = require('crypto');
const pb = require('protobufjs/light');
const { createSettings } = require('../app/panel-settings.js');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK = process.env.MOCK_URL || 'http://mocknode:80';
let COOKIE = '';
const SENDER = 3000000042;
const ME = Number(process.env.MOCK_NUM || 0x7e570001);
const BROADCAST = 4294967295;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { ...(COOKIE ? { Cookie: COOKIE } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let json = null;
  try { json = JSON.parse(t); } catch { /* HTML o. Ä. */ }
  return { status: r.status, json, text: t };
}
const get = (p) => call('GET', p);
const post = (p, b) => call('POST', p, b);
const mockReceived = async () => (await fetch(MOCK + '/_received')).json();
const mockState = async () => (await fetch(MOCK + '/_state')).json();
async function until(fn, ms = 30000, step = 400) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };

// Live-Verbindung (Server-Sent Events)
const events = [];
function listen() {
  http.get(BASE + '/api/panel/events', { headers: { Cookie: COOKIE } }, (res) => {
    let buf = '';
    res.on('data', (c) => {
      buf += c.toString();
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block), da = /^data: (.+)$/m.exec(block);
        if (ev && da) { try { events.push({ event: ev[1], data: JSON.parse(da[1]) }); } catch { /* egal */ } }
      }
    });
  }).on('error', () => {});
}

(async () => {
  const lr = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
  COOKIE = (lr.headers.get('set-cookie') || '').split(';')[0];
  if (!COOKIE) { console.log('Anmeldung fehlgeschlagen', lr.status); process.exit(1); }
  console.log('[0] Start: Bridge verbunden, Konfiguration geladen');
  const st0 = await until(async () => { const r = await get('/api/panel/state'); return r.json?.config?.loaded && r.json?.link?.bridgeSeenAgoSecs != null ? r.json : null; }, 90000);
  check('Panel meldet geladene Konfiguration', !!st0, 'kein State');
  if (!st0) { console.log('Abbruch'); process.exit(1); }
  check('Eigene Node erkannt', st0.me?.num === ME && st0.me.name === 'Test Base', JSON.stringify(st0.me));
  check('Firmware aus Metadaten', st0.me.firmware === '2.8.2.mock', st0.me.firmware);
  listen();
  await sleep(500);
  await post('/api/panel/resync', {}); // die Mock-Node schickt danach eine neue Testnachricht -> Live-Meldung

  console.log('\n[1] Zugriffsschutz');
  let r = await call('GET', '/api/panel/state', undefined, { 'X-Forwarded-For': '8.8.8.8' });
  check('Anfrage mit Proxy-Header wird abgelehnt', r.status === 403, String(r.status));
  r = await call('POST', '/api/panel/send', { to: BROADCAST, text: 'x' }, { 'X-Panel-UI': '' });
  check('Schreibender Aufruf ohne Oberflächen-Header wird abgelehnt', r.status === 403, String(r.status));
  r = await fetch(BASE + '/api/panel/state');
  check('API ohne Anmeldung gesperrt', r.status === 401, String(r.status));
  r = await fetch(BASE + '/panel', { redirect: 'manual' });
  check('Seite ohne Anmeldung leitet zum Login', r.status === 302 && /\/login$/.test(r.headers.get('location') || ''), String(r.status));
  r = await get('/api/panel/gibtsnicht');
  check('Unbekannter Pfad -> 404', r.status === 404, String(r.status));
  r = await get('/panel');
  check('Seite /panel wird ausgeliefert', r.status === 200 && /<title>/.test(r.text), String(r.status));

  console.log('\n[2] Gespräche und eingehende Nachrichten');
  const conv = await until(async () => { const c = (await get('/api/panel/conversations')).json; return c?.conversations?.find((x) => x.key === `dm:${SENDER}` && x.unread > 0) ? c : null; }, 20000);
  check('Direktnachricht vom Mock erscheint mit Ungelesen-Zähler', !!conv, JSON.stringify((await get('/api/panel/conversations')).json?.conversations));
  const ch0 = conv?.conversations.find((x) => x.key === 'ch:0'), ch1 = conv?.conversations.find((x) => x.key === 'ch:1');
  check('Kanal 0 heißt wie das Preset (LongFast)', ch0?.title === 'LongFast', ch0?.title);
  check('Kanal 1 heißt "Privat"', ch1?.title === 'Privat', ch1?.title);
  r = await get(`/api/panel/messages?conv=dm:${SENDER}`);
  check('Nachrichtenverlauf enthält den Text', r.json?.messages?.some((m) => m.text === 'Hallo vom Mock' && m.dir === 'in' && m.fromName === 'Mock Tester'), JSON.stringify(r.json));
  check('Eingehend: SNR und RSSI vorhanden', r.json.messages[0].snr === 4.25 && r.json.messages[0].rssi === -104);
  check('Live-Meldung "message" kam an', !!(await until(async () => events.some((e) => e.event === 'message' && e.data.conv === `dm:${SENDER}`), 20000)));
  r = await post('/api/panel/read', { conv: `dm:${SENDER}` });
  const conv2 = (await get('/api/panel/conversations')).json;
  check('Als gelesen markieren setzt Zähler auf 0', conv2.conversations.find((x) => x.key === `dm:${SENDER}`).unread === 0);
  // In der App begonnenes Gespräch: das Paket kommt von der eigenen Node, eine Antwort gibt es noch nicht
  const APP_PEER = 3000000077;
  const ap = await fetch(MOCK + '/_packet', { method: 'POST', body: JSON.stringify({ from: ME, to: APP_PEER, port: 1, text: 'Aus der App' }) });
  const appConv = await until(async () => (await get('/api/panel/conversations')).json?.conversations?.filter((x) => x.key === `dm:${APP_PEER}`).find((x) => x.text === 'Aus der App'), 20000);
  check('In der App begonnenes Gespräch steht ohne Antwort in der Liste', ap.ok && appConv?.fromMe === true && appConv.unread === 0, JSON.stringify(appConv));
  check('Kein Gespräch mit der eigenen Node', !(await get('/api/panel/conversations')).json.conversations.some((x) => x.key === `dm:${ME}`));

  console.log('\n[3] Senden');
  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: 'Hallo Kanal äöü' });
  check('Text an Kanal 0 angenommen', r.status === 200 && r.json?.status === 'pending', JSON.stringify(r.json));
  const idCh = r.json?.packetId;
  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: 'zu schnell' });
  check('Zweite Nachricht sofort danach -> 429', r.status === 429, JSON.stringify(r.json));
  const acked = await until(async () => { const m = (await get('/api/panel/messages?conv=ch:0')).json.messages.find((x) => x.packetId === idCh); return m?.status === 'acked' ? m : null; }, 15000);
  check('Kanalnachricht wird als zugestellt (acked) geführt', !!acked, JSON.stringify((await get('/api/panel/messages?conv=ch:0')).json.messages.slice(-2)));
  let rec = await mockReceived();
  const textPkt = rec.find((x) => x.text === 'Hallo Kanal äöü');
  check('Node bekam Text, Rundruf, Kanal 0, mit Quittungswunsch', textPkt && textPkt.to === BROADCAST && textPkt.channel === 0 && textPkt.wantAck === true, JSON.stringify(textPkt));
  check('Hop-Limit aus der Funk-Einstellung (3)', textPkt?.hopLimit === 3, String(textPkt?.hopLimit));
  check('Live-Meldung "sent" kam an', events.some((e) => e.event === 'sent' && e.data.status === 'acked'));
  await sleep(2600);
  r = await post('/api/panel/send', { to: SENDER, text: 'Privat an dich' });
  check('Direktnachricht angenommen', r.status === 200, JSON.stringify(r.json));
  const dmAck = await until(async () => { const m = (await get(`/api/panel/messages?conv=dm:${SENDER}`)).json.messages.find((x) => x.text === 'Privat an dich'); return m?.status === 'acked' ? m : null; }, 15000);
  check('Direktnachricht zugestellt', !!dmAck);
  check('Quittung vom Empfänger: nicht nur weitergeleitet', dmAck?.relayed === false, JSON.stringify(dmAck));
  let dmInfo = await get(`/api/panel/message-info?key=${dmAck?.key}`);
  check('Info: Quittung kam vom Empfänger', dmInfo.json?.ackFrom === SENDER && dmInfo.json?.relayed === false, JSON.stringify(dmInfo.json));
  // v0.10.1: nur die implizite Quittung der eigenen Node (Nachbar beim Weitersenden gehört) heißt "weitergeleitet", nicht "zugestellt"
  await sleep(2600);
  r = await post('/api/panel/send', { to: SENDER, text: '[implicit] nur weitergeleitet' });
  const relAck = await until(async () => { const m = (await get(`/api/panel/messages?conv=dm:${SENDER}`)).json.messages.find((x) => x.text === '[implicit] nur weitergeleitet'); return m?.status === 'acked' ? m : null; }, 15000);
  check('Implizite Quittung: Direktnachricht als weitergeleitet geführt', relAck?.relayed === true, JSON.stringify(relAck));
  check('Live-Meldung "sent" trägt relayed', events.some((e) => e.event === 'sent' && e.data.packetId === relAck?.packetId && e.data.relayed === true));
  dmInfo = await get(`/api/panel/message-info?key=${relAck?.key}`);
  check('Info: erster Weiterleiter aus der impliziten Quittung', dmInfo.json?.relayed === true && dmInfo.json?.relay?.num === SENDER && dmInfo.json?.relayByte === (SENDER & 0xff), JSON.stringify(dmInfo.json));
  await sleep(2600);
  r = await post('/api/panel/send', { to: SENDER, text: '[implicit+real] spaeter bestaetigt' });
  const lateAck = await until(async () => { const m = (await get(`/api/panel/messages?conv=dm:${SENDER}`)).json.messages.find((x) => x.text === '[implicit+real] spaeter bestaetigt'); return m?.status === 'acked' && m.relayed === false ? m : null; }, 15000);
  check('Spätere echte Quittung macht aus "weitergeleitet" "zugestellt"', !!lateAck);
  dmInfo = await get(`/api/panel/message-info?key=${lateAck?.key}`);
  check('Info: bestätigt, Weiterleiter bleibt sichtbar', dmInfo.json?.ackFrom === SENDER && dmInfo.json?.relay?.num === SENDER, JSON.stringify(dmInfo.json));
  rec = await mockReceived();
  const dmPkt = rec.find((x) => x.text === 'Privat an dich');
  check('Direktnachricht geht an die Node-Nummer auf Kanal 0', dmPkt?.to === SENDER && dmPkt.channel === 0, JSON.stringify(dmPkt));
  await sleep(2600);
  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: 'ü'.repeat(101) });
  check('Zu langer Text (202 Byte) -> 400', r.status === 400 && /zu lang/.test(r.json?.error || ''), JSON.stringify(r.json));
  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: '   ' });
  check('Leerer Text -> 400', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/send', { to: 12345, text: 'x' });
  check('Unbekannte Node -> 400', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/send', { to: BROADCAST, channel: 5, text: 'x' });
  check('Inaktiver Kanal -> 400', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/send', { to: ME, text: 'x' });
  check('Nachricht an sich selbst -> 400', r.status === 400, JSON.stringify(r.json));

  console.log('\n[4] Nodes, Anfragen, Merker');
  r = await get('/api/panel/nodes');
  const mt = r.json.nodes.find((n) => n.num === SENDER);
  check('Node-Liste enthält den Mock-Tester', !!mt && mt.long_name === 'Mock Tester');
  check('Eigene Node ist markiert', r.json.nodes.find((n) => n.num === ME)?.self === true);
  r = await get(`/api/panel/nodes/${SENDER}`);
  check('Node-Details ohne Schlüsselmaterial', r.status === 200 && r.json.node.public_key === undefined && r.json.node.long_name === 'Mock Tester', JSON.stringify(r.json).slice(0, 200));
  await sleep(2600);
  r = await post('/api/panel/request', { to: SENDER, kind: 'device' });
  check('Datenanfrage "Gerätedaten" angenommen', r.status === 200, JSON.stringify(r.json));
  r = await post('/api/panel/request', { to: SENDER, kind: 'device' });
  check('Gleiche Anfrage sofort nochmal -> 429', r.status === 429, JSON.stringify(r.json));
  r = await post('/api/panel/request', { to: SENDER, kind: 'passwort' });
  check('Unbekannte Anfrageart -> 400', r.status === 400);
  r = await post('/api/panel/traceroute', { to: SENDER });
  check('Traceroute angenommen', r.status === 200, JSON.stringify(r.json));
  await sleep(2500);
  rec = await mockReceived();
  check('Node bekam Telemetrie-Anfrage (Port 67, will Antwort)', rec.some((x) => x.port === 67 && x.to === SENDER && x.wantResponse));
  check('Node bekam Traceroute (Port 70, will Antwort)', rec.some((x) => x.port === 70 && x.to === SENDER && x.wantResponse));
  // Antwort des Ziels: erst sie macht den Traceroute zu "beantwortet" (nicht schon die Routing-Quittung)
  const trId = rec.filter((x) => x.port === 70 && x.to === SENDER).pop()?.id;
  await fetch(MOCK + '/_packet', { method: 'POST', body: JSON.stringify({ from: SENDER, to: 0x7e570001, port: 70, type: 'RouteDiscovery', payload: { route: [], snrTowards: [20] }, requestId: trId }) });
  const trDone = await until(async () => (await get(`/api/panel/nodes/${SENDER}`)).json?.requests?.find((x) => x.kind === 'traceroute' && x.detail === 'beantwortet'), 8000);
  check('Traceroute-Antwort setzt den Status auf "beantwortet"', !!trDone && trDone.status === 'acked', JSON.stringify(trDone));
  r = await post('/api/panel/node-flag', { num: SENDER, flag: 'favorite', value: true });
  check('Favorit setzen angenommen', r.status === 200, JSON.stringify(r.json));
  const fav = await until(async () => (await get('/api/panel/nodes')).json.nodes.find((n) => n.num === SENDER)?.is_favorite === true, 10000);
  check('Favorit steht nach Bestätigung der Node in der Liste', !!fav);
  check('Node hat den Favoriten per Admin-Nachricht bekommen', (await mockState()).favorites.includes(SENDER));
  r = await post('/api/panel/node-flag', { num: SENDER, flag: 'favorite', value: true });
  check('Erneut setzen ändert nichts', r.json?.unchanged === true, JSON.stringify(r.json));
  r = await post('/api/panel/node-flag', { num: SENDER, flag: 'favorite', value: false });
  await until(async () => (await get('/api/panel/nodes')).json.nodes.find((n) => n.num === SENDER)?.is_favorite === false, 10000);
  check('Favorit wieder entfernt', !(await mockState()).favorites.includes(SENDER));
  r = await post('/api/panel/node-flag', { num: SENDER, flag: 'muted', value: true });
  const mute = await until(async () => (await mockState()).muted.includes(SENDER), 8000);
  check('Stummschalten (toggle) kommt an', !!mute);
  await post('/api/panel/node-flag', { num: SENDER, flag: 'muted', value: false });
  r = await post('/api/panel/node-flag', { num: SENDER, flag: 'blubb', value: true });
  check('Unbekannter Merker -> 400', r.status === 400);

  console.log('\n[5] Einstellungen anzeigen (Geheimnisse bleiben draußen)');
  r = await get('/api/panel/config');
  const view = r.json, viewText = r.text;
  check('Einstellungen geladen', view.loaded === true && view.sections.length >= 7, String(view.sections?.length));
  const lora = view.sections.find((s) => s.key === 'config.lora');
  check('Funk-Bereich ist als kritisch (Stufe 2) markiert', lora?.tier === 2 && lora.fields.find((f) => f.k === 'hopLimit').value === 3);
  check('Region-Auswahl bietet alle Werte, EU beschriftet', lora.fields.find((f) => f.k === 'region').options.length > 10 && lora.fields.find((f) => f.k === 'region').options.find((o) => o.v === 'EU_868').label === 'EU 868 MHz');
  check('Alle Werte als Formulare: viele Abschnitte, Module und weitere Felder', view.sections.length >= 20 && view.sections.some((s) => s.key === 'module.storeForward') && lora.fields.some((f) => f.advanced));
  check('Kanal-Abschnitte vorhanden', view.sections.some((s) => s.key === 'channel.0') && view.sections.some((s) => s.key === 'channel.1'));
  const secrets = ['GEHEIM-WLAN-PASSWORT', 'R0VIRUlNLVBSSVZBVEU=', 'R0VIRUlNLUFETUlO', 'GEHEIM-MQTT', 'R0VIRUlNLUtBTkFMLVBTSw==', 'AQ=='];
  check('Weder WLAN-Passwort, noch Schlüssel, noch MQTT-Passwort, noch Kanal-PSK in der Ansicht', secrets.every((x) => !viewText.includes(x)), secrets.filter((x) => viewText.includes(x)).join());
  const netSec = view.sections.find((s) => s.key === 'config.network'), secSec = view.sections.find((s) => s.key === 'config.security');
  check('WLAN-Name ist sichtbar, das Passwort nur als "gesetzt"', netSec.fields.find((f) => f.k === 'wifiSsid').value === 'GEHEIM-SSID' && netSec.fields.find((f) => f.k === 'wifiPsk').value.set === true);
  check('Netzwerk und Sicherheit sind Formulare der Stufe 3 (gefährlich)', netSec.tier === 3 && secSec.tier === 3 && netSec.fields.every((f) => f.tier === 3));
  check('Privater Schlüssel und Admin-Schlüssel nur als "gesetzt", öffentlicher Schlüssel sichtbar', secSec.fields.find((f) => f.k === 'privateKey').value.set === true && secSec.fields.find((f) => f.k === 'adminKey').value.count === 1 && !!secSec.fields.find((f) => f.k === 'publicKey').value);

  console.log('\n[6] Einstellungen ändern');
  r = await post('/api/panel/config', { target: 'config.network', changes: { wifiEnabled: false }, confirm: true });
  check('WLAN ausschalten mit einfachem Haken -> 428, Stufe 3 braucht "danger"', r.status === 428 && r.json.needConfirm === 3, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.security', changes: { serialEnabled: false } });
  check('Sicherheit ohne Bestätigung -> 428 (Stufe 3)', r.status === 428 && r.json.needConfirm === 3, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.lora', changes: { overrideDutyCycle: true }, confirm: true });
  check('Duty-Cycle-Grenze aufheben ist Stufe 3 und braucht "danger"', r.status === 428 && r.json.needConfirm === 3, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.device', changes: { isManaged: true }, confirm: true });
  check('Managed-Modus ist Stufe 3 und braucht "danger"', r.status === 428 && r.json.needConfirm === 3, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.network', changes: { gibtsNicht: 1 }, confirm: 'danger' });
  check('Unbekanntes Feld wird abgelehnt', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.gibtsnicht', changes: { a: 1 }, confirm: 'danger' });
  check('Unbekannter Abschnitt wird abgelehnt', r.status === 400, JSON.stringify(r.json));
  check('...und nichts davon wurde gesendet', !(await mockReceived()).some((x) => x.admin?.setConfig?.network || x.admin?.setConfig?.security));
  r = await post('/api/panel/config', { target: 'config.lora', changes: { hopLimit: 9 }, confirm: true });
  check('Wert außerhalb des Bereichs -> 400', r.status === 400 && /1 bis 7/.test(r.json.error), JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.lora', changes: { hopLimit: 3 }, confirm: true });
  check('Unveränderter Wert -> "nichts geändert"', r.status === 400 && /nichts geändert/.test(r.json.error), JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.lora', changes: { hopLimit: 4 } });
  check('Funk-Änderung ohne Bestätigung -> 428 (Stufe 2)', r.status === 428 && r.json.needConfirm === 2, JSON.stringify(r.json));
  check('...und nichts wurde gesendet', !(await mockReceived()).some((x) => x.admin?.setConfig?.lora));

  // Stufe 1: Telemetrie-Intervall. Die Node bestätigt über erneutes Laden der Konfiguration.
  const before = (await mockReceived()).length;
  r = await post('/api/panel/config', { target: 'module.telemetry', changes: { deviceUpdateInterval: 3600, deviceTelemetryEnabled: true } });
  check('Telemetrie-Änderung (Stufe 1) angenommen', r.status === 200 && r.json.changed.length === 2, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'module.neighborInfo', changes: { enabled: true } });
  check('Zweite Änderung während der ersten läuft wird abgewiesen', r.status === 409, JSON.stringify(r.json));
  const ver = await until(async () => { const a = (await get('/api/panel/audit?limit=1')).json[0]; return a && a.target === 'module.telemetry' && a.status !== 'sent' ? a : null; }, 40000);
  check('Kontrolle: Node hat die Werte bestätigt', ver?.status === 'verified', JSON.stringify(ver));
  rec = (await mockReceived()).slice(before).filter((x) => x.port === 6);
  const seq = rec.map((x) => Object.keys(x.admin)[0]).filter((k) => ['beginEditSettings', 'setModuleConfig', 'commitEditSettings'].includes(k)); // verspätete Merker-Pakete des vorigen Schritts ausblenden
  check('Admin-Reihenfolge: begin -> set -> commit', seq.join() === 'beginEditSettings,setModuleConfig,commitEditSettings', seq.join());
  check('Admin-Pakete gehen an die eigene Node, lokal, ohne Hops', rec.length >= 3 && rec.every((x) => x.to === ME && x.hopLimit === 0));
  const ms = await mockState();
  check('Node-Stand: Intervall 3600 und Telemetrie an', ms.moduleConfig.telemetry.deviceUpdateInterval === 3600 && ms.moduleConfig.telemetry.deviceTelemetryEnabled === true);
  check('Andere Modul-Werte blieben erhalten (MQTT-Passwort)', ms.moduleConfig.mqtt.password === 'GEHEIM-MQTT');
  check('Live-Meldung "config verified" kam an', events.some((e) => e.event === 'config' && e.data.event === 'verified'));
  check('Änderungsprotokoll enthält alt und neu', (() => { const a = (ver || {}); return a.old?.deviceUpdateInterval === 1800 && a.new?.deviceUpdateInterval === 3600; })(), JSON.stringify(ver));

  // Kanal: Uplink an Kanal 1 ändern, der geheime Schlüssel muss unverändert bei der Node ankommen
  const b2 = (await mockReceived()).length;
  r = await post('/api/panel/config', { target: 'channel.1', changes: { 'settings.uplinkEnabled': true, 'settings.moduleSettings.positionPrecision': 11 } });
  check('Kanaländerung (Stufe 1) angenommen', r.status === 200, JSON.stringify(r.json));
  await until(async () => { const a = (await get('/api/panel/audit?limit=1')).json[0]; return a?.target === 'channel.1' && a.status !== 'sent'; }, 40000);
  const setCh = (await mockReceived()).slice(b2).find((x) => x.admin?.setChannel)?.admin.setChannel;
  check('setChannel trägt den unveränderten Schlüssel der Node', setCh?.settings?.psk === 'R0VIRUlNLUtBTkFMLVBTSw==', JSON.stringify(setCh));
  check('Kanal-Index und Rolle bleiben erhalten', setCh?.index === 1 && setCh.role === 'SECONDARY');
  const ms2 = await mockState();
  check('Node-Stand: Uplink an, Genauigkeit 11, Schlüssel unverändert', ms2.channels[1].settings.uplinkEnabled === true && ms2.channels[1].settings.moduleSettings.positionPrecision === 11 && ms2.channels[1].settings.psk === 'R0VIRUlNLUtBTkFMLVBTSw==');
  check('Kanalname "Privat" erhalten', ms2.channels[1].settings.name === 'Privat');

  // Stufe 2 mit Bestätigung
  r = await post('/api/panel/config', { target: 'config.lora', changes: { hopLimit: 4 }, confirm: true });
  check('Funk-Änderung mit Bestätigung angenommen', r.status === 200, JSON.stringify(r.json));
  await until(async () => { const a = (await get('/api/panel/audit?limit=1')).json[0]; return a?.target === 'config.lora' && a.status !== 'sent'; }, 40000);
  const ms3 = await mockState();
  check('Node-Stand: Hop-Limit 4, Region unverändert', ms3.config.lora.hopLimit === 4 && ms3.config.lora.region === 'EU_868');
  check('WLAN-Daten der Node blieben unberührt', ms3.config.network.wifiPsk === 'GEHEIM-WLAN-PASSWORT' && ms3.config.security.privateKey === 'R0VIRUlNLVBSSVZBVEU=');
  await sleep(2600);
  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: 'Hop-Limit prüfen' });
  rec = await until(async () => (await mockReceived()).find((x) => x.text === 'Hop-Limit prüfen'), 8000);
  check('Neues Hop-Limit gilt für neue Sendungen (4)', rec?.hopLimit === 4, JSON.stringify(rec));

  // Name
  r = await post('/api/panel/config', { target: 'owner', changes: { shortName: 'TOOLONG' } });
  check('Kurzname über 4 Zeichen -> 400', r.status === 400, JSON.stringify(r.json));
  const beforeOwner = (await mockReceived()).length;
  r = await post('/api/panel/config', { target: 'owner', changes: { longName: 'Test Base Neu' } });
  check('Namensänderung angenommen, mit Hinweis auf den Neustart (restart: true)', r.status === 200 && r.json.restart === true, JSON.stringify(r.json));
  await until(async () => { const a = (await get('/api/panel/audit?limit=1')).json[0]; return a?.target === 'owner' && a.status !== 'sent'; }, 40000);
  const msO = await mockState();
  check('Node-Stand: neuer Name', msO.owner.longName === 'Test Base Neu');
  const seqOwner = (await mockReceived()).slice(beforeOwner).filter((x) => x.port === 6).map((x) => Object.keys(x.admin)[0]).filter((k) => ['beginEditSettings', 'setOwner', 'commitEditSettings'].includes(k));
  check('Name ändern: nur setOwner, ohne Transaktion (spart Pakete; neu startet die echte Node bei Namensänderungen ohnehin)', seqOwner.join() === 'setOwner', seqOwner.join());
  const setOwner = (await mockReceived()).reverse().find((x) => x.admin?.setOwner)?.admin.setOwner;
  check('setOwner enthält nur Namen und Merker (kein Schlüssel)', setOwner && !('publicKey' in setOwner) && setOwner.longName === 'Test Base Neu', JSON.stringify(setOwner));
  await until(async () => (await get('/api/panel/state')).json.config.loaded, 20000);
  r = await post('/api/panel/config', { target: 'owner', changes: { longName: 'Test Base' } });
  await until(async () => { const a = (await get('/api/panel/audit?limit=1')).json[0]; return a?.target === 'owner' && a.status !== 'sent' && a.new?.longName === 'Test Base'; }, 40000);

  console.log('\n[7] Feste Position, Neustart');
  r = await post('/api/panel/fixed-position', { lat: 48.1234567, lon: 11.5, alt: 520 });
  check('Feste Position ohne Bestätigung -> 428', r.status === 428);
  r = await post('/api/panel/fixed-position', { lat: 95, lon: 11.5, alt: 520, confirm: true });
  check('Ungültiger Breitengrad -> 400', r.status === 400);
  r = await post('/api/panel/fixed-position', { lat: 48.1234567, lon: 11.5, alt: 520, confirm: true });
  check('Feste Position mit Bestätigung angenommen', r.status === 200, JSON.stringify(r.json));
  const fp = await until(async () => (await mockReceived()).find((x) => x.admin?.setFixedPosition), 8000);
  check('Node bekam setFixedPosition mit den Koordinaten', fp?.admin.setFixedPosition.latitudeI === 481234567 && fp.admin.setFixedPosition.longitudeI === 115000000 && fp.admin.setFixedPosition.altitude === 520, JSON.stringify(fp));
  r = await post('/api/panel/reboot', {});
  check('Neustart ohne Bestätigung -> 428', r.status === 428);
  const loadedBefore = (await get('/api/panel/state')).json.config.loadedAt;
  r = await post('/api/panel/reboot', { confirm: true });
  check('Neustart mit Bestätigung angenommen', r.status === 200);
  const rb = await until(async () => (await mockReceived()).find((x) => x.admin?.rebootSeconds), 8000);
  check('Node bekam rebootSeconds', !!rb);
  const again = await until(async () => { const s = (await get('/api/panel/state')).json; return s.config.loadedAt > loadedBefore ? s : null; }, 90000);
  check('Nach dem Neustart verbindet die Bridge neu und die Konfiguration wird neu geladen', !!again);
  await sleep(3000);
  r = await post('/api/panel/send', { to: BROADCAST, channel: 0, text: 'nach dem Neustart' });
  check('Senden nach dem Neustart funktioniert wieder', r.status === 200, JSON.stringify(r.json));

  console.log('\n[9] Alle Werte: Stufen, Geheimnisse, Netzwerk, Sicherheit');
  // immer den NEUESTEN Eintrag dieses Bereichs prüfen (ein älterer, schon bestätigter darf nicht durchrutschen)
  const waitAudit = (target, ms = 45000) => until(async () => { const x = (await get('/api/panel/audit?limit=12')).json.find((y) => y.target === target); return x && x.status !== 'sent' ? x : null; }, ms);
  const cfgOf = async (key) => (await get('/api/panel/config')).json.sections.find((s) => s.key === key);
  const fld = (sec, k) => sec.fields.find((f) => f.k === k);
  r = await post('/api/panel/config', { target: 'config.power', changes: { onBatteryShutdownAfterSecs: 600 } });
  check('Energie-Feld ohne Bestätigung -> 428 (Stufe 2)', r.status === 428 && r.json.needConfirm === 2, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.power', changes: { onBatteryShutdownAfterSecs: 600 }, confirm: true });
  check('Energie-Feld mit Bestätigung angenommen', r.status === 200, JSON.stringify(r.json));
  let a = await waitAudit('config.power');
  check('Energie: von der Node bestätigt', a?.status === 'verified', JSON.stringify(a));
  check('Node-Stand: Abschaltzeit 600', (await mockState()).config.power.onBatteryShutdownAfterSecs === 600);

  r = await post('/api/panel/config', { target: 'config.bluetooth', changes: { fixedPin: 123456, mode: 'FIXED_PIN' }, confirm: true });
  check('Bluetooth-PIN und Modus gesetzt', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('config.bluetooth');
  check('Bluetooth: bestätigt, PIN bei der Node angekommen', a?.status === 'verified' && (await mockState()).config.bluetooth.fixedPin === 123456, JSON.stringify(a));
  let bt = await cfgOf('config.bluetooth');
  check('PIN erscheint nie im Klartext (nur "gesetzt")', fld(bt, 'fixedPin').value.set === true && !JSON.stringify(bt).includes('123456'));
  check('PIN steht nicht im Änderungsprotokoll', !JSON.stringify((await get('/api/panel/audit?limit=20')).json).includes('123456'));

  r = await post('/api/panel/config', { target: 'config.lora', changes: { ignoreIncoming: '[4242]' }, confirm: true });
  check('Listenfeld (JSON) angenommen', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('config.lora');
  check('Liste bei der Node angekommen', a?.status === 'verified' && JSON.stringify((await mockState()).config.lora.ignoreIncoming) === '[4242]', JSON.stringify(a));
  r = await post('/api/panel/config', { target: 'config.lora', changes: { ignoreIncoming: '{"a":1}' }, confirm: true });
  check('Listenfeld mit Objekt -> 400', r.status === 400, JSON.stringify(r.json));

  // Stufe 3: Netzwerk
  r = await post('/api/panel/config', { target: 'config.network', changes: { ntpServer: 'ntp.example.org' }, confirm: true });
  check('Netzwerk mit einfachem Haken -> 428 (Stufe 3)', r.status === 428 && r.json.needConfirm === 3);
  r = await post('/api/panel/config', { target: 'config.network', changes: { ntpServer: 'ntp.example.org' }, confirm: 'danger' });
  check('Netzwerk mit "danger" angenommen', r.status === 200 && r.json.tier === 3, JSON.stringify(r.json));
  a = await waitAudit('config.network');
  let ms9 = await mockState();
  check('Netzwerk: bestätigt, WLAN-Name und -Passwort unverändert bei der Node', a?.status === 'verified' && ms9.config.network.ntpServer === 'ntp.example.org' && ms9.config.network.wifiSsid === 'GEHEIM-SSID' && ms9.config.network.wifiPsk === 'GEHEIM-WLAN-PASSWORT', JSON.stringify(a));
  check('Protokoll vermerkt die bestätigte gefährliche Änderung und die Bestätigung der Node', /gefährliche Änderung bestätigt/.test(a?.detail || '') && /Die Node hat die Werte bestätigt/.test(a?.detail || ''), JSON.stringify(a));

  const NEWPW = 'neues-geheimes-passwort-4711';
  r = await post('/api/panel/config', { target: 'config.network', changes: { wifiPsk: NEWPW }, confirm: 'danger' });
  check('WLAN-Passwort neu setzen angenommen', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('config.network');
  ms9 = await mockState();
  check('Neues WLAN-Passwort ist bei der Node angekommen und bestätigt', a?.status === 'verified' && ms9.config.network.wifiPsk === NEWPW, JSON.stringify(a));
  const view9 = (await get('/api/panel/config')).text, aud9 = JSON.stringify((await get('/api/panel/audit?limit=30')).json);
  check('Weder altes noch neues Passwort in der Ansicht oder im Protokoll', ![NEWPW, 'GEHEIM-WLAN-PASSWORT'].some((x) => view9.includes(x) || aud9.includes(x)));
  check('Protokoll maskiert das Passwort', /\(Wert geändert\)/.test(aud9));
  r = await post('/api/panel/config', { target: 'config.network', changes: { wifiPsk: 'x'.repeat(64) }, confirm: 'danger' });
  check('Zu langes WLAN-Passwort -> 400', r.status === 400, JSON.stringify(r.json));

  r = await post('/api/panel/config', { target: 'config.network', changes: { addressMode: 'STATIC', 'ipv4Config.ip': '192.168.1.50', 'ipv4Config.gateway': '192.168.1.1', 'ipv4Config.subnet': '255.255.255.0', 'ipv4Config.dns': '192.168.1.1' }, confirm: 'danger' });
  check('Feste IP-Adresse angenommen', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('config.network');
  ms9 = await mockState();
  check('IP bei der Node als Little-Endian-Zahl (192.168.1.50 = 0x3201A8C0)', a?.status === 'verified' && ms9.config.network.ipv4Config.ip === 0x3201A8C0 && ms9.config.network.addressMode === 'STATIC', JSON.stringify(ms9.config.network.ipv4Config));
  check('Ansicht zeigt die IP wieder als 192.168.1.50', fld(await cfgOf('config.network'), 'ipv4Config.ip').value === '192.168.1.50');
  r = await post('/api/panel/config', { target: 'config.network', changes: { 'ipv4Config.ip': '999.1.1.1' }, confirm: 'danger' });
  check('Ungültige IP -> 400', r.status === 400, JSON.stringify(r.json));

  // Sicherheit: Schlüssel
  const PRIV = crypto.randomBytes(32).toString('base64'), ADM2 = crypto.randomBytes(32).toString('base64');
  r = await post('/api/panel/config', { target: 'config.security', changes: { privateKey: PRIV }, confirm: 'danger' });
  check('Neuer privater Schlüssel angenommen', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('config.security');
  check('Privater Schlüssel angekommen und bestätigt, steht nirgends im Klartext', a?.status === 'verified' && (await mockState()).config.security.privateKey === PRIV && !(await get('/api/panel/config')).text.includes(PRIV) && !JSON.stringify((await get('/api/panel/audit?limit=30')).json).includes(PRIV), JSON.stringify(a));
  r = await post('/api/panel/config', { target: 'config.security', changes: { privateKey: crypto.randomBytes(16).toString('base64') }, confirm: 'danger' });
  check('Privater Schlüssel mit falscher Länge -> 400', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/config', { target: 'config.security', changes: { adminKey: [null, ADM2] }, confirm: 'danger' });
  check('Zweiten Admin-Schlüssel ergänzen (ersten behalten)', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('config.security');
  ms9 = await mockState();
  check('Admin-Schlüssel: erster blieb, zweiter ist dazu', a?.status === 'verified' && ms9.config.security.adminKey.length === 2 && ms9.config.security.adminKey[0] === 'R0VIRUlNLUFETUlO' && ms9.config.security.adminKey[1] === ADM2, JSON.stringify(ms9.config.security.adminKey));
  check('Ansicht zeigt nur die Anzahl der Admin-Schlüssel', fld(await cfgOf('config.security'), 'adminKey').value.count === 2);
  check('Öffentlicher Schlüssel der Node blieb unverändert', ms9.config.security.publicKey === 'UFVCTElDLUtFWS1ET0VTLU5PVC1NQVRURVI=');

  console.log('\n[10] Kanäle anlegen, importieren, teilen, entfernen');
  const S0 = createSettings(pb.Root.fromJSON(require('../app/mesh.json')));
  r = await post('/api/panel/channel-add', { name: 'Garten', keyMode: 'random', uplink: false, downlink: false, precision: 0 });
  check('Kanal anlegen ohne Bestätigung -> 428', r.status === 428 && r.json.needConfirm === 2, JSON.stringify(r.json));
  const before10 = (await mockReceived()).length;
  r = await post('/api/panel/channel-add', { name: 'Garten', keyMode: 'random', uplink: false, downlink: true, precision: 13, confirm: true });
  check('Kanal "Garten" mit Zufallsschlüssel angelegt, nächster freier Platz = 2', r.status === 200 && r.json.indices.join() === '2', JSON.stringify(r.json));
  a = await waitAudit('channel.2');
  ms9 = await mockState();
  const gc = ms9.channels[2];
  check('Node: Kanal 2 ist SECONDARY, Name Garten, Schlüssel 32 Byte, Downlink an, Genauigkeit 13', a?.status === 'verified' && gc?.role === 'SECONDARY' && gc.settings.name === 'Garten' && Buffer.from(gc.settings.psk, 'base64').length === 32 && gc.settings.downlinkEnabled === true && gc.settings.moduleSettings.positionPrecision === 13, JSON.stringify(gc) + JSON.stringify(a));
  const seq10 = (await mockReceived()).slice(before10).filter((x) => x.port === 6).map((x) => Object.keys(x.admin)[0]).filter((k) => ['beginEditSettings', 'setChannel', 'commitEditSettings'].includes(k));
  check('Kanal anlegen: nur setChannel, ohne Transaktion (die echte Node startet nach commit IMMER neu)', seq10.join() === 'setChannel', seq10.join());
  check('Der Zufallsschlüssel steht nicht in Ansicht und Protokoll', !(await get('/api/panel/config')).text.includes(gc.settings.psk) && !JSON.stringify((await get('/api/panel/audit?limit=30')).json).includes(gc.settings.psk));
  const conv10 = (await get('/api/panel/conversations')).json;
  check('Neuer Kanal erscheint bei den Nachrichten', conv10.conversations.some((c) => c.key === 'ch:2' && c.title === 'Garten'));
  r = await post('/api/panel/channel-add', { name: 'Garten', keyMode: 'custom', key: gc.settings.psk, confirm: true });
  check('Kanal mit gleichem Namen und Schlüssel -> 409', r.status === 409, JSON.stringify(r.json));
  r = await post('/api/panel/channel-add', { name: '', keyMode: 'random', confirm: true });
  check('Kanal ohne Namen -> 400', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/channel-add', { name: 'Eigen', keyMode: 'custom', key: 'kein-base64!', confirm: true });
  check('Eigener Schlüssel ungültig -> 400', r.status === 400, JSON.stringify(r.json));

  r = await post('/api/panel/channel-share', { index: 2 });
  check('Link zeigen ohne Bestätigung -> 428', r.status === 428, JSON.stringify(r.json));
  r = await post('/api/panel/channel-share', { index: 2, confirm: true });
  const shared = S0.parseUrl(r.json?.url || '');
  check('Export für die offizielle App hat denselben Inhalt', (r.json?.meshtasticUrl || '').startsWith('https://meshtastic.org/e/#') && r.json.meshtasticUrl.split('#')[1] === r.json.url.split('#')[1]);
  check('Link nutzt das eigene Schema und enthält Name und Schlüssel des Kanals', (r.json?.url || '').startsWith('meshcontrol://channel#') && shared.settings[0].name === 'Garten' && shared.settings[0].psk === gc.settings.psk, JSON.stringify(r.json));
  check('Link enthält die Funk-Region, aber nicht Uplink/Downlink/Position', shared.loraConfig.region === 'EU_868' && !shared.settings[0].uplinkEnabled && !shared.settings[0].downlinkEnabled && !shared.settings[0].moduleSettings);
  check('Das Teilen steht im Protokoll, ohne Schlüssel', /Link zum Teilen angezeigt/.test(JSON.stringify((await get('/api/panel/audit?limit=10')).json)) && !JSON.stringify((await get('/api/panel/audit?limit=30')).json).includes(gc.settings.psk));
  r = await post('/api/panel/channel-share', { index: 6, confirm: true });
  check('Link für nicht belegten Platz -> 409', r.status === 409);

  const impPsk = crypto.randomBytes(16).toString('base64');
  const impUrl = S0.shareUrl([{ name: 'Fremd', psk: impPsk }], { usePreset: true, modemPreset: 'LONG_FAST', region: 'EU_868' }, 'meshtastic');
  r = await post('/api/panel/channel-add', { url: impUrl, confirm: true });
  check('Kanal aus Link importiert, nächster Platz = 3', r.status === 200 && r.json.indices.join() === '3', JSON.stringify(r.json));
  a = await waitAudit('channel.3');
  ms9 = await mockState();
  check('Node: Kanal 3 "Fremd" mit dem Schlüssel aus dem Link (16 Byte)', a?.status === 'verified' && ms9.channels[3].settings.name === 'Fremd' && ms9.channels[3].settings.psk === impPsk, JSON.stringify(ms9.channels[3]));
  r = await post('/api/panel/channel-add', { url: impUrl, confirm: true });
  check('Derselbe Link nochmal -> 409 (schon vorhanden)', r.status === 409, JSON.stringify(r.json));
  r = await post('/api/panel/channel-add', { url: 'https://example.com/e/#abc', confirm: true });
  check('Fremder Link -> 400', r.status === 400, JSON.stringify(r.json));
  const nine = S0.shareUrl(Array.from({ length: 9 }, (_, i) => ({ name: 'K' + i, psk: crypto.randomBytes(16).toString('base64') })), {});
  r = await post('/api/panel/channel-add', { url: nine, confirm: true });
  check('Link mit 9 Kanälen -> 400', r.status === 400, JSON.stringify(r.json));

  r = await post('/api/panel/channel-add', { name: 'Offen', keyMode: 'default', confirm: true });
  check('Kanal mit Standardschlüssel angelegt (Platz 4)', r.status === 200 && r.json.indices.join() === '4', JSON.stringify(r.json));
  a = await waitAudit('channel.4');
  check('Standardschlüssel bei der Node (AQ==), Protokoll vermerkt "ohne eigenen Schlüssel"', a?.status === 'verified' && (await mockState()).channels[4].settings.psk === 'AQ==' && /ohne eigenen Schlüssel/.test(a.detail || ''), JSON.stringify(a));

  r = await post('/api/panel/channel-remove', { index: 4, confirm: true });
  check('Kanal entfernen mit einfachem Haken -> 428 (Stufe 3)', r.status === 428 && r.json.needConfirm === 3, JSON.stringify(r.json));
  r = await post('/api/panel/channel-remove', { index: 0, confirm: 'danger' });
  check('Hauptkanal lässt sich nicht entfernen -> 400', r.status === 400, JSON.stringify(r.json));
  r = await post('/api/panel/channel-remove', { index: 7, confirm: 'danger' });
  check('Nicht belegten Platz entfernen -> 409', r.status === 409, JSON.stringify(r.json));
  r = await post('/api/panel/channel-remove', { index: 4, confirm: 'danger' });
  check('Kanal 4 entfernt', r.status === 200, JSON.stringify(r.json));
  a = await waitAudit('channel.4');
  check('Node: Kanal 4 ist nicht mehr aktiv und verschwindet bei den Nachrichten', a?.status === 'verified' && !(await mockState()).channels[4].role && !(await get('/api/panel/conversations')).json.conversations.some((c) => c.key === 'ch:4'), JSON.stringify(a));
  check('Hauptkanal und "Privat" blieben unberührt', (await mockState()).channels[0].role === 'PRIMARY' && (await mockState()).channels[1].settings.name === 'Privat');
  check('Freie Plätze nach dem Entfernen: 4..7', (await get('/api/panel/config')).json.channels.free.join() === '4,5,6,7', (await get('/api/panel/config')).json.channels.free.join());

  console.log('\n[11] Erreichbarkeit: ein hängender HTTP-Bericht heißt nicht "Node weg"');
  const stBefore = (await get('/api/panel/state')).json;
  check('Vorher: online, HTTP-Bericht ok', stBefore.link.online === true && stBefore.link.reportOk === true, JSON.stringify(stBefore.link));
  await fetch(MOCK + '/_hang');
  const hung = await until(async () => { const s = (await get('/api/panel/state')).json; return s.link.reportOk === false ? s : null; }, 60000, 1500);
  check('HTTP-Bericht fällt aus (Zeitüberschreitung) ...', !!hung);
  check('... das Panel zeigt die Node trotzdem als erreichbar (Datenstrom fließt)', hung?.link.online === true, JSON.stringify(hung?.link));
  check('... und zeigt die Werte des letzten guten Berichts weiter (Sendezeit, WLAN)', !!hung?.link.report?.airtime && hung.link.report.wifi?.rssi === -61, JSON.stringify(hung?.link.report));
  await fetch(MOCK + '/_unhang');
  const back = await until(async () => { const s = (await get('/api/panel/state')).json; return s.link.reportOk === true ? s : null; }, 60000, 1500);
  check('Danach wieder normal', !!back && back.link.online === true);

  console.log('\n[8] Änderungsprotokoll und Altlasten');
  const aud = (await get('/api/panel/audit?limit=50')).json;
  check('Protokoll enthält Konfiguration, Merker, Position und Neustart', ['config', 'node-flag', 'fixed-position', 'reboot'].every((a) => aud.some((x) => x.action === a)), aud.map((x) => x.action).join());
  check('Keine Geheimnisse im Protokoll', secrets.every((x) => !JSON.stringify(aud).includes(x)));
  const stF = (await get('/api/panel/state')).json;
  check('Zustand zeigt Sendezähler und Aktivität (60 Werte)', stF.limits.textsLastHour >= 3 && stF.activity.length === 60);

  const t12 = Date.now();
  console.log('\n[12] Selbstabfrage der Umweltwerte (Paket an die eigene Nummer, ohne Funk; Test-Takt 30 s)');
  const { Client } = require('pg');
  const dbq = async (q, a) => { const c = new Client({ connectionString: process.env.DATABASE_URL, options: `-c search_path=node_${(ME >>> 0).toString(16).padStart(8, '0')}` }); await c.connect(); try { return (await c.query(q, a)).rows; } finally { await c.end(); } };
  const envState = async () => (await get('/api/panel/envpoll')).json;
  // Manuelle Abfrage: Hat der automatische Takt gerade erst gesendet, antwortet das Panel mit 429 -> kurz warten, erneut versuchen
  async function manualPoll() { for (let i = 0; i < 14; i++) { const x = await post('/api/panel/envpoll'); if (x.status !== 429) return x; await sleep(1000); } return { status: 429, json: null }; }
  r = await post('/api/panel/request', { to: ME, kind: 'user' });
  check('Funk-Anfragen (Benutzerinfo) an die eigene Node bleiben gesperrt (400)', r.status === 400, JSON.stringify(r.json));
  const e0 = await envState();
  check('Abfrage-Status vorhanden, Test-Takt 30 s', e0 && e0.intervalSecs === 30 && Number.isInteger(e0.sent), JSON.stringify(e0));
  const recBefore = (await mockReceived()).length;
  r = await manualPoll();
  const myId = r.json?.id;
  check('Manuelle Abfrage wird angenommen', r.status === 200 && myId > 0, JSON.stringify(r.json));
  const e1 = await until(async () => { const s = await envState(); return s.answered > e0.answered ? s : null; }, 20000, 500);
  check('Die Node antwortet, die Antwort wird erkannt', !!e1, JSON.stringify(await envState()));
  const recv = (await mockReceived()).slice(recBefore).filter((x) => x.port === 67 && x.id === myId);
  check('Bei der Node kam diese Telemetrie-Anfrage genau einmal an: an die eigene Nummer, mit Antwortwunsch', recv.length === 1 && recv[0].to === ME && recv[0].wantResponse === true, JSON.stringify(recv));
  const rows = await dbq("SELECT time, (data->>'temperature')::real t, (data->>'relativeHumidity')::real rh FROM telemetry WHERE num = $1 AND kind = 'environmentMetrics' ORDER BY time DESC LIMIT 1", [ME]);
  check('Der Messwert steht in der Datenbank (-3,5 °C, 91,25 %) und ist frisch', !!rows[0] && Math.abs(rows[0].t + 3.5) < 0.01 && Math.abs(rows[0].rh - 91.25) < 0.01 && Date.now() - new Date(rows[0].time).getTime() < 120000, JSON.stringify(rows[0]));
  // Nur Aufträge dieses Laufs zählen: Abschnitt [13] legt bewusst lokale Anfragen an (bleiben bei Wiederholungen ohne "fresh" in der DB)
  const outs = await dbq("SELECT count(*)::int n FROM panel_out WHERE kind = 'request' AND to_num = $1 AND time > $2", [ME, new Date(t12)]);
  check('Die Abfragen erscheinen nicht im Chat-Verlauf (panel_out)', outs[0].n === 0, JSON.stringify(outs));
  r = await post('/api/panel/envpoll');
  check('Sofortige zweite manuelle Abfrage wird gebremst (429)', r.status === 429, JSON.stringify(r.json));

  const s0 = await envState();
  const auto = await until(async () => { const s = await envState(); return s.sent > s0.sent && s.answered > s0.answered ? s : null; }, 50000, 1000);
  check('Der automatische Takt fragt von selbst ab, die Node antwortet', !!auto, JSON.stringify(await envState()));

  await fetch(MOCK + '/_noenv');
  await sleep(3500); // schon unterwegs befindliche Antworten sind angekommen
  const q0 = await envState();
  const miss = await until(async () => { const s = await envState(); return s.lastError && /keine Antwort/.test(s.lastError) ? s : null; }, 80000, 1500);
  check('Schweigt die Node, erkennt der Takt die fehlende Antwort (lastError), zählt aber nichts als beantwortet', !!miss && miss.sent > q0.sent && miss.answered === q0.answered, JSON.stringify(miss));
  await fetch(MOCK + '/_env');
  const recovered = await until(async () => { const s = await envState(); return miss && s.answered > miss.answered && s.lastError === null ? s : null; }, 50000, 1000);
  check('Antwortet die Node wieder, wird wieder gezählt und der Fehler verschwindet', !!recovered, JSON.stringify(await envState()));

  console.log('\n[13] Node-Vollansicht: Anfragen aller Arten, Verlauf, Live-Meldungen, "zuletzt gehört" der eigenen Node');
  // "zuletzt gehört" der eigenen Node folgt ihren lokalen Paketen (Selbstabfrage), nicht nur der Konfigurationsabfrage
  const lhSelf = async () => { const x = await get('/api/panel/nodes'); return new Date(x.json.nodes.find((n) => n.self)?.last_heard || 0).getTime(); };
  const lh0 = await lhSelf();
  check('Eigene Node: "zuletzt gehört" ist frisch (< 90 s, Selbstabfrage alle 30 s)', Date.now() - lh0 < 90000, new Date(lh0).toISOString());
  const dbLh = await dbq('SELECT last_heard FROM nodes WHERE num = $1', [ME]);
  check('Eigene Node: auch die Zeile in nodes wird laufend aktualisiert', Date.now() - new Date(dbLh[0].last_heard).getTime() < 90000, JSON.stringify(dbLh[0]));

  r = await get(`/api/panel/nodes/${ME}`);
  const kindsMe = (r.json?.requestKinds || []).map((k) => k.kind);
  check('Detail der eigenen Node: nur Telemetrie-Anfragen, alle lokal', r.json?.self === true && kindsMe.includes('device') && kindsMe.includes('stats') && !kindsMe.includes('user')
    && !kindsMe.includes('neighbors') && r.json.requestKinds.every((k) => k.local === true), JSON.stringify(r.json?.requestKinds));
  check('Detail der eigenen Node: letzter Umweltwert und Anzahl', r.json?.latest?.environmentMetrics?.data?.temperature === -3.5 && r.json.counts.environmentMetrics > 0,
    JSON.stringify({ latest: r.json?.latest, counts: r.json?.counts }));
  r = await get(`/api/panel/nodes/${SENDER}`);
  check('Detail einer fremden Node: alle 10 Anfragearten über Funk', (r.json?.requestKinds || []).length === 10 && r.json.requestKinds.every((k) => !k.local), JSON.stringify(r.json?.requestKinds));

  const evBefore = events.length;
  const recB = (await mockReceived()).length;
  r = await post('/api/panel/request', { to: ME, kind: 'device' });
  check('Lokale Anfrage "Gerätedaten" an die eigene Node angenommen', r.status === 200 && r.json.local === true, JSON.stringify(r.json));
  const reqId = r.json?.id;
  r = await post('/api/panel/request', { to: ME, kind: 'device' });
  check('Lokale Anfrage sofort wiederholt -> 429', r.status === 429, JSON.stringify(r.json));
  const gotEv = await until(async () => events.slice(evBefore).some((e) => e.event === 'telemetry' && e.data.num === ME && e.data.kind === 'deviceMetrics')
    && events.slice(evBefore).some((e) => e.event === 'request' && e.data.to === ME && e.data.kind === 'device' && e.data.status === 'answered'), 15000, 300);
  check('Live-Meldungen "telemetry" (deviceMetrics) und "request" (beantwortet) kommen an', !!gotEv, JSON.stringify(events.slice(evBefore).map((e) => e.event + ':' + JSON.stringify(e.data)).slice(-8)));
  const recD = (await mockReceived()).slice(recB).filter((x) => x.port === 67 && x.to === ME);
  check('Anfrage ging an die eigene Nummer (lokal, nicht über Funk)', recD.length === 1 && recD[0].wantResponse, JSON.stringify(recD));
  const outD = await dbq("SELECT status, detail FROM panel_out WHERE id = $1", [reqId]);
  check('Die lokale Anfrage steht als beantwortet in panel_out', outD[0]?.status === 'acked', JSON.stringify(outD));
  r = await post('/api/panel/request', { to: ME, kind: 'neighbors' });
  check('Nachbarn bei der eigenen Node -> 400', r.status === 400, JSON.stringify(r.json));
  for (const kind of ['air', 'power', 'health', 'host']) {
    r = await post('/api/panel/request', { to: SENDER, kind });
    check(`Neue Anfrageart "${kind}" an eine fremde Node angenommen`, r.status === 200 && r.json.local === false, JSON.stringify(r.json));
  }
  // Die Bridge schreibt die Aufträge mit 1,5 s Abstand: vier Anfragen brauchen etwa 6 s (plus die Gerätedaten aus [4])
  const recAir = await until(async () => { const x = (await mockReceived()).filter((y) => y.port === 67 && y.to === SENDER); return x.length >= 5 ? x : null; }, 20000, 500);
  check('Die fremde Node bekam die Telemetrie-Anfragen über Funk', !!recAir, String((await mockReceived()).filter((x) => x.port === 67 && x.to === SENDER).length));

  r = await get(`/api/panel/history?num=${ME}&kind=deviceMetrics&range=1h`);
  const hp = r.json?.points || [];
  check('Verlauf Gerätedaten (1 h, Rohwerte): enthält den eben gelieferten Wert', r.status === 200 && r.json.bucketSecs === 0 && r.json.fields.includes('batteryLevel')
    && hp.some((p) => p.batteryLevel === 101 && p.voltage === 4.9), JSON.stringify(r.json).slice(0, 300));
  check('Verlauf: nur Zahlenfelder (keine Hilfsfelder wie _batteryLevel)', !r.json.fields.some((f) => f.startsWith('_')), JSON.stringify(r.json.fields));
  r = await get(`/api/panel/history?num=${ME}&kind=environmentMetrics&range=120d`);
  check('Verlauf Umwelt 120 Tage: Mittelwerte je 6 h, aufsteigend sortiert', r.status === 200 && r.json.bucketSecs === 21600 && r.json.points.length > 0
    && r.json.points.every((p, i, a) => i === 0 || a[i - 1].t < p.t), JSON.stringify(r.json).slice(0, 300));
  r = await get(`/api/panel/history?num=${ME}&kind=environmentMetrics&range=quatsch`);
  check('Unbekannter Zeitraum -> 24 h', r.status === 200 && r.json.range === '24h' && r.json.bucketSecs === 300, JSON.stringify(r.json).slice(0, 200));
  r = await get(`/api/panel/history?num=${SENDER}&kind=signal&range=7d`);
  check('Verlauf Signal liefert snr/rssi/hops (auch leer gültig)', r.status === 200 && Array.isArray(r.json.points) && (r.json.points.length === 0 || ['snr', 'rssi', 'hops'].every((f) => r.json.fields.includes(f))), JSON.stringify(r.json).slice(0, 300));
  r = await get(`/api/panel/history?num=${SENDER}&kind=neighbors&range=30d`);
  check('Verlauf Nachbarn: gültige Antwort mit Namen je Feld', r.status === 200 && r.json.fields.every((f) => /^n\d+$/.test(f) && r.json.labels[f]), JSON.stringify(r.json).slice(0, 300));
  r = await get(`/api/panel/history?num=${ME}&kind=passwoerter&range=1h`);
  check('Unbekannte Datenart -> 400', r.status === 400, JSON.stringify(r.json));
  r = await get('/api/panel/history?kind=deviceMetrics');
  check('Verlauf ohne Node -> 400', r.status === 400, JSON.stringify(r.json));

  console.log('\n[14] Karte: Positionen, Spur, Kartenbibliothek');
  const pTime = new Date(Date.now() - 2 * 86400 * 1000);
  await dbq(`INSERT INTO positions (num, time, lat, lon, alt, precision, source) VALUES ($1, $2, 49.1601, 11.7201, 520, 0, 'packet'), ($1, $3, 49.1612, 11.7215, 521, 0, 'packet')
             ON CONFLICT DO NOTHING`, [SENDER, pTime, new Date(pTime.getTime() + 600000)]);
  await dbq(`INSERT INTO positions (num, time, lat, lon, source) VALUES ($1, now() - interval '1 hour', 0, 0, 'packet') ON CONFLICT DO NOTHING`, [SENDER + 1]);
  r = await get('/api/panel/positions?range=7d');
  const ps = r.json?.nodes?.find((n) => n.num === SENDER);
  check('Positionen 7 Tage: Node mit ihrer LETZTEN Position im Zeitraum', r.status === 200 && ps && Math.abs(ps.lat - 49.1612) < 1e-6 && ps.name === 'Mock Tester' && ps.time === pTime.getTime() + 600000, JSON.stringify(ps));
  check('Positionen: 0/0 (keine echte Position) wird ausgelassen', !r.json.nodes.some((n) => n.num === SENDER + 1), JSON.stringify(r.json.nodes.map((n) => n.num)));
  r = await get('/api/panel/positions?range=24h');
  check('Positionen 24 h: zwei Tage alte Position fehlt', r.status === 200 && r.json.range === '24h' && !r.json.nodes.some((n) => n.num === SENDER), JSON.stringify(r.json.nodes.map((n) => n.num)));
  r = await get('/api/panel/positions?range=all');
  check('Positionen "alle": enthält sie wieder', r.json?.range === 'all' && r.json.nodes.some((n) => n.num === SENDER));
  r = await get('/api/panel/positions?range=quatsch');
  check('Unbekannter Zeitraum -> 24 h', r.json?.range === '24h');
  r = await get(`/api/panel/track?num=${SENDER}&range=7d`);
  check('Spur: beide Punkte, zeitlich aufsteigend', r.status === 200 && r.json.points.length >= 2 && r.json.points.every((p, i, a) => i === 0 || a[i - 1].t <= p.t), JSON.stringify(r.json).slice(0, 200));
  r = await get('/api/panel/track?range=7d');
  check('Spur ohne Node -> 400', r.status === 400);
  const lf = await fetch(BASE + '/panel/vendor/leaflet.js');
  const lfText = await lf.text();
  check('Leaflet wird selbst ausgeliefert (JavaScript, 1.9.4)', lf.status === 200 && /javascript/.test(lf.headers.get('content-type')) && lfText.includes('1.9.4'), `${lf.status} ${lf.headers.get('content-type')}`);
  const lc = await fetch(BASE + '/panel/vendor/leaflet.css');
  check('Leaflet-CSS wird ausgeliefert', lc.status === 200 && /text\/css/.test(lc.headers.get('content-type')));
  r = await get('/panel/vendor/../server.js');
  check('Kein Zugriff auf andere Dateien über den Vendor-Pfad', !r.text.includes('createPanel') && !r.text.includes('require('), String(r.status));
  r = await get('/panel/vendor/%2e%2e/server.js');
  check('Auch nicht mit kodiertem ".."', !r.text.includes('require(') && r.status !== 200, String(r.status));
  r = await get('/panel/vendor/leaflet.js.map');
  check('Nicht freigegebene Vendor-Datei -> 404', r.status === 404, String(r.status));
  const csp = (await fetch(BASE + '/panel')).headers.get('content-security-policy') || '';
  check('CSP erlaubt nur zusätzlich die OSM-Kacheln', csp.includes("img-src 'self' data: https://tile.openstreetmap.org") && csp.includes("default-src 'self'"), csp);
  r = await call('GET', '/panel/vendor/leaflet.js', undefined, { 'X-Forwarded-For': '8.8.8.8' });
  check('Vendor-Dateien nur im LAN (Proxy-Header -> 403)', r.status === 403, String(r.status));
  await dbq('DELETE FROM positions WHERE num IN ($1, $2) AND source = $3 AND (lat BETWEEN 49.16 AND 49.162 OR lat = 0)', [SENDER, SENDER + 1, 'packet']);

  console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('Testfehler', e); process.exit(2); });
