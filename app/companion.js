// Companion-App: Ein Handy, das per Bluetooth mit einer Node verbunden ist, leitet deren Datenstrom über einen
// WebSocket an Mesh Control weiter. Für Mesh Control ist das eine Verbindung wie TCP oder USB (Art "companion"):
// Die App schickt die gerahmten Bytes der Stream-API (0x94 0xC3, Länge, FromRadio) als Binärnachrichten, Mesh Control
// schickt ToRadio genauso zurück. Was davon die App an die Node durchlässt (z. B. Einstellungen nur mit Freigabe),
// entscheidet die App.
//
// Kopplung: Je Handy ein zufälliges Token (nur der SHA-256-Hash liegt in app_companions), ausgegeben einmalig als
// QR-Code. Die Verbindung in app_connections hat host = "phone-<id>"; wird sie gelöscht, gilt das Token nicht mehr.
//
// Bindung (app_companion_nodes): Ein Handy darf nur freigegebene Nodes einspeisen. Die erste Node nach der Kopplung wird
// automatisch freigegeben, jede weitere wartet auf Freigabe im Panel (sonst könnte ein weitergegebenes Token Daten
// unter beliebigen Node-Nummern einspeisen).
//
// Schnittstelle (docs/companion-protocol.md): Die App nennt beim Verbinden ihre Protokollversion im Header
// X-MeshControl-Protocol (fehlt sie: 1), der Server antwortet mit { type: 'hello' }. Zu alte Apps bekommen HTTP 426.
// Rechte je Handy (access): data = nur Daten liefern, send = Nachrichten senden, manage = auch Einstellungen der Node
// ändern. Es gilt die kleinere Stufe aus Mesh Control (access) und App (app_access, von der App gemeldet).
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const PATH = '/api/companion/ws';
const PROTOCOL = 2;     // Version dieser Schnittstelle; erhöhen, wenn sich ihre Bedeutung ändert
const MIN_PROTOCOL = 1; // älteste App, die noch bedient wird
const ACCESS = ['data', 'send', 'manage'];
const ACK_MS = 1000;    // Empfang höchstens so oft bestätigen
const EARLY_MAX = 500;  // Nachrichten, die vor dem Öffnen des Datenstroms ankommen, so viele aufheben
const rank = (a) => ACCESS.indexOf(a);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const keyOf = (id) => `phone-${id}`;
const KEY_RE = /^phone-(\d{1,9})$/;

const nodeId = (num) => `!${(Number(num) >>> 0).toString(16).padStart(8, '0')}`;

