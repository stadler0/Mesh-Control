// Verbindungsarten zu einer Node: TCP (WLAN/Ethernet, Stream-API Port 4403) und USB/Seriell (dieselbe Rahmung über die
// serielle Schnittstelle, 115200 Baud). Beide liefern ein Objekt mit denselben Ereignissen wie ein net.Socket:
// 'connect', 'data' (Buffer), 'error' (Error), 'close' (genau einmal) sowie write(buf), destroy(err) und .destroyed.
'use strict';

const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DEFAULT_BAUD = 115200;
const BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const WIN_COM = /^(\\\\\.\\)?COM\d{1,3}$/i;

// Die native Bibliothek erst bei Bedarf laden: Installationen ohne USB-Gerät brauchen sie nie
let binding = null;
function serialBinding() {
  if (!binding) binding = require('@serialport/bindings-cpp').autoDetect();
  return binding;
}

function openTcp(host, port) {
  const s = net.connect({ host, port });
  s.setNoDelay(true);
  s.setKeepAlive(true, 30000);
  s.setTimeout(10000); // nur für den Verbindungsaufbau
  s.on('timeout', () => s.destroy(new Error('Zeitüberschreitung beim Verbinden')));
  s.on('connect', () => s.setTimeout(0));
  return s;
}

function openSerial(devPath, baudRate) {
  const { SerialPortStream } = require('@serialport/stream');
  const t = new EventEmitter();
  let closed = false;
  const finish = () => { if (closed) return; closed = true; t.destroyed = true; t.emit('close'); };
  t.destroyed = false;
  const port = new SerialPortStream({ binding: serialBinding(), path: devPath, baudRate, autoOpen: false, lock: true, hupcl: false });
  port.on('data', (d) => t.emit('data', d));
  port.on('error', (e) => t.emit('error', e));
  port.on('close', (e) => { if (e) t.emit('error', e.disconnected ? new Error('USB-Gerät getrennt') : e); finish(); });
  t.write = (buf) => { if (!closed && port.isOpen) port.write(buf); };
  t.destroy = (err) => {
    if (closed) return;
    if (err) t.emit('error', err);
    if (port.isOpen) port.close(() => finish()); else finish();
  };
  port.open((err) => {
    if (err) { t.emit('error', new Error(serialError(err, devPath))); finish(); return; }
    if (closed) { port.close(() => {}); return; }
    // Wecksequenz wie bei den offiziellen Clients: bringt die Konsole der Firmware in den Protobuf-Modus
    port.write(Buffer.alloc(32, 0xc3));
    setTimeout(() => { if (!closed) t.emit('connect'); }, 100);
  });
  return t;
}

// Verständliche Meldung statt "Error: Error: No such file or directory, cannot open /dev/ttyACM0"
function serialError(err, devPath) {
  const m = String(err?.message || err);
  if (/no such device|ENXIO|ENODEV/i.test(m)) return `${devPath} ist gerade nicht angeschlossen (ausgesteckt oder Node startet neu)`;
  if (/no such file|ENOENT|cannot find|not found/i.test(m)) return `${devPath} nicht gefunden (Gerät nicht eingesteckt oder nicht an den Container durchgereicht)`;
  if (/permission|EACCES|access denied/i.test(m)) return `Kein Zugriff auf ${devPath} (Gruppe dialout fehlt, siehe group_add in docker-compose.yml)`;
  if (/lock|busy|EBUSY|resource temporarily/i.test(m)) return `${devPath} wird schon von einem anderen Programm benutzt`;
  return m.replace(/^(Error:\s*)+/, '');
}

// Companion-App (Handy per WebSocket, siehe companion.js): server.js setzt den Verteiler beim Start
let companionHub = null;
const setCompanion = (hub) => { companionHub = hub; };
function openCompanion(host) {
  if (companionHub) return companionHub.open(host);
  const t = new EventEmitter();
  t.write = () => {}; t.destroy = () => {};
  setImmediate(() => { t.emit('error', new Error('Companion nicht verfügbar')); t.emit('close'); });
  return t;
}

