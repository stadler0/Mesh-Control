// Team-Ansicht: führt die Daten aller verbundenen Nodes ("Team-Nodes") zusammen, die der Benutzer sehen darf.
// Jede Team-Node hat ihr eigenes Schema (session.js). Hier wird nur gelesen, je Schema einzeln, und in JavaScript
// zusammengeführt. Das geht auch für Nodes, deren Handy gerade nicht erreichbar ist (dann ohne laufende Sitzung).
// Entdoppelt wird über die Node-Nummer bzw. bei Paketen über Absender + Paket-ID; "heard" sagt, welche Team-Node eine
// Node gehört hat und wie gut. Welche Team-Nodes es gibt, bestimmt der Aufrufer (server.js, mit den Rechten des Benutzers).
'use strict';

const { Pool } = require('pg');
const { createInsights } = require('./insights.js');

const RANGES = { '24h': 1, '7d': 7, '30d': 30, '120d': 120, all: null };
const DAY = 86400e3;
const nodeId = (n) => '!' + (n >>> 0).toString(16).padStart(8, '0');
const ms = (d) => (d ? new Date(d).getTime() : 0);
const rad = Math.PI / 180;
function meters(a, b) {
  const s = Math.sin((b.lat - a.lat) * rad / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2;
  return Math.round(12742000 * Math.asin(Math.min(1, Math.sqrt(s))));
}
const hasPos = (r) => r && r.lat != null && r.lon != null && !(Math.abs(r.lat) < 0.1 && Math.abs(r.lon) < 0.1);

// Wer hört eine Node am besten? Zuerst wer sie in den letzten 24 Std. gehört hat, dann Funk vor MQTT, weniger Hops, besseres SNR
function heardOrder(a, b, now = Date.now()) {
  const fresh = (x) => (now - x.at < DAY ? 0 : 1);
  return fresh(a) - fresh(b) || (a.mqtt ? 1 : 0) - (b.mqtt ? 1 : 0) || (a.hops ?? 99) - (b.hops ?? 99) || (b.snr ?? -99) - (a.snr ?? -99) || b.at - a.at;
}

// Zeilen der Tabelle "nodes" mehrerer Team-Nodes zu einer Liste zusammenführen (reine Rechnung).
// members: [{ num, conn, name, short, connected }], rows: Map Team-Node -> Zeilen
function mergeNodes(members, rows, now = Date.now()) {
  const own = new Map(members.map((m) => [m.num, (rows.get(m.num) || []).find((r) => Number(r.num) === m.num)]));
  const all = new Map(members.map((m) => [m.num, []])); // frisch verbundene Team-Nodes stehen noch in keiner Tabelle
  for (const m of members) for (const r of rows.get(m.num) || []) {
    const num = Number(r.num);
    if (!all.has(num)) all.set(num, []);
    all.get(num).push({ m, r });
  }
  const out = [];
  for (const [num, list] of all) {
    const member = members.find((m) => m.num === num) || null;
    // Was eine Team-Node über sich selbst weiß, gilt; sonst der jüngste Eintrag, der den Wert überhaupt hat
    const best = (has, at) => (member && own.get(num) && has(own.get(num)) ? own.get(num) : list.map((x) => x.r).filter(has).sort((a, b) => ms(b[at]) - ms(a[at]))[0]) || {};
    const info = best((r) => r.long_name || r.short_name, 'updated_at'), pos = best(hasPos, 'pos_time'), met = best((r) => r.battery != null || r.voltage != null, 'metrics_time');
    const heard = list.filter((x) => x.m.num !== num && x.r.last_heard).map(({ m, r }) => ({
      num: m.num, conn: m.conn, name: m.name, short: m.short, at: ms(r.last_heard), hops: r.hops_away, mqtt: !!r.via_mqtt, snr: r.last_snr, rssi: r.last_rssi, transport: r.last_transport || null,
      meters: hasPos(own.get(m.num)) && hasPos(pos) ? meters(own.get(m.num), pos) : null })).sort((a, b) => heardOrder(a, b, now));
    const h = member ? null : heard[0];
    const last = member?.connected ? now : Math.max(0, ...list.map((x) => ms(x.r.last_heard)));
    const any = (k) => list.some((x) => x.r[k]);
    out.push({
      num, node_id: nodeId(num), long_name: info.long_name || member?.name || null, short_name: info.short_name || member?.short || null, hw_model: info.hw_model || null, role: info.role || null,
      firmware: best((r) => r.firmware, 'updated_at').firmware || null, is_unmessagable: !!info.is_unmessagable, member: !!member, self: false, conn: member?.conn ?? h?.conn ?? list[0].m.conn,
      last_heard: last ? new Date(last).toISOString() : null, hops_away: h?.hops ?? null, via_mqtt: h?.mqtt ?? null, last_snr: h?.snr ?? null, last_rssi: h?.rssi ?? null, last_transport: h?.transport ?? null, meters: h?.meters ?? null,
      lat: pos.lat ?? null, lon: pos.lon ?? null, alt: pos.alt ?? null, battery: met.battery ?? null, voltage: met.voltage ?? null,
      is_favorite: any('is_favorite'), is_hidden: !!list.length && list.every((x) => x.r.is_hidden), note: list.map((x) => x.r.note).find(Boolean) || null,
      status_text: list.map((x) => x.r).filter((r) => r.status_text).sort((a, b) => ms(b.status_time) - ms(a.status_time))[0]?.status_text || null,
      reach: member || (last && now - last <= DAY) ? { state: 'ok' } : { state: 'stale', hours: 24 },
      air: !member && list.some((x) => x.m.airAlt && pos.alt != null && pos.alt >= x.m.airAlt), heard,
    });
  }
  return out.sort((a, b) => (b.member ? 1 : 0) - (a.member ? 1 : 0) || ms(b.last_heard) - ms(a.last_heard));
}

// Dieselbe Messung von mehreren Team-Nodes gehört: einmal zählen, mit dem besten Signal
function mergePoints(lists) {
  const seen = new Map(), loose = [];
  let dup = 0;
  for (const list of lists) for (const p of list) {
    const { pid, ...q } = p;
    if (!pid) { loose.push(q); continue; }
    const k = `${p.num}:${pid}`, old = seen.get(k);
    if (old) dup++;
    if (!old || (p.snr ?? -99) > (old.snr ?? -99)) seen.set(k, q);
  }
  return { points: [...seen.values(), ...loose], dup };
}

// Lädt oder entlädt der Akku? Mittel der letzten Stunde gegen das Mittel von vor 3 bis 5 Stunden. Der Abstand ist größer als
// das Rauschen der Messung; bei Netzbetrieb (Akku > 100) oder zu wenigen Werten keine Aussage
function chargeState(battery, volts, now = Date.now()) {
  if (battery != null && battery > 100) return 'power';
  const avg = (from, to) => { const l = volts.filter((v) => now - v.t >= from * 3600e3 && now - v.t < to * 3600e3); return l.length ? l.reduce((s, v) => s + v.v, 0) / l.length : null; };
  const a = avg(0, 1.5), b = avg(3, 5);
  if (a == null || b == null) return null;
  return a - b > 0.025 ? 'up' : a - b < -0.025 ? 'down' : 'flat';
}

function createTeam({ dbUrl, log }) {
  // Eigener kleiner Pool: Auswertungen über mehrere Schemas sollen Anmeldung und Nachrichten nicht aufhalten
  const pool = new Pool({ connectionString: dbUrl, max: 3, statement_timeout: 20000 });
  pool.on('error', (e) => log('Datenbank:', e.message));
  // Wie der Pool einer Sitzung: alle Abfragen laufen im Schema dieser Node (wird vor jeder Abfrage gesetzt)
  const scoped = (num) => ({ async query(sql, args) {
    const c = await pool.connect();
    try { await c.query(`SET search_path TO node_${nodeId(num).slice(1)}`); return await c.query(sql, args); } finally { c.release(); }
  } });

  // Verbindungen (aus manager.state, schon nach Rechten gefiltert) -> Team-Nodes mit vorhandener Datenablage, jede nur einmal
  async function membersOf(conns) {
    const map = new Map();
    for (const c of conns) {
      const num = c.session?.num ?? c.nodeNum;
      if (num == null || (map.has(num) && !c.session)) continue;
      map.set(num, { num, conn: c.id, name: c.session?.name || c.name, short: c.session?.short || null, kind: c.kind, connected: !!(c.connected && c.session), owner: c.owner?.name || null });
    }
    if (!map.size) return [];
    const { rows } = await pool.query("SELECT nspname FROM pg_namespace WHERE nspname = ANY($1) AND to_regclass(nspname || '.nodes') IS NOT NULL", [[...map.keys()].map((n) => `node_${nodeId(n).slice(1)}`)]);
    const have = new Set(rows.map((r) => r.nspname));
    return [...map.values()].filter((m) => have.has(`node_${nodeId(m.num).slice(1)}`));
  }

  async function load(conns) {
    const members = await membersOf(conns);
    const rows = new Map();
    await Promise.all(members.map(async (m) => {
      const q = scoped(m.num);
      const [n, set] = await Promise.all([
        q.query(`SELECT num, long_name, short_name, hw_model, role, firmware, is_unmessagable, last_heard, hops_away, via_mqtt, last_snr, last_rssi, last_transport, lat, lon, alt, pos_time, battery, voltage,
          ch_util, air_util, uptime, metrics_time, is_favorite, is_hidden, status_text, status_time, updated_at, (SELECT note FROM node_notes x WHERE x.num = nodes.num) AS note FROM nodes`),
        q.query("SELECT value FROM meta WHERE key = 'node_settings'")]).catch((e) => {
        // Spalte oder Tabelle fehlt: Die Node war seit einem Update nicht verbunden, ihr Schema ist noch alt (session.js bringt es
        // beim Verbinden auf Stand). Sie steht dann ohne Daten in der Übersicht, statt die ganze Team-Ansicht scheitern zu lassen
        if (e.code !== '42703' && e.code !== '42P01') throw e;
        m.old = true;
        return [{ rows: [] }, { rows: [] }];
      });
      rows.set(m.num, n.rows);
      try { m.airAlt = JSON.parse(set.rows[0]?.value || '{}').airAlt ?? 2000; } catch { m.airAlt = 2000; }
      const own = n.rows.find((r) => Number(r.num) === m.num);
      m.name = own?.long_name || m.name; m.short = own?.short_name || m.short;
    }));
    return { members, rows };
  }
  const brief = (m) => ({ num: m.num, conn: m.conn, name: m.name, short: m.short });

  async function nodes(conns) {
    const { members, rows } = await load(conns);
    return { team: true, members: members.map(brief), nodes: mergeNodes(members, rows) };
  }

  // Wie /api/panel/positions: letzte Position je Node im Zeitraum, aus allen Datenablagen die jüngste
  async function positions(conns, rangeIn) {
    const range = rangeIn in RANGES ? rangeIn : '24h', days = RANGES[range];
    const { members, rows } = await load(conns);
    const info = new Map(mergeNodes(members, rows).map((n) => [n.num, n]));
    const pos = new Map();
    await Promise.all(members.filter((m) => !m.old).map(async (m) => {
      const r = await scoped(m.num).query(`SELECT DISTINCT ON (num) num, time, lat, lon, alt, precision, source FROM positions
        WHERE lat BETWEEN -90 AND 90 AND lon BETWEEN -180 AND 180 AND NOT (abs(lat) < 0.1 AND abs(lon) < 0.1) AND time < now() + interval '1 hour'
          ${days ? `AND time > now() - make_interval(days => ${days})` : ''} ORDER BY num, time DESC`);
      for (const x of r.rows) {
        const num = Number(x.num), old = pos.get(num), own = num === m.num;
        if (!old || own || (!old.own && ms(x.time) > ms(old.time))) pos.set(num, { ...x, own, conn: m.conn });
      }
    }));
    const list = [...pos].map(([num, p]) => ({ n: info.get(num), p })).filter((x) => x.n);
    return { team: true, range, members: members.map(brief), nodeSettings: { airMap: 'show' }, hidden: list.filter((x) => x.n.is_hidden).length,
      nodes: list.filter((x) => !x.n.is_hidden).map(({ n, p }) => ({ num: n.num, conn: n.conn, posConn: p.conn, member: n.member, self: false, name: n.long_name || n.short_name || n.node_id, short: n.short_name, lat: p.lat, lon: p.lon, alt: p.alt,
        precision: p.precision, time: ms(p.time), source: p.source, role: n.role, hw_model: n.hw_model, last_heard: n.last_heard, hops_away: n.hops_away, snr: n.last_snr, battery: n.battery, via_mqtt: n.via_mqtt,
        is_unmessagable: n.is_unmessagable, transport: n.last_transport, status: n.status_text, air: n.air, reach: n.reach, meters: n.meters, heard: n.heard })) };
  }

  // Wie /api/panel/coverage, über alle Team-Nodes; rx je Punkt = die Team-Node, die ihn (am besten) gehört hat
  async function coverage(conns, opts) {
    const { members, rows } = await load(conns);
    const parts = await Promise.all(members.filter((m) => !m.old).map(async (m) => {
      const byNum = new Map(rows.get(m.num).map((r) => [Number(r.num), r]));
      const r = await createInsights({ pool: scoped(m.num), myNum: () => m.num, nameOf: (n) => byNum.get(n)?.long_name || nodeId(n), shortOf: (n) => byNum.get(n)?.short_name || null }).coverage({ ...opts, pid: true });
      for (const p of r.points) p.rx = m.num;
      return r;
    }));
    const { points, dup } = mergePoints(parts.map((p) => p.points));
    const sum = (k) => parts.reduce((s, p) => s + p.skipped[k], 0);
    const f = parts[0] || {};
    return { team: true, range: f.range, hops: f.hops, maxPrecision: f.maxPrecision, fixed: f.fixed, points, duplicates: dup, names: Object.assign({}, ...parts.map((p) => p.names)),
      skipped: { imprecise: sum('imprecise'), time: sum('time'), invalid: sum('invalid') }, truncated: parts.some((p) => p.truncated), fixedNodes: [...new Set(parts.flatMap((p) => p.fixedNodes))],
      members: members.map((m) => { const own = rows.get(m.num).find((r) => Number(r.num) === m.num); return { ...brief(m), lat: hasPos(own) ? own.lat : null, lon: hasPos(own) ? own.lon : null }; }) };
  }

  // Menüpunkt "Team": Zustand jeder Team-Node und was das Team zusammen gehört hat (24 Std., nur Funk)
  async function overview(conns) {
    const { members, rows } = await load(conns);
    const now = Date.now();
    const packets = new Map(), heardBy = new Map(); // Paket -> wie oft gehört; Node -> Team-Nodes
    const list = await Promise.all(members.map(async (m) => {
      const q = scoped(m.num), own = rows.get(m.num).find((r) => Number(r.num) === m.num) || {};
      const [volt, tel, rx, last] = m.old ? [{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [{ t: null }] }] : await Promise.all([
        q.query(`SELECT date_bin('30 minutes', time, TIMESTAMPTZ '2000-01-01') AS t, avg((data->>'voltage')::float8) AS v FROM telemetry
          WHERE num = $1 AND kind = 'deviceMetrics' AND time > now() - interval '24 hours' AND time < now() + interval '1 hour' AND (data->>'voltage')::float8 > 0 GROUP BY 1 ORDER BY 1`, [m.num]),
        q.query(`SELECT DISTINCT ON (kind) kind, time, data FROM telemetry WHERE num = $1 AND kind IN ('powerMetrics', 'environmentMetrics') AND time > now() - interval '24 hours'
          AND time < now() + interval '1 hour' ORDER BY kind, time DESC`, [m.num]),
        q.query(`SELECT from_num, packet_id FROM packets WHERE rx_time > now() - interval '24 hours' AND rx_time < now() + interval '1 hour' AND NOT replay AND NOT is_local AND NOT via_mqtt AND from_num <> $1
          GROUP BY 1, 2 LIMIT 200000`, [m.num]),
        q.query('SELECT max(ingested_at) AS t FROM packets')]);
      const mine = new Set();
      for (const r of rx.rows) {
        const from = Number(r.from_num), k = `${from}:${r.packet_id}`;
        packets.set(k, (packets.get(k) || 0) + 1);
        mine.add(from);
      }
      for (const n of mine) heardBy.set(n, [...(heardBy.get(n) || []), m.num]);
      const volts = volt.rows.map((r) => ({ t: ms(r.t), v: Math.round(r.v * 1000) / 1000 }));
      const power = tel.rows.find((r) => r.kind === 'powerMetrics'), env = tel.rows.find((r) => r.kind === 'environmentMetrics');
      const charge = chargeState(own.battery, volts, now);
      const fresh = own.metrics_time && now - ms(own.metrics_time) < DAY;
      const warn = [];
      if (!m.connected) warn.push('offline');
      if (fresh && own.battery != null && own.battery <= 20 && charge !== 'up') warn.push('battery');
      if (m.connected && own.ch_util >= 25) warn.push('channel');
      if (m.connected && own.air_util >= 8) warn.push('airtime');
      return { ...brief(m), id: nodeId(m.num), kind: m.kind, owner: m.owner, connected: m.connected, lastData: last.rows[0].t, hw: own.hw_model || null, role: own.role || null, firmware: own.firmware || null,
        battery: own.battery ?? null, voltage: own.voltage ?? null, metricsAt: own.metrics_time || null, uptime: own.uptime ?? null, chUtil: own.ch_util ?? null, airUtil: own.air_util ?? null,
        lat: hasPos(own) ? own.lat : null, lon: hasPos(own) ? own.lon : null, volts, charge, power: power ? { time: power.time, data: power.data } : null, temperature: env?.data?.temperature ?? null, packets: rx.rows.length, nodes: mine.size, warn };
    }));
    for (const x of list) x.only = [...heardBy.values()].filter((l) => l.length === 1 && l[0] === x.num).length;
    return { team: true, members: list, total: { nodes: heardBy.size, packets: packets.size, multi: [...packets.values()].filter((n) => n > 1).length } };
  }

  return { nodes, positions, coverage, overview, close: () => pool.end() };
}

module.exports = { createTeam, mergeNodes, mergePoints, chargeState, heardOrder };
