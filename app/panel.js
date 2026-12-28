// Control Panel der Node (Seite /panel): Chat, Nodes, Status, Einstellungen.
// Läuft im Datenbank-Dienst (hat den vollständigen, ungekürzten Zustand der Node im Speicher: Konfiguration, Kanäle, Nodes).
// Sendeweg: Das Panel legt fertig kodierte ToRadio-Pakete in eine Warteschlange; die Verbindung zur Node (connection.js, über
// attachLink) schreibt sie auf den TCP-Socket und meldet die Quittung der Node zurück (markStatus).
// Anmeldung prüft server.js; schreibende Aufrufe nur aus der eigenen Oberfläche (Header X-Panel-UI).
'use strict';

const fs = require('fs');
const path = require('path');

const BROADCAST = 0xffffffff;
const MAX_TEXT_BYTES = 200;           // wie beim Bot: sicher unter dem Funk-Limit von ~230 Byte
const MIN_GAP_MS = 2500;              // Mindestabstand zwischen zwei Texten aus dem Panel
const MAX_TEXTS_PER_HOUR = 60;        // Obergrenze Panel (der Bot hat seine eigene)
const AIR_STOP = 9.5;                 // Sendeanteil der letzten Stunde in %, ab dem das Panel nicht mehr sendet (EU_868: 10 %)
const QUEUE_TTL_MS = 45000;           // so lange darf ein Auftrag auf die Bridge warten
const ADMIN_GAP_MS = 800;
// Vermerke, die eine Antwort des Ziels bedeuten (damit hat es die Sendung sicher bekommen)
const ANSWER_DETAILS = ['beantwortet', 'neuer Wert empfangen'];
// Direktsendung nur weitergeleitet: quittiert, aber nicht vom Empfänger (implizite Quittung der eigenen Node)
const RELAYED_SQL = "(status = 'acked' AND to_num <> 4294967295 AND COALESCE(ack_from, 0) NOT IN (0, to_num)) AS relayed";
const AUTO_CLIENT = 'automation';     // Absender-Kennung automatischer Sendungen (automation.js), in panel_out.client
const UNMSG_ROLES = ['ROUTER', 'ROUTER_LATE', 'REPEATER', 'SENSOR', 'TRACKER', 'TAK_TRACKER']; // siehe unmsgRole()
const RESYNC_AFTER_MS = Number(process.env.PANEL_RESYNC_MS || 15000); // so lange warten, bis wir die Konfiguration der Node selbst neu anfordern
const RESYNC_MIN_GAP_MS = Number(process.env.PANEL_RESYNC_GAP_MS || 15000); // Mindestabstand zwischen zwei Neu-Anforderungen (jede löst bei der Node einen kompletten Abgleich aus)
const VERIFY_AFTER_MS = ADMIN_GAP_MS * 3 + 1500;                      // frühestens nach dem letzten Admin-Paket kontrollieren

const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const byteLen = (s) => Buffer.byteLength(String(s), 'utf8');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const { createSettings } = require('./panel-settings.js');
const { createInsights } = require('./insights.js');
const { createRemote } = require('./remote.js');
const { createPlanner } = require('./planner.js');
// Höhendaten für den Planer (Karte › Planer); leer = Open-Meteo, "off" schaltet ihn ab
const ELEVATION_URL = process.env.ELEVATION_URL || 'https://api.open-meteo.com/v1/elevation';

// ---------------------------------------------------------------------------------------------------------------------

