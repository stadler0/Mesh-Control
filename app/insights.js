// Auswertungen für das Panel: Telemetrie-Dashboard des ganzen Netzes, vergangene Traceroutes auf der Karte,
// Wabenkarte der Empfangsorte (Abdeckung) und Volltextsuche über alle Nachrichten.
// Alles liest nur aus den vorhandenen Tabellen (packets, telemetry, traceroutes, positions, panel_out) des Node-Schemas.
'use strict';

const BROADCAST = 0xffffffff;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);

// Zeitraum -> [Sekunden, Zeitfenster in Sekunden]
const DASH_RANGES = { '24h': [86400, 900], '7d': [7 * 86400, 7200], '30d': [30 * 86400, 21600], '120d': [120 * 86400, 86400] };
const MAP_DAYS = { '24h': 1, '7d': 7, '30d': 30, '120d': 120, all: null };
// Ungefähre Genauigkeit einer absichtlich ungenauen Position (precision_bits), wie in core.js
const precisionMeters = (bits) => (!bits || bits >= 32 ? 0 : 23905787.925 / 2 ** bits);

function createInsights({ pool, myNum, nameOf, shortOf }) {
  // ---- Telemetrie-Dashboard ---------------------------------------------------------------------------------------------
  async function dashboard(rangeIn) {
    const range = DASH_RANGES[rangeIn] ? rangeIn : '24h';
    const [secs, bucket] = DASH_RANGES[range];
    const to = Date.now(), from = to - secs * 1000;
    const me = myNum();
    const args = [new Date(from), new Date(to + 3600e3)];
    const bin = (col) => `date_bin(make_interval(secs => ${bucket}), ${col}, TIMESTAMPTZ '2000-01-01')`;
    // Empfangene Funkpakete: nicht aus der NodeDB (replay) und nicht die eigenen
    const RX = 'NOT replay AND NOT is_local AND rx_time >= $1 AND rx_time < $2';
    const q = (sql, a = args) => pool.query(sql, a).then((r) => r.rows);
    const [kpi, packets, signal, hops, ports, top, own, stats] = await Promise.all([
      q(`SELECT count(*)::int AS packets, count(DISTINCT from_num)::int AS nodes,
                count(DISTINCT from_num) FILTER (WHERE hops = 0 AND NOT via_mqtt)::int AS direct_nodes,
                count(*) FILTER (WHERE via_mqtt)::int AS mqtt,
                avg(snr) FILTER (WHERE NOT via_mqtt)::float8 AS snr, avg(rssi) FILTER (WHERE NOT via_mqtt AND rssi <> 0)::float8 AS rssi,
                avg(hops) FILTER (WHERE NOT via_mqtt)::float8 AS hops,
                count(*) FILTER (WHERE encrypted)::int AS encrypted
         FROM packets WHERE ${RX}`),
      q(`SELECT ${bin('rx_time')} AS t,
                count(*) FILTER (WHERE hops = 0 AND NOT via_mqtt)::int AS direct,
                count(*) FILTER (WHERE (hops > 0 OR hops IS NULL) AND NOT via_mqtt)::int AS relayed,
                count(*) FILTER (WHERE via_mqtt)::int AS mqtt
         FROM packets WHERE ${RX} GROUP BY 1 ORDER BY 1`),
      q(`SELECT ${bin('rx_time')} AS t, avg(snr)::float8 AS snr, avg(rssi) FILTER (WHERE rssi <> 0)::float8 AS rssi,
                avg(snr) FILTER (WHERE hops = 0)::float8 AS snr_direct
         FROM packets WHERE ${RX} AND NOT via_mqtt AND snr IS NOT NULL GROUP BY 1 ORDER BY 1`),
      q(`SELECT CASE WHEN via_mqtt THEN -1 ELSE hops END AS hops, count(*)::int AS n FROM packets WHERE ${RX} GROUP BY 1 ORDER BY 1`),
      q(`SELECT port, count(*)::int AS n FROM packets WHERE ${RX} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`),
      q(`SELECT from_num AS num, count(*)::int AS n, avg(snr) FILTER (WHERE NOT via_mqtt)::float8 AS snr,
                avg(rssi) FILTER (WHERE NOT via_mqtt AND rssi <> 0)::float8 AS rssi, min(hops) FILTER (WHERE NOT via_mqtt) AS hops,
                bool_and(via_mqtt) AS mqtt_only, max(rx_time) AS last
         FROM packets WHERE ${RX} GROUP BY 1 ORDER BY 2 DESC LIMIT 15`),
      // Kanalauslastung und Sendezeit der eigenen Node (Gerätewerte und Netzstatistik)
      me ? q(`SELECT ${bin('time')} AS t, avg((data->>'channelUtilization')::float8) AS ch, avg((data->>'airUtilTx')::float8) AS air
              FROM telemetry WHERE num = $3 AND kind IN ('deviceMetrics', 'localStats') AND time >= $1 AND time < $2
                AND (data ? 'channelUtilization' OR data ? 'airUtilTx') GROUP BY 1 ORDER BY 1`, [...args, me]) : [],
      // Netzstatistik der eigenen Node als Rohwerte: Zähler seit Neustart, Unterschiede rechnen wir unten
      me ? q(`SELECT time, data FROM telemetry WHERE num = $3 AND kind = 'localStats' AND time >= $1 AND time < $2
              ORDER BY time LIMIT 20000`, [...args, me]) : [],
    ]);

    // Zähler (numPacketsRx usw.) laufen seit dem Neustart der Node hoch: je Zeitfenster die Zunahme summieren.
    // Fällt ein Zähler (Neustart), zählt der neue Wert als Zunahme.
    const COUNTERS = { rx: 'numPacketsRx', bad: 'numPacketsRxBad', dupe: 'numRxDupe', tx: 'numPacketsTx', relay: 'numTxRelay', relayCanceled: 'numTxRelayCanceled', dropped: 'numTxDropped' };
    const cnt = new Map(), noise = new Map(), online = new Map();
    let prev = null;
    const slot = (ms) => Math.floor((ms - Date.UTC(2000, 0, 1)) / (bucket * 1000)) * bucket * 1000 + Date.UTC(2000, 0, 1);
    const addTo = (map, t, key, v) => { const o = map.get(t) || { t }; o[key] = (o[key] || 0) + v; map.set(t, o); };
    const avgTo = (map, t, v) => { const o = map.get(t) || { t, s: 0, n: 0 }; o.s += v; o.n++; map.set(t, o); };
    for (const r of stats) {
      const d = r.data || {};
      const t = slot(r.time.getTime());
      if (Number.isFinite(d.noiseFloor) && d.noiseFloor !== 0) avgTo(noise, t, d.noiseFloor);
      if (Number.isFinite(d.numOnlineNodes)) {
        const o = online.get(t) || { t, on: 0, tot: 0, n: 0 };
        o.on += d.numOnlineNodes; o.tot += d.numTotalNodes || 0; o.n++; online.set(t, o);
      }
      if (prev) {
        for (const [k, f] of Object.entries(COUNTERS)) {
          const a = Number(prev[f]), b = Number(d[f]);
          if (!Number.isFinite(b)) continue;
          addTo(cnt, t, k, Number.isFinite(a) && b >= a ? b - a : b);
        }
      }
      prev = d;
    }
    const sorted = (map) => [...map.values()].sort((a, b) => a.t - b.t);
    const last = stats.length ? stats[stats.length - 1] : null;
    const k = kpi[0] || {};
    const totals = {};
    for (const c of cnt.values()) for (const [key, v] of Object.entries(c)) if (key !== 't') totals[key] = (totals[key] || 0) + v;
    return {
      range, from, to, bucketSecs: bucket, me,
      kpi: {
        packets: k.packets || 0, nodes: k.nodes || 0, directNodes: k.direct_nodes || 0, mqtt: k.mqtt || 0, encrypted: k.encrypted || 0,
        snr: round(k.snr), rssi: round(k.rssi, 0), hops: round(k.hops, 2),
        noiseFloor: last?.data?.noiseFloor || null, onlineNodes: last?.data?.numOnlineNodes ?? null, totalNodes: last?.data?.numTotalNodes ?? null,
        statsAt: last ? last.time.getTime() : null,
        badPct: totals.rx > 0 ? round((totals.bad || 0) / totals.rx * 100) : null,
        dupePct: totals.rx > 0 ? round((totals.dupe || 0) / totals.rx * 100) : null,
        counters: stats.length > 1 ? totals : null,
      },
      series: {
        packets: packets.map((r) => ({ t: r.t.getTime(), direct: r.direct, relayed: r.relayed, mqtt: r.mqtt })),
        signal: signal.map((r) => ({ t: r.t.getTime(), snr: round(r.snr), rssi: round(r.rssi, 0), snrDirect: round(r.snr_direct) })),
        util: own.map((r) => ({ t: r.t.getTime(), ch: round(r.ch, 2), air: round(r.air, 2) })),
        noise: sorted(noise).map((o) => ({ t: o.t, v: round(o.s / o.n, 1) })),
        counters: sorted(cnt),
        online: sorted(online).map((o) => ({ t: o.t, on: round(o.on / o.n, 1), tot: round(o.tot / o.n, 1) })),
      },
      hops: hops.map((r) => ({ hops: r.hops, n: r.n })),
      ports: ports.map((r) => ({ port: r.port, n: r.n })),
      top: top.map((r) => ({ num: Number(r.num), name: nameOf(Number(r.num)), short: shortOf(Number(r.num)), n: r.n, snr: round(r.snr), rssi: round(r.rssi, 0),
        hops: r.hops, mqttOnly: !!r.mqtt_only, last: r.last })),
    };
  }

  // ---- Vergangene Traceroutes -------------------------------------------------------------------------------------------
  // Jeder Traceroute: Hinweg [eigene Node, ..., Ziel] und Rückweg [Ziel, ..., eigene Node] mit SNR je Abschnitt.
  // Dazu die letzte bekannte Position jeder beteiligten Node (ohne Position kann der Abschnitt nicht gezeichnet werden).
  async function traceroutes(rangeIn, targetIn) {
    const range = rangeIn in MAP_DAYS ? rangeIn : '7d';
    const days = MAP_DAYS[range];
    const target = Number(targetIn) >>> 0;
    const where = [], args = [];
    if (days) where.push(`time > now() - make_interval(days => ${days})`);
    if (target) { args.push(target); where.push(`target = $${args.length}`); }
    const { rows } = await pool.query(`SELECT id, target, time, towards, back, snr_towards, snr_back FROM traceroutes
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY time DESC LIMIT 500`, args);
    const nums = new Set();
    const me = myNum();
    const list = rows.map((r) => {
      const tgt = Number(r.target);
      // Gespeichert wird der ganze Weg [eigene Node, ..., Ziel]; ältere Einträge enthalten nur die Weiterleiter dazwischen
      const towards = (r.towards || []).map(Number), back = (r.back || []).map(Number);
      if (me && towards[0] !== me) towards.unshift(me);
      if (towards[towards.length - 1] !== tgt) towards.push(tgt);
      if (back.length || (r.snr_back || []).length) {
        if (back[0] !== tgt) back.unshift(tgt);
        if (me && back[back.length - 1] !== me) back.push(me);
      }
      for (const n of [...towards, ...back]) nums.add(n);
      return { id: Number(r.id), target: Number(r.target), time: r.time.getTime(), towards, back,
        snrTowards: (r.snr_towards || []).map((v) => round(v, 2)), snrBack: (r.snr_back || []).map((v) => round(v, 2)) };
    });
    // Ziele für die Auswahlliste (alle Zeiten, damit die Liste nicht vom Zeitraum abhängt)
    const targets = await pool.query(`SELECT target, count(*)::int AS n, max(time) AS last FROM traceroutes GROUP BY 1 ORDER BY 3 DESC LIMIT 200`);
    for (const t of targets.rows) nums.add(Number(t.target));
    const pos = nums.size ? await pool.query(`SELECT num, lat, lon, pos_precision AS precision, short_name FROM nodes WHERE num = ANY($1) AND lat IS NOT NULL
      AND NOT (lat = 0 AND lon = 0)`, [[...nums]]) : { rows: [] };
    const nodes = {};
    for (const n of nums) nodes[n] = { num: n, name: nameOf(n), short: shortOf(n) };
    for (const p of pos.rows) Object.assign(nodes[Number(p.num)], { lat: p.lat, lon: p.lon, precision: p.precision || 0 });
    return { range, target: target || null, me, traces: list, nodes,
      targets: targets.rows.map((t) => ({ num: Number(t.target), name: nameOf(Number(t.target)), n: t.n, last: t.last })) };
  }

  // ---- Wabenkarte der Empfangsorte ----------------------------------------------------------------------------------------
  // Datenbasis: Positionspakete, die die eigene Node direkt gehört hat. Ort (Position beim Senden) und Signal (SNR/RSSI beim Empfang)
  // stammen aus demselben Paket. Weitergeleitete Pakete nur auf Wunsch (dann misst das SNR den letzten Weiterleiter, nicht den Absender).
  // Nie MQTT, nie Einträge aus der NodeDB. Ungenaue Positionen (gröber als maxPrecision) und unplausible Zeiten fallen heraus.
  // Option "fixed": Nodes, deren Position sich nie ändert, steuern zusätzlich alle anderen direkt gehörten Pakete bei.
  async function coverage(opts = {}) {
    const range = opts.range in MAP_DAYS ? opts.range : '30d';
    const days = MAP_DAYS[range];
    const allHops = opts.hops === 'all';
    const maxPrec = clamp(Number(opts.maxPrecision) || 500, 10, 50000);
    const fixed = opts.fixed === '1' || opts.fixed === true;
    const me = myNum();
    const time = days ? `AND rx_time > now() - make_interval(days => ${days})` : '';
    const LIMIT = 40000;
    const { rows } = await pool.query(
      `SELECT from_num, rx_time, snr, rssi, hops, (payload->>'latitudeI')::float8 / 1e7 AS lat, (payload->>'longitudeI')::float8 / 1e7 AS lon,
              (payload->>'precisionBits')::int AS bits, (payload->>'time')::bigint AS ptime
       FROM packets WHERE port = 'POSITION_APP' AND NOT via_mqtt AND NOT replay AND NOT is_local AND snr IS NOT NULL
         AND payload ? 'latitudeI' AND payload ? 'longitudeI' ${allHops ? '' : 'AND hops = 0'} ${me ? 'AND from_num <> $1' : ''} ${time}
       ORDER BY rx_time DESC LIMIT ${LIMIT}`, me ? [me] : []);
    const skipped = { imprecise: 0, time: 0, invalid: 0 };
    const points = [];
    // Positionen je Node (für "feste Nodes")
    const byNode = new Map();
    for (const r of rows) {
      if (r.lat == null || r.lon == null || (r.lat === 0 && r.lon === 0) || Math.abs(r.lat) > 90 || Math.abs(r.lon) > 180) { skipped.invalid++; continue; }
      const prec = precisionMeters(r.bits);
      if (prec > maxPrec) { skipped.imprecise++; continue; }
      // Positionszeit der Node und Empfangszeit weit auseinander: Uhr der Node falsch oder alte Position, nicht verwenden
      if (r.ptime > 0 && Math.abs(r.ptime * 1000 - r.rx_time.getTime()) > 2 * 3600e3) { skipped.time++; continue; }
      const num = Number(r.from_num);
      points.push({ lat: round(r.lat, 6), lon: round(r.lon, 6), snr: r.snr, rssi: r.rssi || null, num, t: r.rx_time.getTime(), hops: r.hops, src: 'pos' });
      const b = byNode.get(num) || { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180, n: 0, lat: r.lat, lon: r.lon };
      b.minLat = Math.min(b.minLat, r.lat); b.maxLat = Math.max(b.maxLat, r.lat); b.minLon = Math.min(b.minLon, r.lon); b.maxLon = Math.max(b.maxLon, r.lon); b.n++;
      byNode.set(num, b);
    }
    let fixedNodes = [];
    if (fixed) {
      // fest = mindestens 3 genaue Positionen, alle innerhalb von etwa 30 m
      for (const [num, b] of byNode) {
        const dLat = (b.maxLat - b.minLat) * 111320, dLon = (b.maxLon - b.minLon) * 111320 * Math.cos(b.lat * Math.PI / 180);
        if (b.n >= 3 && dLat < 30 && dLon < 30) fixedNodes.push({ num, lat: (b.minLat + b.maxLat) / 2, lon: (b.minLon + b.maxLon) / 2 });
      }
      if (fixedNodes.length) {
        const { rows: more } = await pool.query(
          `SELECT from_num, rx_time, snr, rssi, hops FROM packets WHERE from_num = ANY($1) AND port <> 'POSITION_APP' AND NOT via_mqtt AND NOT replay
             AND NOT is_local AND snr IS NOT NULL ${allHops ? '' : 'AND hops = 0'} ${time} ORDER BY rx_time DESC LIMIT ${LIMIT}`, [fixedNodes.map((f) => f.num)]);
        const at = new Map(fixedNodes.map((f) => [f.num, f]));
        for (const r of more) {
          const f = at.get(Number(r.from_num));
          points.push({ lat: round(f.lat, 6), lon: round(f.lon, 6), snr: r.snr, rssi: r.rssi || null, num: f.num, t: r.rx_time.getTime(), hops: r.hops, src: 'fixed' });
        }
      }
    }
    const names = {};
    for (const p of points) if (!names[p.num]) names[p.num] = { name: nameOf(p.num), short: shortOf(p.num) };
    return { range, hops: allHops ? 'all' : 'direct', maxPrecision: maxPrec, fixed, points, names, skipped, truncated: rows.length >= LIMIT,
      fixedNodes: fixedNodes.map((f) => f.num) };
  }

  // ---- Volltextsuche über alle Nachrichten --------------------------------------------------------------------------------
  // Kanäle und Direktnachrichten (empfangen, über andere Geräte gesendet, aus dem Panel gesendet). Groß-/Kleinschreibung egal.
  async function search(qIn, limitIn) {
    const q = String(qIn || '').trim();
    if (q.length < 2) throw httpErr(400, 'Bitte mindestens 2 Zeichen eingeben.');
    if (q.length > 100) throw httpErr(400, 'Der Suchbegriff ist zu lang.');
    const lim = clamp(Number(limitIn) || 100, 1, 300);
    const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const me = myNum();
    const [inc, out] = await Promise.all([
      pool.query(`SELECT id, from_num, to_num, channel, packet_id, rx_time AS time, payload->>'text' AS text, is_local FROM packets
        WHERE port = 'TEXT_MESSAGE_APP' AND NOT replay AND payload->>'text' ILIKE $1 AND (to_num = $2 OR to_num = $3 OR is_local)
        ORDER BY rx_time DESC LIMIT $4`, [like, BROADCAST, me, lim]),
      pool.query(`SELECT id, to_num, channel, time, text, packet_id FROM panel_out WHERE kind = 'text' AND text ILIKE $1 ORDER BY time DESC LIMIT $2`, [like, lim]),
    ]);
    const mine = new Set(out.rows.map((r) => Number(r.packet_id)).filter(Boolean));
    const list = [];
    const convOf = (to, ch, from, local) => (Number(to) === BROADCAST ? `ch:${ch || 0}` : local ? `dm:${to}` : `dm:${from}`);
    for (const r of inc.rows) {
      if (r.is_local && mine.has(Number(r.packet_id))) continue;
      list.push({ key: `p${r.id}`, conv: convOf(r.to_num, r.channel, r.from_num, r.is_local), time: r.time, dir: r.is_local ? 'out' : 'in',
        from: Number(r.from_num), fromName: r.is_local ? null : nameOf(Number(r.from_num)), text: r.text || '' });
    }
    for (const r of out.rows) list.push({ key: `o${r.id}`, conv: convOf(r.to_num, r.channel, null, true), time: r.time, dir: 'out', text: r.text || '' });
    list.sort((a, b) => new Date(b.time) - new Date(a.time));
    for (const m of list) {
      if (m.conv.startsWith('dm:')) { const n = Number(m.conv.slice(3)); m.convTitle = nameOf(n); m.convNum = n; }
    }
    return { q, results: list.slice(0, lim), more: list.length > lim || inc.rows.length >= lim || out.rows.length >= lim };
  }

  return { dashboard, traceroutes, coverage, search };
}

module.exports = { createInsights, precisionMeters };
