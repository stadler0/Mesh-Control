// TCP-Weiterleitung für die Meshtastic-App: Die Firmware nimmt per TCP nur EINEN Client an, und das ist Mesh Control.
// Damit die Handy-App trotzdem gleichzeitig per WLAN arbeiten kann, verbindet sie sich mit Mesh Control (Port RELAY_PORT,
// Standard 4403). Frames der Node gehen an die Apps, Frames der Apps an die Node (Stream-API).
// Ausnahme: "disconnect" der App beendet nur die Verbindung zur App, nicht die zur Node.
// Kein Passwort (wie die TCP-API der Node selbst): deshalb nur aus privaten Netzen, wenn LAN_ONLY gilt.
//
// Mehrere Apps (seit v0.8):
// - Zusätzliche Ports (RELAY_EXTRA_PORTS, z. B. "4404,4405"): je Port genau eine App mit eigenem Verlauf. Am Hauptport
//   dürfen bis zu MAX_CLIENTS Apps gleichzeitig sein; dort gilt die IP-Adresse als „dieselbe App“.
// - Nachlieferung: Textnachrichten, die eine App verpasst hat (seit sie getrennt wurde, höchstens 24 Std. und 100 Stück),
//   bekommt sie nach dem Verbinden, sobald ihre Konfiguration komplett ist.
// - Antworten nur an den Absender: Quittungen (Routing), Warteschlangen-Meldungen und Antworten auf Anfragen einer App
//   (requestId) gehen nur an die App, die das Paket geschickt hat. Die Konfiguration (Antwort auf want_config) bekommt nur
//   die App, die sie angefordert hat; fordert Mesh Control selbst die Konfiguration an, bekommen die Apps sie nicht.
// - Eigene Texte einer App (und des Panels) werden den anderen Apps gespiegelt, weil die Firmware gesendete Pakete nicht
//   an den Client zurückschickt.
//
// Ratenbegrenzung (wie die Grenzen der Firmware), gemeinsam für alle Apps, damit keine App die Node überlastet:
//   Text höchstens alle 2 s (zu früh: kurz zurückgehalten und dann gesendet), Traceroute alle 30 s, Position und Telemetrie
//   alle 10 s (zu früh: verworfen, die App bekommt wie von der Firmware den Fehler RATE_LIMIT_EXCEEDED). Pakete an die eigene
//   Node (lokale Abfragen, Admin) sind ausgenommen. RELAY_RATE_LIMIT=false schaltet die Begrenzung ab.
'use strict';

const net = require('net');

const MAX_CLIENTS = 4;
const BROADCAST = 0xffffffff;
// Portnummer -> [Art, Mindestabstand in ms, zurückhalten statt verwerfen]
const LIMITS = { 1: ['text', 2000, true], 70: ['traceroute', 30000, false], 3: ['position', 10000, false], 67: ['telemetry', 10000, false] };
const HOLD_MAX = 5; // so viele Texte werden höchstens zurückgehalten
const BACKLOG_MAX = 300, BACKLOG_MS = 24 * 3600e3, REPLAY_MAX = 100;
const OWNER_MS = 10 * 60e3; // so lange gehören Antworten auf ein Paket der App, die es geschickt hat
// Teile der Antwort auf want_config (zwischen myInfo und configCompleteId)
const CONFIG_VARIANTS = new Set(['myInfo', 'nodeInfo', 'config', 'moduleConfig', 'channel', 'metadata', 'fileInfo', 'deviceuiConfig', 'regionPresets', 'lockdownStatus']);

