// Simulierte Meshtastic-Node für den Test der Bridge und des Control Panels (kein Funk): TCP-Stream-API auf 4403, HTTP auf 80.
// - /json/report: Zustandsbericht wie die echte Node
// - /_log: Log-Zeile über die API (logRecord), wie mit Sicherheit › Debug-Log über die Verbindung
// - /_received: JSON-Liste aller ToRadio-Pakete, die bei ihr angekommen sind (für die Tests), /_state: aktueller Konfigurationsstand
// Nach dem Verbinden schickt sie eine Test-Nachricht ("Test" als PM an uns), nimmt Pakete entgegen, bestätigt sie mit queueStatus
// und (bei Quittungswunsch) mit einer Routing-Quittung. Admin-Nachrichten (set_config usw.) ändern ihren Konfigurationsstand;
// nach commit_edit_settings simuliert sie einen Neustart (Verbindung bricht ab, beim Neuverbinden kommt die neue Konfiguration).
// Ausgabe: Zeilen "MOCK: ...".
'use strict';
const net = require('net');
const http = require('http');
const pb = require('protobufjs/light');
const root = pb.Root.fromJSON(require('../app/mesh.json'));
const FromRadio = root.lookupType('meshtastic.FromRadio');
const ToRadio = root.lookupType('meshtastic.ToRadio');
const Routing = root.lookupType('meshtastic.Routing');
const Admin = root.lookupType('meshtastic.AdminMessage');
const PortNum = root.lookupEnum('meshtastic.PortNum');
const Telemetry = root.lookupType('meshtastic.Telemetry');
const Waypoint = root.lookupType('meshtastic.Waypoint');
let sendToClient = null; // zuletzt verbundener Client (für /_waypoint und /_text)
let noEnv = false; // /_noenv: die Node beantwortet Umweltabfragen nicht mehr, /_env: wieder normal

const ME = Number(process.env.MOCK_NUM || 0x7e570001), SENDER = 3000000042, BROADCAST = 0xffffffff;
const say = (...a) => console.log('MOCK:', ...a);
const OBJ = { longs: Number, enums: String, bytes: String, defaults: false };

// Zustand der Node
const state = {
  owner: { id: '!' + (ME >>> 0).toString(16).padStart(8, '0'), longName: process.env.MOCK_NAME || 'Test Base', shortName: process.env.MOCK_SHORT || 'TST1',
    // MAC 02:00 + Node-Nummer: der Syslog-Name der Firmware ist dann Meshtastic_<letzte 2 Bytes der Nummer>
    macaddr: Buffer.from([2, 0, (ME >>> 24) & 255, (ME >>> 16) & 255, (ME >>> 8) & 255, ME & 255]).toString('base64') },
  config: {
    device: { role: 'CLIENT_BASE', nodeInfoBroadcastSecs: 10800, tzdef: '' },
    position: { positionBroadcastSecs: 900, positionBroadcastSmartEnabled: true, gpsMode: 'NOT_PRESENT' },
    display: { screenOnSecs: 60 },
    lora: { usePreset: true, region: 'EU_868', hopLimit: 3, txEnabled: true, txPower: 22 },
    network: { wifiEnabled: true, wifiSsid: 'GEHEIM-SSID', wifiPsk: 'GEHEIM-WLAN-PASSWORT' },
    security: { privateKey: 'R0VIRUlNLVBSSVZBVEU=', publicKey: 'UFVCTElDLUtFWS1ET0VTLU5PVC1NQVRURVI=', adminKey: ['R0VIRUlNLUFETUlO'], serialEnabled: true },
    power: {},
    bluetooth: { enabled: true, mode: 'RANDOM_PIN' },
  },
  moduleConfig: {
    telemetry: { deviceUpdateInterval: 1800, deviceTelemetryEnabled: false },
    neighborInfo: { enabled: false, updateInterval: 21600 },
    mqtt: { enabled: false, address: 'mqtt.example', password: 'GEHEIM-MQTT' },
    storeForward: {}, serial: {}, rangeTest: {}, externalNotification: {}, remoteHardware: {}, audio: {}, cannedMessage: {}, paxcounter: {},
  },
  channels: [
    { index: 0, role: 'PRIMARY', settings: { psk: 'AQ==', name: '', uplinkEnabled: false, downlinkEnabled: false, moduleSettings: { positionPrecision: 13 } } },
    { index: 1, role: 'SECONDARY', settings: { psk: 'R0VIRUlNLUtBTkFMLVBTSw==', name: process.env.MOCK_DEMO ? 'Friends' : 'Privat', moduleSettings: { positionPrecision: 0 } } },
  ],
  favorites: new Set(), ignored: new Set(), muted: new Set(), reboots: 0,
};
const received = [];

