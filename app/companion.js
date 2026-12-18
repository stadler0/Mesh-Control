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
// unter beliebigen Node-Nummern einspeisen). Steuernachrichten an die App gehen als JSON-Text ({ status }).
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const PATH = '/api/companion/ws';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const keyOf = (id) => `phone-${id}`;
const KEY_RE = /^phone-(\d{1,9})$/;

const nodeId = (num) => `!${(Number(num) >>> 0).toString(16).padStart(8, '0')}`;

function createCompanion({ adminPool, log, onPhone = () => {}, notify = () => {} }) {
  // maxPayload: ein Frame hat höchstens 4 + 512 Byte; etwas Luft für mehrere Frames in einer Nachricht
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  const phones = new Map(); // host ("phone-<id>") -> { ws, stream, ip, since }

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
  }

  // Hinweis an die App (wird dort im Zustand angezeigt); Binärdaten bleiben dem Datenstrom vorbehalten
  function notice(host, status) {
    const p = phones.get(host);
    if (p && p.ws.readyState === 1) p.ws.send(JSON.stringify({ status }));
  }

  // Darf dieses Handy diese Node einspeisen? (aus manager.js, sobald die Node ihre Nummer meldet)
  async function allowNode(host, num, phoneName) {
    const m = KEY_RE.exec(host || '');
    if (!m) return true;
    const id = Number(m[1]);
    const cur = (await adminPool.query('SELECT status FROM app_companion_nodes WHERE companion_id = $1 AND node_num = $2', [id, num])).rows[0];
    if (cur?.status === 'allowed') { notice(host, null); return true; }
    if (!cur) {
      const any = (await adminPool.query("SELECT 1 FROM app_companion_nodes WHERE companion_id = $1 AND status = 'allowed' LIMIT 1", [id])).rows[0];
      if (!any) {
        // erste Node nach der Kopplung: gehört zu diesem Handy
        await adminPool.query("INSERT INTO app_companion_nodes (companion_id, node_num, status, decided) VALUES ($1, $2, 'allowed', now()) ON CONFLICT DO NOTHING", [id, num]);
        log(`Companion: Node ${nodeId(num)} an Handy „${phoneName}“ gebunden`);
        return true;
      }
      await adminPool.query("INSERT INTO app_companion_nodes (companion_id, node_num, status) VALUES ($1, $2, 'pending') ON CONFLICT DO NOTHING", [id, num]);
      log(`Companion: Handy „${phoneName}“ möchte Node ${nodeId(num)} verbinden (wartet auf Freigabe)`);
      notify({ title: 'Neue Node an einem Handy', body: `Handy „${phoneName}“ möchte die Node ${nodeId(num)} verbinden. Freigeben unter Verbindung › Gespeicherte Nodes.` });
    }
    notice(host, cur?.status === 'denied' ? `Node ${nodeId(num)} wurde in Mesh Control abgelehnt` : `Node ${nodeId(num)} wartet auf Freigabe in Mesh Control`);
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
  async function pair(name) {
    const token = crypto.randomBytes(32).toString('base64url');
    const { rows } = await adminPool.query('INSERT INTO app_companions (name, token_hash) VALUES ($1, $2) RETURNING id', [String(name).slice(0, 60), sha256(token)]);
    return { id: rows[0].id, host: keyOf(rows[0].id), token };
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
    const { rows } = await adminPool.query(`SELECT c.id, c.name, a.id AS conn_id FROM app_companions c
      JOIN app_connections a ON a.kind = 'companion' AND a.host = 'phone-' || c.id WHERE c.token_hash = $1`, [sha256(token)]);
    return rows[0] || null;
  }

  // HTTP-Upgrade auf WebSocket (aus server.js, nachdem Herkunft und HTTPS geprüft sind)
  async function upgrade(req, socket, head, ip) {
    const deny = (code, text) => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* weg */ } };
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const dev = await byToken(token).catch(() => null);
    if (!dev) { log(`Companion: Verbindung mit ungültigem Token abgelehnt (von ${ip})`); return deny(401, 'Unauthorized'); }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const host = keyOf(dev.id);
      const old = phones.get(host);
      if (old) old.ws.close(4000, 'Neue Verbindung desselben Handys');
      const p = { ws, stream: null, ip, since: Date.now() };
      phones.set(host, p);
      adminPool.query('UPDATE app_companions SET last_seen = now(), last_ip = $2 WHERE id = $1', [dev.id, ip.slice(0, 64)]).catch(() => {});
      log(`Companion: Handy „${dev.name}“ verbunden (von ${ip})`);
      ws.on('message', (data, isBinary) => {
        if (!isBinary) return; // Steuernachrichten sind für später vorgesehen
        if (p.stream) p.stream.emit('data', Buffer.isBuffer(data) ? data : Buffer.concat([].concat(data)));
      });
      // Lebenszeichen: tote Verbindungen (Handy ohne Netz) nach spätestens ~1 Minute erkennen
      let alive = true;
      ws.on('pong', () => { alive = true; });
      const ping = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; try { ws.ping(); } catch { /* weg */ } }, 30000);
      ws.on('close', (code, reason) => {
        clearInterval(ping);
        if (phones.get(host) === p) phones.delete(host);
        log(`Companion: Handy „${dev.name}“ getrennt (${code}${reason?.length ? ' ' + reason : ''})`);
        const s = p.stream; p.stream = null;
        if (s) { s.emit('error', new Error('Handy getrennt')); s.finish(); }
      });
      ws.on('error', () => {});
      onPhone(dev.conn_id);
    });
  }

  // Datenstrom für connection.js (wie net.Socket: connect, data, error, close, write, destroy)
  function open(host) {
    const t = new EventEmitter();
    let closed = false;
    t.destroyed = false;
    t.finish = () => { if (closed) return; closed = true; t.destroyed = true; t.emit('close'); };
    const p = phones.get(host);
    t.write = (buf) => { if (!closed && p && p.stream === t && p.ws.readyState === 1) p.ws.send(buf, { binary: true }); };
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
    });
    return t;
  }

  const state = (host) => { const p = phones.get(host); return p ? { online: true, ip: p.ip, since: p.since } : { online: false }; };
  async function list() {
    const { rows } = await adminPool.query('SELECT id, name, created, last_seen, last_ip FROM app_companions ORDER BY id');
    const nodes = (await adminPool.query('SELECT companion_id, node_num, status, first_seen, decided FROM app_companion_nodes ORDER BY first_seen')).rows;
    return rows.map((r) => ({ ...r, host: keyOf(r.id), ...state(keyOf(r.id)),
      nodes: nodes.filter((n) => n.companion_id === r.id).map((n) => ({ num: Number(n.node_num), id: nodeId(n.node_num), status: n.status, firstSeen: n.first_seen, decided: n.decided })) }));
  }
  const close = () => { for (const p of phones.values()) p.ws.close(1001, 'Server beendet'); };

  return { PATH, init, pair, renew, forget, upgrade, open, state, list, close, allowNode, decide, isKey: (h) => KEY_RE.test(h || '') };
}

module.exports = { createCompanion, KEY_RE };