function createPanel({ pool, core, log, scrub, mesh }) {
  const { distance, bearing, nodeId, transportKind } = mesh;
  const SET = createSettings(core.root);
  const sse = new Set();
  const outbox = [];                  // {id, b64, gapMs, label, at}
  const bridge = { seenAt: 0, connected: null }; // Zustand der Verbindung zur Node (Name aus der Zeit der getrennten Bridge)
  let link = null;                    // {send(items, onResult), requestConfig()} aus session.js
  const timers = [];
  const every = (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); timers.push(t); return t; };
  const resync = { wanted: false, sentAt: 0 };
  const statusHooks = new Map();      // Paket-ID -> Funktion(status) (z. B. Node-Merker nach Bestätigung der Node setzen)
  const adminIds = new Map();         // Paket-ID eigener Admin-Nachrichten -> {auditId}
  let ready = false;
  let loadedAt = 0;                   // Zeitpunkt des letzten vollständigen Konfigurationsblocks der Node
  let lastTextAt = 0;
  let pendingVerify = null;
  let installed = new Date();

  // ---- Grundlagen -------------------------------------------------------------------------------------------------------
  // Kartenkacheln (Tab "Karte") lädt der Browser direkt von OpenStreetMap; sonst nichts von außen
  const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org; frame-ancestors 'none'";
  const VENDOR = {
    '/panel/vendor/leaflet.js': { file: 'leaflet/dist/leaflet.js', type: 'text/javascript; charset=utf-8' },
    '/panel/vendor/leaflet.css': { file: 'leaflet/dist/leaflet.css', type: 'text/css; charset=utf-8' },
  };
  function json(res, code, body, type = 'application/json; charset=utf-8') {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(code, {
      'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': res.getHeader('Cache-Control') || 'no-store', 'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP,
    });
    res.end(data);
  }
  function readJson(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      req.on('data', (c) => { size += c.length; if (size > limit) { reject(httpErr(413, 'Anfrage zu groß')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* unten */ }
        if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v); else reject(httpErr(400, 'Ungültiges JSON'));
      });
      req.on('error', reject);
    });
  }
  // Auslöser einer Sendung oder Änderung: "Name@Adresse" (ohne Anmeldung nur die Adresse); byOf holt den Namen wieder heraus
  const clientOf = (req) => { const ip = req.mcIp || (req.socket.remoteAddress || '').replace(/^::ffff:/, ''); return req.mcUser?.name ? `${req.mcUser.name}@${ip}` : ip; };
  const byOf = (client) => { const i = String(client || '').lastIndexOf('@'); return i > 0 ? client.slice(0, i) : null; };
  // Live-Verbindungen beenden (Rechte geändert, abgemeldet): Der Browser verbindet sich neu und wird dabei neu geprüft
  // userId = null: alle Benutzer ohne Admin-Rolle
  function dropStreams(userId) {
    for (const r of [...sse]) if (userId == null ? r.mcRole === 'user' : r.mcUserId === userId) { sse.delete(r); try { r.end(); } catch { /* weg */ } }
  }
  const myNum = () => core.myNum;
  const isLoaded = () => loadedAt > 0 && myNum() != null && Object.keys(core.config).length > 0;

  function emit(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const r of sse) { try { r.write(msg); } catch { sse.delete(r); } }
  }
  every(() => { for (const r of sse) { try { r.write(': hb\n\n'); } catch { sse.delete(r); } } }, 20000);

  // Einmalig für Sendungen vor v0.10.1: Absender der Quittung aus den gespeicherten Routing-Paketen nachtragen (die des Empfängers
  // zuerst). Ohne passendes Paket 0 = unbekannt, damit diese Zeilen nicht bei jedem Start erneut gesucht werden.
  async function backfillAckFrom() {
    const r = await pool.query(`UPDATE panel_out o SET ack_from = CASE WHEN o.detail = ANY($1::text[]) THEN o.to_num ELSE COALESCE((
        SELECT p.from_num FROM packets p WHERE p.port = 'ROUTING_APP' AND p.request_id = o.packet_id
          AND p.rx_time BETWEEN o.time - interval '1 day' AND o.time + interval '1 day' AND COALESCE(p.payload->>'errorReason', 'NONE') = 'NONE'
        ORDER BY (p.from_num = o.to_num) DESC, p.rx_time LIMIT 1), 0) END
      WHERE o.status = 'acked' AND o.ack_from IS NULL AND o.packet_id IS NOT NULL`, [ANSWER_DETAILS]);
    if (r.rowCount) log(`Panel: Quittungs-Absender für ${r.rowCount} ältere Sendungen nachgetragen`);
  }

  async function init() {
    try {
      await pool.query(fs.readFileSync(path.join(__dirname, 'panel-schema.sql'), 'utf8'));
      const m = await pool.query("SELECT value FROM meta WHERE key = 'panel_installed'");
      if (m.rows[0]) installed = new Date(m.rows[0].value);
      // Aufträge, die beim Neustart noch offen waren, kamen nie an
      const r = await pool.query("UPDATE panel_out SET status = 'failed', detail = 'Dienst wurde neu gestartet', status_time = now() WHERE status = 'pending' RETURNING id");
      if (r.rowCount) log(`Panel: ${r.rowCount} offene Aufträge als fehlgeschlagen markiert`);
      await backfillAckFrom();
      await loadReach();
      await loadNodeSettings();
      ready = true;
      // Die Verbindung fordert die Konfiguration bei jedem Aufbau selbst an (connection.js), hier also nichts nachfordern
      log('Panel bereit');
    } catch (e) {
      log('Panel nicht gestartet:', e.message);
    }
  }

  // Konfigurationsblock der Node komplett: Einstellungen im Speicher sind jetzt aktuell
  core.on('configComplete', () => {
    loadedAt = Date.now();
    resync.wanted = false;
    emit('config', { event: 'loaded' });
    verifyPending();
  });

  // ---- Sendeweg zur Bridge ----------------------------------------------------------------------------------------------
  function deliver() {
    const now = Date.now();
    for (let i = outbox.length - 1; i >= 0; i--) {
      if (now - outbox[i].at > QUEUE_TTL_MS) {
        const [x] = outbox.splice(i, 1);
        markStatus(x.id, 'failed', 'Der Auftrag wurde nicht rechtzeitig an die Node übergeben').catch(() => {});
      }
    }
    const items = outbox.splice(0, 10).map(({ id, b64, gapMs, label }) => ({ id, b64, gapMs, label }));
    const rs = resyncDue();
    if (rs) resync.sentAt = now;
    return { items, resync: rs };
  }
  const resyncDue = () => resync.wanted && !!bridge.connected && Date.now() - resync.sentAt > RESYNC_MIN_GAP_MS;
  const hasWork = () => outbox.length > 0 || resyncDue();
  let resyncTimer = null;
  function wake() {
    clearTimeout(resyncTimer);
    if (!link || disposed) return;
    if (!hasWork()) {
      // Neu-Anforderung steht an, ist aber noch gesperrt: genau dann nachsehen, wenn sie fällig wird
      if (resync.wanted && bridge.connected) resyncTimer = setTimeout(wake, Math.max(200, RESYNC_MIN_GAP_MS - (Date.now() - resync.sentAt) + 100));
      return;
    }
    const { items, resync: rs } = deliver();
    if (rs) { log('Konfiguration der Node neu angefordert'); link.requestConfig(); }
    if (items.length) link.send(items, (id, st, detail) => markStatus(id, st, detail).catch((e) => log('Panel-Status:', e.message)));
    if (outbox.length) setImmediate(wake);
  }
  // Verbindung zur Node anhängen bzw. ihren Zustand melden (connected true/false)
  function attachLink(l) { link = l; }
  function linkState(connected) {
    bridge.seenAt = Date.now();
    bridge.connected = !!connected;
    if (connected) wake();
  }
  function enqueue(item) {
    outbox.push({ ...item, at: Date.now() });
    wake();
  }
  // need: send = Funkpaket, manage = Einstellungen der eigenen Node, remote = andere Nodes verwalten (Rechte je Handy)
  function assertBridge(need = 'send') {
    if (!myNum()) throw httpErr(503, 'Die Node ist noch nicht bekannt. Bitte kurz warten.');
    if (!bridge.connected) throw httpErr(503, 'Keine Verbindung zur Node. Senden ist gerade nicht möglich.');
    const no = link?.blocked?.(need);
    if (no) throw httpErr(403, no);
  }

  // Rückmeldung zu einem gesendeten Paket (von der Verbindung: Warteschlange der Node; vom Ingest: Routing-Quittung)
  // ackFrom: Absender der Routing-Quittung. Kommt sie vom Empfänger, ist zugestellt; kommt sie von der eigenen Node (implizite
  // Quittung: sie hat einen Nachbarn weitersenden hören), ist das Paket nur weitergeleitet. Eine Antwort auf die Anfrage zählt wie
  // die Quittung des Empfängers. Eine spätere echte Quittung ersetzt die implizite, nicht umgekehrt.
  async function markStatus(packetId, status, detail, ackFrom) {
    if (!ready || !packetId) return;
    const st = ['queued', 'acked', 'failed', 'unknown'].includes(status) ? status : 'unknown';
    const answer = st === 'acked' && ANSWER_DETAILS.includes(detail);
    const r = await pool.query(
      `UPDATE panel_out SET status = CASE WHEN status = 'acked' THEN status WHEN status = 'failed' AND $2 <> 'acked' THEN status ELSE $2 END,
              -- Nach der bloßen Routing-Quittung (acked ohne Vermerk) darf noch etwas nachkommen: die echte Antwort ("beantwortet")
              -- oder die ausdrückliche Absage der Firmware (NO_RESPONSE); ein vorhandener Vermerk bleibt
              detail = CASE WHEN status = 'acked' AND detail IS NULL AND $3::text IS NOT NULL AND ($2::text = 'acked' OR $3::text = 'NO_RESPONSE') THEN $3::text
                            WHEN status = 'acked' THEN detail ELSE $3::text END, status_time = now(),
              ack_from = CASE WHEN $2::text <> 'acked' OR ack_from = to_num THEN ack_from WHEN $5::boolean THEN to_num
                              WHEN $4::bigint IS NOT NULL AND (ack_from IS NULL OR ack_from = 0 OR $4::bigint = to_num) THEN $4::bigint ELSE ack_from END
       WHERE packet_id = $1 RETURNING id, to_num, channel, kind, status, detail, ${RELAYED_SQL}`,
      [packetId, st, detail ? String(detail).slice(0, 200) : null, ackFrom == null ? null : Number(ackFrom) >>> 0, answer]);
    if (r.rows[0]) emit('sent', { id: r.rows[0].id, packetId, conv: convOf(r.rows[0].to_num, r.rows[0].channel), status: r.rows[0].status, detail: r.rows[0].detail, relayed: r.rows[0].relayed });
    const hook = statusHooks.get(packetId);
    if (hook && (st === 'queued' || st === 'acked')) { statusHooks.delete(packetId); Promise.resolve(hook(st)).catch((e) => log('Panel-Hook:', e.message)); }
    if (st === 'failed' && adminIds.has(packetId)) auditFail(packetId, detail).catch(() => {});
  }

  // Routing-Quittung aus dem Funknetz (vom Ingest)
  async function noteRouting({ requestId, error, from }) {
    if (!ready || !requestId) return;
    const ok = !error || error === 'NONE';
    if (await remote.onRouting(requestId, ok ? null : error)) return;
    if (adminIds.has(requestId)) {
      if (!ok) await auditFail(requestId, error);
      else adminIds.delete(requestId);
      return;
    }
    await markStatus(requestId, ok ? 'acked' : 'failed', ok ? null : error, ok ? from : null);
  }

  const convOf = (to, channel) => (Number(to) === BROADCAST ? `ch:${channel || 0}` : `dm:${to}`);

  // ---- Aus dem Ingest ---------------------------------------------------------------------------------------------------
  function afterIngest({ texts = [], routing = [], touched = 0 }) {
    if (!ready) return;
    for (const t of texts) {
      const conv = t.to === BROADCAST ? `ch:${t.channel}` : t.local ? `dm:${t.to}` : t.to === myNum() ? `dm:${t.from}` : null;
      if (conv) emit('message', { conv, from: t.from, text: t.text, time: t.time, id: t.id, mine: !!t.local });
    }
    for (const n of routing) noteRouting(n).catch((e) => log('Panel-Quittung:', e.message));
    if (touched) emit('node', { count: touched });
    for (const [event, data] of pendingEvents.splice(0)) emit(event, data);
  }
  const onStatus = () => { if (ready) emit('status', {}); };

  // ---- Status -----------------------------------------------------------------------------------------------------------
  // Sendeanteil der letzten Stunde in %: aus dem HTTP-Bericht (nur ESP32-Firmware) oder aus der Telemetrie der eigenen Node
  async function airUtil() {
    const r = await pool.query("SELECT (data->'report'->'airtime'->>'utilization_tx')::real AS tx FROM radio_status WHERE jsonb_typeof(data->'report') = 'object' AND time > now() - interval '15 minutes' ORDER BY id DESC LIMIT 1");
    if (r.rows[0]?.tx != null) return r.rows[0].tx;
    if (!myNum()) return null;
    const t = await pool.query(`SELECT (data->>'airUtilTx')::real AS tx FROM telemetry WHERE num = $1 AND kind IN ('localStats', 'deviceMetrics')
                                AND time > now() - interval '2 hours' AND data ? 'airUtilTx' ORDER BY time DESC LIMIT 1`, [myNum()]);
    return t.rows[0]?.tx ?? null;
  }

  async function getState() {
    const me = myNum();
    const [st, good, radio, node, act, events, sent] = await Promise.all([
      pool.query('SELECT time, data FROM radio_status ORDER BY id DESC LIMIT 1'),
      pool.query("SELECT time, data FROM radio_status WHERE time > now() - interval '15 minutes' AND jsonb_typeof(data->'report') = 'object' ORDER BY id DESC LIMIT 1"),
      me ? pool.query('SELECT * FROM v_radios WHERE num = $1', [me]) : { rows: [] },
      me ? pool.query('SELECT long_name, short_name, lat, lon, alt, battery, voltage, hops_away FROM nodes WHERE num = $1', [me]) : { rows: [] },
      pool.query(`SELECT date_trunc('minute', rx_time) AS m, count(*)::int AS n FROM packets
                  WHERE rx_time > now() - interval '60 minutes' AND NOT replay AND NOT is_local GROUP BY 1`),
      pool.query('SELECT time, kind, text FROM bridge_log ORDER BY id DESC LIMIT 12'),
      pool.query("SELECT count(*)::int AS n FROM panel_out WHERE kind = 'text' AND time > now() - interval '1 hour'"),
    ]);
    const row = st.rows[0];
    const data = row?.data || {};
    const r = radio.rows[0] || {};
    const activity = new Array(60).fill(0);
    const nowMin = Math.floor(Date.now() / 60000);
    for (const a of act.rows) {
      const i = 59 - (nowMin - Math.floor(new Date(a.m).getTime() / 60000));
      if (i >= 0 && i < 60) activity[i] = a.n;
    }
    const statusAge = row ? Math.round((Date.now() - new Date(row.time).getTime()) / 1000) : null;
    // Der kleine HTTP-Bericht der Node hängt gelegentlich (ca. 1 % der Messungen, Zeitüberschreitung). Das heißt NICHT, dass die Node weg ist:
    // erreichbar ist sie, solange die Bridge verbunden ist und der Datenstrom der Node fließt (sie sendet mindestens jede Minute etwas).
    const frameAge = data.bridge?.lastFrameAgoSecs;
    const streamOk = data.bridge?.connected !== false && (frameAge == null || frameAge < 240);
    const online = statusAge != null && statusAge < 180 && streamOk;
    const rep = (data.report && typeof data.report === 'object' ? data.report : null) || good.rows[0]?.data?.report || null;
    const airTx = rep?.airtime?.utilization_tx ?? await airUtil().catch(() => null);
    return {
      me: me ? {
        num: me, id: nodeId(me), name: node.rows[0]?.long_name || r.name || nodeId(me), short: node.rows[0]?.short_name || r.short_name || null,
        firmware: r.firmware || null, hardware: r.hw_model || null, role: r.role || null, region: r.region || null, preset: r.preset || null,
        txPower: r.tx_power ?? null, hopLimit: r.hop_limit ?? null, lat: node.rows[0]?.lat ?? null, lon: node.rows[0]?.lon ?? null,
        rebootCount: r.reboot_count ?? null, nodedb: r.nodedb_count ?? null,
      } : null,
      link: {
        bridgeSeenAgoSecs: bridge.connected ? 0 : null, // Oberfläche: null = Senden gesperrt
        blocked: bridge.connected ? { send: link?.blocked?.('send') || null, manage: link?.blocked?.('manage') || null } : null, // Handy ohne Recht
        bridgeConnected: data.bridge?.connected ?? null,
        statusAgeSecs: statusAge,
        online,
        reportOk: !!(data.report && typeof data.report === 'object'),
        report: rep ? { wifi: rep.wifi, memory: rep.memory, airtime: rep.airtime, device: rep.device, power: rep.power, radio: rep.radio } : null,
        airUtilTx: airTx,
        reportError: data.reportError || null,
        bridge: data.bridge || null,
      },
      limits: { textsLastHour: sent.rows[0].n, maxTextsPerHour: MAX_TEXTS_PER_HOUR, airStop: AIR_STOP, maxBytes: MAX_TEXT_BYTES },
      config: { loaded: isLoaded(), loadedAt: loadedAt || null },
      activity, events: events.rows,
    };
  }

  // ---- Gespräche und Nachrichten ----------------------------------------------------------------------------------------
  function activeChannels() {
    const out = [];
    core.channels.forEach((ch, i) => {
      if (ch && (ch.role === 'PRIMARY' || ch.role === 'SECONDARY')) out.push({ index: i, name: core.channelName(i), primary: ch.role === 'PRIMARY' });
    });
    if (!out.length) out.push({ index: 0, name: core.channelName(0), primary: true });
    return out;
  }
  const nameOf = (num) => core.nodeName(num >>> 0);
  const shortOf = (num) => core.shortName(num >>> 0);
  const insights = createInsights({ pool, myNum, nameOf: (n) => nameOf(n), shortOf: (n) => shortOf(n) });

  async function conversations(user) {
    const me = myNum();
    // Gelesen-Stand je Benutzer; ohne eigenen gilt der gemeinsame von vor v0.11. Neue Benutzer beginnen mit "alles gelesen"
    const uid = user?.id ?? 0;
    const seenDefault = user?.role === 'user' && user.created > installed ? user.created : installed;
    const [lastRx, unread, lastOut, reads] = await Promise.all([
      // Auch eigene Texte aus einer App an derselben Node (is_local): sonst fehlt ein dort begonnenes Gespräch bis zur ersten Antwort
      pool.query(`SELECT DISTINCT ON (conv) conv, rx_time AS time, text, is_local FROM (
          SELECT CASE WHEN to_num = $2 THEN 'ch:' || channel WHEN is_local THEN 'dm:' || to_num ELSE 'dm:' || from_num END AS conv,
            rx_time, payload->>'text' AS text, is_local
          FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND (to_num = $2 OR (to_num = $1) <> is_local)) x
        ORDER BY conv, rx_time DESC`, [me, BROADCAST]),
      pool.query(`SELECT x.conv, count(*)::int AS n FROM (
          SELECT CASE WHEN p.to_num = $2 THEN 'ch:' || p.channel ELSE 'dm:' || p.from_num END AS conv, p.rx_time
          FROM packets p WHERE p.port = 'TEXT_MESSAGE_APP' AND NOT p.replay AND NOT p.is_local AND (p.to_num = $2 OR p.to_num = $1)) x
        LEFT JOIN panel_read r USING (conv) LEFT JOIN panel_read_user u ON u.conv = x.conv AND u.user_id = $4
        WHERE x.rx_time > GREATEST(COALESCE(u.seen_at, r.seen_at, $3), $3) GROUP BY x.conv`, [me, BROADCAST, seenDefault, uid]),
      pool.query(`SELECT DISTINCT ON (to_num, channel) to_num, channel, time, text FROM panel_out WHERE kind = 'text'
                  ORDER BY to_num, channel, time DESC`),
      pool.query('SELECT conv, seen_at FROM panel_read'),
    ]);
    const map = new Map();
    const touch = (key, time, text, fromMe) => {
      const c = map.get(key) || { key, last: null, text: '', fromMe: false, unread: 0 };
      if (time && (!c.last || new Date(time) > new Date(c.last))) { c.last = time; c.text = text; c.fromMe = fromMe; }
      map.set(key, c);
    };
    for (const ch of activeChannels()) { touch(`ch:${ch.index}`, null, '', false); map.get(`ch:${ch.index}`).title = ch.name; map.get(`ch:${ch.index}`).kind = 'channel'; }
    for (const r of lastRx.rows) touch(r.conv, r.time, r.text, r.is_local);
    for (const r of lastOut.rows) touch(convOf(r.to_num, r.channel), r.time, r.text, true);
    for (const r of unread.rows) if (map.has(r.conv)) map.get(r.conv).unread = r.n;
    const out = [];
    for (const c of map.values()) {
      if (c.key.startsWith('dm:')) {
        const num = Number(c.key.slice(3));
        c.kind = 'dm'; c.num = num; c.title = nameOf(num); c.short = shortOf(num);
        const n = core.nodes.get(num);
        c.lastHeard = n?.lastHeard || null;
        c.unmessagable = !!n?.unmessagable;
        c.unmsgRole = n ? unmsgRole(n.unmessagable, n.unmsgKnown, n.role) : null;
      } else if (!map.get(c.key).kind) { c.kind = 'channel'; c.title = core.channelName(Number(c.key.slice(3))); }
      out.push(c);
    }
    out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'channel' ? -1 : 1) || (new Date(b.last || 0) - new Date(a.last || 0)));
    return { conversations: out, unreadTotal: out.reduce((s, c) => s + c.unread, 0), channels: activeChannels() };
  }

  // before: ältere als dieser Zeitpunkt (neueste zuerst gesucht). after: neuere als dieser Zeitpunkt (Sprung aus der Suche, älteste zuerst gesucht)
  async function messages(conv, before, limitIn, after) {
    const me = myNum();
    const m = /^(ch|dm):(\d+)$/.exec(conv || '');
    if (!m) throw httpErr(400, 'Unbekanntes Gespräch');
    const id = Number(m[2]);
    const lim = clamp(Number(limitIn) || 100, 1, 300);
    const newer = !!after;
    const ts = newer ? new Date(after) : before ? new Date(before) : new Date(Date.now() + 3600000);
    if (Number.isNaN(ts.getTime())) throw httpErr(400, 'Ungültiger Zeitpunkt');
    const cmp = newer ? '>' : '<', ord = newer ? 'ASC' : 'DESC';
    let inc, out;
    const IN_COLS = "id, from_num, to_num, channel, packet_id, rx_time AS time, payload->>'text' AS text, snr, rssi, hops, via_mqtt, is_local, reply_id, emoji, transport, xeddsa_signed, replay";
    const OUT_COLS = `id, time, text, packet_id, status, detail, reply_id, emoji, client, ${RELAYED_SQL}`;
    if (m[1] === 'ch') {
      inc = await pool.query(`SELECT ${IN_COLS}
        FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND to_num = $1 AND channel = $2 AND rx_time ${cmp} $3 ORDER BY rx_time ${ord} LIMIT $4`, [BROADCAST, id, ts, lim]);
      out = await pool.query(`SELECT ${OUT_COLS} FROM panel_out WHERE kind = 'text' AND to_num = $1 AND channel = $2 AND time ${cmp} $3 ORDER BY time ${ord} LIMIT $4`,
        [BROADCAST, id, ts, lim]);
    } else {
      inc = await pool.query(`SELECT ${IN_COLS}
        FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND ((from_num = $1 AND to_num = $2) OR (is_local AND to_num = $1)) AND rx_time ${cmp} $3
        ORDER BY rx_time ${ord} LIMIT $4`, [id, me, ts, lim]);
      out = await pool.query(`SELECT ${OUT_COLS} FROM panel_out WHERE kind = 'text' AND to_num = $1 AND time ${cmp} $2 ORDER BY time ${ord} LIMIT $3`,
        [id, ts, lim]);
    }

    const mine = new Set(out.rows.map((r) => Number(r.packet_id)).filter(Boolean));
    let list = [];
    for (const r of inc.rows) {
      if (r.is_local && mine.has(Number(r.packet_id))) continue; // Echo einer Sendung, die wir schon kennen
      list.push({
        key: `p${r.id}`, dir: r.is_local ? 'out' : 'in', source: r.is_local ? 'other' : 'radio', time: r.time, from: Number(r.from_num),
        fromName: nameOf(r.from_num), fromShort: shortOf(r.from_num), text: r.text || '', snr: r.snr, rssi: r.rssi, hops: r.hops, mqtt: r.via_mqtt,
        packetId: Number(r.packet_id), replyId: Number(r.reply_id) || null, emoji: !!r.emoji,
        link: r.is_local ? null : transportKind({ viaMqtt: r.via_mqtt, rssi: r.rssi, replay: r.replay, packetObj: { transportMechanism: r.transport } }),
        signed: !!r.xeddsa_signed,
      });
    }
    for (const r of out.rows) list.push({ key: `o${r.id}`, dir: 'out', source: r.client === AUTO_CLIENT ? 'bot' : 'panel', by: byOf(r.client), time: r.time, text: r.text, status: r.status, detail: r.detail, relayed: !!r.relayed, packetId: Number(r.packet_id), replyId: Number(r.reply_id) || null, emoji: !!r.emoji });
    list.sort((a, b) => new Date(a.time) - new Date(b.time));
    const full = inc.rows.length >= lim || out.rows.length >= lim;
    let hasMore = false, hasNewer = false;
    if (newer) { hasNewer = list.length > lim || full; list = list.slice(0, lim); } else { const cut = list.length > lim ? list.length - lim : 0; hasMore = cut > 0 || full; list = list.slice(cut); }
    // Reaktionen nur aus demselben Gespräch (Paket-IDs sind nur je Absender eindeutig)
    const scope = m[1] === 'ch'
      ? { inSql: 'to_num = $2 AND channel = $3', inArgs: [BROADCAST, id], outSql: 'to_num = $2 AND channel = $3', outArgs: [BROADCAST, id] }
      : { inSql: '((from_num = $2 AND to_num = $3) OR (is_local AND to_num = $2))', inArgs: [id, me], outSql: 'to_num = $2', outArgs: [id] };
    await withReactions(list, me, scope);
    return newer ? { conv, messages: list, hasNewer } : { conv, messages: list, hasMore };
  }

  // Reaktionen (Emoji mit Bezug auf ein Paket) an die Nachricht hängen, auf die sie sich beziehen, und Antworten mit dem zitierten Text versehen.
  // Reaktionen auf Nachrichten außerhalb des geladenen Ausschnitts bleiben als eigene (kleine) Nachricht stehen.
  async function withReactions(list, me, scope) {
    const byPid = new Map();
    for (const x of list) if (x.packetId && !x.emoji) byPid.set(x.packetId, x);
    const pids = [...byPid.keys()];
    if (pids.length) {
      const [ri, ro] = await Promise.all([
        pool.query(`SELECT id, from_num, packet_id, reply_id, payload->>'text' AS text, rx_time AS time, is_local FROM packets
                    WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND emoji AND reply_id = ANY($1::bigint[]) AND ${scope.inSql}`, [pids, ...scope.inArgs]),
        pool.query(`SELECT id, packet_id, reply_id, text, time, status FROM panel_out WHERE kind = 'text' AND emoji AND reply_id = ANY($1::bigint[]) AND ${scope.outSql}`,
          [pids, ...scope.outArgs]),
      ]);
      const ourPids = new Set(ro.rows.map((r) => Number(r.packet_id)));
      const add = (target, r) => { (target.reactions ||= []).push(r); };
      for (const r of ri.rows) {
        if (r.is_local && ourPids.has(Number(r.packet_id))) continue;
        const t = byPid.get(Number(r.reply_id));
        if (t) add(t, { emoji: r.text || '', from: Number(r.from_num), fromName: nameOf(r.from_num), mine: !!r.is_local || Number(r.from_num) === me, time: r.time, key: `p${r.id}` });
      }
      for (const r of ro.rows) {
        const t = byPid.get(Number(r.reply_id));
        if (t) add(t, { emoji: r.text || '', from: me, fromName: me ? nameOf(me) : '', mine: true, time: r.time, status: r.status, key: `o${r.id}` });
      }
    }
    // Reaktionen, deren Ziel im Ausschnitt steht, nicht zusätzlich als eigene Nachricht zeigen
    for (let i = list.length - 1; i >= 0; i--) if (list[i].emoji && list[i].replyId && byPid.has(list[i].replyId)) list.splice(i, 1);
    // Antworten: zitierte Nachricht (aus dem Ausschnitt oder aus der Datenbank)
    const need = [...new Set(list.filter((x) => x.replyId && !x.emoji && !byPid.has(x.replyId)).map((x) => x.replyId))];
    const extra = new Map();
    if (need.length) {
      const [a, b] = await Promise.all([
        pool.query("SELECT DISTINCT ON (packet_id) packet_id, from_num, payload->>'text' AS text, is_local FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND packet_id = ANY($1::bigint[]) ORDER BY packet_id, rx_time", [need]),
        pool.query("SELECT packet_id, text FROM panel_out WHERE kind = 'text' AND packet_id = ANY($1::bigint[])", [need]),
      ]);
      for (const r of a.rows) extra.set(Number(r.packet_id), { text: r.text || '', fromName: nameOf(r.from_num), mine: !!r.is_local || Number(r.from_num) === me });
      for (const r of b.rows) extra.set(Number(r.packet_id), { text: r.text || '', fromName: me ? nameOf(me) : '', mine: true });
    }
    for (const x of list) {
      if (!x.replyId || x.emoji) continue;
      const t = byPid.get(x.replyId);
      x.reply = t ? { text: t.text, fromName: t.dir === 'out' ? (me ? nameOf(me) : '') : t.fromName, mine: t.dir === 'out', key: t.key } : extra.get(x.replyId) || { text: null };
    }
  }

  // Details zu einer Nachricht (Info-Knopf im Chat): genaue Zeiten, Weg (Hops, letzter Weiterleiter), Signal, Paket-ID
  async function messageInfo(key) {
    const m = /^([po])(\d+)$/.exec(key || '');
    if (!m) throw httpErr(400, 'Unbekannte Nachricht');
    if (m[1] === 'o') {
      const r = (await pool.query(`SELECT id, time, kind, to_num, channel, packet_id, hop_limit, status, detail, status_time, ack_from, client, ${RELAYED_SQL} FROM panel_out WHERE id = $1`, [Number(m[2])])).rows[0];
      if (!r) throw httpErr(404, 'Nachricht nicht gefunden');
      // Erster Weiterleiter: steht im Weiterleiter-Byte der impliziten Quittung der eigenen Node (sie hat genau diesen Nachbarn
      // weitersenden hören). Bei mehreren Weiterleitungen zählt die erste gehörte.
      let relay = null, relayByte = null;
      if (r.packet_id && r.status === 'acked' && myNum()) {
        const a = (await pool.query(`SELECT relay_byte FROM packets WHERE port = 'ROUTING_APP' AND request_id = $1 AND from_num = $2 AND relay_byte IS NOT NULL
            AND rx_time BETWEEN $3::timestamptz - interval '1 day' AND $3::timestamptz + interval '1 day' AND COALESCE(payload->>'errorReason', 'NONE') = 'NONE'
          ORDER BY rx_time, id LIMIT 1`, [Number(r.packet_id), myNum(), r.time])).rows[0];
        relayByte = a ? Number(a.relay_byte) : null;
        if (relayByte) {
          const pk = core.relayPick(relayByte, myNum());
          if (pk.node) {
            const rn = core.nodes.get(pk.node.num);
            relay = { num: pk.node.num, name: nameOf(pk.node.num), guess: pk.guess, candidates: pk.count, short: rn?.shortName || null,
              hw: rn?.hwModel && rn.hwModel !== 'UNSET' ? String(rn.hwModel).replaceAll('_', ' ') : null };
          }
        }
      }
      const ackFrom = r.ack_from == null || Number(r.ack_from) === 0 ? null : Number(r.ack_from);
      return { key, dir: 'out', source: 'panel', by: byOf(r.client), packetId: Number(r.packet_id) || null, sentAt: r.time, statusTime: r.status_time, status: r.status, detail: r.detail,
        hopLimit: r.hop_limit, channel: r.channel, to: Number(r.to_num), toName: Number(r.to_num) === BROADCAST ? null : nameOf(Number(r.to_num)),
        relayed: !!r.relayed, ackFrom, ackFromName: ackFrom == null ? null : nameOf(ackFrom), relayByte, relay };
    }
    const r = (await pool.query(`SELECT id, from_num, to_num, channel, packet_id, rx_time, rx_ms, ingested_at, snr, rssi, hops, hop_start, hop_limit, relay_byte, relay_num, relay_guess,
                                        via_mqtt, is_local, pki, want_ack, transport, xeddsa_signed, replay FROM packets WHERE id = $1`, [Number(m[2])])).rows[0];
    if (!r) throw httpErr(404, 'Nachricht nicht gefunden');
    const relayByte = r.relay_byte == null ? null : Number(r.relay_byte);
    // Weiterleiter mit dem heutigen Wissen bestimmen (Nodes, deren Nummer auf dieses Byte endet; ein direkter Nachbar macht es eindeutig).
    // Beim Speichern war das Bild oft noch unvollständiger; der gespeicherte Wert dient nur als Rückfall.
    let relay = null;
    if (relayByte && Number(r.hops) > 0 && !r.via_mqtt) {
      const pk = core.relayPick(relayByte, Number(r.from_num));
      if (pk.node) relay = { num: pk.node.num, name: nameOf(pk.node.num), guess: pk.guess, candidates: pk.count };
    }
    if (!relay && r.relay_num != null) relay = { num: Number(r.relay_num), name: nameOf(Number(r.relay_num)), guess: !!r.relay_guess };
    if (relay) { const rn = core.nodes.get(relay.num); relay.hw = rn?.hwModel && rn.hwModel !== 'UNSET' ? String(rn.hwModel).replaceAll('_', ' ') : null; relay.short = rn?.shortName || null; }
    return {
      key, dir: r.is_local ? 'out' : 'in', packetId: Number(r.packet_id), from: Number(r.from_num), fromName: nameOf(Number(r.from_num)), to: Number(r.to_num),
      channel: r.channel, nodeTime: r.rx_time, receivedAt: r.rx_ms || null, storedAt: r.ingested_at, snr: r.snr, rssi: r.rssi, hops: r.hops, hopStart: r.hop_start, hopLimit: r.hop_limit,
      relayByte, relay, direct: Number(r.hops) === 0 && !r.via_mqtt, mqtt: r.via_mqtt, pki: r.pki, wantAck: r.want_ack, transport: r.transport,
      link: r.is_local ? null : transportKind({ viaMqtt: r.via_mqtt, rssi: r.rssi, replay: r.replay, packetObj: { transportMechanism: r.transport } }),
      signed: !!r.xeddsa_signed, senderSigns: (await signingNodes()).has(Number(r.from_num)),
    };
  }

  async function markRead(conv, user) {
    if (!/^(ch|dm):\d+$/.test(conv || '')) throw httpErr(400, 'Unbekanntes Gespräch');
    if (user?.id != null) await pool.query(`INSERT INTO panel_read_user (user_id, conv, seen_at) VALUES ($1, $2, now()) ON CONFLICT (user_id, conv) DO UPDATE SET seen_at = now()`, [user.id, conv]);
    else await pool.query(`INSERT INTO panel_read (conv, seen_at) VALUES ($1, now()) ON CONFLICT (conv) DO UPDATE SET seen_at = now()`, [conv]);
    return { ok: true };
  }

  // ---- Senden -----------------------------------------------------------------------------------------------------------
  async function insertOut(row) {
    const r = await pool.query(
      `INSERT INTO panel_out (kind, to_num, channel, text, packet_id, hop_limit, receiver, client, reply_id, emoji) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id, time, kind, to_num, channel, text, packet_id, status`,
      [row.kind, row.to, row.channel, row.text || null, row.packetId, row.hopLimit ?? null, myNum(), row.client || null, row.replyId || null, row.emoji ? true : null]);
    return r.rows[0];
  }

  // replyId: Antwort auf diese Nachricht (Paket-ID); emoji: Reaktion (der Text ist ein einzelnes Emoji) auf replyId
  async function sendText({ to, channel, text, replyId, emoji }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    text = String(text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw httpErr(400, 'Der Text ist leer.');
    if (byteLen(text) > MAX_TEXT_BYTES) throw httpErr(400, `Der Text ist zu lang: ${byteLen(text)} von ${MAX_TEXT_BYTES} Byte.`);
    replyId = replyId == null || replyId === '' ? 0 : Number(replyId);
    if (!Number.isInteger(replyId) || replyId < 0 || replyId > 0xffffffff) throw httpErr(400, 'Ungültiger Bezug der Antwort.');
    emoji = !!emoji;
    if (emoji && (!replyId || byteLen(text) > 32 || /\s/.test(text))) throw httpErr(400, 'Eine Reaktion ist ein einzelnes Emoji zu einer Nachricht.');
    to = Number(to) >>> 0;
    let ch = 0;
    if (to === BROADCAST) {
      ch = Number(channel) || 0;
      if (!activeChannels().some((c) => c.index === ch)) throw httpErr(400, 'Dieser Kanal ist nicht aktiv.');
    } else {
      if (to === myNum()) throw httpErr(400, 'Nachrichten an die eigene Node sind nicht möglich.');
      if (!core.nodes.has(to)) throw httpErr(400, 'Diese Node ist unbekannt.');
      // Infrastruktur-Nodes (Router, Repeater, Sensoren) markieren sich als "nicht ansprechbar": niemand liest dort Direktnachrichten.
      // Reaktionen und Antworten auf ihre Kanalnachrichten bleiben möglich (die gehen an den Kanal, nicht an die Node).
      if (core.nodes.get(to).unmessagable) throw httpErr(409, 'Diese Node ist als „nicht ansprechbar“ markiert (z. B. Router oder Sensor) und liest keine Direktnachrichten.');
    }
    assertBridge();
    if (Date.now() - lastTextAt < MIN_GAP_MS) throw httpErr(429, 'Bitte einen Moment warten, bevor du die nächste Nachricht sendest.');
    const cnt = await pool.query("SELECT count(*)::int AS n FROM panel_out WHERE kind = 'text' AND time > now() - interval '1 hour'");
    if (cnt.rows[0].n >= MAX_TEXTS_PER_HOUR) throw httpErr(429, `Stundenlimit erreicht: höchstens ${MAX_TEXTS_PER_HOUR} Nachrichten pro Stunde aus dem Panel.`);
    const air = await airUtil();
    // Die 10-%-Grenze gilt in EU-Regionen (gesetzliche Sendezeit); andere Regionen begrenzt die Firmware selbst
    if (air != null && air >= AIR_STOP && String(core.config.lora?.region || 'EU_868').startsWith('EU')) throw httpErr(429, `Die Sendezeit der letzten Stunde ist fast aufgebraucht (${air.toFixed(1).replace('.', ',')} % von 10 %). Bitte später senden.`);

    lastTextAt = Date.now();
    const pkt = core.encodePacket({ to, channel: ch, portnum: 1, payload: new TextEncoder().encode(text), wantAck: true, replyId, emoji });
    const row = await insertOut({ kind: 'text', to, channel: ch, text, packetId: pkt.id, hopLimit: core.hopLimit(), client, replyId, emoji });
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: 1500, label: emoji ? 'Reaktion' : 'Text' });
    const msg = { key: `o${row.id}`, dir: 'out', source: client === AUTO_CLIENT ? 'bot' : 'panel', by: byOf(client), time: row.time, text, status: 'pending', packetId: Number(row.packet_id), conv: convOf(to, ch), replyId: replyId || null, emoji };
    emit('sent', { id: row.id, packetId: Number(row.packet_id), conv: msg.conv, status: 'pending' });
    return msg;
  }

  // Anfragen an andere Nodes gehen über Funk. Die eigene Node kann nur ihre Telemetrie-Arten liefern: ein Paket an die eigene
  // Nummer verarbeitet die Firmware lokal (nie über LoRa, keine Sendezeit), wie bei der Selbstabfrage der Umweltwerte.
  const REQ_KINDS = ['user', 'position', 'device', 'environment', 'air', 'power', 'health', 'stats', 'host', 'neighbors'];
  const LOCAL_KINDS = ['device', 'environment', 'air', 'power', 'health', 'stats', 'host'];
  // Anfrage-Art -> Datenart (Tabelle telemetry bzw. Sonderfälle)
  const REQ_DATA = { device: 'deviceMetrics', environment: 'environmentMetrics', air: 'airQualityMetrics', power: 'powerMetrics',
    health: 'healthMetrics', stats: 'localStats', host: 'hostMetrics', neighbors: 'neighbors', user: 'user', position: 'position' };
  const requestKindsFor = (num) => (num === myNum() ? LOCAL_KINDS : REQ_KINDS)
    .map((kind) => ({ kind, label: mesh.REQUESTS[kind].label, data: REQ_DATA[kind], local: num === myNum() }));
  const reqLast = new Map();
  async function sendRequest({ to, kind }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    to = Number(to) >>> 0;
    if (!REQ_KINDS.includes(kind)) throw httpErr(400, 'Unbekannte Anfrage');
    const local = to === myNum();
    if (to === BROADCAST || !core.nodes.has(to)) throw httpErr(400, 'Diese Node kann nicht angefragt werden.');
    if (local && !LOCAL_KINDS.includes(kind)) throw httpErr(400, 'Die eigene Node kann nur ihre Messwerte (Telemetrie) liefern.');
    assertBridge();
    const k = `${to}:${kind}`;
    if (Date.now() - (reqLast.get(k) || 0) < (local ? 5000 : 20000)) throw httpErr(429, 'Diese Anfrage wurde gerade erst gesendet. Bitte etwas warten.');
    let pkt;
    try { pkt = core.buildRequest(to, kind); } catch (e) { throw httpErr(409, String(e.message)); }
    reqLast.set(k, Date.now());
    openReqs.set(pkt.id, { to, kind, data: REQ_DATA[kind], at: Date.now() });
    const label = mesh.REQUESTS[kind].label;
    const row = await insertOut({ kind: 'request', to, channel: core.nodes.get(to)?.channel || 0, text: label, packetId: pkt.id, client });
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: 1500, label: `Anfrage ${label}${local ? ' (lokal)' : ''}` });
    emit('sent', { id: row.id, packetId: Number(row.packet_id), conv: null, status: 'pending' });
    return { id: row.id, label, status: 'pending', local };
  }
  // Antwort auf eine Anfrage des Panels: als zugestellt markieren und dem Browser melden (auch für lokale Anfragen, die keine
  // Routing-Quittung bekommen). Die Selbstabfrage der Umweltwerte steht nicht in panel_out, das UPDATE trifft dann nichts.
  // Meldungen erst nach dem Speichern (afterIngest) senden, damit der Browser beim Nachladen die neuen Werte schon findet.
  const pendingEvents = [];
  core.on('request', (r) => {
    if (r.status !== 'answered' || !ready) return;
    if (r.id !== envPoll.lastId && !openReqs.delete(r.id)) return; // schon über einen frischen Wert erledigt
    markStatus(r.id, 'acked', 'beantwortet').catch(() => {});
    if (r.id !== envPoll.lastId) pendingEvents.push(['request', { to: r.to, kind: r.kind, data: REQ_DATA[r.kind] || null, status: 'answered' }]);
  });
  // Antwort auf einen Traceroute des Panels: erst sie heißt "beantwortet". Die Routing-Quittung allein sagt nur, dass das Paket
  // weitergegeben wurde (oft die implizite Quittung der eigenen Node, wenn sie einen Nachbarn weitersenden hört).
  // Nur Traceroutes aus dieser Laufzeit (sentAt), nicht nachgespielte alte Antworten.
  core.on('traceroute', (t) => {
    if (ready && t.result && t.sentAt) markStatus(t.requestId, 'acked', 'beantwortet').catch(() => {});
  });
  // Neue Messwerte: je Node und Datenart höchstens eine Meldung pro Ingest
  const TEL_KINDS = ['deviceMetrics', 'environmentMetrics', 'airQualityMetrics', 'powerMetrics', 'localStats', 'healthMetrics', 'hostMetrics'];
  core.on('packet', (p) => {
    if (!ready || p.replay || !p.payload || p.payload._error) return;
    if (p.port === 'WAYPOINT_APP' && !pendingEvents.some(([e]) => e === 'waypoint')) pendingEvents.push(['waypoint', { id: Number(p.payload.id) >>> 0 }]);
    const kinds = p.port === 'TELEMETRY_APP' ? TEL_KINDS.filter((k) => p.payload[k])
      : p.port === 'NEIGHBORINFO_APP' ? ['neighbors'] : p.port === 'POSITION_APP' ? ['position'] : p.port === 'NODEINFO_APP' ? ['user'] : [];
    for (const kind of kinds) {
      if (kind !== 'user' && !pendingEvents.some(([e, d]) => e === 'telemetry' && d.num === p.from && d.kind === kind)) pendingEvents.push(['telemetry', { num: p.from, kind, t: p.time }]);
      // Offene Anfrage dieser Art an diese Node: ein frischer Wert gilt als Antwort, auch ohne Bezug auf die Anfrage.
      // (Gemessen am 03.12.2026: die Firmware beantwortet lokale Geräte-/Umweltanfragen nicht direkt, wenn sie den Wert gerade
      // erst geschickt hat, liefert ihn aber ohnehin jede Minute an den Client. Statistik beantwortet sie direkt.)
      for (const [id, o] of openReqs) {
        if (o.to !== p.from || o.data !== kind) continue;
        openReqs.delete(id);
        if (p.data?.requestId === id) continue; // echte Antwort: schon über core 'request' erledigt
        markStatus(id, 'acked', 'neuer Wert empfangen').catch(() => {});
        pendingEvents.push(['request', { to: o.to, kind: o.kind, data: o.data, status: 'answered' }]);
      }
    }
  });
  // Offene Anfragen des Panels (Paket-ID -> {to, kind, data, at}); nach 10 Minuten verworfen
  const openReqs = new Map();
  every(() => { const cut = Date.now() - 600000; for (const [id, o] of openReqs) if (o.at < cut) openReqs.delete(id); }, 60000);

  let traceLast = 0;
  async function sendTraceroute({ to }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    to = Number(to) >>> 0;
    if (to === myNum() || to === BROADCAST || !core.nodes.has(to)) throw httpErr(400, 'Zu dieser Node ist kein Traceroute möglich.');
    assertBridge();
    if (Date.now() - traceLast < 30000) throw httpErr(429, 'Traceroutes sind auf einen alle 30 Sekunden begrenzt.');
    traceLast = Date.now();
    const pkt = core.buildTraceroute(to);
    const row = await insertOut({ kind: 'traceroute', to, channel: core.nodes.get(to)?.channel || 0, text: 'Traceroute', packetId: pkt.id, client });
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: 1500, label: 'Traceroute' });
    emit('sent', { id: row.id, packetId: Number(row.packet_id), conv: null, status: 'pending' });
    return { id: row.id, status: 'pending' };
  }

  // ---- Erreichbarkeit ---------------------------------------------------------------------------------------------------
  // "nicht erreichbar": seit reachHours nicht gehört, oder die letzte Sendung an die Node (Direktnachricht, Anfrage,
  // Traceroute) kam mit einem Funkfehler zurück und seitdem wurde nichts mehr von ihr gehört.
  // Nur echte Zustellfehler zählen (kein Neustart des Dienstes, keine abgelaufene Warteschlange, keine Verschlüsselungsfehler).
  const REACH_FAIL = ['MAX_RETRANSMIT', 'NO_ROUTE', 'TIMEOUT', 'GOT_NAK'];
  const REACH_HOURS = [2, 6, 12, 24, 48, 72, 168];
  let reachHours = 24;
  async function loadReach() {
    const r = await pool.query("SELECT value FROM meta WHERE key = 'reach_hours'");
    const v = Number(r.rows[0]?.value);
    if (REACH_HOURS.includes(v)) reachHours = v;
  }
  async function saveReach({ hours }) {
    hours = Number(hours);
    if (!REACH_HOURS.includes(hours)) throw httpErr(400, 'Ungültige Dauer.');
    await pool.query("INSERT INTO meta (key, value) VALUES ('reach_hours', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [String(hours)]);
    reachHours = hours;
    return { hours, choices: REACH_HOURS };
  }
  // Letzter Zustellfehler je Node (nur, wenn die letzte abgeschlossene Sendung an sie fehlschlug)
  async function lastFails() {
    const { rows } = await pool.query(`SELECT DISTINCT ON (to_num) to_num, time, status, detail FROM panel_out
      WHERE to_num <> $1 AND kind IN ('text', 'request', 'traceroute') AND status IN ('acked', 'failed') ORDER BY to_num, time DESC`, [BROADCAST]);
    return new Map(rows.filter((r) => r.status === 'failed' && REACH_FAIL.includes(r.detail)).map((r) => [Number(r.to_num), { at: r.time.getTime(), why: r.detail }]));
  }
  // Ältere Firmware (vor Mai 2025) schickt is_unmessagable nicht mit. Neuere setzt es beim Wechsel auf diese Rollen selbst
  // (NodeDB::installRoleDefaults: ROUTER, ROUTER_LATE, SENSOR, TRACKER, TAK_TRACKER; REPEATER ist veraltet, war aber immer
  // Infrastruktur). Fehlt das Feld und hat die Node eine dieser Rollen, ist sie vermutlich unbeaufsichtigt: nur ein Hinweis,
  // Direktnachrichten bleiben erlaubt (das Kennzeichen selbst sperrt sie).
  function unmsgRole(isUnmsg, known, role) { return !isUnmsg && known === false && UNMSG_ROLES.includes(role) ? role : null; }

  function reachOf(num, lastHeard, fails, self) {
    if (self) return { state: 'ok' };
    const heard = lastHeard ? new Date(lastHeard).getTime() : 0;
    const f = fails.get(num);
    if (f && f.at > heard) return { state: 'failed', at: f.at, why: f.why };
    if (!heard || Date.now() - heard > reachHours * 3600e3) return { state: 'stale', hours: reachHours };
    return { state: 'ok' };
  }

  // Bericht (insights.report) mit Heimatposition und Erreichbarkeit; auch für den Wochenbericht (reports.js)
  async function report(range) {
    const fails = await lastFails();
    const heard = new Map((await pool.query('SELECT num, last_heard FROM nodes')).rows.map((r) => [Number(r.num), r.last_heard]));
    return insights.report(range, { home: core.homePosition(), distance, reachOf: (num) => reachOf(num, heard.get(num), fails, num === myNum()) });
  }

  // ---- Einstellungen zu Nodes und Karte (je Datenablage): Flieger ab Höhe, Flieger auf der Karte ----------------------------
  // Flieger: Nodes, deren letzte Position über der Höhe liegt (Ballon, Flugzeug, Drohne). Ihre Positionen sind für Abdeckung und
  // Reichweite nicht aussagekräftig; auf der Karte lassen sie sich ausblenden, alte Flieger-Positionen (über 24 Std.) fallen weg.
  const NODE_SET_DEFAULT = { airAlt: 2000, airMap: 'show' };
  let nodeSet = { ...NODE_SET_DEFAULT };
  async function loadNodeSettings() {
    const r = await pool.query("SELECT value FROM meta WHERE key = 'node_settings'");
    try { nodeSet = { ...NODE_SET_DEFAULT, ...JSON.parse(r.rows[0]?.value || '{}') }; } catch { nodeSet = { ...NODE_SET_DEFAULT }; }
  }
  async function saveNodeSettings(d = {}) {
    const airAlt = d.airAlt === undefined ? nodeSet.airAlt : Number(d.airAlt);
    if (!Number.isInteger(airAlt) || (airAlt !== 0 && (airAlt < 300 || airAlt > 20000))) throw httpErr(400, 'Höhe für Flieger: 0 (aus) oder 300 bis 20000 m.');
    const airMap = d.airMap === undefined ? nodeSet.airMap : String(d.airMap);
    if (!['show', 'recent', 'hide'].includes(airMap)) throw httpErr(400, 'Ungültige Auswahl für Flieger auf der Karte.');
    nodeSet = { airAlt, airMap };
    await pool.query("INSERT INTO meta (key, value) VALUES ('node_settings', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(nodeSet)]);
    emit('node', {});
    return nodeSet;
  }
  const isAirborne = (alt) => !!nodeSet.airAlt && alt != null && Number(alt) >= nodeSet.airAlt;

  // Nodes, die in den letzten 7 Tagen signierte Pakete (XEdDSA, Firmware 2.8) geschickt haben
  let signCache = { at: 0, set: new Set() };
  async function signingNodes() {
    if (Date.now() - signCache.at < 60000) return signCache.set;
    const { rows } = await pool.query(`SELECT DISTINCT from_num FROM packets WHERE xeddsa_signed AND rx_time > now() - interval '7 days'`);
    signCache = { at: Date.now(), set: new Set(rows.map((r) => Number(r.from_num))) };
    return signCache.set;
  }

  // ---- Notiz, Ausblenden, Löschen --------------------------------------------------------------------------------------
  async function setNote({ num, note }) {
    num = Number(num) >>> 0;
    if (!num) throw httpErr(400, 'Node fehlt');
    const text = String(note ?? '').replace(/\r\n/g, '\n').trim();
    if (text.length > 4000) throw httpErr(400, 'Die Notiz darf höchstens 4000 Zeichen lang sein.');
    if (!text) await pool.query('DELETE FROM node_notes WHERE num = $1', [num]);
    else await pool.query('INSERT INTO node_notes (num, note, updated) VALUES ($1,$2,now()) ON CONFLICT (num) DO UPDATE SET note = EXCLUDED.note, updated = now()', [num, text]);
    emit('node', { num });
    return { ok: true, note: text || null };
  }
  async function setHidden({ num, hidden }) {
    num = Number(num) >>> 0;
    if (!num || num === myNum()) throw httpErr(400, 'Diese Node lässt sich nicht ausblenden.');
    const r = await pool.query('UPDATE nodes SET is_hidden = $2 WHERE num = $1', [num, hidden ? true : null]);
    if (!r.rowCount) throw httpErr(404, 'Node nicht gefunden');
    emit('node', { num });
    return { ok: true, hidden: !!hidden };
  }
  // Löscht den Eintrag der Node in Mesh Control. Hört die Node sie wieder (oder liefert ihre NodeDB sie beim nächsten Verbinden),
  // erscheint sie neu. Optional: gespeicherte Messwerte, Positionen, Nachbarn und Traceroutes mitlöschen (Nachrichten bleiben)
  // und sie auch aus der NodeDB der verbundenen Node entfernen (Admin: remove_by_nodenum).
  async function deleteNode({ num, data, nodedb }, client) {
    num = Number(num) >>> 0;
    if (!num || num === myNum() || num === BROADCAST) throw httpErr(400, 'Diese Node lässt sich nicht löschen.');
    const row = (await pool.query('SELECT long_name, short_name FROM nodes WHERE num = $1', [num])).rows[0];
    if (!row) throw httpErr(404, 'Node nicht gefunden');
    if (nodedb) assertBridge('manage');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM nodes WHERE num = $1', [num]);
      if (data) {
        await c.query('DELETE FROM positions WHERE num = $1', [num]);
        await c.query('DELETE FROM telemetry WHERE num = $1', [num]);
        await c.query('DELETE FROM neighbors WHERE num = $1 OR neighbor = $1', [num]);
        await c.query('DELETE FROM traceroutes WHERE target = $1', [num]);
      }
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    core.nodes.delete(num);
    core.deleted?.add(num);
    await audit('node-delete', nodeId(num), { name: row.long_name || row.short_name || null }, { data: !!data, nodedb: !!nodedb }, client, 'verified');
    if (nodedb) {
      const pkt = adminPacket({ removeByNodenum: num });
      enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: ADMIN_GAP_MS, label: 'Node aus der NodeDB entfernen' });
    }
    emit('node', { num });
    return { ok: true };
  }

  // ---- Mesh-Beacons (Firmware 2.8): Einladungen anderer Netze mit Kanal und Funkeinstellungen ----------------------------
  function beaconView(pl, time) {
    const ch = pl?.offerChannel || null;
    const keyBytes = ch?.psk ? Buffer.from(ch.psk, 'base64').length : 0;
    return { time, message: pl?.message || '', region: pl?.offerRegion || null, preset: pl?.offerPreset || null, slot: pl?.offerFrequencySlot || null,
      channel: ch ? { name: ch.name || '', keyBytes, defaultKey: keyBytes === 1 } : null };
  }
  async function beaconList() {
    const { rows } = await pool.query(`SELECT DISTINCT ON (from_num) from_num, rx_time, payload, hops, via_mqtt FROM packets
      WHERE port = 'MESH_BEACON_APP' AND payload IS NOT NULL AND rx_time > now() - interval '30 days' ORDER BY from_num, rx_time DESC`);
    return { beacons: rows.map((r) => ({ num: Number(r.from_num), name: nameOf(Number(r.from_num)), hops: r.hops, viaMqtt: r.via_mqtt, ...beaconView(r.payload, r.rx_time) }))
      .sort((a, b) => b.time - a.time) };
  }

  // ---- Eigene Kartenmarkierungen (nur in Mesh Control, werden nie gesendet) ----------------------------------------------
  async function markList() {
    const { rows } = await pool.query('SELECT id, lat, lon, name, note, updated FROM map_marks ORDER BY name');
    return { marks: rows.map((r) => ({ ...r, id: Number(r.id) })) };
  }
  async function saveMark({ id, lat, lon, name, note }) {
    lat = Number(lat); lon = Number(lon);
    if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) throw httpErr(400, 'Ungültige Koordinaten.');
    name = String(name ?? '').trim();
    if (!name || name.length > 60) throw httpErr(400, 'Die Markierung braucht einen Namen (höchstens 60 Zeichen).');
    note = String(note ?? '').trim().slice(0, 500) || null;
    if (id) {
      const r = await pool.query('UPDATE map_marks SET lat = $2, lon = $3, name = $4, note = $5, updated = now() WHERE id = $1', [Number(id), lat, lon, name, note]);
      if (!r.rowCount) throw httpErr(404, 'Markierung nicht gefunden');
    } else {
      if ((await pool.query('SELECT count(*)::int AS n FROM map_marks')).rows[0].n >= 500) throw httpErr(400, 'Höchstens 500 Markierungen.');
      await pool.query('INSERT INTO map_marks (lat, lon, name, note) VALUES ($1,$2,$3,$4)', [lat, lon, name, note]);
    }
    return markList();
  }
  async function deleteMark({ id }) {
    await pool.query('DELETE FROM map_marks WHERE id = $1', [Number(id)]);
    return markList();
  }

  // ---- Erlaubte Presets je Region (Firmware 2.8 meldet sie beim Verbinden: FromRadio.region_presets) ----------------------
  async function regionPresets() {
    const r = await pool.query("SELECT data FROM radio_config WHERE receiver = $1 AND section = 'extra.regionPresets'", [myNum()]);
    const d = r.rows[0]?.data;
    if (!d?.groups?.length || !d?.regionGroups?.length) return null;
    const out = {};
    for (const rg of d.regionGroups) {
      const g = d.groups[rg.groupIndex || 0];
      if (!g || !rg.region) continue;
      out[rg.region] = { presets: g.presets || [], def: g.defaultPreset || null, licensed: !!g.licensedOnly };
    }
    return out;
  }

  // ---- Nodes ------------------------------------------------------------------------------------------------------------
  async function nodes() {
    const { rows } = await pool.query(`SELECT num, node_id, long_name, short_name, hw_model, role, firmware, last_heard, hops_away, via_mqtt, last_snr, last_rssi,
        lat, lon, alt, pos_precision, pos_time, battery, voltage, ch_util, air_util, uptime, is_favorite, is_ignored, is_muted, key_verified, is_unmessagable, unmsg_known,
        is_hidden, status_text, status_time, last_transport, (SELECT note FROM node_notes x WHERE x.num = nodes.num) AS note,
        (public_key IS NOT NULL) AS has_key, packet_count FROM nodes ORDER BY last_heard DESC NULLS LAST`);
    const home = core.homePosition();
    const me = myNum();
    const fails = await lastFails();
    const signers = await signingNodes();
    return {
      me, reachHours, reachChoices: REACH_HOURS, nodeSettings: nodeSet,
      nodes: rows.map((r) => {
        const o = { ...r, num: Number(r.num), self: Number(r.num) === me };
        if (o.self) o.last_heard = selfLastHeard(r.last_heard);
        o.reach = reachOf(o.num, o.last_heard, fails, o.self);
        o.unmsg_role = o.self ? null : unmsgRole(r.is_unmessagable, r.unmsg_known, r.role);
        o.is_hidden = !!r.is_hidden;
        o.air = !o.self && isAirborne(r.alt);
        o.signs = signers.has(o.num);
        if (home && r.lat != null && !o.self) {
          o.meters = Math.round(distance(home, { lat: r.lat, lon: r.lon }));
          o.bearing = Math.round(bearing(home, { lat: r.lat, lon: r.lon }));
        }
        return o;
      }),
    };
  }

  async function nodeDetail(num) {
    num = Number(num) >>> 0;
    const [n, traces, reqs, sig, vias] = await Promise.all([
      pool.query('SELECT * FROM nodes WHERE num = $1', [num]),
      pool.query('SELECT time, towards, back, snr_towards, snr_back FROM traceroutes WHERE target = $1 ORDER BY time DESC LIMIT 3', [num]),
      pool.query(`SELECT id, time, kind, text, status, detail, ${RELAYED_SQL} FROM panel_out WHERE to_num = $1 AND kind IN ('request','traceroute') ORDER BY time DESC LIMIT 6`, [num]),
      pool.query(`SELECT count(*)::int AS n, round(avg(snr)::numeric, 1)::float AS snr, round(avg(rssi)::numeric)::int AS rssi, min(hops) AS hops
                  FROM packets WHERE from_num = $1 AND rx_time > now() - interval '3 days' AND NOT replay AND NOT via_mqtt AND NOT is_local AND snr IS NOT NULL`, [num]),
      pool.query(`SELECT CASE WHEN hops = 0 THEN from_num ELSE relay_num END AS via, count(*)::int AS count, bool_or(relay_guess) AS guess, min(hops) AS hops
                  FROM packets WHERE from_num = $1 AND rx_time > now() - interval '3 days' AND NOT replay AND NOT via_mqtt AND hops IS NOT NULL
                  GROUP BY 1 ORDER BY 2 DESC LIMIT 5`, [num]),
    ]);
    if (!n.rows[0]) throw httpErr(404, 'Node nicht gefunden');
    const nm = (x) => ({ num: Number(x), name: nameOf(Number(x)) });
    const [latest, counts, nb] = await Promise.all([
      // jüngster Wert je Datenart (Zeit plausibel: nicht in der Zukunft, Uhren mancher Nodes gehen falsch)
      pool.query(`SELECT DISTINCT ON (kind) kind, time, data FROM telemetry WHERE num = $1 AND time > now() - interval '${HISTORY_DAYS} days'
                  AND time < now() + interval '1 hour' ORDER BY kind, time DESC`, [num]),
      pool.query(`SELECT kind, count(*)::int AS n FROM telemetry WHERE num = $1 AND time > now() - interval '${HISTORY_DAYS} days' GROUP BY kind
                  UNION ALL SELECT 'neighbors', count(DISTINCT time)::int FROM neighbors WHERE num = $1 AND time > now() - interval '${HISTORY_DAYS} days'
                  UNION ALL SELECT 'signal', count(*)::int FROM packets WHERE from_num = $1 AND rx_time > now() - interval '${HISTORY_DAYS} days'
                    AND NOT replay AND NOT via_mqtt AND NOT is_local AND snr IS NOT NULL`, [num]),
      pool.query(`SELECT time, neighbor, snr FROM neighbors WHERE num = $1 AND time = (SELECT max(time) FROM neighbors WHERE num = $1) ORDER BY snr DESC NULLS LAST`, [num]),
    ]);
    const [note, names, beacons, sigs] = await Promise.all([
      pool.query('SELECT note, updated FROM node_notes WHERE num = $1', [num]),
      pool.query('SELECT time, long_name, short_name FROM node_names WHERE num = $1 ORDER BY time DESC LIMIT 30', [num]),
      pool.query(`SELECT rx_time, payload FROM packets WHERE from_num = $1 AND port = 'MESH_BEACON_APP' AND payload IS NOT NULL ORDER BY rx_time DESC LIMIT 3`, [num]),
      pool.query(`SELECT count(*) FILTER (WHERE xeddsa_signed)::int AS signed, count(*)::int AS total FROM packets
                  WHERE from_num = $1 AND rx_time > now() - interval '7 days' AND NOT replay AND NOT is_local AND port IN ('TEXT_MESSAGE_APP', 'POSITION_APP', 'NODEINFO_APP', 'TELEMETRY_APP')`, [num]),
    ]);
    const self = num === myNum();
    const node = { ...n.rows[0], num, raw: undefined, public_key: undefined, has_key: !!n.rows[0].public_key, self };
    if (self) node.last_heard = selfLastHeard(node.last_heard);
    node.reach = reachOf(num, node.last_heard, await lastFails(), self);
    node.unmsg_role = self ? null : unmsgRole(node.is_unmessagable, node.unmsg_known, node.role);
    node.is_hidden = !!node.is_hidden;
    node.air = !self && isAirborne(node.alt);
    return {
      node, self,
      note: note.rows[0] ? { text: note.rows[0].note, updated: note.rows[0].updated } : null,
      names: names.rows.map((r) => ({ time: r.time, long: r.long_name, short: r.short_name })),
      beacons: beacons.rows.map((r) => beaconView(r.payload, r.rx_time)),
      signatures: sigs.rows[0],
      traces: traces.rows.map((t) => ({ time: t.time, towards: t.towards.map(nm), back: t.back.map(nm), snrTowards: t.snr_towards, snrBack: t.snr_back })),
      requests: reqs.rows, signal: sig.rows[0], vias: vias.rows.map((v) => ({ ...v, via: v.via != null ? nm(v.via) : null })),
      latest: Object.fromEntries(latest.rows.map((r) => [r.kind, { t: r.time.getTime(), data: r.data }])),
      counts: Object.fromEntries(counts.rows.filter((r) => r.n > 0).map((r) => [r.kind, r.n])),
      neighbors: nb.rows.length ? { t: nb.rows[0].time.getTime(), list: nb.rows.map((r) => ({ num: Number(r.neighbor), name: nameOf(Number(r.neighbor)), snr: r.snr })) } : null,
      requestKinds: self || core.nodes.has(num) ? requestKindsFor(num) : [],
    };
  }

  // ---- Verlauf der Messwerte (Graphen) ------------------------------------------------------------------------------------
  // Quelle sind die bestehenden Tabellen telemetry, neighbors und packets (die speichern ohnehin alles, ohne Ablaufdatum).
  // Der Verlauf zeigt höchstens HISTORY_DAYS Tage. Längere Zeiträume werden in der Datenbank zu Mittelwerten je Zeitfenster
  // zusammengefasst, damit nie mehr als einige hundert Punkte zum Browser gehen.
  const HISTORY_DAYS = 120;
  const RANGES = { '1h': [3600, 0], '6h': [6 * 3600, 120], '24h': [86400, 300], '7d': [7 * 86400, 1800], '30d': [30 * 86400, 7200], '120d': [120 * 86400, 21600] };
  const HISTORY_KINDS = [...TEL_KINDS, 'signal', 'neighbors'];
  async function history(numIn, kind, range) {
    const num = Number(numIn) >>> 0;
    if (!num) throw httpErr(400, 'Node fehlt');
    if (!HISTORY_KINDS.includes(kind)) throw httpErr(400, 'Unbekannte Datenart');
    range = RANGES[range] ? range : '24h';
    const [secs, bucket] = RANGES[range];
    const to = Date.now(), from = to - secs * 1000;
    const args = [num, new Date(from), new Date(to + 3600 * 1000)];
    let rows, labels = {};
    // t = Beginn des Zeitfensters (bzw. Zeitpunkt des Rohwerts), field, v
    const binT = bucket ? `date_bin(make_interval(secs => ${bucket}), X, TIMESTAMPTZ '2000-01-01')` : 'X';
    if (TEL_KINDS.includes(kind)) {
      ({ rows } = await pool.query(
        `SELECT ${binT.replace('X', 't.time')} AS t, e.key AS field, avg(e.value::text::float8) AS v
         FROM telemetry t, jsonb_each(t.data) e
         WHERE t.num = $1 AND t.kind = $4 AND t.time >= $2 AND t.time < $3 AND jsonb_typeof(e.value) = 'number'
         GROUP BY 1, 2 ORDER BY 1 LIMIT 40000`, [...args, kind]));
    } else if (kind === 'signal') {
      ({ rows } = await pool.query(
        `SELECT t, field, v FROM (SELECT ${binT.replace('X', 'rx_time')} AS t, avg(snr)::float8 AS snr, avg(rssi)::float8 AS rssi, avg(hops)::float8 AS hops
           FROM packets WHERE from_num = $1 AND rx_time >= $2 AND rx_time < $3 AND NOT replay AND NOT via_mqtt AND NOT is_local AND snr IS NOT NULL
           GROUP BY 1) x CROSS JOIN LATERAL (VALUES ('snr', x.snr), ('rssi', x.rssi), ('hops', x.hops)) f(field, v) ORDER BY 1 LIMIT 40000`, args));
    } else {
      ({ rows } = await pool.query(
        `SELECT ${binT.replace('X', 'time')} AS t, 'n' || neighbor AS field, avg(snr)::float8 AS v
         FROM neighbors WHERE num = $1 AND time >= $2 AND time < $3 GROUP BY 1, 2 ORDER BY 1 LIMIT 40000`, args));
      for (const r of rows) if (!labels[r.field]) labels[r.field] = nameOf(Number(r.field.slice(1)));
    }
    const fields = [], byT = new Map();
    for (const r of rows) {
      if (!fields.includes(r.field)) fields.push(r.field);
      const t = r.t.getTime();
      if (!byT.has(t)) byT.set(t, { t });
      byT.get(t)[r.field] = r.v == null || !Number.isFinite(r.v) ? null : Math.round(r.v * 1000) / 1000;
    }
    const points = [...byT.values()];
    for (const p of points) for (const f of fields) if (!(f in p)) p[f] = null;
    return { num, kind, range, from, to, bucketSecs: bucket, fields, labels, points, count: points.length };
  }

  // ---- Karte: letzte bekannte Position je Node im Zeitraum (Tabelle positions), dazu Spur einer Node --------------------------
  const MAP_RANGES = { '24h': 1, '7d': 7, '30d': 30, '120d': 120, all: null };
  async function mapPositions(range) {
    range = range in MAP_RANGES ? range : '24h';
    const days = MAP_RANGES[range];
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (p.num) p.num, p.time, p.lat, p.lon, p.alt, p.precision, p.source,
              n.long_name, n.short_name, n.role, n.hw_model, n.last_heard, n.hops_away, n.last_snr, n.battery, n.via_mqtt, n.is_unmessagable, n.unmsg_known,
              n.last_transport, n.status_text, COALESCE(n.is_hidden, false) AS is_hidden
       FROM positions p JOIN nodes n ON n.num = p.num
       WHERE p.lat BETWEEN -90 AND 90 AND p.lon BETWEEN -180 AND 180 AND NOT (abs(p.lat) < 0.1 AND abs(p.lon) < 0.1)
         AND p.time < now() + interval '1 hour' ${days ? `AND p.time > now() - make_interval(days => ${days})` : ''}
       ORDER BY p.num, p.time DESC`);
    const home = core.homePosition();
    const me = myNum();
    const fails = await lastFails();
    return {
      range, home: home ? { lat: home.lat, lon: home.lon } : null, reachHours, nodeSettings: nodeSet,
      hidden: rows.filter((r) => r.is_hidden).length,
      nodes: rows.filter((r) => !r.is_hidden).map((r) => {
        const num = Number(r.num), self = num === me;
        const o = { num, name: nameOf(num), short: r.short_name || null, lat: r.lat, lon: r.lon, alt: r.alt, precision: r.precision, time: r.time.getTime(),
          source: r.source, role: r.role, hw_model: r.hw_model, last_heard: self ? selfLastHeard(r.last_heard) : r.last_heard, hops_away: r.hops_away,
          snr: r.last_snr, battery: r.battery, via_mqtt: r.via_mqtt, is_unmessagable: !!r.is_unmessagable, unmsg_role: self ? null : unmsgRole(r.is_unmessagable, r.unmsg_known, r.role), self,
          transport: r.last_transport || null, status: r.status_text || null, air: !self && isAirborne(r.alt) };
        o.reach = reachOf(num, o.last_heard, fails, self);
        if (home && !self) { o.meters = Math.round(distance(home, r)); o.bearing = Math.round(bearing(home, r)); }
        return o;
      }),
    };
  }
  async function mapTrack(numIn, range) {
    const num = Number(numIn) >>> 0;
    if (!num) throw httpErr(400, 'Node fehlt');
    range = range in MAP_RANGES ? range : '24h';
    const days = MAP_RANGES[range];
    const { rows } = await pool.query(
      `SELECT time, lat, lon, alt FROM (SELECT time, lat, lon, alt FROM positions WHERE num = $1 AND NOT (lat = 0 AND lon = 0)
         AND time < now() + interval '1 hour' ${days ? `AND time > now() - make_interval(days => ${days})` : ''} ORDER BY time DESC LIMIT 2000) x ORDER BY time`, [num]);
    return { num, range, points: rows.map((r) => ({ t: r.time.getTime(), lat: r.lat, lon: r.lon, alt: r.alt })) };
  }

  // GPS-Verlauf einer Node (Vollansicht): jede gespeicherte Position mit genauen Koordinaten, neueste zuerst, seitenweise
  async function positionHistory(numIn, beforeIn, limitIn) {
    const num = Number(numIn) >>> 0;
    if (!num) throw httpErr(400, 'Node fehlt');
    const lim = clamp(Number(limitIn) || 50, 1, 500);
    const before = beforeIn ? new Date(beforeIn) : new Date(Date.now() + 3600e3);
    if (Number.isNaN(before.getTime())) throw httpErr(400, 'Ungültiger Zeitpunkt');
    const [{ rows }, cnt] = await Promise.all([
      pool.query(`SELECT time, lat, lon, alt, precision, sats, speed, source FROM positions WHERE num = $1 AND NOT (lat = 0 AND lon = 0) AND time < $2
                  ORDER BY time DESC LIMIT $3`, [num, before, lim + 1]),
      pool.query('SELECT count(*)::int AS n FROM positions WHERE num = $1 AND NOT (lat = 0 AND lon = 0)', [num]),
    ]);
    return {
      num, total: cnt.rows[0].n, hasMore: rows.length > lim,
      points: rows.slice(0, lim).map((r) => ({ t: r.time.getTime(), lat: r.lat, lon: r.lon, alt: r.alt, precision: r.precision || 0, sats: r.sats, speed: r.speed, source: r.source })),
    };
  }

  // Die eigene Node hört sich nicht selbst; "zuletzt gehört" kommt aus ihren lokalen Paketen (core.js), die neuer sein können als die Zeile in nodes
  function selfLastHeard(dbValue) {
    const db = dbValue ? new Date(dbValue).getTime() : 0;
    const t = Math.max(db, core.nodes.get(myNum())?.lastHeard || 0);
    return t ? new Date(t) : dbValue;
  }

  // ---- Admin-Nachrichten an die eigene Node -----------------------------------------------------------------------------
  const Admin = () => core.root.lookupType('meshtastic.AdminMessage');
  function adminPacket(obj) {
    const A = Admin();
    const payload = A.encode(A.fromObject(obj)).finish();
    return core.encodePacket({ to: myNum(), channel: 0, portnum: 6, payload, wantAck: true, hopLimit: 0 });
  }
  function sendAdmin(list, auditId, label) {
    for (const obj of list) {
      const pkt = adminPacket(obj);
      adminIds.set(pkt.id, { auditId });
      enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: ADMIN_GAP_MS, label });
    }
    setTimeout(() => { for (const [id, v] of adminIds) if (v.auditId === auditId) adminIds.delete(id); }, 120000).unref();
  }
  async function audit(action, target, oldV, newV, client, status = 'sent', detail = null) {
    const r = await pool.query('INSERT INTO panel_audit (action, target, old, new, status, detail, client) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [action, target, oldV == null ? null : JSON.stringify(oldV), newV == null ? null : JSON.stringify(newV), status, detail, client]);
    return r.rows[0].id;
  }
  async function auditFail(packetId, why) {
    const a = adminIds.get(packetId);
    if (!a) return;
    adminIds.delete(packetId);
    await pool.query("UPDATE panel_audit SET status = 'failed', detail = $2 WHERE id = $1 AND status IN ('sent')", [a.auditId, `Node lehnt ab: ${why || 'unbekannt'}`]);
    if (pendingVerify?.auditId === a.auditId) { clearTimeout(pendingVerify.timer); pendingVerify = null; }
    emit('config', { event: 'failed', detail: `Die Node hat die Änderung abgelehnt (${why || 'unbekannt'}).` });
  }

  // Fernverwaltung anderer Nodes (remote.js): Antworten kommen als Pakete, Ablehnungen als Routing-Fehler (noteRouting)
  const remote = createRemote({ core, SET, enqueue, audit, emit, myNum, nodeId, nameOf: (n) => nameOf(n), fieldsView: (f, c) => fieldsView(f, c), httpErr, pool, log });
  core.on('packet', (p) => { if (ready) remote.onPacket(p); });

  // Abdeckungs- und Sichtlinien-Planer (planner.js): Punkte als Koordinaten oder als Node ({num}, letzte bekannte Position)
  const planner = createPlanner({ url: ELEVATION_URL, httpErr, log });
  let planBusy = false;
  async function planPoint(p) {
    if (p && p.num != null && p.lat == null) {
      const { rows } = await pool.query('SELECT lat, lon FROM nodes WHERE num = $1 AND lat IS NOT NULL AND NOT (lat = 0 AND lon = 0)', [Number(p.num) >>> 0]);
      if (!rows[0]) throw httpErr(400, 'Für diese Node ist keine Position bekannt.');
      return { lat: rows[0].lat, lon: rows[0].lon };
    }
    return p;
  }
  async function planView() {
    const { rows } = myNum() != null ? await pool.query('SELECT lat, lon, alt FROM nodes WHERE num = $1 AND lat IS NOT NULL AND NOT (lat = 0 AND lon = 0)', [myNum()]) : { rows: [] };
    let host = null;
    try { host = planner.enabled ? new URL(ELEVATION_URL).host : null; } catch { /* egal */ }
    return { enabled: planner.enabled, host, home: rows[0] ? { lat: rows[0].lat, lon: rows[0].lon } : null, defaults: planner.defaultsFrom(core.config.lora || {}), state: planner.state() };
  }
  async function planRun(kind, q) {
    if (planBusy || planJob?.state === 'running') throw httpErr(409, 'Es läuft schon eine Berechnung. Bitte warten, bis sie fertig ist.');
    const defaults = planner.defaultsFrom(core.config.lora || {});
    if (kind === 'profile') {
      planBusy = true;
      try { return await planner.profile({ ...q, a: await planPoint(q.a), b: await planPoint(q.b) }, defaults); } finally { planBusy = false; }
    }
    // Abdeckung: kann wegen der Grenzen von Open-Meteo Minuten dauern, deshalb als Auftrag im Hintergrund (Fortschritt per Live-Meldung)
    const plan = planner.coveragePlan({ ...q, center: await planPoint(q.center) }, defaults);
    const job = planJob = { state: 'running', done: 0, total: plan.need, etaSec: plan.etaSec, startedAt: Date.now(), result: null, error: null };
    plan.run((done, total) => { job.done = done; job.total = total; emit('plan', { event: 'progress', done, total }); })
      .then((r) => { job.state = 'done'; job.result = r; emit('plan', { event: 'done' }); })
      .catch((e) => { job.state = 'error'; job.error = e.message; emit('plan', { event: 'error', error: e.message }); });
    return { ok: true, need: plan.need, etaSec: plan.etaSec };
  }
  let planJob = null; // letzter Abdeckungs-Auftrag: { state: running|done|error, done, total, etaSec, result, error }

  // Knoten-Merker (Favorit, Ignorieren, Stumm)
  const FLAGS = {
    favorite: { on: 'setFavoriteNode', off: 'removeFavoriteNode', col: 'is_favorite', prop: 'isFavorite' },
    ignored: { on: 'setIgnoredNode', off: 'removeIgnoredNode', col: 'is_ignored', prop: 'isIgnored' },
    muted: { toggle: 'toggleMutedNode', col: 'is_muted', prop: 'isMuted' },
  };
  async function setNodeFlag({ num, flag, value }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    const f = FLAGS[flag];
    if (!f) throw httpErr(400, 'Unbekannter Merker');
    num = Number(num) >>> 0;
    if (!core.nodes.has(num) || num === myNum()) throw httpErr(400, 'Für diese Node kann der Merker nicht gesetzt werden.');
    assertBridge('manage');
    value = !!value;
    const cur = await pool.query(`SELECT ${f.col} AS v FROM nodes WHERE num = $1`, [num]);
    if (!cur.rows[0]) throw httpErr(404, 'Node nicht gefunden');
    if (!!cur.rows[0].v === value) return { ok: true, unchanged: true };
    const msg = f.toggle ? { [f.toggle]: num } : { [value ? f.on : f.off]: num };
    const pkt = adminPacket(msg);
    const auditId = await audit('node-flag', `${nodeId(num)} ${flag}`, { value: !value }, { value }, client);
    adminIds.set(pkt.id, { auditId });
    statusHooks.set(pkt.id, async () => {
      await pool.query(`UPDATE nodes SET ${f.col} = $2 WHERE num = $1`, [num, value]);
      const n = core.nodes.get(num);
      if (n) n[f.prop] = value;
      await pool.query("UPDATE panel_audit SET status = 'verified' WHERE id = $1 AND status = 'sent'", [auditId]);
      emit('node', { num });
    });
    setTimeout(() => statusHooks.delete(pkt.id), 300000).unref();
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: ADMIN_GAP_MS, label: `Merker ${flag}` });
    return { ok: true };
  }

  // ---- Einstellungen (alle Werte) ---------------------------------------------------------------------------------------
  // Formulare, Risikostufen, Eingabeprüfung und Kanal-Links liefert panel-settings.js (aus der Protobuf-Definition der Firmware).
  const setPath = SET.setPath;

  function currentSection(key) {
    if (key === 'owner') return core.me?.user ? { ...core.me.user } : null;
    if (key.startsWith('config.')) return core.config[key.slice(7)] || null;
    if (key.startsWith('module.')) return core.moduleConfig[key.slice(7)] || null;
    if (key.startsWith('channel.')) return core.channels[Number(key.slice(8))] || null;
    return null;
  }
  // Nachbar-Info über Funk: Die Firmware (NeighborInfoModule) sendet trotz "Auch über Funk senden" nur an Apps und MQTT,
  // wenn der Hauptkanal der Standardkanal ist (Schlüssel = Standard [0x01] und Name = Name des Presets) UND die Node auf dem
  // Standard-Frequenzplatz funkt. Frequenzplatz: nur channel_num 0 zählt hier als Standard (ein von Hand gesetzter Platz kann
  // zufällig derselbe sein; dann fehlt der Hinweis eben). true = sendet nicht über Funk.
  function neighborNoLora() {
    const lora = core.config.lora;
    if (!lora || lora.usePreset === false) return false;
    const i = Object.keys(core.channels).map(Number).find((n) => core.channels[n]?.role === 'PRIMARY') ?? 0;
    const psk = core.channels[i]?.settings?.psk || '';
    const key = psk ? Buffer.from(psk, 'base64') : Buffer.alloc(0);
    const defaultKey = key.length === 1 && key[0] === 1;
    const name = core.channels[i]?.settings?.name || '';
    const defaultName = !name || name === core.presetName();
    return defaultKey && defaultName && !lora.channelNum;
  }
  const isChannelActive = (i) => { const ch = core.channels[i]; return !!ch && (ch.role === 'PRIMARY' || ch.role === 'SECONDARY'); };
  const freeSlots = () => { const out = []; for (let i = 1; i < SET.MAX_CHANNELS; i++) if (!isChannelActive(i)) out.push(i); return out; };

  function schemaFor(key) {
    const fields = SET.descriptors(key);
    if (!fields) return null;
    const meta = SET.sectionMeta(key);
    if (key.startsWith('channel.')) {
      const i = Number(key.slice(8));
      if (!(i >= 0 && i < SET.MAX_CHANNELS) || !isChannelActive(i)) return null;
      // Länge des Schlüssels (0 = keiner, 1 = Standard): auf solchen öffentlichen Kanälen begrenzt die Firmware die Positionsgenauigkeit
      return { key, ...meta, title: `Kanal ${i}: ${core.channelName(i)}`, fields, keyBytes: SET.b64len(core.channels[i]?.settings?.psk || '') };
    }
    if (key !== 'owner' && !currentSection(key)) return null;
    if (key === 'module.neighborInfo') return { key, ...meta, title: SET.TITLES[key], fields, noLora: neighborNoLora() };
    return { key, ...meta, title: SET.TITLES[key], fields };
  }

  // Wert so, wie er im Änderungsprotokoll stehen darf (Geheimnisse maskiert)
  const uiOf = (f, v) => { const t = {}; setPath(t, f.k, v); return SET.uiValue(f, t); };
  const logVal = (f, v) => (f.secret || f.type === 'keys' ? '(Wert geändert)' : f.type === 'json' ? JSON.stringify(v) : uiOf(f, v));
  const logOld = (f, cur) => (f.secret || f.type === 'keys' ? '(Wert)' : SET.uiValue(f, cur));

  // Felder eines Abschnitts für die Oberfläche (eigene Node und Fernverwaltung)
  function fieldsView(fields, cur) {
    return fields.map((f) => ({
      k: f.k, label: f.label, type: f.type, unit: f.unit || null, min: f.min ?? null, max: f.max ?? null, maxBytes: f.maxBytes ?? null,
      help: f.help || null, tier: f.tier, numeric: !!f.numeric, options: f.options || null, advanced: !!f.advanced, raw: f.raw, secret: !!f.secret, dep: f.dep || null, deprecated: f.deprecated || null,
      value: SET.uiValue(f, cur),
    }));
  }

  async function configView() {
    const loaded = isLoaded();
    const sections = [];
    if (loaded) {
      const keys = SET.sectionKeys(core);
      const order = [...keys.node, 'config.lora', ...Array.from({ length: SET.MAX_CHANNELS }, (_, i) => `channel.${i}`), ...keys.modules];
      for (const key of order) {
        const s = schemaFor(key);
        if (!s) continue;
        const cur = currentSection(key);
        sections.push({
          key, group: s.group, title: s.title, hint: s.hint || null, tier: s.tier || 1, wiki: s.wiki || null, keyBytes: s.keyBytes ?? null, noLora: s.noLora ?? null,
          fields: fieldsView(s.fields, cur),
        });
      }
    }
    // Was das Panel nicht als Formular führt (z. B. Session-Key), nur zur Ansicht und ohne Geheimnisse
    const readonly = [];
    if (loaded) {
      for (const [k, v] of Object.entries(core.config)) if (!SET.SECTION_TYPES[`config.${k}`] && v && Object.keys(v).length) readonly.push({ key: `config.${k}`, title: k, data: scrub(JSON.parse(JSON.stringify(v))) });
    } else {
      const { rows } = await pool.query('SELECT section, data FROM radio_config WHERE receiver = $1 ORDER BY section', [myNum()]);
      for (const r of rows) if (!r.section.startsWith('channel.') && !r.section.startsWith('extra.')) readonly.push({ key: r.section, title: SET.TITLES[r.section] || r.section, data: r.data });
    }
    return {
      loaded, loadedAt: loadedAt || null,
      me: myNum() ? { name: nameOf(myNum()), firmware: core.metadata?.firmwareVersion || null } : null,
      sections, readonly,
      channels: { max: SET.MAX_CHANNELS, free: loaded ? freeSlots() : [], precisionOptions: SET.PRECISION_OPTIONS },
      fixedPosition: loaded ? !!core.config.position?.fixedPosition : null,
      regionPresets: await regionPresets(),
    };
  }

  // Nach dem Senden bestätigt die Node die Werte: entweder meldet sie nach einem Neustart ihre Konfiguration neu, oder wir fordern sie
  // nach einigen Sekunden selbst an. Beim nächsten vollständigen Block ruft verifyPending() check() auf (liefert die Abweichungen).
  function startVerify(auditId, target, check) {
    pendingVerify = { auditId, target, check, startedAt: Date.now(), timer: null, resyncTimer: null };
    pendingVerify.resyncTimer = setTimeout(() => { if (pendingVerify?.auditId === auditId) { resync.wanted = true; wake(); } }, Math.max(RESYNC_AFTER_MS, VERIFY_AFTER_MS + 500));
    pendingVerify.timer = setTimeout(async () => {
      if (pendingVerify?.auditId !== auditId) return;
      pendingVerify = null;
      await pool.query("UPDATE panel_audit SET detail = 'Keine Rückmeldung der Node zur Kontrolle' WHERE id = $1 AND status = 'sent'", [auditId]).catch(() => {});
      emit('config', { event: 'unverified', target });
    }, 120000);
    emit('config', { event: 'sent', target });
  }

  function writePrechecks() {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    if (!isLoaded()) throw httpErr(409, 'Die Einstellungen der Node sind noch nicht geladen. Bitte „Neu laden“ drücken.');
    assertBridge('manage');
    if (pendingVerify) throw httpErr(409, 'Es läuft noch eine andere Änderung. Bitte warten, bis sie bestätigt ist.');
  }
  const needConfirm = (tier, confirm, what = 'Diese Änderung') => {
    if (tier >= 3 && confirm !== 'danger') throw httpErr(428, `${what} ist gefährlich und braucht eine ausdrückliche Bestätigung.`, { needConfirm: 3 });
    if (tier === 2 && confirm !== true && confirm !== 'danger') throw httpErr(428, `${what} braucht eine ausdrückliche Bestätigung.`, { needConfirm: 2 });
  };

  async function writeConfig({ target, changes, confirm }, client) {
    writePrechecks();
    if (typeof target !== 'string') throw httpErr(400, 'Ungültige Angabe');
    const s = schemaFor(target);
    if (!s) throw httpErr(400, 'Diesen Bereich gibt es auf der Node nicht oder er ist nicht änderbar.');
    const cur = currentSection(target);
    if (!cur && target !== 'owner') throw httpErr(409, 'Der aktuelle Stand dieses Bereichs ist nicht bekannt. Bitte „Neu laden“ drücken.');
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw httpErr(400, 'Keine Änderungen angegeben');
    const oldV = {}, newV = {}, final = {};
    let maxTier = 1;
    for (const [k, raw] of Object.entries(changes)) {
      const f = s.fields.find((x) => x.k === k);
      if (!f) throw httpErr(400, `Das Feld „${k}“ gibt es in diesem Bereich nicht.`);
      let v;
      try { v = SET.validate(f, raw, cur || {}); } catch (e) { throw httpErr(e.status || 400, e.message); }
      if (SET.normCur(f, cur || {}) === SET.normNew(f, v)) continue;
      oldV[k] = logOld(f, cur || {}); newV[k] = logVal(f, v); final[k] = v;
      maxTier = Math.max(maxTier, f.tier);
    }
    if (!Object.keys(final).length) throw httpErr(400, 'Es hat sich nichts geändert.');
    needConfirm(maxTier, confirm);

    // Zusammensetzen: aktueller Stand der Node + geänderte Felder (Unverändertes, auch Schlüssel/Passwörter, geht unverändert wieder an die Node)
    const merged = JSON.parse(JSON.stringify(cur || {}));
    for (const [k, v] of Object.entries(final)) setPath(merged, k, v);
    let setMsg;
    if (target === 'owner') {
      setMsg = { setOwner: { longName: merged.longName, shortName: merged.shortName, isLicensed: !!merged.isLicensed, isUnmessagable: !!merged.isUnmessagable } };
    } else if (target.startsWith('config.')) setMsg = { setConfig: { [target.slice(7)]: merged } };
    else if (target.startsWith('module.')) setMsg = { setModuleConfig: { [target.slice(7)]: merged } };
    else { merged.index = Number(target.slice(8)); setMsg = { setChannel: merged }; }

    const auditId = await audit('config', target, oldV, newV, client, 'sent', maxTier >= 3 ? 'gefährliche Änderung bestätigt' : null);
    // Gemessen am echten Gerät (08.11.2026, Laufzeit der Node): commit_edit_settings startet die Node IMMER neu. setChannel allein speichert OHNE Neustart.
    // setOwner (Name) startet die Node auch allein neu (347 s -> 26 s). config.* und module.* brauchen ohnehin einen Neustart, dort bleibt es bei EINER
    // Transaktion (ein Neustart statt mehrerer). Name und Kanäle gehen als Einzelpaket.
    const transactional = target.startsWith('config.') || target.startsWith('module.');
    const reboots = transactional || target === 'owner';
    sendAdmin(transactional ? [{ beginEditSettings: true }, setMsg, { commitEditSettings: true }] : [setMsg], auditId, `Einstellung ${target}`);
    startVerify(auditId, target, () => {
      const cur2 = currentSection(target) || {};
      const bad = [];
      for (const [k, want] of Object.entries(final)) {
        const f = s.fields.find((x) => x.k === k);
        if (SET.normCur(f, cur2) !== SET.normNew(f, want)) bad.push({ k, want: logVal(f, want), got: f.secret || f.type === 'keys' ? '(anderer Wert)' : SET.uiValue(f, cur2) });
      }
      return bad;
    });
    return { ok: true, changed: Object.keys(final), tier: maxTier, restart: reboots };
  }

  async function verifyPending() {
    const pv = pendingVerify;
    if (!pv || Date.now() - pv.startedAt < VERIFY_AFTER_MS) return;
    clearTimeout(pv.timer); clearTimeout(pv.resyncTimer);
    pendingVerify = null;
    let bad = [];
    try { bad = pv.check(); } catch (e) { bad = [{ k: '?', want: '', got: e.message }]; }
    const ok = bad.length === 0;
    // Den Vermerk vom Senden (z. B. "gefährliche Änderung bestätigt", "ohne eigenen Schlüssel angelegt") behalten und das Ergebnis anhängen
    await pool.query(`UPDATE panel_audit SET status = $2, detail = CASE WHEN detail IS NULL OR detail = '' THEN $3 ELSE detail || '. ' || $3 END
                      WHERE id = $1 AND status = $4`,
      [pv.auditId, ok ? 'verified' : 'mismatch', ok ? 'Die Node hat die Werte bestätigt' : `Abweichung: ${bad.map((b) => `${b.k} ist ${b.got}, erwartet ${b.want}`).join('; ')}`, 'sent']).catch(() => {});
    emit('config', { event: ok ? 'verified' : 'mismatch', target: pv.target, bad });
  }

  // ---- Kanäle: anlegen, entfernen, teilen -------------------------------------------------------------------------------
  const keyType = (psk) => SET.keyInfo(SET.b64len(psk || ''));
  const sameChannel = (a, b) => (a.name || '') === (b.name || '') && (a.psk || '') === (b.psk || '');
  const activeSettings = () => core.channels.filter((c, i) => c && isChannelActive(i)).map((c) => c.settings || {});

  async function channelAdd({ name, keyMode, key, uplink, downlink, precision, url, confirm }, client) {
    writePrechecks();
    needConfirm(2, confirm, 'Einen Kanal anlegen');
    const free = freeSlots();
    if (!free.length) throw httpErr(409, `Alle ${SET.MAX_CHANNELS} Kanalplätze sind belegt. Entferne zuerst einen Kanal.`);
    let list;
    try {
      if (url) {
        const set = SET.parseUrl(url);
        list = set.settings.filter((st) => !activeSettings().some((h) => sameChannel(h, st)));
        if (!list.length) throw httpErr(409, 'Alle Kanäle aus dem Link sind auf der Node schon vorhanden.');
      } else {
        list = [SET.newChannelSettings({ name, keyMode, key, uplink, downlink, precision })];
        if (activeSettings().some((h) => sameChannel(h, list[0]))) throw httpErr(409, 'Einen Kanal mit diesem Namen und Schlüssel gibt es schon.');
      }
    } catch (e) { throw httpErr(e.status || 400, e.message); }
    if (list.length > free.length) throw httpErr(409, `Es sind nur noch ${free.length} Kanalplätze frei, der Link bringt ${list.length} Kanäle mit.`);

    const idx = list.map((_, i) => free[i]);
    const msgs = list.map((settings, i) => ({ setChannel: { index: idx[i], role: 'SECONDARY', settings } })); // ohne Transaktion: kein Neustart der Node
    const auditId = await audit('channel-add', idx.map((i) => `channel.${i}`).join(','), null,
      list.map((st, i) => ({ index: idx[i], name: st.name || '', schluessel: keyType(st.psk), uplink: !!st.uplinkEnabled, downlink: !!st.downlinkEnabled, genauigkeit: st.moduleSettings?.positionPrecision || 0 })), client,
      'sent', url ? 'aus Link importiert' : (keyMode === 'default' || keyMode === 'none' ? 'ohne eigenen Schlüssel angelegt' : null));
    sendAdmin(msgs, auditId, 'Kanal anlegen');
    startVerify(auditId, `channel.${idx[0]}`, () => {
      const bad = [];
      list.forEach((st, i) => {
        const c = core.channels[idx[i]];
        if (!c || c.role !== 'SECONDARY') bad.push({ k: `channel.${idx[i]}`, want: 'angelegt', got: 'fehlt' });
        else if (!sameChannel(c.settings || {}, st)) bad.push({ k: `channel.${idx[i]}`, want: 'Name und Schlüssel wie gesendet', got: 'anders' });
      });
      return bad;
    });
    return { ok: true, indices: idx, count: list.length };
  }

  async function channelRemove({ index, confirm }, client) {
    writePrechecks();
    index = Number(index);
    if (!Number.isInteger(index) || index < 1 || index >= SET.MAX_CHANNELS) throw httpErr(400, 'Der Hauptkanal (0) lässt sich nicht entfernen.');
    if (!isChannelActive(index)) throw httpErr(409, 'Dieser Kanalplatz ist nicht belegt.');
    needConfirm(3, confirm, 'Einen Kanal zu entfernen');
    const st = core.channels[index].settings || {};
    const auditId = await audit('channel-remove', `channel.${index}`, { name: st.name || '', schluessel: keyType(st.psk) }, { entfernt: true }, client);
    sendAdmin([{ setChannel: { index, role: 'DISABLED' } }], auditId, 'Kanal entfernen'); // ohne Transaktion: kein Neustart der Node
    startVerify(auditId, `channel.${index}`, () => (isChannelActive(index) ? [{ k: `channel.${index}`, want: 'entfernt', got: 'noch aktiv' }] : []));
    return { ok: true, index };
  }

  // Link zum Teilen: enthält den Schlüssel im Klartext. Nur auf ausdrücklichen Klick, wird protokolliert (ohne den Schlüssel).
  async function channelShare({ index, confirm }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    if (!isLoaded()) throw httpErr(409, 'Die Einstellungen der Node sind noch nicht geladen. Bitte „Neu laden“ drücken.');
    needConfirm(2, confirm, 'Den Kanal-Link anzuzeigen');
    index = Number(index);
    if (!Number.isInteger(index) || index < 0 || index >= SET.MAX_CHANNELS || !isChannelActive(index)) throw httpErr(409, 'Dieser Kanal ist nicht aktiv.');
    const st = core.channels[index].settings || {};
    const share = { name: st.name || '' };
    if (st.psk) share.psk = st.psk;
    if (st.channelNum) share.channelNum = st.channelNum;
    const lora = core.config.lora || {};
    const url = SET.shareUrl([share], lora), meshtasticUrl = SET.shareUrl([share], lora, 'meshtastic');
    await audit('channel-share', `channel.${index}`, null, { name: share.name, schluessel: keyType(st.psk) }, client, 'verified', 'Link zum Teilen angezeigt');
    return { url, meshtasticUrl, name: share.name || core.channelName(index), keyInfo: keyType(st.psk), index };
  }

  async function setFixedPosition({ lat, lon, alt, remove, confirm }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    assertBridge('manage');
    if (confirm !== true) throw httpErr(428, 'Diese Änderung braucht eine ausdrückliche Bestätigung.', { needConfirm: true });
    if (remove) {
      const id = await audit('fixed-position', 'Position', { fixed: true }, { fixed: false }, client);
      sendAdmin([{ removeFixedPosition: true }], id, 'Feste Position entfernen');
      return { ok: true };
    }
    lat = Number(lat); lon = Number(lon); alt = Number(alt ?? 0);
    if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180) || !Number.isFinite(alt) || alt < -500 || alt > 9000) throw httpErr(400, 'Ungültige Koordinaten');
    const pos = { latitudeI: Math.round(lat * 1e7), longitudeI: Math.round(lon * 1e7), altitude: Math.round(alt) };
    const id = await audit('fixed-position', 'Position', null, { lat: Number(lat.toFixed(5)), lon: Number(lon.toFixed(5)), alt: pos.altitude }, client);
    sendAdmin([{ setFixedPosition: pos }], id, 'Feste Position');
    return { ok: true };
  }

  async function reboot({ confirm }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    assertBridge('manage');
    if (confirm !== true) throw httpErr(428, 'Diese Änderung braucht eine ausdrückliche Bestätigung.', { needConfirm: true });
    const id = await audit('reboot', 'Node', null, { seconds: 5 }, client);
    sendAdmin([{ rebootSeconds: 5 }], id, 'Neustart');
    return { ok: true };
  }

  // ---- Wegpunkte (WAYPOINT_APP) -----------------------------------------------------------------------------------------
  // Wegpunkte gehen als Rundruf auf einem Kanal ins Netz. Die Node spiegelt eigene Sendungen nicht zurück, deshalb trägt das Panel
  // eigene Wegpunkte selbst in die Tabelle ein. Löschen = denselben Wegpunkt mit abgelaufenem Ablaufdatum senden (wie die Apps).
  const Waypoint = () => core.root.lookupType('meshtastic.Waypoint');
  let wpLast = 0;
  const wpRow = (r) => {
    const me = myNum();
    const locked = Number(r.locked_to) || 0;
    return {
      id: Number(r.id), from: r.from_num == null ? null : Number(r.from_num), fromName: r.from_num == null ? null : nameOf(Number(r.from_num)),
      mine: Number(r.from_num) === me, channel: r.channel, lat: r.lat, lon: r.lon, name: r.name || '', description: r.description || '',
      icon: Number(r.icon) > 0 && Number(r.icon) <= 0x10ffff ? String.fromCodePoint(Number(r.icon)) : null, // Wert kommt aus dem Funknetz expire: r.expire ? r.expire.getTime() : null, lockedTo: locked || null,
      editable: !locked || locked === me, updated: r.updated.getTime(), deleted: r.deleted,
    };
  };
  async function waypoints(all) {
    const { rows } = await pool.query(`SELECT * FROM waypoints WHERE ${all ? 'true' : 'NOT deleted AND (expire IS NULL OR expire > now())'} ORDER BY updated DESC LIMIT 500`);
    return { waypoints: rows.map(wpRow), channels: activeChannels() };
  }
  function wpCheck() {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    if (!isLoaded()) throw httpErr(409, 'Die Einstellungen der Node sind noch nicht geladen. Bitte kurz warten.');
    assertBridge();
    if (Date.now() - wpLast < 10000) throw httpErr(429, 'Bitte 10 Sekunden zwischen zwei Wegpunkten warten.');
  }
  async function wpSend(w, channel, label, client) {
    const air = await airUtil();
    if (air != null && air >= AIR_STOP && String(core.config.lora?.region || 'EU_868').startsWith('EU')) throw httpErr(429, 'Die Sendezeit der letzten Stunde ist fast aufgebraucht. Bitte später senden.');
    wpLast = Date.now();
    const W = Waypoint();
    const payload = W.encode(W.fromObject(w)).finish();
    const pkt = core.encodePacket({ to: BROADCAST, channel, portnum: 8, payload, wantAck: true });
    const row = await insertOut({ kind: 'waypoint', to: BROADCAST, channel, text: `${label}: ${w.name}`, packetId: pkt.id, client });
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: 1500, label });
    return row;
  }
  async function saveWaypoint({ id, lat, lon, name, description, icon, expireHours, locked, channel }, client) {
    wpCheck();
    let cur = null;
    if (id != null && id !== '') {
      const r = await pool.query('SELECT * FROM waypoints WHERE id = $1', [Number(id) >>> 0]);
      cur = r.rows[0];
      if (!cur) throw httpErr(404, 'Wegpunkt nicht gefunden');
      if (!wpRow(cur).editable) throw httpErr(403, 'Diesen Wegpunkt darf nur die Node ändern, die ihn gesperrt hat.');
    }
    lat = Number(lat); lon = Number(lon);
    if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180) || (lat === 0 && lon === 0)) throw httpErr(400, 'Ungültige Koordinaten');
    name = String(name ?? '').trim();
    description = String(description ?? '').trim();
    if (!name) throw httpErr(400, 'Der Wegpunkt braucht einen Namen.');
    if (byteLen(name) > 29) throw httpErr(400, 'Der Name darf höchstens 29 Byte lang sein.');
    if (byteLen(description) > 99) throw httpErr(400, 'Die Beschreibung darf höchstens 99 Byte lang sein.');
    if (/[\u0000-\u001f]/.test(name + description)) throw httpErr(400, 'Name oder Beschreibung enthalten Steuerzeichen.');
    const ic = String(icon ?? '').trim();
    if (ic && [...ic].length > 2) throw httpErr(400, 'Als Symbol bitte ein einzelnes Emoji wählen.');
    const hours = Number(expireHours) || 0;
    if (!Number.isInteger(hours) || hours < 0 || hours > 8760) throw httpErr(400, 'Ablauf: erlaubt sind 0 (nie) bis 8760 Stunden.');
    channel = channel == null || channel === '' ? (cur?.channel ?? 0) : Number(channel);
    if (!activeChannels().some((c) => c.index === channel)) throw httpErr(400, 'Dieser Kanal ist nicht aktiv.');
    const wid = cur ? Number(cur.id) : core.newPacketId();
    const w = { id: wid, latitudeI: Math.round(lat * 1e7), longitudeI: Math.round(lon * 1e7), name, description, lockedTo: locked ? myNum() : 0 };
    if (ic) w.icon = ic.codePointAt(0);
    if (hours) w.expire = Math.floor(Date.now() / 1000) + hours * 3600;
    await wpSend(w, channel, cur ? 'Wegpunkt geändert' : 'Wegpunkt', client);
    await pool.query(`INSERT INTO waypoints (id, from_num, channel, lat, lon, name, description, icon, expire, locked_to, updated, deleted)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now(), false)
      ON CONFLICT (id) DO UPDATE SET from_num = EXCLUDED.from_num, channel = EXCLUDED.channel, lat = EXCLUDED.lat, lon = EXCLUDED.lon, name = EXCLUDED.name,
        description = EXCLUDED.description, icon = EXCLUDED.icon, expire = EXCLUDED.expire, locked_to = EXCLUDED.locked_to, updated = now(), deleted = false`,
    [wid, myNum(), channel, lat, lon, name, description, w.icon || null, w.expire ? new Date(w.expire * 1000) : null, w.lockedTo || null]);
    emit('waypoint', { id: wid });
    return { ok: true, id: wid };
  }
  async function deleteWaypoint({ id }, client) {
    wpCheck();
    const r = await pool.query('SELECT * FROM waypoints WHERE id = $1', [Number(id) >>> 0]);
    const cur = r.rows[0];
    if (!cur) throw httpErr(404, 'Wegpunkt nicht gefunden');
    if (!wpRow(cur).editable) throw httpErr(403, 'Diesen Wegpunkt darf nur die Node ändern, die ihn gesperrt hat.');
    const w = { id: Number(cur.id), latitudeI: Math.round(cur.lat * 1e7), longitudeI: Math.round(cur.lon * 1e7), name: cur.name || '', description: cur.description || '', expire: 1 };
    if (cur.icon) w.icon = Number(cur.icon);
    if (cur.locked_to) w.lockedTo = Number(cur.locked_to);
    await wpSend(w, cur.channel || 0, 'Wegpunkt löschen', client);
    await pool.query('UPDATE waypoints SET deleted = true, expire = to_timestamp(1), updated = now() WHERE id = $1', [cur.id]);
    emit('waypoint', { id: Number(cur.id) });
    return { ok: true };
  }

  // ---- Konfiguration der Node sichern und wiederherstellen ---------------------------------------------------------------
  // Sichern: alle Abschnitte als JSON-Datei. Geheimnisse (WLAN, private Schlüssel, Admin-Schlüssel, Passwörter, PINs) kommen nie hinein;
  // die Kanalschlüssel nur auf ausdrücklichen Wunsch (ohne sie lassen sich Kanäle nicht vollständig wiederherstellen).
  // Wiederherstellen: Datei mit dem aktuellen Stand vergleichen, Unterschiede je Abschnitt anzeigen, ausgewählte Abschnitte senden
  // (eine Transaktion, also höchstens ein Neustart). WLAN/Netzwerk und Sicherheit werden nie aus einer Datei übernommen.
  const CFG_FORMAT = 'mesh-control-node-config';
  const NO_RESTORE = new Set(['config.network', 'config.security']);
  const EXPORT_SECRET = /^(psk|password|wifiPsk|wifiSsid|privateKey|adminKey|fixedPin|pinCode|screenLockPin|passkey|sessionPasskey)$/;
  const strip = (v, keepPsk) => (Array.isArray(v) ? v.map((x) => strip(x, keepPsk))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('_') && (!EXPORT_SECRET.test(k) || (keepPsk && k === 'psk'))).map(([k, x]) => [k, strip(x, keepPsk)]))
    : v);

  async function configExport(withKeys, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    if (!isLoaded()) throw httpErr(409, 'Die Einstellungen der Node sind noch nicht geladen. Bitte „Neu laden“ drücken.');
    const u = core.me?.user || {};
    const out = {
      format: CFG_FORMAT, version: 1, exported: new Date().toISOString(), app: `Mesh Control ${require('./package.json').version}`,
      node: { id: nodeId(myNum()), num: myNum(), longName: u.longName || null, shortName: u.shortName || null, firmware: core.metadata?.firmwareVersion || null, hwModel: core.metadata?.hwModel || u.hwModel || null },
      channelKeys: !!withKeys,
      owner: { longName: u.longName || '', shortName: u.shortName || '', isLicensed: !!u.isLicensed, isUnmessagable: !!u.isUnmessagable },
      config: strip(JSON.parse(JSON.stringify(core.config)), false),
      modules: strip(JSON.parse(JSON.stringify(core.moduleConfig)), false),
      channels: core.channels.filter(Boolean).map((c) => strip(JSON.parse(JSON.stringify(c)), !!withKeys)),
    };
    await audit('config-export', 'Konfiguration', null, { kanalschluessel: !!withKeys }, client, 'verified', withKeys ? 'Datei mit Kanalschlüsseln heruntergeladen' : 'Datei ohne Schlüssel heruntergeladen');
    return out;
  }

  // Abschnitt aus der Datei (gleiche Form wie der Speicher der Node)
  function fileSection(file, key) {
    if (key === 'owner') return file.owner || null;
    if (key.startsWith('config.')) return file.config?.[key.slice(7)] ?? null;
    if (key.startsWith('module.')) return file.modules?.[key.slice(7)] ?? null;
    return null;
  }
  function parseCfgFile(file) {
    if (typeof file === 'string') { try { file = JSON.parse(file); } catch { throw httpErr(400, 'Die Datei ist kein gültiges JSON.'); } }
    if (!file || typeof file !== 'object' || file.format !== CFG_FORMAT) throw httpErr(400, 'Das ist keine Konfigurationsdatei von Mesh Control.');
    if (file.version !== 1) throw httpErr(400, 'Diese Version der Konfigurationsdatei wird nicht unterstützt.');
    return file;
  }

  // Unterschiede zwischen Datei und Node je Abschnitt: [{key, title, tier, changes: [{k, label, old, new, tier}], skipped: [{k, label, why}], noRestore, final}]
  function configDiff(file) {
    const out = [];
    const keys = SET.sectionKeys(core);
    const order = [...keys.node, 'config.lora', ...keys.modules];
    for (const key of order) {
      const s = schemaFor(key);
      if (!s) continue;
      const cur = currentSection(key) || {};
      const fsec = fileSection(file, key);
      if (fsec == null || typeof fsec !== 'object') continue;
      const sec = { key, title: s.title, tier: 1, changes: [], skipped: [], noRestore: NO_RESTORE.has(key), final: {} };
      for (const f of s.fields) {
        if (f.secret || f.type === 'keys' || f.type === 'ro' || f.type === 'secret' || f.type === 'secretbytes' || f.type === 'secretint') continue;
        if (EXPORT_SECRET.test(f.k.split('.').pop())) continue; // fehlt in jeder Datei absichtlich (z. B. WLAN-Name), ist also keine Abweichung
        const want = SET.uiValue(f, fsec);
        if (SET.normCur(f, cur) === SET.normCur(f, fsec)) continue;
        let v;
        try { v = SET.validate(f, want, cur); } catch (e) { sec.skipped.push({ k: f.k, label: f.label, why: e.message }); continue; }
        if (SET.normCur(f, cur) === SET.normNew(f, v)) continue;
        sec.changes.push({ k: f.k, label: f.label, old: logOld(f, cur), new: logVal(f, v), tier: f.tier });
        sec.final[f.k] = v;
        sec.tier = Math.max(sec.tier, f.tier);
      }
      if (sec.changes.length || sec.skipped.length) out.push(sec);
    }
    // Kanäle: Name, Schlüssel (nur wenn in der Datei), MQTT, Genauigkeit, Stumm; Rolle (angelegt/entfernt)
    const fch = new Map((Array.isArray(file.channels) ? file.channels : []).map((c) => [Number(c.index) || 0, c]));
    const fields = SET.descriptors('channel.0').filter((f) => !f.secret && f.type !== 'ro');
    for (let i = 0; i < SET.MAX_CHANNELS; i++) {
      const fc = fch.get(i);
      const cur = core.channels[i];
      const fileActive = !!fc && (fc.role === 'PRIMARY' || fc.role === 'SECONDARY');
      const curActive = isChannelActive(i);
      const key = `channel.${i}`;
      const title = `Kanal ${i}: ${fileActive ? fc.settings?.name || core.channelName(i) : core.channelName(i)}`;
      if (!fileActive && !curActive) continue;
      const sec = { key, title, tier: 2, changes: [], skipped: [], noRestore: false, final: null, channel: true };
      if (fileActive && !curActive) {
        if (i === 0) continue;
        if (fc.settings?.psk == null) { sec.skipped.push({ k: 'settings.psk', label: 'Schlüssel', why: 'Die Datei enthält keinen Kanalschlüssel, der Kanal kann nicht angelegt werden.' }); out.push(sec); continue; }
        sec.changes.push({ k: 'role', label: 'Kanal', old: 'nicht belegt', new: `anlegen („${fc.settings?.name || ''}“)`, tier: 2 });
        sec.final = { index: i, role: 'SECONDARY', settings: strip(fc.settings || {}, true) };
      } else if (!fileActive && curActive) {
        if (i === 0) continue;
        sec.changes.push({ k: 'role', label: 'Kanal', old: core.channelName(i), new: 'entfernen', tier: 3 });
        sec.tier = 3;
        sec.final = { index: i, role: 'DISABLED' };
      } else {
        const curS = cur.settings || {}, fs = fc.settings || {};
        const merged = JSON.parse(JSON.stringify(curS));
        for (const f of fields) {
          if (SET.normCur(f, { settings: curS }) === SET.normCur(f, { settings: fs })) continue;
          let v;
          try { v = SET.validate(f, SET.uiValue(f, { settings: fs }), { settings: curS }); } catch (e) { sec.skipped.push({ k: f.k, label: f.label, why: e.message }); continue; }
          sec.changes.push({ k: f.k, label: f.label, old: logOld(f, { settings: curS }), new: logVal(f, v), tier: Math.max(2, f.tier) });
          SET.setPath(merged, f.k.slice(9), v);
        }
        if (fs.psk != null && (fs.psk || '') !== (curS.psk || '')) {
          sec.changes.push({ k: 'settings.psk', label: 'Schlüssel', old: keyType(curS.psk), new: keyType(fs.psk), tier: 2 });
          merged.psk = fs.psk;
        }
        if (sec.changes.length) sec.final = { index: i, role: cur.role, settings: merged };
      }
      sec.tier = Math.max(sec.tier, ...sec.changes.map((c) => c.tier), 2);
      if (sec.changes.length || sec.skipped.length) out.push(sec);
    }
    return out;
  }

  async function configRestore({ file, sections, apply, confirm }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    if (!isLoaded()) throw httpErr(409, 'Die Einstellungen der Node sind noch nicht geladen. Bitte „Neu laden“ drücken.');
    file = parseCfgFile(file);
    const diff = configDiff(file);
    const info = { node: file.node || null, exported: file.exported || null, channelKeys: !!file.channelKeys, sameNode: Number(file.node?.num) === myNum() };
    const view = diff.map(({ final, ...rest }) => rest);
    if (!apply) return { ...info, sections: view };
    writePrechecks();
    const want = new Set(Array.isArray(sections) ? sections : []);
    const pick = diff.filter((s) => want.has(s.key) && !s.noRestore && s.changes.length && s.final && (s.channel || Object.keys(s.final).length));
    if (!pick.length) throw httpErr(400, 'Keine übernehmbaren Abschnitte ausgewählt.');
    const tier = Math.max(...pick.map((s) => s.tier));
    needConfirm(tier, confirm, 'Das Wiederherstellen');

    const msgs = [];
    let needsTx = false;
    for (const s of pick) {
      if (s.channel) { msgs.push({ setChannel: s.final }); continue; }
      const merged = JSON.parse(JSON.stringify(currentSection(s.key) || {}));
      for (const [k, v] of Object.entries(s.final)) setPath(merged, k, v);
      needsTx = true;
      if (s.key === 'owner') msgs.push({ setOwner: { longName: merged.longName, shortName: merged.shortName, isLicensed: !!merged.isLicensed, isUnmessagable: !!merged.isUnmessagable } });
      else if (s.key.startsWith('config.')) msgs.push({ setConfig: { [s.key.slice(7)]: merged } });
      else msgs.push({ setModuleConfig: { [s.key.slice(7)]: merged } });
    }
    const auditId = await audit('config-restore', pick.map((s) => s.key).join(','),
      Object.fromEntries(pick.flatMap((s) => s.changes.map((c) => [`${s.key}.${c.k}`, c.old]))),
      Object.fromEntries(pick.flatMap((s) => s.changes.map((c) => [`${s.key}.${c.k}`, c.new]))), client, 'sent',
      `aus Datei${file.node?.id ? ` von ${file.node.id}` : ''}${tier >= 3 ? ', gefährliche Änderung bestätigt' : ''}`);
    // Alles in einer Transaktion: die Node speichert am Ende einmal und startet höchstens einmal neu
    sendAdmin(needsTx ? [{ beginEditSettings: true }, ...msgs, { commitEditSettings: true }] : msgs, auditId, 'Konfiguration wiederherstellen');
    startVerify(auditId, 'restore', () => {
      const bad = [];
      for (const s of pick) {
        if (s.channel) {
          const c = core.channels[s.final.index];
          const active = isChannelActive(s.final.index);
          if (s.final.role === 'DISABLED' ? active : !active || (c.settings?.name || '') !== (s.final.settings?.name || '')) bad.push({ k: s.key, want: s.final.role === 'DISABLED' ? 'entfernt' : 'wie in der Datei', got: 'anders' });
          continue;
        }
        const sch = schemaFor(s.key);
        const cur2 = currentSection(s.key) || {};
        for (const [k, want] of Object.entries(s.final)) {
          const f = sch.fields.find((x) => x.k === k);
          if (f && SET.normCur(f, cur2) !== SET.normNew(f, want)) bad.push({ k: `${s.key}.${k}`, want: logVal(f, want), got: SET.uiValue(f, cur2) });
        }
      }
      return bad;
    });
    return { ok: true, sections: pick.map((s) => s.key), restart: needsTx, tier };
  }

  function requestResync() {
    resync.wanted = true;
    resync.sentAt = 0;
    wake();
    return { ok: true };
  }

  async function auditList(limit) {
    const { rows } = await pool.query('SELECT id, time, action, target, old, new, status, detail, client FROM panel_audit ORDER BY id DESC LIMIT $1', [clamp(Number(limit) || 30, 1, 200)]);
    return rows.map(({ client, ...r }) => ({ ...r, by: byOf(client) }));
  }

  // ---- Export (CSV/JSON) --------------------------------------------------------------------------------------------------
  // Nachrichten, Messwerte (eine Zeile je Wert), Positionen oder Node-Liste; Zeitraum in Tagen (0 = alles). Höchstens 500 000 Zeilen.
  const EXPORTS = {
    messages: {
      cols: ['time', 'direction', 'from_id', 'from_name', 'to_id', 'channel', 'text', 'snr', 'rssi', 'hops', 'transport', 'signed', 'status'],
      // Filter (alle optional): conv = ch:<Kanal> oder dm:<Node>, from = Absender, q = Text enthält, until = Ende des Zeitraums
      async rows(since, f = {}) {
        const me = myNum();
        const inW = ['port = \'TEXT_MESSAGE_APP\'', 'NOT replay', 'NOT is_local', 'rx_time >= $1'], inA = [since];
        const outW = ['kind = \'text\'', 'time >= $1'], outA = [since];
        const add = (w, a, sql, v) => { a.push(v); w.push(sql.replace('?', `$${a.length}`)); };
        if (f.until) { add(inW, inA, 'rx_time < ?', f.until); add(outW, outA, 'time < ?', f.until); }
        if (f.conv?.kind === 'ch') {
          add(inW, inA, 'to_num = ?', BROADCAST); add(inW, inA, 'channel = ?', f.conv.v);
          add(outW, outA, 'to_num = ?', BROADCAST); add(outW, outA, 'channel = ?', f.conv.v);
        } else if (f.conv?.kind === 'dm') {
          add(inW, inA, 'from_num = ?', f.conv.v); add(inW, inA, 'to_num = ?', me || 0);
          add(outW, outA, 'to_num = ?', f.conv.v);
        }
        if (f.from != null) { add(inW, inA, 'from_num = ?', f.from); if (f.from !== me) outW.push('false'); }
        if (f.q) { add(inW, inA, "payload->>'text' ILIKE ?", `%${f.q}%`); add(outW, outA, 'text ILIKE ?', `%${f.q}%`); }
        const inc = await pool.query(`SELECT rx_time AS time, from_num, to_num, channel, payload->>'text' AS text, snr, rssi, hops, via_mqtt, transport, xeddsa_signed
          FROM packets WHERE ${inW.join(' AND ')} ORDER BY rx_time LIMIT 500000`, inA);
        const out = await pool.query(`SELECT time, to_num, channel, text, status FROM panel_out WHERE ${outW.join(' AND ')} ORDER BY time LIMIT 500000`, outA);
        const tk = (r) => (r.via_mqtt || r.transport === 'TRANSPORT_MQTT' ? 'mqtt' : /UDP/.test(r.transport || '') ? 'udp' : r.rssi != null || /LORA/.test(r.transport || '') ? 'rf' : null);
        const list = [
          ...inc.rows.map((r) => ({ time: r.time, direction: 'in', from_id: nodeId(Number(r.from_num)), from_name: nameOf(Number(r.from_num)), to_id: Number(r.to_num) === BROADCAST ? 'broadcast' : nodeId(Number(r.to_num)),
            channel: r.channel, text: r.text, snr: r.snr, rssi: r.rssi, hops: r.hops, transport: tk(r), signed: !!r.xeddsa_signed, status: null })),
          ...out.rows.map((r) => ({ time: r.time, direction: 'out', from_id: me ? nodeId(me) : null, from_name: me ? nameOf(me) : null, to_id: Number(r.to_num) === BROADCAST ? 'broadcast' : nodeId(Number(r.to_num)),
            channel: r.channel, text: r.text, snr: null, rssi: null, hops: null, transport: null, signed: null, status: r.status })),
        ];
        return list.sort((x, y) => new Date(x.time) - new Date(y.time));
      },
    },
    // Messwerte und Positionen können über Monate Millionen Zeilen werden: in Blöcken lesen (nach Zeit und ID) und gleich
    // weiterschreiben, statt alles in den Speicher zu laden (früher: Grenze 500 000 Zeilen, darüber fehlten Werte ohne Hinweis).
    telemetry: {
      cols: ['time', 'node_id', 'node_name', 'kind', 'field', 'value'],
      batches: (since) => keyset('SELECT id, time, num, kind, data FROM telemetry', since, (r) => {
        const out = [];
        for (const [field, value] of Object.entries(r.data || {})) {
          if (typeof value === 'number' || typeof value === 'boolean') out.push({ time: r.time, node_id: nodeId(Number(r.num)), node_name: nameOf(Number(r.num)), kind: r.kind, field, value });
        }
        return out;
      }),
    },
    positions: {
      cols: ['time', 'node_id', 'node_name', 'lat', 'lon', 'alt', 'precision', 'source'],
      batches: (since) => keyset('SELECT id, time, num, lat, lon, alt, precision, source FROM positions', since,
        (r) => [{ time: r.time, node_id: nodeId(Number(r.num)), node_name: nameOf(Number(r.num)), lat: r.lat, lon: r.lon, alt: r.alt, precision: r.precision, source: r.source }]),
    },
    nodes: {
      cols: ['node_id', 'num', 'long_name', 'short_name', 'hw_model', 'role', 'firmware', 'first_seen', 'last_heard', 'hops_away', 'last_snr', 'last_rssi',
        'lat', 'lon', 'alt', 'battery', 'voltage', 'packet_count'],
      async rows() {
        const { rows } = await pool.query(`SELECT node_id, num, long_name, short_name, hw_model, role, firmware, first_seen, last_heard, hops_away, last_snr, last_rssi,
          lat, lon, alt, battery, voltage, packet_count FROM nodes ORDER BY last_heard DESC NULLS LAST`);
        return rows.map((r) => ({ ...r, num: Number(r.num) }));
      },
    },
  };
  // Blockweise lesen, sortiert nach (time, id); expand macht aus einer Zeile null bis viele Export-Zeilen
  async function* keyset(select, since, expand, size = 2000) {
    let lastT = since, lastId = -1;
    for (;;) {
      const { rows } = await pool.query(`${select} WHERE (time, id) > ($1, $2) ORDER BY time, id LIMIT ${size}`, [lastT, lastId]);
      if (!rows.length) return;
      yield rows.flatMap(expand);
      const l = rows[rows.length - 1];
      lastT = l.time; lastId = Number(l.id);
      if (rows.length < size) return;
    }
  }
  const csvCell = (v) => {
    if (v == null) return '';
    const str = v instanceof Date ? v.toISOString() : String(v);
    // Formeln in Tabellenprogrammen nicht auslösen (CSV-Injection), Anführungszeichen verdoppeln
    const safe = /^[=+\-@\t\r]/.test(str) && !/^-?\d/.test(str) ? `'${str}` : str;
    return /[",\r\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  async function exportData(req, res, url) {
    const what = url.searchParams.get('what');
    const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
    const days = clamp(Number(url.searchParams.get('days')) || 0, 0, 3650);
    const def = EXPORTS[what];
    if (!def) throw httpErr(400, 'Unbekannte Exportart');
    let since = days ? new Date(Date.now() - days * 86400000) : new Date(0);
    // Filter für Nachrichten: Zeitraum von/bis (Datum), Gespräch, Absender, Text
    const g = (k) => url.searchParams.get(k);
    const day = (s, end) => { if (!s) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw httpErr(400, 'Datum bitte als JJJJ-MM-TT.'); const d = new Date(`${s}T00:00:00`); return end ? new Date(d.getTime() + 86400000) : d; };
    const f = {};
    if (what === 'messages') {
      if (g('since')) since = day(g('since'));
      if (g('until')) f.until = day(g('until'), true);
      const cm = /^(ch|dm):(\d+)$/.exec(g('conv') || '');
      if (cm) f.conv = { kind: cm[1], v: Number(cm[2]) };
      if (g('from')) f.from = Number(g('from')) >>> 0;
      if (g('q')) f.q = String(g('q')).slice(0, 100).replace(/[%_\\]/g, (c) => '\\' + c);
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const file = `mesh-control-${what}-${myNum() ? nodeId(myNum()).slice(1) : 'node'}-${stamp}.${format}`;
    const batches = def.batches ? def.batches(since, f) : (async function* () { yield await def.rows(since, f); })();
    // Gestreamt: Kopf sofort, dann Block für Block (mit Gegendruck, falls der Browser langsamer liest)
    res.writeHead(200, {
      'Content-Type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP,
    });
    let gone = false;
    res.on('close', () => { gone = true; });
    const write = (s) => (res.write(s) ? null : new Promise((r) => { res.once('drain', r); res.once('close', r); }));
    try {
      if (format === 'json') {
        await write(`{"exported":${JSON.stringify(new Date().toISOString())},"node":${JSON.stringify(myNum() ? nodeId(myNum()) : null)},"what":${JSON.stringify(what)},"days":${days || 'null'},"rows":[`);
        let first = true;
        for await (const rows of batches) {
          if (gone) break;
          if (!rows.length) continue;
          await write((first ? '\n' : ',\n') + rows.map((r) => JSON.stringify(r)).join(',\n'));
          first = false;
        }
        if (!gone) res.end('\n]}\n');
      } else {
        await write('\ufeff' + def.cols.join(',') + '\r\n');
        for await (const rows of batches) {
          if (gone) break;
          if (rows.length) await write(rows.map((r) => def.cols.map((c) => csvCell(r[c])).join(',')).join('\r\n') + '\r\n');
        }
        if (!gone) res.end();
      }
    } catch (e) {
      // Kopf ist schon gesendet: Verbindung abbrechen, damit der Browser die Datei nicht für vollständig hält
      log('Export abgebrochen:', e.message);
      res.destroy(e);
    }
    return undefined;
  }

  // ---- Router -----------------------------------------------------------------------------------------------------------
  async function route(req, res, p, url) {
    if (p === '/panel' || p === '/panel/') return json(res, 200, fs.readFileSync(path.join(__dirname, 'web', 'panel.html')), 'text/html; charset=utf-8');
    // Kartenbibliothek (Leaflet, npm-Paket im Image) selbst ausliefern: feste Liste, keine Pfade aus der Anfrage
    if (VENDOR[p]) {
      if (!VENDOR[p].data) VENDOR[p].data = fs.readFileSync(require.resolve(VENDOR[p].file));
      res.setHeader('Cache-Control', 'max-age=86400');
      return json(res, 200, VENDOR[p].data, VENDOR[p].type);
    }
    if (!ready) return json(res, 503, { error: 'Panel noch nicht bereit' });
    if (req.method !== 'GET' && req.headers['x-panel-ui'] !== '1') return json(res, 403, { error: 'Anfrage nicht zulässig' });
    const client = clientOf(req);
    try {
      if (p === '/api/panel/events' && req.method === 'GET') {
        // Insgesamt 40, je Benutzer 20: Ein Benutzer kann den anderen nicht alle Plätze nehmen
        if (sse.size >= 40 || (req.mcUser?.id != null && [...sse].filter((r) => r.mcUserId === req.mcUser.id).length >= 20)) return json(res, 429, { error: 'Zu viele offene Live-Verbindungen' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
        res.write('retry: 3000\n\n');
        res.mcUserId = req.mcUser?.id ?? null;
        res.mcRole = req.mcUser?.role;
        sse.add(res);
        res.on('close', () => sse.delete(res));
        return undefined;
      }
      if (p === '/api/panel/state' && req.method === 'GET') {
        const st = await getState();
        if (req.mcLevel === 'read') st.link.blocked = { ...st.link.blocked, send: 'Mit dieser Node darfst du nur lesen.' };
        return json(res, 200, st);
      }
      if (p === '/api/panel/conversations' && req.method === 'GET') return json(res, 200, await conversations(req.mcUser));
      if (p === '/api/panel/messages' && req.method === 'GET') return json(res, 200, await messages(url.searchParams.get('conv'), url.searchParams.get('before'), url.searchParams.get('limit'), url.searchParams.get('after')));
      if (p === '/api/panel/message-info' && req.method === 'GET') return json(res, 200, await messageInfo(url.searchParams.get('key')));
      if (p === '/api/panel/read' && req.method === 'POST') return json(res, 200, await markRead((await readJson(req)).conv, req.mcUser));
      if (p === '/api/panel/send' && req.method === 'POST') return json(res, 200, await sendText(await readJson(req), client));
      if (p === '/api/panel/nodes' && req.method === 'GET') return json(res, 200, await nodes());
      if (p === '/api/panel/reach' && req.method === 'POST') return json(res, 200, await saveReach(await readJson(req)));
      const nd = /^\/api\/panel\/nodes\/(\d+)$/.exec(p);
      if (nd && req.method === 'GET') return json(res, 200, await nodeDetail(nd[1]));
      if (p === '/api/panel/plan' && req.method === 'GET') return json(res, 200, await planView());
      if (p === '/api/panel/plan/coverage' && req.method === 'GET') return json(res, 200, planJob || { state: 'none' });
      if ((p === '/api/panel/plan/profile' || p === '/api/panel/plan/coverage') && req.method === 'POST') return json(res, 200, await planRun(p.endsWith('profile') ? 'profile' : 'coverage', await readJson(req)));
      const rm = /^\/api\/panel\/remote\/(\d+)(?:\/(read|write|reboot|flag))?$/.exec(p);
      if (rm && !rm[2] && req.method === 'GET') return json(res, 200, await remote.view(rm[1]));
      if (p === '/api/panel/remote' && req.method === 'GET') return json(res, 200, await remote.list());
      if (p === '/api/panel/remote/list' && req.method === 'POST') return json(res, 200, await remote.setListed(await readJson(req)));
      if (rm && rm[2] && req.method === 'POST') {
        const body = await readJson(req);
        assertBridge('remote');
        if (rm[2] === 'read') return json(res, 200, remote.read(rm[1], body));
        if (rm[2] === 'write') return json(res, 200, await remote.write(rm[1], body, client));
        if (rm[2] === 'flag') return json(res, 200, await remote.flag(rm[1], body, client));
        return json(res, 200, await remote.reboot(rm[1], body, client));
      }
      if (p === '/api/panel/request' && req.method === 'POST') return json(res, 200, await sendRequest(await readJson(req), client));
      if (p === '/api/panel/traceroute' && req.method === 'POST') return json(res, 200, await sendTraceroute(await readJson(req), client));
      if (p === '/api/panel/node-flag' && req.method === 'POST') return json(res, 200, await setNodeFlag(await readJson(req), client));
      if (p === '/api/panel/node-note' && req.method === 'POST') return json(res, 200, await setNote(await readJson(req, 16384)));
      if (p === '/api/panel/node-hide' && req.method === 'POST') return json(res, 200, await setHidden(await readJson(req)));
      if (p === '/api/panel/node-delete' && req.method === 'POST') return json(res, 200, await deleteNode(await readJson(req), client));
      if (p === '/api/panel/node-settings' && req.method === 'GET') return json(res, 200, nodeSet);
      if (p === '/api/panel/node-settings' && req.method === 'POST') return json(res, 200, await saveNodeSettings(await readJson(req)));
      if (p === '/api/panel/beacons' && req.method === 'GET') return json(res, 200, await beaconList());
      if (p === '/api/panel/marks' && req.method === 'GET') return json(res, 200, await markList());
      if (p === '/api/panel/mark' && req.method === 'POST') return json(res, 200, await saveMark(await readJson(req, 8192)));
      if (p === '/api/panel/mark-delete' && req.method === 'POST') return json(res, 200, await deleteMark(await readJson(req)));
      if (p === '/api/panel/config' && req.method === 'GET') return json(res, 200, await configView());
      if (p === '/api/panel/config' && req.method === 'POST') return json(res, 200, await writeConfig(await readJson(req), client));
      if (p === '/api/panel/channel-add' && req.method === 'POST') return json(res, 200, await channelAdd(await readJson(req), client));
      if (p === '/api/panel/channel-remove' && req.method === 'POST') return json(res, 200, await channelRemove(await readJson(req), client));
      if (p === '/api/panel/channel-share' && req.method === 'POST') return json(res, 200, await channelShare(await readJson(req), client));
      if (p === '/api/panel/fixed-position' && req.method === 'POST') return json(res, 200, await setFixedPosition(await readJson(req), client));
      if (p === '/api/panel/reboot' && req.method === 'POST') return json(res, 200, await reboot(await readJson(req), client));
      if (p === '/api/panel/resync' && req.method === 'POST') return json(res, 200, requestResync());
      if (p === '/api/panel/history' && req.method === 'GET') {
        return json(res, 200, await history(url.searchParams.get('num'), url.searchParams.get('kind'), url.searchParams.get('range')));
      }
      if (p === '/api/panel/positions' && req.method === 'GET') return json(res, 200, await mapPositions(url.searchParams.get('range')));
      if (p === '/api/panel/position-history' && req.method === 'GET') return json(res, 200, await positionHistory(url.searchParams.get('num'), url.searchParams.get('before'), url.searchParams.get('limit')));
      if (p === '/api/panel/track' && req.method === 'GET') return json(res, 200, await mapTrack(url.searchParams.get('num'), url.searchParams.get('range')));
      if (p === '/api/panel/audit' && req.method === 'GET') return json(res, 200, await auditList(url.searchParams.get('limit')));
      if (p === '/api/panel/export' && req.method === 'GET') return await exportData(req, res, url);
      if (p === '/api/panel/dashboard' && req.method === 'GET') return json(res, 200, await insights.dashboard(url.searchParams.get('range')));
      if (p === '/api/panel/report' && req.method === 'GET') return json(res, 200, await report(url.searchParams.get('range')));
      if (p === '/api/panel/links' && req.method === 'GET') return json(res, 200, await insights.links(url.searchParams.get('range')));
      if (p === '/api/panel/traceroutes' && req.method === 'GET') return json(res, 200, await insights.traceroutes(url.searchParams.get('range'), url.searchParams.get('target')));
      if (p === '/api/panel/coverage' && req.method === 'GET') {
        const g = (k) => url.searchParams.get(k);
        return json(res, 200, await insights.coverage({ range: g('range'), hops: g('hops'), maxPrecision: g('maxPrecision'), fixed: g('fixed') }));
      }
      if (p === '/api/panel/search' && req.method === 'GET') return json(res, 200, await insights.search(url.searchParams.get('q'), url.searchParams.get('limit')));
      if (p === '/api/panel/waypoints' && req.method === 'GET') return json(res, 200, await waypoints(url.searchParams.get('all') === '1'));
      if (p === '/api/panel/waypoint' && req.method === 'POST') return json(res, 200, await saveWaypoint(await readJson(req), client));
      if (p === '/api/panel/waypoint-delete' && req.method === 'POST') return json(res, 200, await deleteWaypoint(await readJson(req), client));
      if (p === '/api/panel/config-export' && req.method === 'GET') {
        const data = await configExport(url.searchParams.get('keys') === '1', client);
        res.setHeader('Content-Disposition', `attachment; filename="mesh-control-config-${nodeId(myNum()).slice(1)}-${new Date().toISOString().slice(0, 10)}.json"`);
        return json(res, 200, JSON.stringify(data, null, 2));
      }
      if (p === '/api/panel/config-restore' && req.method === 'POST') return json(res, 200, await configRestore(await readJson(req, 512 * 1024), client));
      if (p === '/api/panel/envpoll' && req.method === 'GET') return json(res, 200, envPollView());
      if (p === '/api/panel/envpoll' && req.method === 'POST') {
        if (Date.now() - envPoll.lastSentAt < 10000) throw httpErr(429, 'Die letzte Abfrage ist erst wenige Sekunden her.');
        return json(res, 200, pollOwnEnv());
      }
      return json(res, 404, { error: 'Nicht gefunden' });
    } catch (e) {
      if (!e.status && /^22/.test(e.code || '')) e = httpErr(400, 'Ungültige Angabe'); // Postgres: Wert passt nicht zur Spalte
      if (!e.status) log('Panel-Fehler', req.method, p, e.stack || e.message);
      return json(res, e.status || 500, { error: e.message, needConfirm: e.needConfirm || undefined });
    }
  }

  // ---- Messwert der Node selbst abfragen (Umweltmodul, ohne Funk) -------------------------------------------------------------
  // Ein Paket an die EIGENE Node-Nummer verarbeitet die Firmware lokal (Router::sendLocal, nie über LoRa); das Umweltmodul antwortet
  // dem Client mit dem aktuellen Sensorwert (der Wert landet über den normalen Ingest in telemetry/v_environment). So kommt im festen
  // Takt ein frischer Wert, ohne das Mesh-Intervall der Node (environment_update_interval) zu ändern. Takt: Umgebungsvariable
  // ENV_POLL_SECS (Standard 0 = aus; z. B. 60 = jede Minute). Die Abfragen stehen nicht in panel_out (kein Chat-Verlauf).
  const ENV_POLL_MS = Math.max(0, Number(process.env.ENV_POLL_SECS ?? 0) || 0) * 1000;
  const envPoll = { intervalSecs: ENV_POLL_MS / 1000, sent: 0, answered: 0, lastSentAt: 0, lastAnswerAt: 0, lastId: 0, lastError: null };
  function pollOwnEnv() {
    if (!ready || !isLoaded()) throw httpErr(503, 'Panel noch nicht bereit');
    assertBridge();
    const pkt = core.buildRequest(myNum(), 'environment');
    envPoll.lastId = pkt.id; envPoll.lastSentAt = Date.now(); envPoll.sent++;
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: 1500, label: 'Umweltwert (lokal)' });
    return { id: pkt.id, sentAt: envPoll.lastSentAt };
  }
  core.on('request', (r) => {
    if (r.kind === 'environment' && r.to === myNum() && r.id === envPoll.lastId) { envPoll.answered++; envPoll.lastAnswerAt = Date.now(); envPoll.lastError = null; }
  });
  if (ENV_POLL_MS > 0) {
    every(() => {
      if (envPoll.lastId && envPoll.lastSentAt > envPoll.lastAnswerAt) {
        if (!envPoll.lastError) log('Umweltabfrage: keine Antwort auf die letzte Abfrage'); // nur beim Übergang loggen, nicht jede Minute
        envPoll.lastError = 'keine Antwort auf die letzte Abfrage';
      }
      try { pollOwnEnv(); } catch (e) { envPoll.lastError = e.message; }
    }, ENV_POLL_MS);
  }
  const envPollView = () => ({
    ...envPoll,
    lastAnswerAgoSecs: envPoll.lastAnswerAt ? Math.round((Date.now() - envPoll.lastAnswerAt) / 1000) : null,
    lastSentAgoSecs: envPoll.lastSentAt ? Math.round((Date.now() - envPoll.lastSentAt) / 1000) : null,
  });

  // Merker in Core-Tabellen nicht unbegrenzt wachsen lassen
  every(() => {
    const cut = Date.now() - 3600000;
    for (const [id, v] of core.sent) if ((v.at || 0) < cut) core.sent.delete(id);
    for (const [id, v] of core.requests) if ((v.sentAt || 0) < cut) core.requests.delete(id);
    for (const [id, v] of core.traceroutes) if ((v.sentAt || 0) < cut) core.traceroutes.delete(id);
  }, 3600 * 1000);

  // Beim Wechsel auf eine andere Node: Zeitgeber stoppen, offene Aufträge verwerfen, Browser zum Neuladen auffordern
  let disposed = false;
  function dispose(reason = 'switch') {
    disposed = true;
    for (const t of timers) clearInterval(t);
    clearTimeout(resyncTimer);
    if (pendingVerify) { clearTimeout(pendingVerify.timer); clearTimeout(pendingVerify.resyncTimer); pendingVerify = null; }
    outbox.splice(0);
    emit('session', { event: reason });
    for (const r of sse) { try { r.end(); } catch { /* egal */ } }
    sse.clear();
    link = null;
  }

  return {
    init, route, dropStreams, afterIngest, onStatus, attachLink, linkState, dispose, isReady: () => ready, _test: { isLoaded },
    sendText, activeChannels, isLoaded, report, BROADCAST, MAX_TEXT_BYTES,
  };
}

module.exports = { createPanel, MAX_TEXT_BYTES };
