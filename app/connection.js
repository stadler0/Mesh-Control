// Verbindung zu einer Meshtastic-Node über die Stream-API: TCP (WLAN/Ethernet, Port 4403) oder USB/Seriell (transport.js).
// Hervorgegangen aus der früheren "Bridge": dieselbe Rahmung (0x94 0xC3 len_hi len_lo + Protobuf), Heartbeat, Backoff und
// Erkennung hängender Verbindungen, aber als Modul im Server statt als eigener Prozess.
//
// Wichtig: Die TCP-API der Firmware bedient nur EINEN Client. Verbindet sich ein zweiter (z. B. die Handy-App per WLAN),
// trennt die Node den ersten. Deshalb wächst die Pause nach kurzen Verbindungen (5 s bis 5 min).
'use strict';

const http = require('http');
const transport = require('./transport.js');
const { EventEmitter } = require('events');

const HEARTBEAT_MS = 60000;
const STATUS_MS = 60000;
const STALE_MS = 150000;          // ohne Frame so lange UND HTTP-Bericht fällt aus -> neu verbinden
const STALE_NO_REPORT_MS = 600000; // Nodes ohne HTTP-Bericht: nur nach so langer Stille neu verbinden
const REPORT_PORT = Number(process.env.NODE_HTTP_PORT || 80); // HTTP-Bericht der Firmware (nur ESP32); anderer Port nur für Tests
const nonce = () => 1 + Math.floor(Math.random() * 0x7ffffff0);

