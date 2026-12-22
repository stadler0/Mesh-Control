// Verbindungsverwaltung: gespeicherte Nodes und die gerade verbundenen (mehrere gleichzeitig möglich).
// Je verbundener Node ein "Slot": Verbindung per TCP oder USB/Seriell (connection.js) -> die Node meldet myInfo (ihre Nummer) -> Sitzung für diese
// Nummer (eigenes Datenbank-Schema, session.js) -> alle Frames gehen in die Sitzung. Frames vor myInfo werden kurz gepuffert.
// Eine der verbundenen Nodes ist die "Haupt-Node": über sie laufen die Weiterleitung für die Handy-App und geplante Nachrichten,
// und die Oberfläche zeigt sie, solange man keine andere auswählt.
'use strict';

const net = require('net');
const { NodeLink } = require('./connection.js');
const { createSession } = require('./session.js');
const transport = require('./transport.js');

const nodeId = (num) => `!${(num >>> 0).toString(16).padStart(8, '0')}`;
const MAX_ACTIVE = Number(process.env.MAX_CONNECTIONS || 8);
// Handys (Companion-App) zählen nicht zu MAX_CONNECTIONS: Sie sind meist nur zeitweise online und kosten offline nichts
const MAX_COMPANION = Number(process.env.COMPANION_MAX || 20);
const isPhone = (r) => r?.kind === 'companion';
const httpErr = (status, message) => Object.assign(new Error(message), { status });
// Anzeige der Adresse: TCP "host:port", USB der Gerätepfad
const addrOf = (r) => (r.kind === 'serial' || r.kind === 'companion' ? r.host : `${r.host}:${r.port}`);

