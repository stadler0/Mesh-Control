// Syslog der Funkgeräte sammeln: Die Firmware (ESP32 mit WLAN/Ethernet) kann ihr Log per UDP an einen Syslog-Server schicken
// (Einstellungen › Netzwerk › Syslog-Server, z. B. "192.168.1.20:5514"). Mesh Control nimmt es hier an, speichert es in
// app_syslog und zeigt es in der Oberfläche (Fehlersuche ohne USB-Kabel).
// - Format: RFC 5424 (so sendet die Firmware: "<pri>1 - host app - - - msg") und zur Sicherheit RFC 3164.
// - Zuordnung zur Node über die Absenderadresse (gespeicherte Verbindungen, Hostnamen werden aufgelöst).
// - Seit v0.9 zusätzlich das Log über die API-Verbindung selbst (LogRecord, Sicherheit › Debug-Log über API): geht auch
//   über USB, also für Nodes ohne WLAN. Quelle "api:<Verbindungs-ID>", Zuordnung zur Node direkt.
// - Schutz: nur aus dem LAN (wie alles andere), Grenze je Absender und insgesamt, Text gekürzt, Aufbewahrung begrenzt.
'use strict';

const dgram = require('dgram');
const dns = require('dns').promises;
const net = require('net');

const SEV = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const MAX_MSG = 1000;
const PER_SRC_PER_SEC = 60;   // die Firmware schreibt im Debug-Modus viel, aber nicht mehr als einige Dutzend Zeilen pro Sekunde
const TOTAL_PER_SEC = 300;
const BATCH_MS = 500;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const nodeId = (num) => `!${(num >>> 0).toString(16).padStart(8, '0')}`;

// Schweregrad aus dem Text der Firmware ("DEBUG |", "INFO  |", "WARN  |", "ERROR |", "CRIT  |"), falls PRI fehlt oder pauschal ist
function sevFromText(msg) {
  const m = /^(?:\S+\s+)?(DEBUG|INFO|WARN|ERROR|CRIT|TRACE)\b/.exec(msg);
  return m ? { DEBUG: 7, TRACE: 7, INFO: 6, WARN: 4, ERROR: 3, CRIT: 2 }[m[1]] : null;
}

// Eine Zeile zerlegen. Gibt { severity, facility, hostname, app, msg } zurück (fehlende Teile null).
function parse(buf) {
  let s = buf.toString('utf8').replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '');
  const out = { severity: null, facility: null, hostname: null, app: null, msg: '' };
  const pri = /^<(\d{1,3})>/.exec(s);
  if (pri) {
    const p = Number(pri[1]);
    if (p <= 191) { out.facility = p >> 3; out.severity = p & 7; }
    s = s.slice(pri[0].length);
  }
  // RFC 5424: VERSION SP TIMESTAMP SP HOSTNAME SP APP-NAME SP PROCID SP MSGID SP STRUCTURED-DATA [SP MSG]
  const r5 = /^1 (\S+) (\S+) (\S+) (\S+) (\S+) (-|(?:\[.*?\])+)(?: (.*))?$/s.exec(s);
  if (r5) {
    out.hostname = r5[2] === '-' ? null : r5[2];
    out.app = r5[3] === '-' ? null : r5[3];
    out.msg = (r5[7] || '').replace(/^\uFEFF/, '');
  } else {
    // RFC 3164: "Mmm dd hh:mm:ss HOST TAG: MSG" (Zeitstempel optional)
    const r3 = /^(?:[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d )?(\S+) ([^:\s[]+)(?:\[\d+\])?: (.*)$/s.exec(s);
    if (r3) { out.hostname = r3[1]; out.app = r3[2]; out.msg = r3[3]; } else out.msg = s;
  }
  out.msg = out.msg.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, MAX_MSG);
  // Die Firmware schickt jede Zeile mit derselben PRI; der Text sagt mehr
  const t = sevFromText(out.msg);
  if (t != null && (out.severity == null || out.severity >= 6 || t < out.severity)) out.severity = t;
  // Vorspann der Firmware ("[1234]: INFO  | 12:00:01 1234 ") weglassen: Stufe und Zeit stehen in eigenen Spalten
  out.msg = out.msg.replace(/^\[\d+\]:\s*/, '').replace(/^(DEBUG|INFO|WARN|ERROR|CRIT|TRACE)\s*\|\s*/, '').replace(/^\d\d:\d\d:\d\d\s+\d+\s+/, '') || out.msg;
  if (out.hostname) out.hostname = out.hostname.slice(0, 64);
  if (out.app) out.app = out.app.slice(0, 48);
  return out;
}