// Entfernte Node (SENDER) für die Fernverwaltung (v0.8): beantwortet Admin-Pakete mit pki_encrypted, wenn sie unseren
// Schlüssel als Admin-Schlüssel kennt (/_remote {"deny": true} simuliert das Gegenteil). Sitzungsschlüssel wie die Firmware.
const remote = {
  deny: false, passkey: Buffer.from('c2Vzc2lvbjE=', 'base64').toString('base64'), reboots: 0,
  owner: { id: '!b2d05e2a', longName: 'Mock Tester', shortName: 'MT' },
  config: { device: { role: 'CLIENT' }, lora: { usePreset: true, region: 'EU_868', modemPreset: 'LONG_FAST', hopLimit: 3, txEnabled: true }, position: { positionBroadcastSecs: 900 } },
  moduleConfig: { telemetry: { deviceUpdateInterval: 900 } },
  channels: [{ index: 0, role: 'PRIMARY', settings: { psk: 'AQ==', name: '' } }],
};
const lowerFirst = (x) => x.charAt(0).toLowerCase() + x.slice(1);
// Antwort der entfernten Node auf eine Admin-Nachricht; null = keine Antwort (set_*), Zeichenkette = Routing-Fehler
function remoteAdmin(a) {
  if (remote.deny) return 'ADMIN_PUBLIC_KEY_UNAUTHORIZED';
  const isSet = a.setOwner || a.setConfig || a.setModuleConfig || a.setChannel || a.rebootSeconds || a.setFavoriteNode || a.removeFavoriteNode || a.setIgnoredNode || a.removeIgnoredNode;
  if (isSet) {
    if (a.sessionPasskey !== remote.passkey) return 'ADMIN_BAD_SESSION_KEY';
    if (a.setOwner) Object.assign(remote.owner, a.setOwner);
    if (a.setConfig) for (const [k, v] of Object.entries(a.setConfig)) remote.config[k] = v;
    if (a.setModuleConfig) for (const [k, v] of Object.entries(a.setModuleConfig)) remote.moduleConfig[k] = v;
    if (a.setChannel) remote.channels[a.setChannel.index || 0] = a.setChannel;
    if (a.rebootSeconds) remote.reboots++;
    remote.favorites ||= []; remote.ignored ||= [];
    if (a.setFavoriteNode) remote.favorites.push(a.setFavoriteNode);
    if (a.removeFavoriteNode) remote.favorites = remote.favorites.filter((x) => x !== a.removeFavoriteNode);
    if (a.setIgnoredNode) remote.ignored.push(a.setIgnoredNode);
    if (a.removeIgnoredNode) remote.ignored = remote.ignored.filter((x) => x !== a.removeIgnoredNode);
    return null;
  }
  const r = { sessionPasskey: remote.passkey };
  if (a.getOwnerRequest) r.getOwnerResponse = remote.owner;
  else if (a.getDeviceMetadataRequest) r.getDeviceMetadataResponse = { firmwareVersion: '2.7.15.mock', hwModel: 'HELTEC_V3', role: 'CLIENT', hasBluetooth: true };
  else if (a.getConfigRequest != null) {
    const k = String(a.getConfigRequest).replace(/_CONFIG$/, '').toLowerCase().replace('deviceui', 'deviceUi');
    r.getConfigResponse = { [k]: k === 'sessionkey' ? {} : remote.config[k] || {} };
  } else if (a.getModuleConfigRequest != null) {
    const name = String(a.getModuleConfigRequest).replace(/_CONFIG$/, '').toLowerCase();
    const k = Object.keys(root.lookupType('meshtastic.ModuleConfig').fields).find((f) => f.toLowerCase() === name) || lowerFirst(name);
    r.getModuleConfigResponse = { [k]: remote.moduleConfig[k] || {} };
  } else if (a.getChannelRequest) {
    const i = a.getChannelRequest - 1;
    r.getChannelResponse = remote.channels[i] || { index: i, role: 'DISABLED' };
  } else return null;
  return r;
}

const merge = (a, b) => { for (const [k, v] of Object.entries(b)) { if (v && typeof v === 'object' && !Array.isArray(v)) { a[k] = merge(a[k] && typeof a[k] === 'object' ? a[k] : {}, v); } else a[k] = v; } return a; };

