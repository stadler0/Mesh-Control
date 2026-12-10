// Messwerte für Prometheus/Grafana unter /metrics (Textformat 0.0.4).
// Nur aktiv mit METRICS_TOKEN; der Abruf braucht den Header "Authorization: Bearer <METRICS_TOKEN>" und gilt wie alles andere
// nur aus dem LAN, solange LAN_ONLY an ist. Inhalt: Zustand der Verbindung, Nodes (bekannt, online), empfangene Pakete,
// Kanalauslastung/Sendezeit/Rauschpegel der eigenen Node und je Node (in den letzten 24 Std. gehört) Akku, Spannung, SNR,
// Hops und "zuletzt gehört". Antworten werden 10 s zwischengespeichert, damit häufiges Abfragen die Datenbank nicht belastet.
'use strict';

const crypto = require('crypto');

const CACHE_MS = 10000;
const MAX_NODES = 500;

const esc = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"').slice(0, 100);
const nodeId = (num) => `!${(num >>> 0).toString(16).padStart(8, '0')}`;

function createMetrics({ token, getSessions, getState, getRelay, version, log }) {
  let cache = { at: 0, text: '' };

  // Vergleich in konstanter Zeit
  function authorized(req) {
    if (!token) return false;
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!m) return false;
    const a = crypto.createHash('sha256').update(m[1].trim()).digest(), b = crypto.createHash('sha256').update(token).digest();
    return crypto.timingSafeEqual(a, b);
  }

  async function build() {
    const out = [];
    // Metriken sammeln (mehrere Nodes liefern Zeilen zur selben Metrik), am Ende je Metrik HELP/TYPE und alle Zeilen ausgeben
    const all = new Map();
    const metric = (name, help, type, rows) => {
      if (!all.has(name)) all.set(name, { help, type, rows: [] });
      all.get(name).rows.push(...rows);
    };
    const st = getState();
    const list = getSessions();
    metric('meshcontrol_info', 'Version von Mesh Control', 'gauge', [[{ version }, 1]]);
    // Je gespeicherter, aktiver Verbindung (ohne Label "connection", solange nur eine Node verbunden ist: wie vor v0.6)
    const conns = st.connections || [];
    metric('meshcontrol_node_connected', '1, wenn die Verbindung zur Node steht', 'gauge',
      conns.length > 1 ? conns.map((c) => [{ connection: c.name, ...(c.session ? { node_id: c.session.id } : {}) }, c.connected ? 1 : 0]) : [[null, conns[0]?.connected ? 1 : 0]]);
    metric('meshcontrol_connections_active', 'Gleichzeitig verbundene Nodes', 'gauge', [[null, conns.length]]);
    const relay = getRelay();
    if (relay) {
      const r = relay.state();
      metric('meshcontrol_relay_clients', 'Über die TCP-Weiterleitung verbundene Apps', 'gauge', [[null, r.clients.length]]);
      metric('meshcontrol_relay_limited_total', 'Von der Ratenbegrenzung abgelehnte Pakete der Apps', 'counter', [[null, r.limited || 0]]);
    }
    for (const s of list) await nodeMetrics(s, metric);
    for (const [name, m] of all) {
      out.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} ${m.type}`);
      for (const [labels, v] of m.rows) {
        if (v == null || !Number.isFinite(Number(v))) continue;
        const l = labels && Object.keys(labels).length ? `{${Object.entries(labels).map(([k, x]) => `${k}="${esc(x)}"`).join(',')}}` : '';
        out.push(`${name}${l} ${Math.round(Number(v) * 1e4) / 1e4}`); // REAL-Spalten: 4,54 statt 4.539999961853027
      }
    }
    return out.join('\n') + '\n';
  }

  // Werte einer verbundenen Node (Label node_id/name = die eigene Node, bei "je Node" zusätzlich receiver)
  async function nodeMetrics(s, metric) {
    const me = s.num;
    const own = { node_id: nodeId(me), name: s.core.nodeName(me) };
    const several = getSessions().length > 1;
    const q = (sql, a = []) => s.pool.query(sql, a).then((r) => r.rows);
    const [counts, pk, ports, tel, nodes] = await Promise.all([
      q(`SELECT count(*)::int AS known, count(*) FILTER (WHERE last_heard > now() - interval '2 hours')::int AS online,
           count(*) FILTER (WHERE last_heard > now() - interval '2 hours' AND hops_away = 0 AND NOT COALESCE(via_mqtt, false))::int AS direct FROM nodes WHERE num <> $1`, [me]),
      q('SELECT COALESCE(max(id), 0)::bigint AS id FROM packets'),
      q(`SELECT port, count(*)::int AS n FROM packets WHERE rx_time > now() - interval '1 hour' AND NOT replay AND NOT is_local GROUP BY port`),
      q(`SELECT DISTINCT ON (kind) kind, data FROM telemetry WHERE num = $1 AND kind IN ('deviceMetrics', 'localStats') AND time > now() - interval '2 hours'
           AND time < now() + interval '1 hour' ORDER BY kind, time DESC`, [me]),
      q(`SELECT num, long_name, short_name, last_heard, battery, voltage, last_snr, last_rssi, hops_away, via_mqtt FROM nodes
           WHERE last_heard > now() - interval '24 hours' ORDER BY last_heard DESC LIMIT ${MAX_NODES}`),
    ]);
    const c = counts[0];
    metric('meshcontrol_nodes_known', 'Bekannte Nodes (ohne die eigene)', 'gauge', [[own, c.known]]);
    metric('meshcontrol_nodes_online', 'In den letzten 2 Stunden gehörte Nodes', 'gauge', [[own, c.online]]);
    metric('meshcontrol_nodes_direct', 'In den letzten 2 Stunden direkt (0 Hops) gehörte Nodes', 'gauge', [[own, c.direct]]);
    metric('meshcontrol_packets_stored_total', 'Gespeicherte Pakete seit Beginn (fortlaufende Nummer, auch nach Aufräumen)', 'counter', [[own, Number(pk[0].id)]]);
    metric('meshcontrol_packets_last_hour', 'Empfangene Funkpakete der letzten Stunde je Typ', 'gauge', ports.map((r) => [{ ...own, port: r.port || 'UNKNOWN' }, r.n]));
    const dm = tel.find((x) => x.kind === 'deviceMetrics')?.data || {}, ls = tel.find((x) => x.kind === 'localStats')?.data || {};
    metric('meshcontrol_channel_utilization_percent', 'Kanalauslastung der eigenen Node', 'gauge', [[own, ls.channelUtilization ?? dm.channelUtilization]]);
    metric('meshcontrol_air_util_tx_percent', 'Sendeanteil der eigenen Node (letzte Stunde)', 'gauge', [[own, ls.airUtilTx ?? dm.airUtilTx]]);
    metric('meshcontrol_noise_floor_dbm', 'Rauschpegel der eigenen Node', 'gauge', [[own, ls.noiseFloor]]);
    // Mit mehreren verbundenen Nodes hört jede ihre eigene Sicht: Label "receiver" unterscheidet die Zeilen
    const L = (r) => ({ node_id: nodeId(Number(r.num)), name: r.long_name || r.short_name || nodeId(Number(r.num)), short: r.short_name || '', ...(several ? { receiver: own.node_id } : {}) });
    const now = Date.now();
    metric('meshcontrol_node_last_heard_seconds', 'Sekunden seit die Node zuletzt gehört wurde', 'gauge', nodes.map((r) => [L(r), Math.max(0, Math.round((now - new Date(r.last_heard).getTime()) / 1000))]));
    metric('meshcontrol_node_battery_percent', 'Akku der Node (101 = Netzteil)', 'gauge', nodes.map((r) => [L(r), r.battery]));
    metric('meshcontrol_node_voltage_volts', 'Spannung der Node', 'gauge', nodes.map((r) => [L(r), r.voltage]));
    metric('meshcontrol_node_snr_db', 'SNR des zuletzt gehörten Pakets', 'gauge', nodes.filter((r) => Number(r.num) !== me).map((r) => [L(r), r.last_snr]));
    metric('meshcontrol_node_rssi_dbm', 'RSSI des zuletzt gehörten Pakets', 'gauge', nodes.filter((r) => Number(r.num) !== me).map((r) => [L(r), r.last_rssi]));
    metric('meshcontrol_node_hops_away', 'Hops bis zur Node', 'gauge', nodes.filter((r) => Number(r.num) !== me && !r.via_mqtt).map((r) => [L(r), r.hops_away]));
  }

  async function text() {
    if (Date.now() - cache.at < CACHE_MS) return cache.text;
    try { cache = { at: Date.now(), text: await build() }; } catch (e) { log('Metrics:', e.message); throw e; }
    return cache.text;
  }

  return { enabled: !!token, authorized, text };
}

module.exports = { createMetrics };