function open({ kind, host, port }) {
  if (kind === 'companion') return openCompanion(host);
  return kind === 'serial' ? openSerial(host, Number(port) || DEFAULT_BAUD) : openTcp(host, Number(port) || 4403);
}

// Pfad prüfen: unter Windows COMn, sonst ein absoluter Pfad zu einem Zeichengerät (/dev/ttyACM0, /dev/serial/by-id/…)
function checkSerialPath(p) {
  p = String(p || '').trim();
  if (process.platform === 'win32') return WIN_COM.test(p) ? p.replace(/^\\\\\.\\/, '').toUpperCase() : null;
  if (!path.isAbsolute(p) || p.length > 255 || /[\0\n]/.test(p)) return null;
  return p;
}
// Nur Geräte, die nach serieller Schnittstelle aussehen (nach Auflösen von Links): ttyACM/ttyUSB/ttyS/ttyAMA …, macOS cu./tty.,
// virtuelle Terminals (pts, z. B. socat) und Bluetooth-Seriell. Andere Zeichengeräte (/dev/null, /dev/mem …) nie öffnen.
// Auch /dev/serial/by-id/… selbst: im unprivilegierten LXC (Proxmox dev0) ist das ein Gerät, kein Link.
const SERIAL_DEV = /^\/dev\/(serial\/by-(id|path)\/[^/]+|tty[A-Za-z]*[0-9]+|cu\.[^/]+|tty\.[^/]+|pts\/\d+|rfcomm\d+|ttyGS\d+|meshtastic\d*)$/;
// 'ok' | 'missing' (gibt es nicht) | 'notserial' (gibt es, ist aber keine serielle Schnittstelle)
function serialState(p) {
  if (process.platform === 'win32') return 'ok';
  let st;
  try { st = fs.statSync(p); } catch { return 'missing'; }
  try { return st.isCharacterDevice() && SERIAL_DEV.test(fs.realpathSync(p)) ? 'ok' : 'notserial'; } catch { return 'missing'; }
}
const isCharDevice = (p) => serialState(p) === 'ok';
// Gleiches Gerät unter zwei Namen (by-id-Link und ttyACM0) erkennen
function realDevice(p) {
  if (process.platform === 'win32') return String(p).toUpperCase();
  try { return fs.realpathSync(p); } catch { return p; }
}

// Angeschlossene serielle Geräte. Linux: /dev/serial/by-id (stabile Namen mit Hersteller) plus ttyACM*/ttyUSB*;
// sonst die Liste der Bibliothek (Windows, macOS).
async function listSerial() {
  if (process.platform !== 'linux') {
    try {
      const list = await serialBinding().list();
      return list.map((x) => ({ path: x.path, name: [x.manufacturer, x.serialNumber].filter(Boolean).join(' ') || x.path, real: x.path,
        vendor: x.vendorId || null, product: x.productId || null }));
    } catch (e) { return []; }
  }
  const out = [];
  const seen = new Set();
  const byId = '/dev/serial/by-id';
  for (const f of safeDir(byId)) {
    const p = path.join(byId, f);
    const real = realDevice(p);
    if (seen.has(real)) continue;
    seen.add(real);
    out.push({ path: p, name: f.replace(/^usb-/, '').replace(/-if\d+(-port\d+)?$/, '').replace(/_/g, ' '), real });
  }
  for (const f of safeDir('/dev').filter((x) => /^(ttyACM|ttyUSB|meshtastic)\d*$/.test(x)).sort()) {
    const p = path.join('/dev', f);
    const real = realDevice(p);
    if (seen.has(real)) continue;
    seen.add(real);
    out.push({ path: p, name: f, real });
  }
  return out;
}
function safeDir(d) { try { return fs.readdirSync(d); } catch { return []; } }

module.exports = { open, setCompanion, checkSerialPath, isCharDevice, serialState, realDevice, listSerial, DEFAULT_BAUD, BAUDS };