let hangReport = false; // /_hang: der HTTP-Bericht antwortet nicht mehr (wie die echte Node gelegentlich), /_unhang: wieder normal
http.createServer((req, res) => {
  // Test-Hilfe: Modulkonfiguration der simulierten Node setzen (z. B. {"meshBeacon": {...}}; null entfernt); der Panel-Resync lädt sie danach
  if (req.method === 'POST' && req.url === '/_module') {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      try {
        for (const [k, v] of Object.entries(JSON.parse(Buffer.concat(ch).toString() || '{}'))) { if (v === null) delete state.moduleConfig[k]; else state.moduleConfig[k] = v; }
        res.writeHead(200); res.end('ok');
      } catch { res.writeHead(400); res.end('json'); }
    });
    return;
  }
  // Test-Hilfe: ein Paket "aus dem Funknetz" an den verbundenen Client schicken (Wegpunkt oder Text mit Antwort/Reaktion)
  // Test-Hilfe (v0.9): Log-Zeile der Firmware über die API (FromRadio.logRecord), z. B. {"message":"…","level":40,"source":"Router"}
  if (req.method === 'POST' && req.url === '/_log') {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(ch).toString() || '{}');
        if (!sendToClient) throw new Error('kein Client');
        sendToClient({ logRecord: { message: String(b.message || 'test'), level: Number(b.level) || 20, source: b.source || '', time: Math.floor(Date.now() / 1000) } });
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end(e.message); }
    });
    return;
  }
  // Test-Hilfe (v0.9): Warteschlangen-Meldung der Firmware, z. B. {"res":35} wie bei der eigenen Nachbar-Info alle 6 Std.
  if (req.method === 'POST' && req.url === '/_queue') {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(ch).toString() || '{}');
        if (!sendToClient) throw new Error('kein Client');
        sendToClient({ queueStatus: { res: Number(b.res) || 0, free: 16, maxlen: 16, meshPacketId: Number(b.id) || 4242 } });
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end(e.message); }
    });
    return;
  }
  // Test-Hilfe: Routing-Antwort einer Node auf eine Anfrage (z. B. erst Quittung NONE, dann NO_RESPONSE wie echte Firmware)
  if (req.method === 'POST' && req.url === '/_routing') {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(ch).toString() || '{}');
        if (!sendToClient) throw new Error('kein Client');
        sendToClient({ packet: { from: b.from || SENDER, to: ME, id: 500001 + Math.floor(Math.random() * 1e6), rxTime: Math.floor(Date.now() / 1000), rxSnr: 4, rxRssi: -95, hopStart: 3, hopLimit: 3,
          decoded: { portnum: 5, payload: Buffer.from(Routing.encode(Routing.fromObject({ errorReason: b.error || 'NONE' })).finish()), requestId: b.requestId } } });
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end(e.message); }
    });
    return;
  }
  if (req.method === 'POST' && (req.url === '/_waypoint' || req.url === '/_text' || req.url === '/_nodeinfo')) {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(ch).toString() || '{}');
        if (!sendToClient) throw new Error('kein Client');
        const User = root.lookupType('meshtastic.User');
        const decoded = req.url === '/_waypoint' ? { portnum: 8, payload: Buffer.from(Waypoint.encode(Waypoint.fromObject(b)).finish()) }
          : req.url === '/_nodeinfo' ? { portnum: 4, payload: Buffer.from(User.encode(User.fromObject(b.user || {})).finish()) }
          : { portnum: 1, payload: Buffer.from(b.text || ''), replyId: b.replyId || 0, emoji: b.emoji ? 1 : 0 };
        // hops: wie viele Weiterleitungen (hopStart 3); relay: letztes Byte des Weiterleiters
        const hops = b.hops || 0;
        sendToClient({ packet: { from: b.from || SENDER, to: b.to ?? BROADCAST, id: 600001 + Math.floor(Math.random() * 1e6), channel: 0, rxTime: Math.floor(Date.now() / 1000), rxSnr: 5, rxRssi: -90,
          hopStart: 3, hopLimit: 3 - hops, relayNode: b.relay || 0, decoded } });
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end(e.message); }
    });
    return;
  }
  // Test-Hilfe (v0.7): beliebiges Paket schicken. {from, to, port (Nummer), type (Protobuf-Typ, z. B. "Position"), payload (Objekt),
  // text, hops, viaMqtt, transport (TransportMechanism-Nummer), signed (xeddsa_signed), requestId}
  if (req.method === 'POST' && req.url === '/_packet') {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(ch).toString() || '{}');
        if (!sendToClient) throw new Error('kein Client');
        let payload;
        if (b.type) { const T = root.lookupType('meshtastic.' + b.type); payload = Buffer.from(T.encode(T.fromObject(b.payload || {})).finish()); } else payload = Buffer.from(b.text || '');
        const hops = b.hops || 0;
        const pkt = { from: b.from || SENDER, to: b.to ?? BROADCAST, id: 700001 + Math.floor(Math.random() * 1e6), channel: b.channel || 0, rxTime: Math.floor(Date.now() / 1000),
          rxSnr: 5, rxRssi: -90, hopStart: 3, hopLimit: 3 - hops, viaMqtt: !!b.viaMqtt, decoded: { portnum: b.port, payload } };
        if (b.requestId) pkt.decoded.requestId = b.requestId >>> 0;
        if (b.transport != null) pkt.transportMechanism = b.transport;
        if (b.signed) pkt.xeddsaSigned = true;
        sendToClient({ packet: pkt });
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end(e.message); }
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/_remote') {
    const ch = [];
    req.on('data', (c) => ch.push(c));
    req.on('end', () => { try { Object.assign(remote, JSON.parse(Buffer.concat(ch).toString() || '{}')); res.writeHead(200); res.end('ok'); } catch { res.writeHead(400); res.end('json'); } });
    return;
  }
  if (req.url === '/_remote_state') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(remote)); }
  if (req.url === '/_noenv') { noEnv = true; res.writeHead(200); return res.end('ok'); }
  if (req.url === '/_env') { noEnv = false; res.writeHead(200); return res.end('ok'); }
  if (req.url === '/_hang') { hangReport = true; res.writeHead(200); return res.end('ok'); }
  if (req.url === '/_unhang') { hangReport = false; res.writeHead(200); return res.end('ok'); }
  if (hangReport && req.url === '/json/report') return; // nie antworten
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url === '/_received') return res.end(JSON.stringify(received));
  if (req.url === '/_state') return res.end(JSON.stringify({ ...state, favorites: [...state.favorites], ignored: [...state.ignored], muted: [...state.muted] }));
  res.end(JSON.stringify({ data: { wifi: { rssi: -61 }, memory: { heap_free: 100000, heap_total: 290000 }, airtime: { channel_utilization: 1.5, utilization_tx: 0.1, seconds_since_boot: 600, tx_log: [10], rx_log: [20], rx_all_log: [30] }, device: { reboot_counter: 1 + state.reboots }, power: {}, radio: {} }, status: 'ok' }));
}).listen(Number(process.env.MOCK_HTTP_PORT || 80));