function createRelay({ port, extraPorts = [], host = '0.0.0.0', root, log, isAllowed, getLink, getMyNum = () => null, rateLimit = true }) {
  const ToRadio = root.lookupType('meshtastic.ToRadio');
  const FromRadio = root.lookupType('meshtastic.FromRadio');
  const Routing = root.lookupType('meshtastic.Routing');
  const RATE_LIMIT_EXCEEDED = root.lookupEnum('meshtastic.Routing.Error').values.RATE_LIMIT_EXCEEDED;
  const clients = new Set();
  const stats = { accepted: 0, rejected: 0, toNode: 0, toApp: 0, held: 0, limited: 0, replayed: 0, mirrored: 0 };
  const lastSent = {};   // Art -> Zeitpunkt der letzten Weitergabe an die Node
  const held = [];       // zurückgehaltene Texte: { bytes, kind }
  const owners = new Map();   // Paket-ID -> { c, at }: Antworten nur an diese App
  const backlog = [];         // Textnachrichten { at, bytes } für die Nachlieferung
  const slots = new Map();    // App-Platz ("port:4404" oder "ip:192.168.1.5") -> { leftAt }
  let dump = null;            // laufende Antwort auf want_config: { to: Set(client) } (leer = Mesh Control selbst)
  let holdTimer = null;

  // Wartet die App auf ihre Konfiguration? Antwortet die Node nicht (z. B. getrennt), gilt das nach 60 s nicht mehr
  const live = (c) => { if (c.inConfig && Date.now() - c.configAt > 60e3) c.inConfig = false; return !c.inConfig; };
  const frameOf = (bytes) => Buffer.concat([Buffer.from([0x94, 0xc3, bytes.length >> 8, bytes.length & 255]), bytes]);
  const send = (c, frame) => { try { c.sock.write(frame); stats.toApp++; } catch { /* egal */ } };
  function toNode(bytes, kind) {
    const link = getLink();
    if (link && link.writeRaw(bytes)) { stats.toNode++; if (kind) lastSent[kind] = Date.now(); }
  }
  // Wie die Firmware: Routing-Fehler als Antwort auf das Paket, nur an die App, die es geschickt hat
  function refuse(c, pkt) {
    const me = getMyNum();
    if (me == null || !pkt.id) return;
    const payload = Routing.encode(Routing.fromObject({ errorReason: RATE_LIMIT_EXCEEDED })).finish();
    const msg = FromRadio.encode(FromRadio.fromObject({ packet: { from: me, to: me, id: (Math.random() * 0xffffffff) >>> 0, channel: pkt.channel || 0,
      rxTime: Math.floor(Date.now() / 1000), decoded: { portnum: 5, payload, requestId: pkt.id } } })).finish();
    send(c, frameOf(Buffer.from(msg)));
  }
  function releaseHeld() {
    clearTimeout(holdTimer); holdTimer = null;
    while (held.length) {
      const [, gap] = LIMITS[1];
      const wait = (lastSent.text || 0) + gap - Date.now();
      if (wait > 0) { holdTimer = setTimeout(releaseHeld, wait + 20); if (holdTimer.unref) holdTimer.unref(); return; }
      toNode(held.shift().bytes, 'text');
    }
  }
  function remember(bytes) {
    backlog.push({ at: Date.now(), bytes });
    while (backlog.length > BACKLOG_MAX || (backlog.length && Date.now() - backlog[0].at > BACKLOG_MS)) backlog.shift();
  }
  // Gesendeten Text (ToRadio-Paket) als empfangenes Paket an die anderen Apps schicken und für die Nachlieferung merken
  function mirrorText(pkt, except) {
    const me = getMyNum();
    if (me == null || !pkt?.decoded || pkt.decoded.portnum !== 1) return;
    const out = Buffer.from(FromRadio.encode(FromRadio.fromObject({ packet: { from: me, to: pkt.to >>> 0, id: pkt.id >>> 0, channel: pkt.channel || 0,
      rxTime: Math.floor(Date.now() / 1000), decoded: { portnum: 1, payload: pkt.decoded.payload, replyId: pkt.decoded.replyId || 0, emoji: pkt.decoded.emoji || 0 } } })).finish());
    remember(out);
    const frame = frameOf(out);
    for (const c of clients) if (c !== except && live(c)) { send(c, frame); stats.mirrored++; }
  }
  // Paket der App prüfen: weitergeben, zurückhalten oder ablehnen
  function fromApp(c, bytes, msg) {
    if (msg.payloadVariant === 'wantConfigId') {
      // Die Antwort (Konfiguration) bekommt nur diese App; danach folgt die Nachlieferung verpasster Texte
      c.inConfig = true; c.configNonce = msg.wantConfigId >>> 0; c.configAt = Date.now();
      return toNode(bytes, null);
    }
    const pkt = msg.packet;
    if (pkt?.id) {
      owners.set(pkt.id >>> 0, { c, at: Date.now() });
      if (owners.size > 2000) for (const [id, o] of owners) if (Date.now() - o.at > OWNER_MS) owners.delete(id);
    }
    const lim = rateLimit && pkt?.decoded ? LIMITS[pkt.decoded.portnum] : null;
    const me = getMyNum();
    const pass = () => { if (pkt?.decoded?.portnum === 1) mirrorText(pkt, c); };
    if (!lim || (me != null && (pkt.to >>> 0) === me)) { toNode(bytes, null); return pass(); }
    const [kind, gap, hold] = lim;
    if (kind === 'text' && held.length) { // Reihenfolge der Texte erhalten
      if (held.length >= HOLD_MAX) { stats.limited++; refuse(c, pkt); return; }
      held.push({ bytes, kind }); stats.held++; return pass();
    }
    if (Date.now() - (lastSent[kind] || 0) >= gap) { toNode(bytes, kind); return pass(); }
    if (hold) { held.push({ bytes, kind }); stats.held++; releaseHeld(); return pass(); }
    stats.limited++;
    log(`Weiterleitung: ${kind} von ${c.ip} zu schnell nach dem letzten (Grenze ${gap / 1000} s), abgelehnt`);
    refuse(c, pkt);
  }
  // Nach der Konfiguration: verpasste Texte nachliefern
  function replayFor(c) {
    const slot = slots.get(c.slot);
    // Seit wann fehlt die App? Sonst: seit ihrer Anfrage (Texte während der Konfiguration bekam sie nicht)
    const since = slot?.leftAt ?? c.configAt ?? Date.now();
    const list = backlog.filter((x) => x.at > since).slice(-REPLAY_MAX);
    for (const x of list) send(c, frameOf(x.bytes));
    if (list.length) { stats.replayed += list.length; log(`Weiterleitung: ${list.length} verpasste Nachrichten an ${c.ip} (${c.slot}) nachgeliefert`); }
    if (slot) slot.leftAt = null;
  }

  function accept(s, slotKind, maxHere) {
    const ip = (s.remoteAddress || '').replace(/^::ffff:/, '');
    const local = s.localPort;
    const here = [...clients].filter((x) => x.port === local).length;
    if (!isAllowed(ip) || here >= maxHere || clients.size >= MAX_CLIENTS + extraPorts.length) {
      stats.rejected++;
      log(`Weiterleitung: Verbindung von ${ip} an Port ${local} abgelehnt`);
      s.destroy();
      return;
    }
    stats.accepted++;
    const c = { sock: s, ip, port: local, since: Date.now(), slot: slotKind === 'port' ? `port:${local}` : `ip:${ip}`, inConfig: false, configNonce: null };
    if (!slots.has(c.slot)) slots.set(c.slot, { leftAt: null });
    clients.add(c);
    log(`Weiterleitung: App verbunden (${ip}, Port ${local})`);
    s.setNoDelay(true);
    s.setKeepAlive(true, 30000);
    let rx = Buffer.alloc(0);
    s.on('data', (d) => {
      rx = Buffer.concat([rx, d]);
      if (rx.length > 64 * 1024) { s.destroy(); return; }
      for (;;) {
        const i = rx.indexOf(0x94);
        if (i < 0) { rx = Buffer.alloc(0); return; }
        if (i > 0) rx = rx.subarray(i);
        if (rx.length < 4) return;
        if (rx[1] !== 0xc3) { rx = rx.subarray(1); continue; }
        const len = (rx[2] << 8) | rx[3];
        if (len > 512) { rx = rx.subarray(1); continue; }
        if (rx.length < 4 + len) return;
        const bytes = Buffer.from(rx.subarray(4, 4 + len));
        rx = rx.subarray(4 + len);
        let msg = null;
        try { msg = ToRadio.decode(bytes); } catch { continue; } // kein gültiges Paket: verwerfen
        if (msg.payloadVariant === 'disconnect') { s.end(); return; }
        fromApp(c, bytes, msg);
      }
    });
    s.on('close', () => {
      clients.delete(c);
      // Der Platz merkt sich, ab wann die App fehlt (am Hauptport nur, wenn von dieser IP keine App mehr da ist)
      if (![...clients].some((x) => x.slot === c.slot)) slots.get(c.slot).leftAt = Date.now();
      dump?.to.delete(c);
      log(`Weiterleitung: App getrennt (${ip}, Port ${local})`);
    });
    s.on('error', () => { /* Abbruch der App: close folgt */ });
  }

  const servers = [];
  function listen(p, slotKind, maxHere) {
    const server = net.createServer((s) => accept(s, slotKind, maxHere));
    server.on('error', (e) => log(`Weiterleitung auf Port ${p} nicht möglich: ${e.message}`));
    server.listen(p, host, () => log(`Weiterleitung für die Meshtastic-App auf Port ${p}${slotKind === 'port' ? ' (eigener Verlauf)' : ''}`));
    servers.push(server);
  }
  listen(port, 'ip', MAX_CLIENTS);
  for (const p of extraPorts) listen(p, 'port', 1);

  // Frame der Node an die Apps verteilen
  function broadcast(bytes) {
    let m = null;
    try { m = FromRadio.decode(bytes); } catch { /* unbekannt: an alle */ }
    const v = m?.payloadVariant;
    // Antwort auf want_config: beginnt mit myInfo, endet mit configCompleteId
    // (manche Abfragen, z. B. nur die Node-Liste, beginnen ohne myInfo: dann gehört der Teil den wartenden Apps)
    if (v === 'myInfo' || (!dump && v && CONFIG_VARIANTS.has(v) && [...clients].some((c) => c.inConfig))) dump = { to: new Set([...clients].filter((c) => c.inConfig)) };
    if (v === 'configCompleteId') {
      const id = m.configCompleteId >>> 0;
      const to = [...clients].filter((c) => c.inConfig && (c.configNonce === id || dump?.to.has(c)));
      dump = null;
      const frame = frameOf(bytes);
      for (const c of to) { send(c, frame); c.inConfig = false; replayFor(c); }
      return;
    }
    if (dump && v && CONFIG_VARIANTS.has(v)) {
      const frame = frameOf(bytes);
      for (const c of dump.to) send(c, frame);
      return;
    }
    if (!clients.size) {
      if (m?.packet?.decoded?.portnum === 1) remember(bytes);
      return;
    }
    // Antworten nur an den Absender
    const ownerId = v === 'queueStatus' ? m.queueStatus.meshPacketId >>> 0 : m?.packet?.decoded?.requestId >>> 0;
    const own = ownerId ? owners.get(ownerId) : null;
    if (own && clients.has(own.c)) { if (live(own.c)) send(own.c, frameOf(bytes)); return; }
    if (m?.packet?.decoded?.portnum === 1) remember(bytes);
    const frame = frameOf(bytes);
    for (const c of clients) if (live(c)) send(c, frame);
  }

  return {
    port, extraPorts,
    broadcast,
    // Vom Panel gesendetes ToRadio-Paket: Texte den Apps spiegeln
    mirror(bytes) { try { const msg = ToRadio.decode(bytes); if (msg.packet) mirrorText(msg.packet, null); } catch { /* egal */ } },
    // Verbindung zur Node weg: Apps trennen, damit sie sich später neu verbinden und die Konfiguration frisch holen
    dropAll() { held.length = 0; dump = null; for (const c of clients) c.sock.destroy(); },
    state: () => ({ port, extraPorts, rateLimit, clients: [...clients].map((c) => ({ ip: c.ip, port: c.port, since: c.since })), backlog: backlog.length, ...stats }),
    close: () => new Promise((r) => {
      clearTimeout(holdTimer);
      for (const c of clients) c.sock.destroy();
      let n = servers.length;
      if (!n) r();
      for (const s of servers) s.close(() => { if (--n === 0) r(); });
    }),
  };
}

module.exports = { createRelay };