function createSyslog({ adminPool, log, port, host = '0.0.0.0', isAllowed = () => true, getConnections = async () => [], getHostTags = null }) {
  let sock = null;
  let queue = [];
  let flushTimer = null;
  const stats = { received: 0, stored: 0, dropped: 0, rejected: 0, lastAt: null, error: null };
  const perSrc = new Map(); // ip -> { sec, n }
  let totalSec = 0, totalN = 0;
  let addrMap = new Map();  // ip -> { conn, name, num }
  let mapAt = 0;
  let mapTtl = 5e3;
  const settings = { days: 7, maxRows: 200000 };

  async function get(key) { return (await adminPool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value; }
  async function put(key, value) {
    await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }

  async function init() {
    await adminPool.query(`CREATE TABLE IF NOT EXISTS app_syslog (
      id BIGSERIAL PRIMARY KEY, time TIMESTAMPTZ NOT NULL DEFAULT now(), src TEXT NOT NULL, node_num BIGINT, hostname TEXT, app TEXT,
      severity SMALLINT, facility SMALLINT, msg TEXT NOT NULL)`);
    await adminPool.query('CREATE INDEX IF NOT EXISTS app_syslog_src ON app_syslog (src, id)');
    await adminPool.query('CREATE INDEX IF NOT EXISTS app_syslog_time ON app_syslog (time)');
    try { Object.assign(settings, JSON.parse((await get('syslog')) || '{}')); } catch { /* Standard */ }
    const t = setInterval(() => cleanup().catch((e) => log('Syslog aufräumen:', e.message)), 3600e3);
    t.unref?.();
    if (port > 0) start();
  }

  function start() {
    sock = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4', reuseAddr: true });
    sock.on('error', (e) => { stats.error = e.message; log('Syslog:', e.message); });
    sock.on('message', (buf, rinfo) => onMessage(buf, rinfo.address.replace(/^::ffff:/, '')));
    sock.bind(port, host, () => log(`Syslog-Empfang auf UDP-Port ${port}`));
  }

  // Grenze je Quelle und insgesamt; false = verwerfen
  function admit(src) {
    const sec = Math.floor(Date.now() / 1000);
    const c = perSrc.get(src) || { sec, n: 0 };
    if (c.sec !== sec) { c.sec = sec; c.n = 0; }
    if (totalSec !== sec) { totalSec = sec; totalN = 0; }
    if (++c.n > PER_SRC_PER_SEC || ++totalN > TOTAL_PER_SEC || queue.length > 5000) { stats.dropped++; perSrc.set(src, c); return false; }
    perSrc.set(src, c);
    if (perSrc.size > 1000) perSrc.clear();
    return true;
  }
  function enqueue(row) {
    stats.lastAt = Date.now();
    queue.push(row);
    if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush().catch((e) => log('Syslog speichern:', e.message)); }, BATCH_MS);
  }

  function onMessage(buf, ip) {
    stats.received++;
    if (!isAllowed(ip)) { stats.rejected++; return; }
    if (buf.length > 4096) buf = buf.subarray(0, 4096);
    if (!admit(ip)) return;
    const m = parse(buf);
    if (m.msg) enqueue({ time: new Date(), src: ip, ...m });
  }

  // Log über die API-Verbindung (LogRecord der Firmware). Stufen: CRITICAL 50, ERROR 40, WARNING 30, INFO 20, DEBUG 10, TRACE 5
  const LEVEL_SEV = { 50: 2, 40: 3, 30: 4, 20: 6, 10: 7, 5: 7 };
  function ingest(rec, { conn, num } = {}) {
    stats.received++;
    const msg = String(rec?.message || '').replace(/[\r\n]+$/, '').slice(0, MAX_MSG);
    if (!msg || conn == null) return;
    const src = `api:${conn}`;
    if (!admit(src)) return;
    const lv = typeof rec.level === 'string' ? { CRITICAL: 50, ERROR: 40, WARNING: 30, INFO: 20, DEBUG: 10, TRACE: 5 }[rec.level] : Number(rec.level);
    enqueue({ time: new Date(), src, num: num ?? null, hostname: null, app: rec.source ? String(rec.source).slice(0, 48) : null,
      severity: LEVEL_SEV[lv] ?? 6, facility: null, msg });
  }

  // Absenderadresse -> gespeicherte Verbindung (Hostnamen auflösen, 1 Minute zwischenspeichern)
  async function refreshMap() {
    if (Date.now() - mapAt < mapTtl) return addrMap;
    mapAt = Date.now();
    const m = new Map();
    const list = await getConnections();
    const entry = (c) => ({ conn: c.id, name: c.node_name || c.name, num: c.node_num });
    // Erst aufgelöste Hostnamen, dann fest eingetragene IP-Adressen (die haben Vorrang)
    for (const c of list) m.set(`api:${c.id}`, entry(c));
    const tcp = list.filter((x) => (x.kind || 'tcp') === 'tcp');
    for (const c of tcp.filter((x) => !net.isIP(x.host))) {
      for (const x of await dns.lookup(c.host, { all: true }).catch(() => [])) m.set(x.address.replace(/^::ffff:/, ''), entry(c));
    }
    for (const c of tcp.filter((x) => net.isIP(x.host))) m.set(c.host.replace(/^::ffff:/, ''), entry(c));
    // Gerätename: Die Firmware meldet sich als "Meshtastic_<letzte 4 Stellen der MAC>". Damit lassen sich auch Nodes zuordnen,
    // die über ein Relay verbunden sind (dann ist die Absenderadresse eine andere als die der Verbindung).
    const tags = getHostTags ? getHostTags() : [];
    for (const t of tags) for (const tag of t.tags) m.set(`host:${tag.toLowerCase()}`, { conn: t.conn, name: t.name, num: t.num });
    // Kurz nach dem Start ist noch keine Node bereit: dann bald neu bilden, sonst bleiben die ersten Zeilen ohne Zuordnung
    mapTtl = tags.some((t) => t.tags.length) ? 60e3 : 5e3;
    addrMap = m;
    return m;
  }
  const who = (map, src, hostname) => map.get(src) || (hostname ? map.get(`host:${String(hostname).toLowerCase()}`) : null) || null;

  async function flush() {
    if (!queue.length) return;
    const batch = queue.splice(0, 1000);
    const map = await refreshMap().catch(() => addrMap);
    const cols = ['time', 'src', 'node_num', 'hostname', 'app', 'severity', 'facility', 'msg'];
    const vals = [], args = [];
    for (const r of batch) {
      const base = args.length;
      args.push(r.time, r.src, r.num ?? who(map, r.src, r.hostname)?.num ?? null, r.hostname, r.app, r.severity, r.facility, r.msg);
      vals.push(`(${cols.map((_, i) => `$${base + i + 1}`).join(',')})`);
    }
    try {
      await adminPool.query(`INSERT INTO app_syslog (${cols.join(',')}) VALUES ${vals.join(',')}`, args);
    } catch (e) {
      // Datenbank kurz weg: Zeilen zurück in die Warteschlange (vorn, Reihenfolge bleibt), der nächste Takt versucht es erneut
      if (queue.length + batch.length <= 5000) queue.unshift(...batch); else stats.dropped += batch.length;
      if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush().catch((x) => log('Syslog speichern:', x.message)); }, 5000);
      throw e;
    }
    stats.stored += batch.length;
    if (queue.length) setImmediate(() => flush().catch(() => {}));
  }

  async function cleanup() {
    await adminPool.query('DELETE FROM app_syslog WHERE time < now() - make_interval(days => $1)', [settings.days]);
    const r = await adminPool.query('SELECT max(id) AS m FROM app_syslog');
    const top = Number(r.rows[0].m || 0);
    if (top > settings.maxRows) await adminPool.query('DELETE FROM app_syslog WHERE id <= $1', [top - settings.maxRows]);
  }

  // ---- Abfragen ----------------------------------------------------------------------------------------------------------
  async function sources() {
    const map = await refreshMap().catch(() => addrMap);
    const { rows } = await adminPool.query(`SELECT src, count(*)::int AS n, max(time) AS last, max(id) AS last_id,
        (array_agg(hostname ORDER BY id DESC) FILTER (WHERE hostname IS NOT NULL))[1] AS hostname,
        count(*) FILTER (WHERE severity <= 3)::int AS errors
      FROM app_syslog GROUP BY src ORDER BY max(id) DESC LIMIT 50`);
    return rows.map((r) => {
      const c = who(map, r.src, r.hostname);
      return { src: r.src, via: r.src.startsWith('api:') ? 'api' : 'udp', count: r.n, last: r.last, hostname: r.hostname, errors: r.errors, conn: c?.conn ?? null, name: c?.name || null,
        node_id: c?.num != null ? nodeId(Number(c.num)) : null };
    });
  }

  // Zeilen: neueste zuerst bis "before" (ältere nachladen) oder, mit "after" (live), alles danach in zeitlicher Reihenfolge
  async function lines({ src, level, q, before, after, limit } = {}) {
    const where = [], args = [];
    const arg = (v) => { args.push(v); return `$${args.length}`; };
    if (src) where.push(`src = ${arg(String(src).slice(0, 64))}`);
    const lv = Number(level);
    if (Number.isInteger(lv) && lv >= 0 && lv < 7) where.push(`COALESCE(severity, 6) <= ${arg(lv)}`);
    if (q) where.push(`msg ILIKE ${arg('%' + String(q).slice(0, 100).replace(/[\\%_]/g, (x) => '\\' + x) + '%')}`);
    if (before) where.push(`id < ${arg(Number(before) || 0)}`);
    if (after) where.push(`id > ${arg(Number(after) || 0)}`);
    const n = Math.min(Math.max(Number(limit) || 300, 1), 1000);
    const { rows } = await adminPool.query(`SELECT id, time, src, node_num, hostname, app, severity, msg FROM app_syslog
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id ${after ? 'ASC' : 'DESC'} LIMIT ${n}`, args);
    const list = rows.map((r) => ({ ...r, id: Number(r.id), node_num: r.node_num == null ? null : Number(r.node_num) }));
    return { lines: list, hasMore: !after && list.length === n };
  }

  async function view(query) {
    const [src, l] = await Promise.all([sources(), lines(query)]);
    return { port, enabled: port > 0 && !!sock && !stats.error, stats, settings, sources: src, ...l, severities: SEV };
  }

  async function save(d = {}) {
    const days = Number(d.days);
    if (d.days !== undefined) { if (!Number.isInteger(days) || days < 1 || days > 90) throw httpErr(400, 'Aufbewahrung: 1 bis 90 Tage.'); settings.days = days; }
    await put('syslog', JSON.stringify(settings));
    await cleanup();
    return { settings };
  }

  async function clear(src) {
    if (src) await adminPool.query('DELETE FROM app_syslog WHERE src = $1', [String(src).slice(0, 64)]);
    else await adminPool.query('TRUNCATE app_syslog');
    return { ok: true };
  }

  async function close() { clearTimeout(flushTimer); await flush().catch(() => {}); if (sock) sock.close(); }

  return { init, ingest, view, lines, save, clear, close, state: () => ({ port, enabled: port > 0 && !!sock && !stats.error, stats }), _test: { parse } };
}

module.exports = { createSyslog, parse };
