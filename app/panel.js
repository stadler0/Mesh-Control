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
const RESYNC_AFTER_MS = Number(process.env.PANEL_RESYNC_MS || 15000); // so lange warten, bis wir die Konfiguration der Node selbst neu anfordern
const RESYNC_MIN_GAP_MS = Number(process.env.PANEL_RESYNC_GAP_MS || 15000); // Mindestabstand zwischen zwei Neu-Anforderungen (jede löst bei der Node einen kompletten Abgleich aus)
const VERIFY_AFTER_MS = ADMIN_GAP_MS * 3 + 1500;                      // frühestens nach dem letzten Admin-Paket kontrollieren

const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const byteLen = (s) => Buffer.byteLength(String(s), 'utf8');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const { createSettings } = require('./panel-settings.js');
const { createInsights } = require('./insights.js');

// ---------------------------------------------------------------------------------------------------------------------

function createPanel({ pool, core, log, scrub, mesh }) {
  const { distance, bearing, nodeId } = mesh;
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
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(httpErr(400, 'Ungültiges JSON')); } });
      req.on('error', reject);
    });
  }
  const clientOf = (req) => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const myNum = () => core.myNum;
  const isLoaded = () => loadedAt > 0 && myNum() != null && Object.keys(core.config).length > 0;

  function emit(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const r of sse) { try { r.write(msg); } catch { sse.delete(r); } }
  }
  every(() => { for (const r of sse) { try { r.write(': hb\n\n'); } catch { sse.delete(r); } } }, 20000);

  async function init() {
    try {
      await pool.query(fs.readFileSync(path.join(__dirname, 'panel-schema.sql'), 'utf8'));
      const m = await pool.query("SELECT value FROM meta WHERE key = 'panel_installed'");
      if (m.rows[0]) installed = new Date(m.rows[0].value);
      // Aufträge, die beim Neustart noch offen waren, kamen nie an
      const r = await pool.query("UPDATE panel_out SET status = 'failed', detail = 'Dienst wurde neu gestartet', status_time = now() WHERE status = 'pending' RETURNING id");
      if (r.rowCount) log(`Panel: ${r.rowCount} offene Aufträge als fehlgeschlagen markiert`);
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
  function assertBridge() {
    if (!myNum()) throw httpErr(503, 'Die Node ist noch nicht bekannt. Bitte kurz warten.');
    if (!bridge.connected) throw httpErr(503, 'Keine Verbindung zur Node. Senden ist gerade nicht möglich.');
  }

  // Rückmeldung zu einem gesendeten Paket (von der Verbindung: Warteschlange der Node; vom Ingest: Routing-Quittung)
  async function markStatus(packetId, status, detail) {
    if (!ready || !packetId) return;
    const st = ['queued', 'acked', 'failed', 'unknown'].includes(status) ? status : 'unknown';
    const r = await pool.query(
      `UPDATE panel_out SET status = CASE WHEN status = 'acked' THEN status WHEN status = 'failed' AND $2 <> 'acked' THEN status ELSE $2 END,
              detail = CASE WHEN status = 'acked' THEN detail ELSE $3 END, status_time = now()
       WHERE packet_id = $1 RETURNING id, to_num, channel, kind, status, detail`, [packetId, st, detail ? String(detail).slice(0, 200) : null]);
    if (r.rows[0]) emit('sent', { id: r.rows[0].id, packetId, conv: convOf(r.rows[0].to_num, r.rows[0].channel), status: r.rows[0].status, detail: r.rows[0].detail });
    const hook = statusHooks.get(packetId);
    if (hook && (st === 'queued' || st === 'acked')) { statusHooks.delete(packetId); Promise.resolve(hook(st)).catch((e) => log('Panel-Hook:', e.message)); }
    if (st === 'failed' && adminIds.has(packetId)) auditFail(packetId, detail).catch(() => {});
  }

  // Routing-Quittung aus dem Funknetz (vom Ingest)
  async function noteRouting({ requestId, error }) {
    if (!ready || !requestId) return;
    const ok = !error || error === 'NONE';
    if (adminIds.has(requestId)) {
      if (!ok) await auditFail(requestId, error);
      else adminIds.delete(requestId);
      return;
    }
    await markStatus(requestId, ok ? 'acked' : 'failed', ok ? null : error);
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

  async function conversations() {
    const me = myNum();
    const seenDefault = installed;
    const [lastIn, unread, lastOut, reads] = await Promise.all([
      pool.query(`SELECT DISTINCT ON (conv) conv, rx_time AS time, text, from_num FROM (
          SELECT CASE WHEN to_num = $2 THEN 'ch:' || channel ELSE 'dm:' || from_num END AS conv, rx_time, payload->>'text' AS text, from_num
          FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND NOT is_local AND (to_num = $2 OR to_num = $1)) x
        ORDER BY conv, rx_time DESC`, [me, BROADCAST]),
      pool.query(`SELECT conv, count(*)::int AS n FROM (
          SELECT CASE WHEN p.to_num = $2 THEN 'ch:' || p.channel ELSE 'dm:' || p.from_num END AS conv, p.rx_time
          FROM packets p WHERE p.port = 'TEXT_MESSAGE_APP' AND NOT p.replay AND NOT p.is_local AND (p.to_num = $2 OR p.to_num = $1)) x
        LEFT JOIN panel_read r USING (conv) WHERE x.rx_time > COALESCE(r.seen_at, $3) GROUP BY conv`, [me, BROADCAST, seenDefault]),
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
    for (const r of lastIn.rows) touch(r.conv, r.time, r.text, false);
    for (const r of lastOut.rows) touch(convOf(r.to_num, r.channel), r.time, r.text, true);
    for (const r of unread.rows) if (map.has(r.conv)) map.get(r.conv).unread = r.n;
    const out = [];
    for (const c of map.values()) {
      if (c.key.startsWith('dm:')) {
        const num = Number(c.key.slice(3));
        c.kind = 'dm'; c.num = num; c.title = nameOf(num); c.short = shortOf(num);
        const n = core.nodes.get(num);
        c.lastHeard = n?.lastHeard || null;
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
    if (m[1] === 'ch') {
      inc = await pool.query(`SELECT id, from_num, to_num, channel, packet_id, rx_time AS time, payload->>'text' AS text, snr, rssi, hops, via_mqtt, is_local
        FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND to_num = $1 AND channel = $2 AND rx_time ${cmp} $3 ORDER BY rx_time ${ord} LIMIT $4`, [BROADCAST, id, ts, lim]);
      out = await pool.query(`SELECT id, time, text, packet_id, status, detail FROM panel_out WHERE kind = 'text' AND to_num = $1 AND channel = $2 AND time ${cmp} $3 ORDER BY time ${ord} LIMIT $4`,
        [BROADCAST, id, ts, lim]);
    } else {
      inc = await pool.query(`SELECT id, from_num, to_num, channel, packet_id, rx_time AS time, payload->>'text' AS text, snr, rssi, hops, via_mqtt, is_local
        FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND ((from_num = $1 AND to_num = $2) OR (is_local AND to_num = $1)) AND rx_time ${cmp} $3
        ORDER BY rx_time ${ord} LIMIT $4`, [id, me, ts, lim]);
      out = await pool.query(`SELECT id, time, text, packet_id, status, detail FROM panel_out WHERE kind = 'text' AND to_num = $1 AND time ${cmp} $2 ORDER BY time ${ord} LIMIT $3`,
        [id, ts, lim]);
    }

    const mine = new Set(out.rows.map((r) => Number(r.packet_id)).filter(Boolean));
    const list = [];
    for (const r of inc.rows) {
      if (r.is_local && mine.has(Number(r.packet_id))) continue; // Echo einer Sendung, die wir schon kennen
      list.push({
        key: `p${r.id}`, dir: r.is_local ? 'out' : 'in', source: r.is_local ? 'other' : 'radio', time: r.time, from: Number(r.from_num),
        fromName: nameOf(r.from_num), fromShort: shortOf(r.from_num), text: r.text || '', snr: r.snr, rssi: r.rssi, hops: r.hops, mqtt: r.via_mqtt,
      });
    }
    for (const r of out.rows) list.push({ key: `o${r.id}`, dir: 'out', source: 'panel', time: r.time, text: r.text, status: r.status, detail: r.detail, packetId: Number(r.packet_id) });
    list.sort((a, b) => new Date(a.time) - new Date(b.time));
    const full = inc.rows.length >= lim || out.rows.length >= lim;
    if (newer) return { conv, messages: list.slice(0, lim), hasNewer: list.length > lim || full };
    const cut = list.length > lim ? list.length - lim : 0;
    return { conv, messages: list.slice(cut), hasMore: cut > 0 || full };
  }

  async function markRead(conv) {
    if (!/^(ch|dm):\d+$/.test(conv || '')) throw httpErr(400, 'Unbekanntes Gespräch');
    await pool.query(`INSERT INTO panel_read (conv, seen_at) VALUES ($1, now()) ON CONFLICT (conv) DO UPDATE SET seen_at = now()`, [conv]);
    return { ok: true };
  }

  // ---- Senden -----------------------------------------------------------------------------------------------------------
  async function insertOut(row) {
    const r = await pool.query(
      `INSERT INTO panel_out (kind, to_num, channel, text, packet_id, hop_limit, receiver, client) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, time, kind, to_num, channel, text, packet_id, status`,
      [row.kind, row.to, row.channel, row.text || null, row.packetId, row.hopLimit ?? null, myNum(), row.client || null]);
    return r.rows[0];
  }

  async function sendText({ to, channel, text }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    text = String(text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw httpErr(400, 'Der Text ist leer.');
    if (byteLen(text) > MAX_TEXT_BYTES) throw httpErr(400, `Der Text ist zu lang: ${byteLen(text)} von ${MAX_TEXT_BYTES} Byte.`);
    to = Number(to) >>> 0;
    let ch = 0;
    if (to === BROADCAST) {
      ch = Number(channel) || 0;
      if (!activeChannels().some((c) => c.index === ch)) throw httpErr(400, 'Dieser Kanal ist nicht aktiv.');
    } else {
      if (to === myNum()) throw httpErr(400, 'Nachrichten an die eigene Node sind nicht möglich.');
      if (!core.nodes.has(to)) throw httpErr(400, 'Diese Node ist unbekannt.');
    }
    assertBridge();
    if (Date.now() - lastTextAt < MIN_GAP_MS) throw httpErr(429, 'Bitte einen Moment warten, bevor du die nächste Nachricht sendest.');
    const cnt = await pool.query("SELECT count(*)::int AS n FROM panel_out WHERE kind = 'text' AND time > now() - interval '1 hour'");
    if (cnt.rows[0].n >= MAX_TEXTS_PER_HOUR) throw httpErr(429, `Stundenlimit erreicht: höchstens ${MAX_TEXTS_PER_HOUR} Nachrichten pro Stunde aus dem Panel.`);
    const air = await airUtil();
    // Die 10-%-Grenze gilt in EU-Regionen (gesetzliche Sendezeit); andere Regionen begrenzt die Firmware selbst
    if (air != null && air >= AIR_STOP && String(core.config.lora?.region || 'EU_868').startsWith('EU')) throw httpErr(429, `Die Sendezeit der letzten Stunde ist fast aufgebraucht (${air.toFixed(1).replace('.', ',')} % von 10 %). Bitte später senden.`);

    lastTextAt = Date.now();
    const pkt = core.encodePacket({ to, channel: ch, portnum: 1, payload: new TextEncoder().encode(text), wantAck: true });
    const row = await insertOut({ kind: 'text', to, channel: ch, text, packetId: pkt.id, hopLimit: core.hopLimit(), client });
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: 1500, label: 'Text' });
    const msg = { key: `o${row.id}`, dir: 'out', source: 'panel', time: row.time, text, status: 'pending', packetId: Number(row.packet_id), conv: convOf(to, ch) };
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
  // Neue Messwerte: je Node und Datenart höchstens eine Meldung pro Ingest
  const TEL_KINDS = ['deviceMetrics', 'environmentMetrics', 'airQualityMetrics', 'powerMetrics', 'localStats', 'healthMetrics', 'hostMetrics'];
  core.on('packet', (p) => {
    if (!ready || p.replay || !p.payload || p.payload._error) return;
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

  // ---- Nodes ------------------------------------------------------------------------------------------------------------
  async function nodes() {
    const { rows } = await pool.query(`SELECT num, node_id, long_name, short_name, hw_model, role, firmware, last_heard, hops_away, via_mqtt, last_snr, last_rssi,
        lat, lon, alt, pos_precision, battery, voltage, ch_util, air_util, uptime, is_favorite, is_ignored, is_muted, key_verified, is_unmessagable,
        (public_key IS NOT NULL) AS has_key, packet_count FROM nodes ORDER BY last_heard DESC NULLS LAST`);
    const home = core.homePosition();
    const me = myNum();
    return {
      me,
      nodes: rows.map((r) => {
        const o = { ...r, num: Number(r.num), self: Number(r.num) === me };
        if (o.self) o.last_heard = selfLastHeard(r.last_heard);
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
      pool.query(`SELECT id, time, kind, text, status, detail FROM panel_out WHERE to_num = $1 AND kind IN ('request','traceroute') ORDER BY time DESC LIMIT 6`, [num]),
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
    const self = num === myNum();
    const node = { ...n.rows[0], num, raw: undefined, public_key: undefined, has_key: !!n.rows[0].public_key, self };
    if (self) node.last_heard = selfLastHeard(node.last_heard);
    return {
      node, self,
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
              n.long_name, n.short_name, n.role, n.hw_model, n.last_heard, n.hops_away, n.last_snr, n.battery, n.via_mqtt
       FROM positions p LEFT JOIN nodes n ON n.num = p.num
       WHERE p.lat BETWEEN -90 AND 90 AND p.lon BETWEEN -180 AND 180 AND NOT (p.lat = 0 AND p.lon = 0)
         AND p.time < now() + interval '1 hour' ${days ? `AND p.time > now() - make_interval(days => ${days})` : ''}
       ORDER BY p.num, p.time DESC`);
    const home = core.homePosition();
    const me = myNum();
    return {
      range, home: home ? { lat: home.lat, lon: home.lon } : null,
      nodes: rows.map((r) => {
        const num = Number(r.num), self = num === me;
        const o = { num, name: nameOf(num), short: r.short_name || null, lat: r.lat, lon: r.lon, alt: r.alt, precision: r.precision, time: r.time.getTime(),
          source: r.source, role: r.role, hw_model: r.hw_model, last_heard: self ? selfLastHeard(r.last_heard) : r.last_heard, hops_away: r.hops_away,
          snr: r.last_snr, battery: r.battery, via_mqtt: r.via_mqtt, self };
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
    assertBridge();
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
  const isChannelActive = (i) => { const ch = core.channels[i]; return !!ch && (ch.role === 'PRIMARY' || ch.role === 'SECONDARY'); };
  const freeSlots = () => { const out = []; for (let i = 1; i < SET.MAX_CHANNELS; i++) if (!isChannelActive(i)) out.push(i); return out; };

  function schemaFor(key) {
    const fields = SET.descriptors(key);
    if (!fields) return null;
    const meta = SET.sectionMeta(key);
    if (key.startsWith('channel.')) {
      const i = Number(key.slice(8));
      if (!(i >= 0 && i < SET.MAX_CHANNELS) || !isChannelActive(i)) return null;
      return { key, ...meta, title: `Kanal ${i}: ${core.channelName(i)}`, fields };
    }
    if (key !== 'owner' && !currentSection(key)) return null;
    return { key, ...meta, title: SET.TITLES[key], fields };
  }

  // Wert so, wie er im Änderungsprotokoll stehen darf (Geheimnisse maskiert)
  const uiOf = (f, v) => { const t = {}; setPath(t, f.k, v); return SET.uiValue(f, t); };
  const logVal = (f, v) => (f.secret || f.type === 'keys' ? '(Wert geändert)' : f.type === 'json' ? JSON.stringify(v) : uiOf(f, v));
  const logOld = (f, cur) => (f.secret || f.type === 'keys' ? '(Wert)' : SET.uiValue(f, cur));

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
          key, group: s.group, title: s.title, hint: s.hint || null, tier: s.tier || 1,
          fields: s.fields.map((f) => ({
            k: f.k, label: f.label, type: f.type, unit: f.unit || null, min: f.min ?? null, max: f.max ?? null, maxBytes: f.maxBytes ?? null,
            help: f.help || null, tier: f.tier, numeric: !!f.numeric, options: f.options || null, advanced: !!f.advanced, raw: f.raw, secret: !!f.secret,
            value: SET.uiValue(f, cur),
          })),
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
    assertBridge();
    if (pendingVerify) throw httpErr(409, 'Es läuft noch eine andere Änderung. Bitte warten, bis sie bestätigt ist.');
  }
  const needConfirm = (tier, confirm, what = 'Diese Änderung') => {
    if (tier >= 3 && confirm !== 'danger') throw httpErr(428, `${what} ist gefährlich und braucht eine ausdrückliche Bestätigung.`, { needConfirm: 3 });
    if (tier === 2 && confirm !== true && confirm !== 'danger') throw httpErr(428, `${what} braucht eine ausdrückliche Bestätigung.`, { needConfirm: 2 });
  };

  async function writeConfig({ target, changes, confirm }, client) {
    writePrechecks();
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
    const url = SET.shareUrl([share], core.config.lora || {});
    await audit('channel-share', `channel.${index}`, null, { name: share.name, schluessel: keyType(st.psk) }, client, 'verified', 'Link zum Teilen angezeigt');
    return { url, name: share.name || core.channelName(index), keyInfo: keyType(st.psk), index };
  }

  async function setFixedPosition({ lat, lon, alt, remove, confirm }, client) {
    if (!ready) throw httpErr(503, 'Panel noch nicht bereit');
    assertBridge();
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
    assertBridge();
    if (confirm !== true) throw httpErr(428, 'Diese Änderung braucht eine ausdrückliche Bestätigung.', { needConfirm: true });
    const id = await audit('reboot', 'Node', null, { seconds: 5 }, client);
    sendAdmin([{ rebootSeconds: 5 }], id, 'Neustart');
    return { ok: true };
  }

  function requestResync() {
    resync.wanted = true;
    resync.sentAt = 0;
    wake();
    return { ok: true };
  }

  async function auditList(limit) {
    const { rows } = await pool.query('SELECT id, time, action, target, old, new, status, detail FROM panel_audit ORDER BY id DESC LIMIT $1', [clamp(Number(limit) || 30, 1, 200)]);
    return rows;
  }

  // ---- Export (CSV/JSON) --------------------------------------------------------------------------------------------------
  // Nachrichten, Messwerte (eine Zeile je Wert), Positionen oder Node-Liste; Zeitraum in Tagen (0 = alles). Höchstens 500 000 Zeilen.
  const EXPORTS = {
    messages: {
      cols: ['time', 'direction', 'from_id', 'from_name', 'to_id', 'channel', 'text', 'snr', 'rssi', 'hops', 'status'],
      async rows(since) {
        const inc = await pool.query(`SELECT rx_time AS time, from_num, to_num, channel, payload->>'text' AS text, snr, rssi, hops FROM packets
          WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND NOT is_local AND rx_time >= $1 ORDER BY rx_time LIMIT 500000`, [since]);
        const out = await pool.query(`SELECT time, to_num, channel, text, status FROM panel_out WHERE kind = 'text' AND time >= $1 ORDER BY time LIMIT 500000`, [since]);
        const me = myNum();
        const list = [
          ...inc.rows.map((r) => ({ time: r.time, direction: 'in', from_id: nodeId(Number(r.from_num)), from_name: nameOf(Number(r.from_num)), to_id: Number(r.to_num) === BROADCAST ? 'broadcast' : nodeId(Number(r.to_num)),
            channel: r.channel, text: r.text, snr: r.snr, rssi: r.rssi, hops: r.hops, status: null })),
          ...out.rows.map((r) => ({ time: r.time, direction: 'out', from_id: me ? nodeId(me) : null, from_name: me ? nameOf(me) : null, to_id: Number(r.to_num) === BROADCAST ? 'broadcast' : nodeId(Number(r.to_num)),
            channel: r.channel, text: r.text, snr: null, rssi: null, hops: null, status: r.status })),
        ];
        return list.sort((x, y) => new Date(x.time) - new Date(y.time));
      },
    },
    telemetry: {
      cols: ['time', 'node_id', 'node_name', 'kind', 'field', 'value'],
      async rows(since) {
        const { rows } = await pool.query(`SELECT t.time, t.num, t.kind, e.key AS field, e.value::text AS value FROM telemetry t, jsonb_each(t.data) e
          WHERE t.time >= $1 AND jsonb_typeof(e.value) IN ('number', 'boolean') ORDER BY t.time LIMIT 500000`, [since]);
        return rows.map((r) => ({ time: r.time, node_id: nodeId(Number(r.num)), node_name: nameOf(Number(r.num)), kind: r.kind, field: r.field, value: Number.isNaN(Number(r.value)) ? r.value : Number(r.value) }));
      },
    },
    positions: {
      cols: ['time', 'node_id', 'node_name', 'lat', 'lon', 'alt', 'precision', 'source'],
      async rows(since) {
        const { rows } = await pool.query('SELECT time, num, lat, lon, alt, precision, source FROM positions WHERE time >= $1 ORDER BY time LIMIT 500000', [since]);
        return rows.map((r) => ({ time: r.time, node_id: nodeId(Number(r.num)), node_name: nameOf(Number(r.num)), lat: r.lat, lon: r.lon, alt: r.alt, precision: r.precision, source: r.source }));
      },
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
    const since = days ? new Date(Date.now() - days * 86400000) : new Date(0);
    const rows = await def.rows(since);
    const stamp = new Date().toISOString().slice(0, 10);
    const file = `mesh-control-${what}-${myNum() ? nodeId(myNum()).slice(1) : 'node'}-${stamp}.${format}`;
    const body = format === 'json'
      ? JSON.stringify({ exported: new Date().toISOString(), node: myNum() ? nodeId(myNum()) : null, what, days: days || null, rows }, null, 1)
      : '\ufeff' + [def.cols.join(','), ...rows.map((r) => def.cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    return json(res, 200, body, format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8');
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
        if (sse.size >= 12) return json(res, 429, { error: 'Zu viele offene Live-Verbindungen' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
        res.write('retry: 3000\n\n');
        sse.add(res);
        res.on('close', () => sse.delete(res));
        return undefined;
      }
      if (p === '/api/panel/state' && req.method === 'GET') return json(res, 200, await getState());
      if (p === '/api/panel/conversations' && req.method === 'GET') return json(res, 200, await conversations());
      if (p === '/api/panel/messages' && req.method === 'GET') return json(res, 200, await messages(url.searchParams.get('conv'), url.searchParams.get('before'), url.searchParams.get('limit'), url.searchParams.get('after')));
      if (p === '/api/panel/read' && req.method === 'POST') return json(res, 200, await markRead((await readJson(req)).conv));
      if (p === '/api/panel/send' && req.method === 'POST') return json(res, 200, await sendText(await readJson(req), client));
      if (p === '/api/panel/nodes' && req.method === 'GET') return json(res, 200, await nodes());
      const nd = /^\/api\/panel\/nodes\/(\d+)$/.exec(p);
      if (nd && req.method === 'GET') return json(res, 200, await nodeDetail(nd[1]));
      if (p === '/api/panel/request' && req.method === 'POST') return json(res, 200, await sendRequest(await readJson(req), client));
      if (p === '/api/panel/traceroute' && req.method === 'POST') return json(res, 200, await sendTraceroute(await readJson(req), client));
      if (p === '/api/panel/node-flag' && req.method === 'POST') return json(res, 200, await setNodeFlag(await readJson(req), client));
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
      if (p === '/api/panel/track' && req.method === 'GET') return json(res, 200, await mapTrack(url.searchParams.get('num'), url.searchParams.get('range')));
      if (p === '/api/panel/audit' && req.method === 'GET') return json(res, 200, await auditList(url.searchParams.get('limit')));
      if (p === '/api/panel/export' && req.method === 'GET') return await exportData(req, res, url);
      if (p === '/api/panel/dashboard' && req.method === 'GET') return json(res, 200, await insights.dashboard(url.searchParams.get('range')));
      if (p === '/api/panel/traceroutes' && req.method === 'GET') return json(res, 200, await insights.traceroutes(url.searchParams.get('range'), url.searchParams.get('target')));
      if (p === '/api/panel/coverage' && req.method === 'GET') {
        const g = (k) => url.searchParams.get(k);
        return json(res, 200, await insights.coverage({ range: g('range'), hops: g('hops'), maxPrecision: g('maxPrecision'), fixed: g('fixed') }));
      }
      if (p === '/api/panel/search' && req.method === 'GET') return json(res, 200, await insights.search(url.searchParams.get('q'), url.searchParams.get('limit')));
      if (p === '/api/panel/envpoll' && req.method === 'GET') return json(res, 200, envPollView());
      if (p === '/api/panel/envpoll' && req.method === 'POST') {
        if (Date.now() - envPoll.lastSentAt < 10000) throw httpErr(429, 'Die letzte Abfrage ist erst wenige Sekunden her.');
        return json(res, 200, pollOwnEnv());
      }
      return json(res, 404, { error: 'Nicht gefunden' });
    } catch (e) {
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
    init, route, afterIngest, onStatus, attachLink, linkState, dispose, isReady: () => ready, _test: { isLoaded },
    sendText, activeChannels, isLoaded, BROADCAST, MAX_TEXT_BYTES,
  };
}

module.exports = { createPanel, MAX_TEXT_BYTES };