net.createServer((s) => {
  say('Client verbunden');
  let buf = Buffer.alloc(0);
  const out = (o) => {
    const b = Buffer.from(FromRadio.encode(FromRadio.fromObject(o)).finish());
    s.write(Buffer.concat([Buffer.from([0x94, 0xc3, b.length >> 8, b.length & 255]), b]));
  };
  sendToClient = out;
  const textIn = (id, text, to) => out({ packet: { from: SENDER, to, id, rxTime: Math.floor(Date.now() / 1000), rxSnr: 4.25, rxRssi: -104, hopStart: 3, hopLimit: 2, decoded: { portnum: 1, payload: Buffer.from(text) } } });
  const ackFrom = (from, to, requestId, err = 0, relayNode) => out({ packet: { from, to, id: 800001 + Math.floor(Math.random() * 1e6), rxTime: Math.floor(Date.now() / 1000), rxSnr: 3, rxRssi: -99, hopStart: 3, hopLimit: 3,
    ...(relayNode ? { relayNode } : {}), decoded: { portnum: 5, payload: Buffer.from(Routing.encode({ errorReason: err }).finish()), requestId } } });

  function sendConfig(wantId) {
    out({ myInfo: { myNodeNum: ME, rebootCount: state.reboots } });
    out({ metadata: { firmwareVersion: process.env.MOCK_DEMO ? '2.8.3.65961e2' : '2.8.2.mock', hwModel: 'SEEED_XIAO_S3', hasWifi: true, hasBluetooth: true } });
    out({ nodeInfo: { num: ME, user: { ...state.owner }, isFavorite: false } });
    out({ nodeInfo: { num: SENDER, user: { id: '!b2d05e2a', longName: process.env.MOCK_DEMO ? 'River Walker' : 'Mock Tester', shortName: process.env.MOCK_DEMO ? 'RIVR' : 'MT' }, hopsAway: 0, isFavorite: state.favorites.has(SENDER), isIgnored: state.ignored.has(SENDER), isMuted: state.muted.has(SENDER) } });
    for (const [k, v] of Object.entries(state.config)) out({ config: { [k]: v } });
    for (const [k, v] of Object.entries(state.moduleConfig)) out({ moduleConfig: { [k]: v } });
    for (const c of state.channels) out({ channel: c });
    out({ configCompleteId: wantId });
  }

  let editing = false;
  // wie die echte Node: regelmäßig etwas an den Client schicken (Lebenszeichen des Datenstroms)
  const beat = setInterval(() => { try { out({ queueStatus: { res: 0, free: 16, maxlen: 16, meshPacketId: 0 } }); } catch { /* Verbindung weg */ } }, 20000);
  s.on('close', () => clearInterval(beat));
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const i = buf.indexOf(0x94);
      if (i < 0) { buf = Buffer.alloc(0); return; }
      if (i > 0) buf = buf.subarray(i);
      if (buf.length < 4) return;
      const len = (buf[2] << 8) | buf[3];
      if (buf.length < 4 + len) return;
      const m = ToRadio.decode(buf.subarray(4, 4 + len));
      buf = buf.subarray(4 + len);
      if (m.payloadVariant === 'wantConfigId') {
        say('want_config_id empfangen, sende Konfiguration');
        sendConfig(m.wantConfigId);
        setTimeout(() => { say('sende Test-PM an uns'); textIn(900001 + Math.floor(Math.random() * 1e6), process.env.MOCK_DEMO ? 'Hi! Is the base station reachable?' : 'Hallo vom Mock', ME); }, 3000);
      } else if (m.payloadVariant === 'packet') {
        const o = ToRadio.toObject(m, { longs: Number, enums: String, bytes: String, defaults: true });
        const p = o.packet;
        const payload = Buffer.from(p.decoded.payload || '', 'base64');
        const portNo = typeof p.decoded.portnum === 'string' ? PortNum.values[p.decoded.portnum] : p.decoded.portnum; // toObject liefert Namen
        const rec = { to: p.to, channel: p.channel, id: p.id, hopLimit: p.hopLimit, wantAck: p.wantAck, port: portNo, wantResponse: p.decoded.wantResponse };
        if (portNo === 1) rec.text = payload.toString('utf8');
        if (p.decoded.replyId) rec.replyId = p.decoded.replyId;
        if (p.decoded.emoji) rec.emoji = p.decoded.emoji;
        if (portNo === 8) rec.waypoint = root.lookupType('meshtastic.Waypoint').toObject(root.lookupType('meshtastic.Waypoint').decode(payload), { longs: Number });
        let remoteDone = false;
        if (portNo === 6 && p.to === SENDER) {
          // Fernverwaltung: die entfernte Node antwortet (nur PKI-verschlüsselt, wie die Firmware ab 2.5)
          const a = Admin.toObject(Admin.decode(payload), OBJ);
          rec.admin = a; rec.pki = !!p.pkiEncrypted;
          const ans = p.pkiEncrypted ? remoteAdmin(a) : 'PKI_FAILED';
          remoteDone = typeof ans === 'string';
          setTimeout(() => {
            if (typeof ans === 'string') return ackFrom(SENDER, ME, p.id, root.lookupEnum('meshtastic.Routing.Error').values[ans]);
            if (ans) out({ packet: { from: SENDER, to: ME, id: 400001 + Math.floor(Math.random() * 1e6), rxTime: Math.floor(Date.now() / 1000), rxSnr: 6, rxRssi: -88, hopStart: 3, hopLimit: 3, pkiEncrypted: true,
              decoded: { portnum: 6, payload: Buffer.from(Admin.encode(Admin.fromObject(ans)).finish()), requestId: p.id } } });
          }, 400);
        } else if (portNo === 6) {
          const a = Admin.toObject(Admin.decode(payload), OBJ);
          rec.admin = a;
          const keys = Object.keys(a);
          if (a.beginEditSettings) editing = true;
          // Die Firmware ersetzt den ganzen Abschnitt (toObject lässt Standardwerte weg, wie auch im Panel-Speicher)
          if (a.setConfig) for (const [k, v] of Object.entries(a.setConfig)) state.config[k] = v;
          if (a.setModuleConfig) for (const [k, v] of Object.entries(a.setModuleConfig)) state.moduleConfig[k] = v;
          if (a.setChannel) { const ix = a.setChannel.index || 0; state.channels[ix] = a.setChannel.role && a.setChannel.role !== 'DISABLED' ? { ...a.setChannel, index: ix } : { index: ix }; } // DISABLED = Kanal leer (die Firmware sendet ihn ohne Rolle)
          if (a.setOwner) merge(state.owner, a.setOwner);
          if (a.setFavoriteNode) state.favorites.add(a.setFavoriteNode);
          if (a.removeFavoriteNode) state.favorites.delete(a.removeFavoriteNode);
          if (a.setIgnoredNode) state.ignored.add(a.setIgnoredNode);
          if (a.removeIgnoredNode) state.ignored.delete(a.removeIgnoredNode);
          if (a.toggleMutedNode) { if (state.muted.has(a.toggleMutedNode)) state.muted.delete(a.toggleMutedNode); else state.muted.add(a.toggleMutedNode); }
          const reboot = a.rebootSeconds || (a.commitEditSettings && process.env.MOCK_REBOOT === '1');
          if (reboot) {
            editing = false;
            say('Neustart simuliert nach', keys.join(','));
            setTimeout(() => { state.reboots++; s.destroy(); }, 1500);
          }
        }
        // Umweltabfrage an die eigene Nummer: die echte Firmware verarbeitet sie lokal und antwortet dem Client (nichts geht über Funk)
        // Andere Arten (Gerät, Statistik, Strom, Luft) beantwortet sie ebenso mit ihren eigenen Werten.
        if (portNo === 67 && p.to === ME && p.decoded.wantResponse && !noEnv) {
          let asked = {};
          try { asked = Telemetry.toObject(Telemetry.decode(payload), { oneofs: true }); } catch { /* leer = Umwelt */ }
          const variant = asked.variant || 'environmentMetrics';
          const FAKE = {
            environmentMetrics: { temperature: -3.5, relativeHumidity: 91.25 },
            deviceMetrics: { batteryLevel: 101, voltage: 4.9, channelUtilization: 7.5, airUtilTx: 1.25, uptimeSeconds: 4242 },
            localStats: { uptimeSeconds: 4242, numPacketsTx: 77, numPacketsRx: 555, numOnlineNodes: 9, numTotalNodes: 40 },
            powerMetrics: { ch1Voltage: 5.1, ch1Current: 120 },
            airQualityMetrics: { pm25Standard: 7, co2: 640 },
          };
          if (!FAKE[variant]) { /* keine Sensoren dieser Art: die echte Firmware schweigt dann */ } else setTimeout(() => {
            const payload = Telemetry.encode(Telemetry.fromObject({ time: Math.floor(Date.now() / 1000), [variant]: FAKE[variant] })).finish();
            say('sende Messwert als Antwort an uns:', variant);
            out({ packet: { from: ME, to: ME, id: 700001 + Math.floor(Math.random() * 1e6), rxTime: 0, decoded: { portnum: 67, payload: Buffer.from(payload), requestId: p.id } } });
          }, 300);
        }
        received.push(rec);
        say('ToRadio-Paket empfangen:', JSON.stringify(rec).slice(0, 300));
        out({ queueStatus: { res: 0, free: 15, maxlen: 16, meshPacketId: p.id } });
        if (p.wantAck && !remoteDone) {
          setTimeout(() => {
            say('sende Routing-Quittung');
            // Eigene Admin-Pakete und Rundrufe quittiert die Node selbst, Direktnachrichten der Empfänger.
            // Test-Hilfe: Direktnachricht mit "[implicit]" am Anfang bekommt nur die implizite Quittung der eigenen Node (ein Nachbar,
            // hier "Mock Tester", wurde beim Weitersenden gehört); "[implicit+real]" danach zusätzlich die echte des Empfängers.
            const implicit = p.to !== ME && p.to !== BROADCAST && /^\[implicit/.test(rec.text || '');
            if (implicit) {
              ackFrom(ME, ME, p.id, 0, SENDER & 0xff);
              if (/^\[implicit\+real\]/.test(rec.text)) setTimeout(() => ackFrom(p.to, ME, p.id), 1000);
            } else ackFrom(p.to === ME || p.to === BROADCAST ? ME : p.to, ME, p.id);
          }, 1000);
        }
      } else if (m.payloadVariant === 'heartbeat') say('Heartbeat');
      else if (m.payloadVariant === 'disconnect') say('disconnect');
    }
  });
  s.on('close', () => say('Client getrennt'));
  s.on('error', () => {});
}).listen(Number(process.env.MOCK_PORT || 4403), () => say('Mock-Node bereit'));