// Events: 'frame' (Buffer), 'connected', 'disconnected' ({seconds, error}), 'error' (Text), 'myInfo' (num), 'queueStatus' (obj), 'status' (obj)
class NodeLink extends EventEmitter {
  constructor({ kind = 'tcp', host, port, root, log }) {
    super();
    this.kind = kind === 'serial' || kind === 'companion' ? kind : 'tcp';
    this.host = host;
    this.port = this.kind === 'companion' ? 0 : Number(port) || (this.kind === 'serial' ? transport.DEFAULT_BAUD : 4403);
    this.address = this.kind === 'tcp' ? `${host}:${this.port}` : host;
    this.log = log || (() => {});
    this.FromRadio = root.lookupType('meshtastic.FromRadio');
    this.ToRadio = root.lookupType('meshtastic.ToRadio');
    this.st = { receiver: null, connected: false, connecting: false, frames: 0, reconnects: 0, connectedAt: 0, lastFrameAt: 0,
      reportFails: 0, reportEverOk: false, lastError: null, nextRetryAt: 0 };
    this.sock = null;
    this.rx = Buffer.alloc(0);
    this.backoff = 5000;
    this.lastAdminSendAt = 0;
    this.stopped = true;
    this.chain = Promise.resolve();
    this.pending = new Map(); // Paket-ID -> {at}
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    this.statusTimer = setInterval(() => this.status().catch((e) => this.log('Status:', e.message)), STATUS_MS);
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.hbTimer);
    clearInterval(this.statusTimer);
    try { this.write({ disconnect: true }); } catch { /* egal */ }
    await new Promise((r) => setTimeout(r, 150));
    if (this.sock) this.sock.destroy();
    this.sock = null;
    this.st.connected = false;
  }

  snapshot() {
    const s = this.st;
    return {
      kind: this.kind, address: this.address, host: this.host, port: this.port, connected: s.connected, connecting: s.connecting, receiver: s.receiver, frames: s.frames, reconnects: s.reconnects,
      connectedSecs: s.connected ? Math.round((Date.now() - s.connectedAt) / 1000) : 0,
      lastFrameAgoSecs: s.lastFrameAt ? Math.round((Date.now() - s.lastFrameAt) / 1000) : null,
      lastError: s.lastError, nextRetrySecs: !s.connected && s.nextRetryAt ? Math.max(0, Math.round((s.nextRetryAt - Date.now()) / 1000)) : null,
    };
  }

  // ---- Senden -----------------------------------------------------------------------------------------------------------
  write(obj) {
    if (!this.sock || this.sock.destroyed || !this.st.connected) return false;
    const m = Buffer.from(this.ToRadio.encode(this.ToRadio.fromObject(obj)).finish());
    this.sock.write(Buffer.concat([Buffer.from([0x94, 0xc3, m.length >> 8, m.length & 255]), m]));
    return true;
  }

  // Verbindung über ein Handy: warum etwas nicht gesendet werden darf (companion.js); null = erlaubt, sonst immer null
  blocked(need) { return this.sock?.blocked?.(need) || null; }

  requestConfig() { return this.write({ wantConfigId: nonce() }); }

  // Fertig kodiertes ToRadio-Paket unverändert senden (Weiterleitung für die Handy-App, relay.js)
  writeRaw(bytes) {
    if (!this.sock || this.sock.destroyed || !this.st.connected || bytes.length > 512 || this.sock.refusal?.(bytes)) return false;
    this.sock.write(Buffer.concat([Buffer.from([0x94, 0xc3, bytes.length >> 8, bytes.length & 255]), bytes]));
    return true;
  }

  // Fertig kodierte ToRadio-Pakete nacheinander senden (Reihenfolge bleibt, Abstand je Paket). onResult(id, status, detail).
  sendQueued(items, onResult) {
    for (const m of items) {
      this.chain = this.chain.then(async () => {
        const id = m.id >>> 0;
        if (!this.st.connected || !this.sock || this.sock.destroyed) { onResult(id, 'failed', 'Keine Verbindung zur Node'); return; }
        const bytes = Buffer.from(String(m.b64 || ''), 'base64');
        if (bytes.length < 2 || bytes.length > 512) { onResult(id, 'failed', 'ungültiges Paket'); return; }
        const no = this.sock.refusal?.(bytes);
        if (no) { onResult(id, 'failed', no); return; }
        this.pending.set(id, { at: Date.now(), onResult });
        this.lastAdminSendAt = Date.now();
        this.sock.write(Buffer.concat([Buffer.from([0x94, 0xc3, bytes.length >> 8, bytes.length & 255]), bytes]));
        this.emit('sent', bytes); // z. B. eigene Texte des Panels an die Apps der Weiterleitung spiegeln
        this.log(`Gesendet: ${String(m.label || 'Paket').slice(0, 40)}`);
        await new Promise((r) => setTimeout(r, Math.min(Math.max(Number(m.gapMs) || 1500, 300), 5000)));
      }).catch((e) => this.log('Senden:', e.message));
    }
  }

  // ---- Empfang ----------------------------------------------------------------------------------------------------------
  onFrame(bytes) {
    this.st.frames++;
    this.st.lastFrameAt = Date.now();
    try {
      const m = this.FromRadio.decode(bytes);
      if (m.payloadVariant === 'logRecord') {
        // Log der Firmware über die API (Sicherheit › Debug-Log über API): für den Geräte-Log, kein Paket aus dem Funk
        this.emit('log', m.logRecord);
      } else if (m.payloadVariant === 'myInfo') {
        const num = m.myInfo.myNodeNum >>> 0;
        this.st.receiver = num;
        this.emit('myInfo', num);
      } else if (m.payloadVariant === 'queueStatus') {
        const q = m.queueStatus;
        const e = this.pending.get(q.meshPacketId >>> 0);
        if (e) {
          this.pending.delete(q.meshPacketId >>> 0);
          // 35 = ERRNO_SHOULD_RELEASE: "kein Fehler" (Paket nur lokal bzw. nicht über Funk verschickt)
          const bad = q.res && q.res !== 35;
          e.onResult(q.meshPacketId >>> 0, bad ? 'failed' : 'queued', bad ? `Warteschlange der Node: Fehler ${q.res}` : null);
        }
      }
    } catch { /* defekter Frame: die Auswertung zählt ihn */ }
    this.emit('frame', bytes);
  }

  onData(d) {
    this.rx = Buffer.concat([this.rx, d]);
    for (;;) {
      const i = this.rx.indexOf(0x94);
      if (i < 0) { this.rx = Buffer.alloc(0); return; }
      if (i > 0) this.rx = this.rx.subarray(i); // Debug-Text vor dem Startmarker verwerfen
      if (this.rx.length < 4) return;
      if (this.rx[1] !== 0xc3) { this.rx = this.rx.subarray(1); continue; }
      const len = (this.rx[2] << 8) | this.rx[3];
      if (len > 512) { this.rx = this.rx.subarray(1); continue; }
      if (this.rx.length < 4 + len) return;
      const bytes = Buffer.from(this.rx.subarray(4, 4 + len));
      this.rx = this.rx.subarray(4 + len);
      this.onFrame(bytes);
    }
  }

  connect() {
    clearTimeout(this.retryTimer);
    if (this.stopped) return;
    const s = transport.open({ kind: this.kind, host: this.host, port: this.port });
    this.sock = s;
    this.rx = Buffer.alloc(0);
    this.st.connecting = true;
    this.st.nextRetryAt = 0;
    const startedAt = Date.now();
    let wasConnected = false;
    let lastErr = null;
    s.on('connect', () => {
      wasConnected = true;
      Object.assign(this.st, { connected: true, connecting: false, connectedAt: Date.now(), lastFrameAt: Date.now(), reportFails: 0, lastError: null });
      this.log(`Verbunden mit ${this.address}, fordere Konfiguration an`);
      this.requestConfig();
      clearInterval(this.hbTimer);
      this.hbTimer = setInterval(() => this.write({ heartbeat: { nonce: nonce() } }), HEARTBEAT_MS);
      this.emit('connected');
    });
    s.on('data', (d) => this.onData(d));
    s.on('error', (e) => { lastErr = e.message; });
    s.on('close', () => {
      clearInterval(this.hbTimer);
      const dur = Math.round((Date.now() - startedAt) / 1000);
      this.st.connected = false;
      this.st.connecting = false;
      if (this.sock === s) this.sock = null;
      for (const [id, e] of this.pending) e.onResult(id, 'failed', 'Verbindung zur Node getrennt');
      this.pending.clear();
      if (this.stopped) return;
      if (wasConnected) {
        this.st.reconnects++;
        this.st.lastError = lastErr || (this.kind === 'serial' ? 'USB-Verbindung getrennt' : this.kind === 'companion' ? 'Handy getrennt' : 'Verbindung von der Node getrennt');
        this.log(`Getrennt nach ${dur} s${lastErr ? ' (' + lastErr + ')' : ''}`);
        // Lange stabil oder kurz vorher Einstellungen gesendet (Neustart der Node erwartet): gleich wieder verbinden.
        // Wiederholte kurze Verbindungen (z. B. zweiter Client) verlängern die Pause.
        // USB: kein zweiter Client möglich, Trennung heißt meist Neustart oder ausgesteckt -> höchstens 30 s warten.
        this.backoff = dur > 120 || Date.now() - this.lastAdminSendAt < 120000 ? 5000 : Math.min(this.backoff * 2, this.maxBackoff());
        this.emit('disconnected', { seconds: dur, error: lastErr });
      } else {
        this.st.lastError = lastErr || 'Node nicht erreichbar';
        this.backoff = Math.min(this.backoff * 2, this.maxBackoff());
        this.log(this.kind === 'companion' ? `Wartet auf das Handy (${this.st.lastError})` : `Verbindung fehlgeschlagen (${this.st.lastError}), nächster Versuch in ${Math.round(this.backoff / 1000)} s`);
        this.emit('error', this.st.lastError);
      }
      // Handy (Companion): nicht selbst neu versuchen. Das Handy meldet sich, sobald es wieder Netz hat, und
      // companion.js ruft dann reconnectNow() auf. Spart den Dauer-Versuch und die Log-Zeilen bei Handys ohne Netz.
      if (this.kind === 'companion') { this.st.nextRetryAt = 0; return; }
      this.st.nextRetryAt = Date.now() + this.backoff;
      this.retryTimer = setTimeout(() => this.connect(), this.backoff);
    });
  }

  // USB: höchstens 30 s; Handy (Companion): meldet sich selbst, wenn es wieder da ist (reconnectNow), daher 60 s
  maxBackoff() { return this.kind === 'serial' ? 30000 : this.kind === 'companion' ? 60000 : 300000; }

  // Sofort neu verbinden (z. B. Knopf in der Oberfläche)
  reconnectNow() {
    this.backoff = 5000;
    if (this.sock) {
      this.sock.destroy(new Error('Neu verbinden'));
      // Handy: kein geplanter neuer Versuch nach dem Trennen (siehe connect), daher gleich selbst verbinden
      if (this.kind === 'companion' && !this.stopped) setImmediate(() => { if (!this.sock && !this.stopped) this.connect(); });
    } else this.connect();
  }

  // ---- Zustand: offene Sendungen ohne Rückmeldung, optionaler HTTP-Bericht (nur ESP32-Firmware), hängende Verbindung ----
  async status() {
    for (const [id, e] of this.pending) {
      if (Date.now() - e.at > 20000) { this.pending.delete(id); e.onResult(id, 'unknown', 'keine Rückmeldung der Node'); }
    }
    let report = null, reportError = null;
    if (this.kind === 'tcp') try {
      const r = await httpGet(`http://${this.host}:${REPORT_PORT}/json/report`, 6000);
      if (r.status === 200) report = JSON.parse(r.body.toString()).data || null;
      else reportError = `HTTP ${r.status}`;
    } catch (e) { reportError = e.message; }
    if (report) this.st.reportEverOk = true;
    this.st.reportFails = report ? 0 : this.st.reportFails + 1;
    const silent = Date.now() - this.st.lastFrameAt;
    if (this.st.connected && this.sock && ((this.st.reportEverOk && this.st.reportFails >= 3 && silent > STALE_MS) || silent > STALE_NO_REPORT_MS)) {
      this.log('Node antwortet nicht mehr, Verbindung wird neu aufgebaut');
      this.st.reportFails = 0;
      this.sock.destroy(new Error('Node antwortet nicht mehr'));
    }
    this.emit('status', { report, reportError: this.st.reportEverOk ? reportError : null, link: this.snapshot() });
  }
}

function httpGet(urlStr, timeout) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { timeout }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > 256 * 1024) req.destroy(new Error('zu groß')); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung')));
    req.on('error', reject);
  });
}

module.exports = { NodeLink };
