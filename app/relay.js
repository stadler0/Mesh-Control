// TCP-Weiterleitung für die Meshtastic-App: Die Firmware nimmt per TCP nur EINEN Client an, und das ist Mesh Control.
// Damit die Handy-App trotzdem gleichzeitig per WLAN arbeiten kann, verbindet sie sich mit Mesh Control (Port RELAY_PORT,
// Standard 4403). Alle Frames der Node gehen an die App, alle Frames der App an die Node (Stream-API, unverändert).
// Ausnahme: "disconnect" der App beendet nur die Verbindung zur App, nicht die zur Node.
// Kein Passwort (wie die TCP-API der Node selbst): deshalb nur aus privaten Netzen, wenn LAN_ONLY gilt.
'use strict';

const net = require('net');

const MAX_CLIENTS = 4;

function createRelay({ port, host = '0.0.0.0', root, log, isAllowed, getLink }) {
  const ToRadio = root.lookupType('meshtastic.ToRadio');
  const clients = new Set();
  const stats = { accepted: 0, rejected: 0, toNode: 0, toApp: 0 };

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
        let variant = null;
        try { variant = ToRadio.decode(bytes).payloadVariant; } catch { continue; } // kein gültiges Paket: verwerfen
        if (variant === 'disconnect') { s.end(); return; }
        const link = getLink();
        if (link && link.writeRaw(bytes)) stats.toNode++;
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
      const frame = Buffer.concat([Buffer.from([0x94, 0xc3, bytes.length >> 8, bytes.length & 255]), bytes]);
      for (const c of clients) { try { c.sock.write(frame); stats.toApp++; } catch { /* egal */ } }
    },
    // Verbindung zur Node weg: Apps trennen, damit sie sich später neu verbinden und die Konfiguration frisch holen
    dropAll() { for (const c of clients) c.sock.destroy(); },
    state: () => ({ port, clients: [...clients].map((c) => ({ ip: c.ip, since: c.since })), ...stats }),
    close: () => new Promise((r) => { for (const c of clients) c.sock.destroy(); server.close(() => r()); }),
  };
}

module.exports = { createRelay };