function createCompanion({ adminPool, root, version = '', log, onPhone = () => {}, notify = () => {}, claim = async () => {} }) {
  // maxPayload: ein Frame hat höchstens 4 + 512 Byte; etwas Luft für mehrere Frames in einer Nachricht
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  const phones = new Map(); // host ("phone-<id>") -> { ws, stream, ip, since, num, access, appAccess, protocol }
  const ToRadio = root.lookupType('meshtastic.ToRadio');

  async function init() {
    await adminPool.query(`CREATE TABLE IF NOT EXISTS app_companions (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      token_hash  TEXT NOT NULL UNIQUE,
      created     TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen   TIMESTAMPTZ,
      last_ip     TEXT
    )`);
    await adminPool.query(`CREATE TABLE IF NOT EXISTS app_companion_nodes (
      companion_id INT NOT NULL REFERENCES app_companions(id) ON DELETE CASCADE,
      node_num     BIGINT NOT NULL,
      status       TEXT NOT NULL CHECK (status IN ('allowed', 'pending', 'denied')),
      first_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided      TIMESTAMPTZ,
      PRIMARY KEY (companion_id, node_num)
    )`);
    // v0.11: Rechte und Version je Handy. Vor v0.11 gekoppelte Handys behalten "manage" (bisher entschied nur die App)
    await adminPool.query(`ALTER TABLE app_companions
      ADD COLUMN IF NOT EXISTS access TEXT NOT NULL DEFAULT 'manage' CHECK (access IN ('data', 'send', 'manage')),
      ADD COLUMN IF NOT EXISTS app_access TEXT,
      ADD COLUMN IF NOT EXISTS app_version TEXT,
      ADD COLUMN IF NOT EXISTS protocol INT,
      ADD COLUMN IF NOT EXISTS owner_id INT REFERENCES app_users(id) ON DELETE SET NULL`); // Besitzer für die erste Node (users.js)
  }

  // Hinweis an die App (wird dort im Zustand angezeigt); Binärdaten bleiben dem Datenstrom vorbehalten
  // code: für die Übersetzung in der App, status: fertiger Text (Apps mit Protokoll 1 kennen nur diesen)
  function tell(p, msg) { if (p && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg)); }
  function notice(host, code, node, status) { tell(phones.get(host), { type: 'notice', code, node, status }); }

  // Warum das Handy etwas nicht darf (null = erlaubt). need: send | manage | remote (Fernverwaltung anderer Nodes)
  function blocked(p, need) {
    if (need === 'remote') return 'Andere Nodes lassen sich über ein Handy nicht verwalten.';
    if (rank(p.access) < rank(need)) {
      return need === 'send' ? 'Mesh Control darf über dieses Handy nur Daten empfangen. Ändern unter Berechtigungen.'
        : 'Einstellungen dürfen über dieses Handy nicht geändert werden. Ändern unter Berechtigungen.';
    }
    if (p.appAccess && rank(p.appAccess) < rank(need)) {
      return need === 'send' ? 'Das Senden ist in der App auf dem Handy nicht freigegeben.' : 'Das Ändern von Einstellungen ist in der App auf dem Handy nicht freigegeben.';
    }
    return null;
  }
  // Dasselbe für ein fertiges ToRadio-Paket: letzte Prüfung vor dem Senden, auch für die Weiterleitung (relay.js)
  function refusal(p, bytes) {
    let m;
    try { m = ToRadio.decode(bytes); } catch { return 'ungültiges Paket'; }
    if (['wantConfigId', 'heartbeat', 'disconnect'].includes(m.payloadVariant)) return null;
    if (m.payloadVariant !== 'packet') return 'Dieser Befehl geht nicht über ein Handy.';
    const d = m.packet.decoded;
    if (!d) return blocked(p, 'manage'); // verschlüsselt: Inhalt unbekannt, könnte eine Admin-Nachricht sein
    if (d.portnum !== 6) return blocked(p, 'send');
    return p.num != null && (m.packet.to >>> 0) !== p.num ? blocked(p, 'remote') : blocked(p, 'manage');
  }

  // Darf dieses Handy diese Node einspeisen? (aus manager.js, sobald die Node ihre Nummer meldet)
  async function allowNode(host, num, phoneName) {
    const m = KEY_RE.exec(host || '');
    if (!m) return true;
    const id = Number(m[1]);
    const ph = phones.get(host);
    if (ph) ph.num = num >>> 0;
    const cur = (await adminPool.query('SELECT status FROM app_companion_nodes WHERE companion_id = $1 AND node_num = $2', [id, num])).rows[0];
    if (cur?.status === 'allowed') { notice(host, null, null, null); return true; }
    if (!cur) {
      const any = (await adminPool.query("SELECT 1 FROM app_companion_nodes WHERE companion_id = $1 AND status = 'allowed' LIMIT 1", [id])).rows[0];
      if (!any) {
        // erste Node nach der Kopplung: gehört zu diesem Handy
        await adminPool.query("INSERT INTO app_companion_nodes (companion_id, node_num, status, decided) VALUES ($1, $2, 'allowed', now()) ON CONFLICT DO NOTHING", [id, num]);
        const owner = (await adminPool.query('SELECT owner_id FROM app_companions WHERE id = $1', [id])).rows[0]?.owner_id;
        if (owner != null) await claim(num, owner);
        log(`Companion: Node ${nodeId(num)} an Handy „${phoneName}“ gebunden`);
        return true;
      }
      await adminPool.query("INSERT INTO app_companion_nodes (companion_id, node_num, status) VALUES ($1, $2, 'pending') ON CONFLICT DO NOTHING", [id, num]);
      log(`Companion: Handy „${phoneName}“ möchte Node ${nodeId(num)} verbinden (wartet auf Freigabe)`);
      notify({ title: 'Neue Node an einem Handy', body: `Handy „${phoneName}“ möchte die Node ${nodeId(num)} verbinden. Freigeben unter Verbindung › Gespeicherte Nodes.` });
    }
    const denied = cur?.status === 'denied';
    notice(host, denied ? 'node_denied' : 'node_pending', nodeId(num), denied ? `Node ${nodeId(num)} wurde in Mesh Control abgelehnt` : `Node ${nodeId(num)} wartet auf Freigabe in Mesh Control`);
    return false;
  }

  // Freigabe im Panel: allow | deny | remove
  async function decide(host, num, action) {
    const m = KEY_RE.exec(host || '');
    if (!m || !Number.isInteger(num) || num <= 0 || num > 0xffffffff) return false;
    const id = Number(m[1]);
    if (action === 'remove') await adminPool.query('DELETE FROM app_companion_nodes WHERE companion_id = $1 AND node_num = $2', [id, num]);
    else if (action === 'allow' || action === 'deny') {
      await adminPool.query(`INSERT INTO app_companion_nodes (companion_id, node_num, status, decided) VALUES ($1, $2, $3, now())
        ON CONFLICT (companion_id, node_num) DO UPDATE SET status = EXCLUDED.status, decided = now()`, [id, num, action === 'allow' ? 'allowed' : 'denied']);
    } else return false;
    return true;
  }

  // Neues Handy koppeln: Eintrag + Token; die Verbindung legt der Aufrufer an (host = keyOf(id))
  async function pair(name, access = 'data', ownerId = null) {
    const token = crypto.randomBytes(32).toString('base64url');
    const { rows } = await adminPool.query('INSERT INTO app_companions (name, token_hash, access, owner_id) VALUES ($1, $2, $3, $4) RETURNING id', [String(name).slice(0, 60), sha256(token), access, ownerId]);
    return { id: rows[0].id, host: keyOf(rows[0].id), token };
  }
  // Recht des Handys ändern; gilt sofort, auch für eine laufende Verbindung
  async function setAccess(host, access) {
    const m = KEY_RE.exec(host || '');
    if (!m || !ACCESS.includes(access)) return false;
    const r = await adminPool.query('UPDATE app_companions SET access = $2 WHERE id = $1', [Number(m[1]), access]);
    const p = phones.get(host);
    if (p) { p.access = access; if (p.protocol >= 2) tell(p, { type: 'access', access }); }
    return r.rowCount > 0;
  }
  async function accessOf(host) {
    const m = KEY_RE.exec(host || '');
    return m ? (await adminPool.query('SELECT access FROM app_companions WHERE id = $1', [Number(m[1])])).rows[0]?.access || null : null;
  }
  // Token erneuern (z. B. Handy verloren): altes gilt sofort nicht mehr, laufende Verbindung wird getrennt
  async function renew(host) {
    const m = KEY_RE.exec(host || '');
    if (!m) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    const r = await adminPool.query('UPDATE app_companions SET token_hash = $2 WHERE id = $1 RETURNING id', [Number(m[1]), sha256(token)]);
    if (!r.rows[0]) return null;
    kick(host, 'Token erneuert');
    return token;
  }
  async function forget(host) {
    const m = KEY_RE.exec(host || '');
    if (!m) return;
    await adminPool.query('DELETE FROM app_companions WHERE id = $1', [Number(m[1])]);
    kick(host, 'Kopplung entfernt');
  }
  function kick(host, why) { const p = phones.get(host); if (p) { p.ws.close(4001, why); } }

  // Gültiges Token → Handy, nur solange die zugehörige Verbindung existiert
  async function byToken(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const { rows } = await adminPool.query(`SELECT c.id, c.name, c.access, a.id AS conn_id FROM app_companions c
      JOIN app_connections a ON a.kind = 'companion' AND a.host = 'phone-' || c.id WHERE c.token_hash = $1`, [sha256(token)]);
    return rows[0] || null;
  }

  // HTTP-Upgrade auf WebSocket (aus server.js, nachdem Herkunft und HTTPS geprüft sind)
  async function upgrade(req, socket, head, ip) {
    const deny = (code, text, extra = '') => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* weg */ } };
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const dev = await byToken(token).catch(() => null);
    if (!dev) { log(`Companion: Verbindung mit ungültigem Token abgelehnt (von ${ip})`); return deny(401, 'Unauthorized'); }
    const pv = String(req.headers['x-meshcontrol-protocol'] ?? '1');
    const protocol = /^\d{1,4}$/.test(pv) ? Number(pv) : 0;
    const appVersion = String(req.headers['x-meshcontrol-app'] || '').replace(/[^\w.+() -]/g, '').slice(0, 40) || null;
    // app_access: gilt erst wieder, wenn die App ihre Stufe meldet (Apps mit Protokoll 1 melden keine)
    await adminPool.query('UPDATE app_companions SET app_version = $2, protocol = $3, app_access = NULL WHERE id = $1', [dev.id, appVersion, protocol]);
    if (protocol < MIN_PROTOCOL) {
      log(`Companion: App auf „${dev.name}“ ist zu alt (Protokoll ${protocol}, nötig ${MIN_PROTOCOL})`);
      return deny(426, 'Upgrade Required', `X-MeshControl-Protocol: ${PROTOCOL}\r\nX-MeshControl-Min-Protocol: ${MIN_PROTOCOL}\r\n`);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const host = keyOf(dev.id);
      const old = phones.get(host);
      if (old) old.ws.close(4000, 'Neue Verbindung desselben Handys');
      const p = { ws, stream: null, ip, since: Date.now(), num: null, access: dev.access, appAccess: null, protocol, early: [], received: 0, ackTimer: null, ackOff: protocol < 2 };
      phones.set(host, p);
      tell(p, { type: 'hello', protocol: PROTOCOL, minProtocol: MIN_PROTOCOL, version, access: p.access });
      adminPool.query('UPDATE app_companions SET last_seen = now(), last_ip = $2 WHERE id = $1', [dev.id, ip.slice(0, 64)]).catch(() => {});
      log(`Companion: Handy „${dev.name}“ verbunden (von ${ip})`);
      ws.on('message', (data, isBinary) => {
        if (!isBinary) { control(dev, p, data); return; }
        const buf = Buffer.isBuffer(data) ? data : Buffer.concat([].concat(data));
        if (p.stream) take(p, buf);
        else if (p.early.length < EARLY_MAX) p.early.push(buf);
        else p.ackOff = true; // geht verloren: ab hier nichts mehr bestätigen, die App liefert es später nach
      });
      // Lebenszeichen: tote Verbindungen (Handy ohne Netz) nach spätestens ~1 Minute erkennen
      let alive = true;
      ws.on('pong', () => { alive = true; });
      const ping = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; try { ws.ping(); } catch { /* weg */ } }, 30000);
      ws.on('close', (code, reason) => {
        clearInterval(ping);
        clearTimeout(p.ackTimer);
        if (phones.get(host) === p) phones.delete(host);
        log(`Companion: Handy „${dev.name}“ getrennt (${code}${reason?.length ? ' ' + reason : ''})`);
        const s = p.stream; p.stream = null;
        if (s) { s.emit('error', new Error('Handy getrennt')); s.finish(); }
      });
      ws.on('error', () => {});
      onPhone(dev.conn_id);
    });
  }

  // Nachricht der App verarbeiten und den Empfang bestätigen: { type: 'ack', n } = so viele Binärnachrichten dieser
  // Verbindung sind angekommen. Was die App nicht bestätigt bekommt, schickt sie nach dem Neuverbinden noch einmal;
  // doppelte Pakete verwirft store.js (UNIQUE from_num, packet_id, port).
  function take(p, buf) {
    p.stream.emit('data', buf);
    if (p.ackOff) return;
    p.received++;
    p.ackTimer ||= setTimeout(() => { p.ackTimer = null; tell(p, { type: 'ack', n: p.received }); }, ACK_MS);
  }

  // Steuernachricht der App: { type: 'state', access }. Unbekanntes wird übergangen (neuere Apps dürfen mehr schicken)
  function control(dev, p, data) {
    if (data.length > 2048) return;
    let m;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m?.type !== 'state' || !ACCESS.includes(m.access) || m.access === p.appAccess) return;
    p.appAccess = m.access;
    log(`Companion: Handy „${dev.name}“ erlaubt: ${m.access}`);
    if (phones.get(keyOf(dev.id)) === p) adminPool.query('UPDATE app_companions SET app_access = $2 WHERE id = $1', [dev.id, m.access]).catch(() => {});
  }

  // Datenstrom für connection.js (wie net.Socket: connect, data, error, close, write, destroy)
  function open(host) {
    const t = new EventEmitter();
    let closed = false;
    t.destroyed = false;
    t.finish = () => { if (closed) return; closed = true; t.destroyed = true; t.emit('close'); };
    const p = phones.get(host);
    // buf ist immer genau ein gerahmtes ToRadio-Paket (connection.js)
    t.write = (buf) => { if (!closed && p && p.stream === t && p.ws.readyState === 1 && !refusal(p, buf.subarray(4))) p.ws.send(buf, { binary: true }); };
    t.refusal = (bytes) => (p ? refusal(p, bytes) : null);
    t.blocked = (need) => (p ? blocked(p, need) : null);
    t.destroy = (err) => {
      if (closed) return;
      if (err) t.emit('error', err);
      if (p && p.stream === t) p.stream = null; // der WebSocket bleibt offen, ein neues open() hängt sich wieder an
      t.finish();
    };
    setImmediate(() => {
      if (!p || p.ws.readyState !== 1) { t.emit('error', new Error('Handy nicht verbunden')); t.finish(); return; }
      if (p.stream && p.stream !== t) p.stream.destroy(new Error('Ersetzt'));
      p.stream = t;
      t.emit('connect');
      for (const buf of p.early.splice(0)) if (p.stream === t) take(p, buf);
    });
    return t;
  }

  const state = (host) => { const p = phones.get(host); return p ? { online: true, ip: p.ip, since: p.since } : { online: false }; };
  async function list() {
    const { rows } = await adminPool.query('SELECT id, name, created, last_seen, last_ip, access, app_access, app_version, protocol FROM app_companions ORDER BY id');
    const nodes = (await adminPool.query('SELECT companion_id, node_num, status, first_seen, decided FROM app_companion_nodes ORDER BY first_seen')).rows;
    return rows.map((r) => ({ ...r, outdated: r.protocol != null && r.protocol < PROTOCOL, tooOld: r.protocol != null && r.protocol < MIN_PROTOCOL, host: keyOf(r.id), ...state(keyOf(r.id)),
      nodes: nodes.filter((n) => n.companion_id === r.id).map((n) => ({ num: Number(n.node_num), id: nodeId(n.node_num), status: n.status, firstSeen: n.first_seen, decided: n.decided })) }));
  }
  const close = () => { for (const p of phones.values()) p.ws.close(1001, 'Server beendet'); };

  return { PATH, ACCESS, init, pair, setAccess, accessOf, renew, forget, upgrade, open, state, list, close, allowNode, decide, isKey: (h) => KEY_RE.test(h || '') };
}

module.exports = { createCompanion, KEY_RE };