function createManager({ adminPool, dbUrl, root, log, hooks = {} }) {
  // hooks: frame(bytes) für die Weiterleitung (nur Haupt-Node), linkDown() (nur Haupt-Node), texts(list, session) für
  // Benachrichtigungen und Automatisierung (alle Nodes), primaryChanged() (Weiterleitung trennt die Apps)
  const slots = new Map(); // Verbindungs-ID -> { row, link, session, opening, early, error }
  let primaryPref = null;  // gewünschte Haupt-Node (app_settings 'primary_conn')

  const ready = (s) => (s?.session && !s.opening ? s.session : null);
  const sortedSlots = () => [...slots.values()].sort((a, b) => a.row.id - b.row.id);

  // Haupt-Node: die gewählte, solange sie verbunden ist; sonst die erste mit Datenablage, sonst die erste überhaupt
  function primarySlot() {
    if (primaryPref != null && slots.has(primaryPref)) return slots.get(primaryPref);
    const list = sortedSlots();
    return list.find((s) => ready(s)) || list[0] || null;
  }
  const isPrimary = (s) => !!s && primarySlot() === s;
  // Wechsel der Haupt-Node erkennen (auch "von selbst": die gewählte verbindet sich wieder, eine frühere wird bereit) und melden:
  // Die Weiterleitung trennt dann die Apps, sonst bekämen sie plötzlich Frames einer anderen Node
  let lastPrimary = null;
  function notePrimary() {
    const p = primarySlot();
    if (p === lastPrimary) return;
    const had = lastPrimary;
    lastPrimary = p;
    if (had) { hooks.linkDown?.(); hooks.primaryChanged?.(); }
  }

  // Slot für eine Anfrage: gewünschte Verbindung (aus der Oberfläche), sonst die Haupt-Node
  function slotFor(id) {
    const n = Number(id);
    if (id != null && id !== '' && Number.isInteger(n) && slots.has(n)) return slots.get(n);
    return primarySlot();
  }

  function slotState(s) {
    if (!s) return { active: null, link: null, session: null, opening: false, error: null };
    const snap = s.link ? s.link.snapshot() : null;
    const sess = ready(s);
    return {
      active: { id: s.row.id, name: s.row.name, kind: s.row.kind || 'tcp', host: s.row.host, port: s.row.port, address: addrOf(s.row) },
      link: snap,
      session: sess ? { num: sess.num, id: nodeId(sess.num), name: sess.core.nodeName(sess.num), short: sess.core.nodes.get(sess.num)?.shortName || null } : null,
      opening: !!s.opening,
      error: s.error,
    };
  }

  // Kurzfassung aller verbundenen Nodes (Auswahl im Kopf der Oberfläche)
  function summary() {
    const p = primarySlot();
    return sortedSlots().map((s) => {
      const st = slotState(s);
      return { id: s.row.id, name: s.row.name, kind: s.row.kind || 'tcp', host: s.row.host, port: s.row.port, address: addrOf(s.row), nodeNum: s.row.node_num == null ? null : Number(s.row.node_num), primary: s === p, connected: !!st.link?.connected,
        connecting: !!st.link?.connecting, session: st.session, opening: st.opening, error: st.error, link: st.link };
    });
  }

  // Zustand für die Oberfläche: die gewünschte (oder Haupt-)Verbindung, dazu alle verbundenen
  function state(id) {
    const s = slotFor(id);
    return { ...slotState(s), primary: primarySlot()?.row.id ?? null, connections: summary(), maxActive: MAX_ACTIVE, maxCompanion: MAX_COMPANION };
  }

  async function list() {
    const { rows } = await adminPool.query('SELECT id, name, kind, host, port, active, node_num, node_name, last_seen FROM app_connections ORDER BY id');
    const p = primarySlot();
    return rows.map((r) => {
      const s = slots.get(r.id);
      return {
        ...r, address: addrOf(r), node_num: r.node_num == null ? null : Number(r.node_num), node_id: r.node_num == null ? null : nodeId(Number(r.node_num)),
        active: !!s, primary: !!s && s === p, connected: !!s?.link?.snapshot().connected, ready: !!ready(s),
      };
    });
  }

  // ---- Prüfen der Eingaben -------------------------------------------------------------------------------------------------
  const HOST_RE = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/;
  function checkInput({ name, kind, host, port, pairing }) {
    // Companion-App: nur über die Kopplung angelegt (host = "phone-<id>", siehe companion.js), nicht über die API
    if (kind === 'companion') {
      host = String(host || '');
      if (pairing !== true || !/^phone-\d{1,9}$/.test(host)) throw httpErr(400, 'Handys werden über „Handy koppeln“ hinzugefügt.');
      return { name: String(name || '').trim().slice(0, 60) || 'Handy', kind: 'companion', host, port: 0 };
    }
    if (kind === 'serial') {
      const p = transport.checkSerialPath(host);
      if (!p) throw httpErr(400, process.platform === 'win32' ? 'Bitte eine serielle Schnittstelle wie COM3 angeben.' : 'Bitte den Pfad des Geräts angeben, z. B. /dev/ttyACM0.');
      const baud = port === undefined || port === '' || port === null ? transport.DEFAULT_BAUD : Number(port);
      if (!transport.BAUDS.includes(baud)) throw httpErr(400, 'Ungültige Baudrate.');
      const st = transport.serialState(p);
      if (st === 'notserial') throw httpErr(400, `${p} ist keine serielle Schnittstelle.`);
      if (st !== 'ok') throw httpErr(400, `${p} gibt es hier nicht. Ist das Gerät eingesteckt und (in Docker) unter devices: durchgereicht?`);
      return { name: String(name || '').trim().slice(0, 60) || p.split(/[\\/]/).pop(), kind: 'serial', host: p, port: baud };
    }
    host = String(host || '').trim();
    if (!host || !(net.isIP(host) || HOST_RE.test(host))) throw httpErr(400, 'Bitte eine gültige IP-Adresse oder einen Hostnamen angeben.');
    port = port === undefined || port === '' || port === null ? 4403 : Number(port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpErr(400, 'Ungültiger Port.');
    name = String(name || '').trim().slice(0, 60) || host;
    return { name, kind: 'tcp', host, port };
  }
  // Gleiche Adresse: TCP Host + Port, USB dasselbe Gerät (auch unter anderem Namen, z. B. by-id-Link und ttyACM0)
  const sameAddr = (a, b) => {
    if ((a.kind || 'tcp') !== (b.kind || 'tcp')) return false;
    if (a.kind === 'serial') return transport.realDevice(a.host) === transport.realDevice(b.host);
    if (a.kind === 'companion') return a.host === b.host;
    return a.host.toLowerCase().replace(/\.$/, '') === b.host.toLowerCase().replace(/\.$/, '') && Number(a.port) === Number(b.port);
  };

  async function add(input) {
    const c = checkInput(input);
    const { rows } = await adminPool.query('INSERT INTO app_connections (name, kind, host, port) VALUES ($1,$2,$3,$4) RETURNING *', [c.name, c.kind, c.host, c.port]);
    return rows[0];
  }

  async function update(id, input) {
    const c = checkInput(input);
    for (const s of slots.values()) if (s.row.id !== id && sameAddr(s.row, c)) throw httpErr(409, `Diese Adresse ist bereits als „${s.row.name}“ verbunden.`);
    const { rows } = await adminPool.query('UPDATE app_connections SET name = $2, kind = $3, host = $4, port = $5 WHERE id = $1 RETURNING *', [id, c.name, c.kind, c.host, c.port]);
    if (!rows[0]) throw httpErr(404, 'Verbindung nicht gefunden');
    const s = slots.get(id);
    if (s) {
      if (sameAddr(s.row, rows[0]) && Number(s.row.port) === Number(rows[0].port)) s.row = rows[0]; // nur der Name geändert: Verbindung bleibt stehen
      else await activate(id);
    }
    return rows[0];
  }

  async function remove(id) {
    if (slots.has(id)) await disconnect(id);
    await adminPool.query('DELETE FROM app_connections WHERE id = $1', [id]);
    if (primaryPref === id) await setPrimary(null);
    return { ok: true };
  }

  // ---- Verbinden / Trennen -----------------------------------------------------------------------------------------------
  async function stopSlot(s, reason) {
    const sess = s.session;
    if (sess) await adminPool.query('UPDATE app_connections SET node_name = $2, last_seen = now() WHERE id = $1', [s.row.id, sess.core.nodeName(sess.num)]).catch(() => {});
    slots.delete(s.row.id);
    s.stopped = true;
    notePrimary();
    if (s.link) await s.link.stop();
    if (sess) await sess.close(reason);
    s.session = null; s.early = [];
  }

  async function activate(id) {
    const { rows } = await adminPool.query('SELECT * FROM app_connections WHERE id = $1', [id]);
    if (!rows[0]) throw httpErr(404, 'Verbindung nicht gefunden');
    const old = slots.get(id);
    if (old) await stopSlot(old, 'switch');
    const check = () => {
      if (slots.has(id)) throw httpErr(409, 'Diese Verbindung wird gerade schon aufgebaut.');
      for (const s of slots.values()) if (sameAddr(s.row, rows[0])) throw httpErr(409, `Diese Adresse ist bereits als „${s.row.name}“ verbunden.`);
      const phone = isPhone(rows[0]);
      const used = [...slots.values()].filter((x) => isPhone(x.row) === phone).length;
      if (phone && used >= MAX_COMPANION) throw httpErr(409, `Höchstens ${MAX_COMPANION} Handys gleichzeitig (COMPANION_MAX).`);
      if (!phone && used >= MAX_ACTIVE) throw httpErr(409, `Höchstens ${MAX_ACTIVE} Nodes gleichzeitig (MAX_CONNECTIONS).`);
    };
    check();
    await adminPool.query('UPDATE app_connections SET active = true WHERE id = $1', [id]);
    check(); // eine zweite, gleichzeitige Anfrage könnte während des await gestartet haben
    start(rows[0]);
    return state(id);
  }

  // Ohne ID: alle trennen
  async function disconnect(id) {
    const list = id == null ? [...slots.values()] : [slots.get(Number(id))].filter(Boolean);
    for (const s of list) {
      await stopSlot(s, 'disconnect');
      await adminPool.query('UPDATE app_connections SET active = false WHERE id = $1', [s.row.id]);
    }
    return state();
  }

  async function setPrimary(id) {
    if (id != null && !slots.has(Number(id))) throw httpErr(409, 'Nur eine verbundene Node kann Haupt-Node sein.');
    primaryPref = id == null ? null : Number(id);
    if (id == null) await adminPool.query("DELETE FROM app_settings WHERE key = 'primary_conn'");
    else await adminPool.query("INSERT INTO app_settings (key, value) VALUES ('primary_conn', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [String(primaryPref)]);
    notePrimary();
    return state(id);
  }

  function start(row) {
    // Name aus s.row lesen (kann sich ändern, ohne dass die Verbindung neu aufgebaut wird); Adresse bleibt je Slot gleich
    const s = { row, link: null, session: null, opening: null, openingNum: null, early: [], error: null, stopped: false };
    const tag = () => `[${s.row.name}]`;
    const l = new NodeLink({ kind: row.kind, host: row.host, port: row.port, root, log: (...a) => log(tag(), ...a) });
    s.link = l;
    slots.set(row.id, s);
    notePrimary();
    const live = () => !s.stopped && slots.get(row.id) === s;
    l.on('myInfo', async (num) => {
      if (!live()) return;
      // Handy: nur freigegebene Nodes (companion.js); sonst Frames verwerfen, bis im Panel freigegeben wird
      if (isPhone(s.row) && hooks.allowNode) {
        const ok = await hooks.allowNode(s.row, num).catch((e) => { log(tag(), 'Freigabe nicht geprüft:', e.message); return false; });
        if (!live()) return;
        if (!ok) {
          s.blocked = num; s.early = [];
          s.error = `Node ${nodeId(num)} ist für dieses Handy nicht freigegeben (Freigabe unter Gespeicherte Nodes).`;
          if (s.session && s.session.num !== num) { const old = s.session; s.session = null; notePrimary(); await old.close('switch'); }
          return;
        }
        s.blocked = null; s.error = null;
        s.waiting = false;
        if (s.session?.num === num && !s.opening) for (const b of s.early.splice(0)) s.session.addFrame(b);
      }
      openFor(s, num).catch((e) => {
        s.error = e.message;
        log(tag(), 'Datenablage nicht geöffnet:', e.message);
        // Nach 30 s nochmal: die Konfiguration neu anfordern, die Node schickt dann wieder myInfo
        setTimeout(() => { if (live() && !s.session) { s.early = []; l.requestConfig(); } }, 30000).unref();
      });
    });
    l.on('sent', (bytes) => { if (isPrimary(s)) hooks.sent?.(bytes); });
    l.on('log', (rec) => { if (live()) hooks.log?.(rec, { conn: row.id, name: s.row.name, num: s.session?.num ?? s.openingNum ?? l.st.receiver ?? null }); });
    l.on('frame', (bytes) => {
      if (!live()) return;
      if (isPrimary(s)) hooks.frame?.(bytes);
      if (s.blocked != null) return; // Node (noch) nicht freigegeben
      if (s.session && !s.opening && !s.waiting) s.session.addFrame(bytes);
      else if (s.early.length < 5000) s.early.push(bytes);
    });
    l.on('connected', () => {
      if (!live()) return;
      // Handy: kann inzwischen eine andere Node haben. Pakete aufheben, bis feststeht, zu welcher Node sie gehören (myInfo)
      if (isPhone(s.row)) { s.waiting = true; s.early = []; s.blocked = null; }
      s.session?.panel.linkState(true);
      s.session?.event('connect', `Verbunden mit ${addrOf(row)}`);
      setTimeout(() => { if (live()) l.status().catch(() => {}); }, 3000); // Zustand gleich melden, nicht erst nach 60 s
    });
    l.on('disconnected', ({ seconds, error }) => {
      if (!live()) return;
      s.session?.panel.linkState(false);
      if (isPrimary(s)) hooks.linkDown?.();
      s.session?.event('disconnect', `Verbindung getrennt nach ${seconds} s${error ? ': ' + error : ''}`, { seconds, error });
    });
    // Verbindungsversuch fehlgeschlagen (Node aus, falsche Adresse): steht schon im Log, der nächste Versuch ist geplant.
    // Ohne diesen Empfänger würde Node.js das Ereignis "error" als Absturz behandeln.
    l.on('error', () => {});
    l.on('status', (data) => {
      if (!live() || !s.session) return;
      s.session.panel.linkState(data.link.connected);
      s.session.status({ report: data.report, reportError: data.reportError, bridge: data.link }).catch((e) => log(tag(), 'Zustand nicht gespeichert:', e.message));
    });
    l.start();
  }

  async function openFor(s, num) {
    if (s.session?.num === num) return;
    if (s.opening) await s.opening.catch(() => {});
    if (s.session?.num === num || s.stopped) return;
    // Dieselbe Node über zwei Adressen (z. B. IP und Hostname): beide würden in dieselbe Datenablage schreiben
    for (const o of slots.values()) {
      if (o !== s && (o.session?.num === num || o.openingNum === num)) {
        s.error = `Diese Node (${nodeId(num)}) ist bereits über „${o.row.name}“ verbunden.`;
        log(`[${s.row.name}]`, s.error);
        await s.link.stop();
        return;
      }
    }
    s.openingNum = num;
    s.opening = (async () => {
      if (s.session) { const old = s.session; s.session = null; await old.close('switch'); }
      log(`Node ${nodeId(num)}: öffne Datenablage`);
      const sess = await createSession({ adminPool, dbUrl, num, root, log: (...a) => log(`[${nodeId(num)}]`, ...a), onTexts: (list, x) => hooks.texts?.(list, x) });
      if (s.stopped) { await sess.close('disconnect'); return; }
      const l = s.link;
      sess.connId = s.row.id;
      sess.connName = () => s.row.name;
      sess.panel.attachLink({
        send: (items, onResult) => l.sendQueued(items, onResult),
        requestConfig: () => l.requestConfig(),
        blocked: (need) => l.blocked(need),
      });
      sess.panel.linkState(l.snapshot().connected);
      s.session = sess;
      for (const b of s.early.splice(0)) sess.addFrame(b);
      s.error = null;
      notePrimary(); // ohne gewählte Haupt-Node ist es die erste bereite: kann sich jetzt ändern
      s.row.node_num = num;
      await adminPool.query('UPDATE app_connections SET node_num = $2, last_seen = now() WHERE id = $1', [s.row.id, num]).catch(() => {});
    })();
    try { await s.opening; } finally { s.opening = null; s.openingNum = null; }
  }

  // Namen der Nodes in der Liste der Verbindungen nachführen
  setInterval(() => {
    for (const s of slots.values()) {
      const sess = ready(s);
      if (sess) adminPool.query('UPDATE app_connections SET node_name = $2, last_seen = now() WHERE id = $1', [s.row.id, sess.core.nodeName(sess.num)]).catch(() => {});
    }
  }, 30000).unref();
  setInterval(() => { for (const s of slots.values()) ready(s)?.cleanup().catch((e) => log('Aufräumen:', e.message)); }, 3600 * 1000).unref();

  async function init() {
    await adminPool.query(require('fs').readFileSync(require('path').join(__dirname, 'app-schema.sql'), 'utf8'));
    // Optional: Verbindung aus der Umgebung vorgeben (z. B. für Installationen ohne Klick in der Oberfläche)
    if (process.env.NODE_HOST) {
      const host = process.env.NODE_HOST, port = Number(process.env.NODE_PORT || 4403);
      const ex = await adminPool.query('SELECT id FROM app_connections WHERE host = $1 AND port = $2', [host, port]);
      if (!ex.rows[0]) await adminPool.query('INSERT INTO app_connections (name, host, port, active) SELECT $1, $1, $2, NOT EXISTS (SELECT 1 FROM app_connections WHERE active)', [host, port]);
    }
    // Dasselbe für ein USB-Gerät: NODE_SERIAL=/dev/ttyACM0 (optional NODE_BAUD)
    if (process.env.NODE_SERIAL) {
      const dev = transport.checkSerialPath(process.env.NODE_SERIAL), baud = Number(process.env.NODE_BAUD || transport.DEFAULT_BAUD);
      if (!dev) log('NODE_SERIAL ist kein gültiger Gerätepfad:', process.env.NODE_SERIAL);
      else {
        const ex = await adminPool.query("SELECT id FROM app_connections WHERE kind = 'serial' AND host = $1", [dev]);
        if (!ex.rows[0]) await adminPool.query("INSERT INTO app_connections (name, kind, host, port, active) SELECT $1, 'serial', $2, $3, NOT EXISTS (SELECT 1 FROM app_connections WHERE active)", [dev.split('/').pop(), dev, baud]);
      }
    }
    const pref = (await adminPool.query("SELECT value FROM app_settings WHERE key = 'primary_conn'")).rows[0]?.value;
    primaryPref = pref ? Number(pref) : null;
    const { rows } = await adminPool.query('SELECT * FROM app_connections WHERE active ORDER BY id');
    for (const r of rows.filter((x) => !isPhone(x)).slice(0, MAX_ACTIVE)) start(r);
    for (const r of rows.filter(isPhone).slice(0, MAX_COMPANION)) start(r);
  }

  async function shutdown() { for (const s of [...slots.values()]) await stopSlot(s, 'shutdown').catch(() => {}); }

  return {
    init, list, add, update, remove, activate, disconnect, setPrimary, state, shutdown,
    panel: (id) => ready(slotFor(id))?.panel || null,
    session: (id) => ready(slotFor(id)),
    sessions: () => sortedSlots().map(ready).filter(Boolean),
    primaryId: () => primarySlot()?.row.id ?? null,
    has: (id) => slots.has(Number(id)),
    // Für die Liste der USB-Geräte: welche Pfade schon verbunden sind
    serialInUse: () => [...slots.values()].filter((s) => s.row.kind === 'serial').map((s) => ({ id: s.row.id, name: s.row.name, real: transport.realDevice(s.row.host) })),
    reconnect: (id) => { const s = slotFor(id); if (s?.link) s.link.reconnectNow(); return state(id); },
    link: () => primarySlot()?.link || null,
    anyConnected: () => [...slots.values()].some((s) => s.link?.snapshot().connected),
  };
}

module.exports = { createManager };
