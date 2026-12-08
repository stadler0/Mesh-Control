// Verbindungsverwaltung: gespeicherte Nodes, aktive Verbindung, Sitzung der verbundenen Node.
// Ablauf: aktivieren -> TCP-Verbindung (connection.js) -> die Node meldet myInfo (ihre Nummer) -> Sitzung für diese Nummer
// (eigenes Datenbank-Schema, session.js) -> alle Frames gehen in die Sitzung. Frames vor myInfo werden kurz gepuffert.
'use strict';

const net = require('net');
const { NodeLink } = require('./connection.js');
const { createSession } = require('./session.js');

const nodeId = (num) => `!${(num >>> 0).toString(16).padStart(8, '0')}`;

function createManager({ adminPool, dbUrl, root, log, hooks = {} }) {
  // hooks: frame(bytes) für die Weiterleitung, linkDown(), texts(list, session) für Benachrichtigungen
  let link = null;
  let active = null;        // Zeile aus app_connections
  let session = null;
  let opening = null;       // Promise, solange eine Sitzung aufgebaut wird
  let early = [];           // Frames vor der Sitzung
  let sessionError = null;

  async function list() {
    const { rows } = await adminPool.query('SELECT id, name, host, port, active, node_num, node_name, last_seen FROM app_connections ORDER BY id');
    return rows.map((r) => ({ ...r, node_num: r.node_num == null ? null : Number(r.node_num), node_id: r.node_num == null ? null : nodeId(Number(r.node_num)) }));
  }

  function state() {
    const snap = link ? link.snapshot() : null;
    return {
      active: active ? { id: active.id, name: active.name, host: active.host, port: active.port } : null,
      link: snap,
      session: session ? { num: session.num, id: nodeId(session.num), name: session.core.nodeName(session.num) } : null,
      opening: !!opening,
      error: sessionError,
    };
  }

  // ---- Prüfen der Eingaben -------------------------------------------------------------------------------------------------
  const HOST_RE = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/;
  function checkInput({ name, host, port }) {
    host = String(host || '').trim();
    if (!host || !(net.isIP(host) || HOST_RE.test(host))) throw Object.assign(new Error('Bitte eine gültige IP-Adresse oder einen Hostnamen angeben.'), { status: 400 });
    port = port === undefined || port === '' || port === null ? 4403 : Number(port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('Ungültiger Port.'), { status: 400 });
    name = String(name || '').trim().slice(0, 60) || host;
    return { name, host, port };
  }

  async function add(input) {
    const c = checkInput(input);
    const { rows } = await adminPool.query('INSERT INTO app_connections (name, host, port) VALUES ($1,$2,$3) RETURNING *', [c.name, c.host, c.port]);
    return rows[0];
  }

  async function update(id, input) {
    const c = checkInput(input);
    const { rows } = await adminPool.query('UPDATE app_connections SET name = $2, host = $3, port = $4 WHERE id = $1 RETURNING *', [id, c.name, c.host, c.port]);
    if (!rows[0]) throw Object.assign(new Error('Verbindung nicht gefunden'), { status: 404 });
    if (active?.id === id) await activate(id);
    return rows[0];
  }

  async function remove(id) {
    if (active?.id === id) await disconnect();
    await adminPool.query('DELETE FROM app_connections WHERE id = $1', [id]);
    return { ok: true };
  }

  // ---- Aktivieren / Trennen ----------------------------------------------------------------------------------------------
  async function stopAll(reason) {
    const l = link, s = session;
    if (s && active) await adminPool.query('UPDATE app_connections SET node_name = $2, last_seen = now() WHERE id = $1', [active.id, s.core.nodeName(s.num)]).catch(() => {});
    link = null; session = null; early = []; sessionError = null;
    if (l) hooks.linkDown?.();
    if (l) await l.stop();
    if (s) await s.close(reason);
  }

  async function activate(id) {
    const { rows } = await adminPool.query('SELECT * FROM app_connections WHERE id = $1', [id]);
    if (!rows[0]) throw Object.assign(new Error('Verbindung nicht gefunden'), { status: 404 });
    await stopAll('switch');
    // Zwei Schritte: der eindeutige Index "höchstens eine aktiv" prüft je Zeile, ein einzelnes UPDATE würde kurz zwei aktive sehen
    await adminPool.query('UPDATE app_connections SET active = false WHERE active AND id <> $1', [id]);
    await adminPool.query('UPDATE app_connections SET active = true WHERE id = $1', [id]);
    active = rows[0];
    start();
    return state();
  }

  async function disconnect() {
    await stopAll('disconnect');
    await adminPool.query('UPDATE app_connections SET active = false WHERE active');
    active = null;
    return state();
  }

  function start() {
    const l = new NodeLink({ host: active.host, port: active.port, root, log: (...a) => log(`[${active.name}]`, ...a) });
    link = l;
    l.on('myInfo', (num) => {
      if (link !== l) return;
      openFor(num).catch((e) => {
        sessionError = e.message;
        log('Datenablage nicht geöffnet:', e.message);
        // Nach 30 s nochmal: die Konfiguration neu anfordern, die Node schickt dann wieder myInfo
        setTimeout(() => { if (link === l && !session) { early = []; l.requestConfig(); } }, 30000).unref();
      });
    });
    l.on('frame', (bytes) => {
      if (link !== l) return;
      hooks.frame?.(bytes);
      if (session && !opening) session.addFrame(bytes);
      else if (early.length < 5000) early.push(bytes);
    });
    l.on('connected', () => {
      if (link !== l) return;
      session?.panel.linkState(true);
      session?.event('connect', `Verbunden mit ${active.host}:${active.port}`);
      setTimeout(() => { if (link === l) l.status().catch(() => {}); }, 3000); // Zustand gleich melden, nicht erst nach 60 s
    });
    l.on('disconnected', ({ seconds, error }) => {
      if (link !== l) return;
      session?.panel.linkState(false);
      hooks.linkDown?.();
      session?.event('disconnect', `Verbindung getrennt nach ${seconds} s${error ? ': ' + error : ''}`, { seconds, error });
    });
    // Verbindungsversuch fehlgeschlagen (Node aus, falsche Adresse): steht schon im Log, der nächste Versuch ist geplant.
    // Ohne diesen Empfänger würde Node.js das Ereignis "error" als Absturz behandeln.
    l.on('error', () => {});
    l.on('status', (data) => {
      if (link !== l || !session) return;
      session.panel.linkState(data.link.connected);
      session.status({ report: data.report, reportError: data.reportError, bridge: data.link }).catch((e) => log('Zustand nicht gespeichert:', e.message));
    });
    l.start();
  }

  async function openFor(num) {
    if (session?.num === num) return;
    if (opening) await opening.catch(() => {});
    if (session?.num === num) return;
    opening = (async () => {
      if (session) { const old = session; session = null; await old.close('switch'); }
      log(`Node ${nodeId(num)}: öffne Datenablage`);
      const s = await createSession({ adminPool, dbUrl, num, root, log: (...a) => log(`[${nodeId(num)}]`, ...a), onTexts: (list, sess) => hooks.texts?.(list, sess) });
      const l = link;
      if (!l) { await s.close('disconnect'); return; }
      s.panel.attachLink({
        send: (items, onResult) => l.sendQueued(items, onResult),
        requestConfig: () => l.requestConfig(),
      });
      s.panel.linkState(l.snapshot().connected);
      session = s;
      for (const b of early.splice(0)) s.addFrame(b);
      sessionError = null;
      await adminPool.query('UPDATE app_connections SET node_num = $2, last_seen = now() WHERE id = $1', [active.id, num]).catch(() => {});
    })();
    try { await opening; } finally { opening = null; }
  }

  // Namen der Node in der Liste der Verbindungen nachführen
  setInterval(() => {
    if (!session || !active) return;
    const name = session.core.nodeName(session.num);
    adminPool.query('UPDATE app_connections SET node_name = $2, last_seen = now() WHERE id = $1', [active.id, name]).catch(() => {});
  }, 30000).unref();
  setInterval(() => { session?.cleanup().catch((e) => log('Aufräumen:', e.message)); }, 3600 * 1000).unref();

  async function init() {
    await adminPool.query(require('fs').readFileSync(require('path').join(__dirname, 'app-schema.sql'), 'utf8'));
    // Optional: Verbindung aus der Umgebung vorgeben (z. B. für Installationen ohne Klick in der Oberfläche)
    if (process.env.NODE_HOST) {
      const host = process.env.NODE_HOST, port = Number(process.env.NODE_PORT || 4403);
      const ex = await adminPool.query('SELECT id FROM app_connections WHERE host = $1 AND port = $2', [host, port]);
      if (!ex.rows[0]) await adminPool.query('INSERT INTO app_connections (name, host, port, active) SELECT $1, $1, $2, NOT EXISTS (SELECT 1 FROM app_connections WHERE active)', [host, port]);
    }
    const { rows } = await adminPool.query('SELECT * FROM app_connections WHERE active');
    if (rows[0]) { active = rows[0]; start(); }
  }

  async function shutdown() { await stopAll('shutdown'); }

  return {
    init, list, add, update, remove, activate, disconnect, state, shutdown,
    panel: () => (session && !opening ? session.panel : null),
    reconnect: () => { if (link) link.reconnectNow(); return state(); },
    link: () => link,
    session: () => (session && !opening ? session : null),
  };
}

module.exports = { createManager };
