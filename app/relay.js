// TCP-Weiterleitung für die Meshtastic-App: Die Firmware nimmt per TCP nur EINEN Client an, und das ist Mesh Control.
// Damit die Handy-App trotzdem gleichzeitig per WLAN arbeiten kann, verbindet sie sich mit Mesh Control (Port RELAY_PORT,
// Standard 4403). Alle Frames der Node gehen an die App, alle Frames der App an die Node (Stream-API, unverändert).
// Ausnahme: "disconnect" der App beendet nur die Verbindung zur App, nicht die zur Node.
// Kein Passwort (wie die TCP-API der Node selbst): deshalb nur aus privaten Netzen, wenn LAN_ONLY gilt.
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

function createRelay({ port, host = '0.0.0.0', root, log, isAllowed, getLink, getMyNum = () => null, rateLimit = true }) {
  const ToRadio = root.lookupType('meshtastic.ToRadio');
  const FromRadio = root.lookupType('meshtastic.FromRadio');
  const Routing = root.lookupType('meshtastic.Routing');
  const RATE_LIMIT_EXCEEDED = root.lookupEnum('meshtastic.Routing.Error').values.RATE_LIMIT_EXCEEDED;
  const clients = new Set();
  const stats = { accepted: 0, rejected: 0, toNode: 0, toApp: 0, held: 0, limited: 0 };
  const lastSent = {};   // Art -> Zeitpunkt der letzten Weitergabe an die Node
  const held = [];       // zurückgehaltene Texte: { bytes, kind }
  let holdTimer = null;

  const frameOf = (bytes) => Buffer.concat([Buffer.from([0x94, 0xc3, bytes.length >> 8, bytes.length & 255]), bytes]);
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
    try { c.sock.write(frameOf(Buffer.from(msg))); stats.toApp++; } catch { /* egal */ }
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
  // Paket der App prüfen: weitergeben, zurückhalten oder ablehnen
  function fromApp(c, bytes, msg) {
    const pkt = msg.packet;
    const lim = rateLimit && pkt?.decoded ? LIMITS[pkt.decoded.portnum] : null;
    const me = getMyNum();
    if (!lim || (me != null && (pkt.to >>> 0) === me)) return toNode(bytes, null);
    const [kind, gap, hold] = lim;
    if (kind === 'text' && held.length) { // Reihenfolge der Texte erhalten
      if (held.length >= HOLD_MAX) { stats.limited++; refuse(c, pkt); return; }
      held.push({ bytes, kind }); stats.held++; return;
    }
    if (Date.now() - (lastSent[kind] || 0) >= gap) return toNode(bytes, kind);
    if (hold) { held.push({ bytes, kind }); stats.held++; releaseHeld(); return; }
    stats.limited++;
    log(`Weiterleitung: ${kind} von ${c.ip} zu schnell nach dem letzten (Grenze ${gap / 1000} s), abgelehnt`);
    refuse(c, pkt);
  }

  const server = net.createServer((s) => {
    const ip = (s.remoteAddress || '').replace(/^::ffff:/, '');
    if (!isAllowed(ip) || clients.size >= MAX_CLIENTS) {
      stats.rejected++;
      log(`Weiterleitung: Verbindung von ${ip} abgelehnt`);
      s.destroy();
      return;
    }
    stats.accepted++;
    const c = { sock: s, ip, since: Date.now() };
    clients.add(c);
    log(`Weiterleitung: App verbunden (${ip})`);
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
    s.on('close', () => { clients.delete(c); log(`Weiterleitung: App getrennt (${ip})`); });
    s.on('error', () => { /* Abbruch der App: close folgt */ });
  });
  server.on('error', (e) => log(`Weiterleitung auf Port ${port} nicht möglich: ${e.message}`));
  server.listen(port, host, () => log(`Weiterleitung für die Meshtastic-App auf Port ${port}`));

  return {
    port,
    // Frame der Node an alle verbundenen Apps
    broadcast(bytes) {
      if (!clients.size) return;
      const frame = frameOf(bytes);
      for (const c of clients) { try { c.sock.write(frame); stats.toApp++; } catch { /* egal */ } }
    },
    // Verbindung zur Node weg: Apps trennen, damit sie sich später neu verbinden und die Konfiguration frisch holen
    dropAll() { held.length = 0; for (const c of clients) c.sock.destroy(); },
    state: () => ({ port, rateLimit, clients: [...clients].map((c) => ({ ip: c.ip, since: c.since })), ...stats }),
    close: () => new Promise((r) => { clearTimeout(holdTimer); for (const c of clients) c.sock.destroy(); server.close(() => r()); }),
  };
}

module.exports = { createRelay };
