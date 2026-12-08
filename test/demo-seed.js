// Füllt eine Test-Datenbank mit erfundenen Demo-Daten (Nodes, Positionen, Messwerte, Nachrichten) für Screenshots.
// Alle Namen und Orte sind ausgedacht. NIE gegen eine echte Datenbank laufen lassen.
// Aufruf (Server danach starten, Mock-Node mit derselben Nummer):
//   DATABASE_URL=postgres://… node test/demo-seed.js
'use strict';
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const ME = Number(process.env.MOCK_NUM || 0x7e570001);
const SENDER = 3000000042;
const SCHEMA = `node_${(ME >>> 0).toString(16).padStart(8, '0')}`;
const BROADCAST = 0xffffffff;
const H = 3600e3, D = 24 * H, now = Date.now();
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const between = (a, b) => a + rnd() * (b - a);
const pick = (a) => a[Math.floor(rnd() * a.length)];

const HOME = { lat: 47.6626, lon: 9.1755 }; // erfundener Standort am Bodensee
const NAMES = [
  ['Harbor Relay', 'HRB', 'RAK4631', 'ROUTER'], ['Hilltop Repeater', 'HILL', 'STATION_G2', 'ROUTER'], ['Ferry Tracker', 'FRY', 'T1000_E', 'TRACKER'],
  ['Old Town', 'OLD', 'HELTEC_V3', 'CLIENT'], ['Bike Commute', 'BIKE', 'TBEAM', 'CLIENT_MUTE'], ['Garden Sensor', 'GRDN', 'RAK4631', 'SENSOR'],
  ['Lakeside Cafe', 'CAFE', 'HELTEC_V3', 'CLIENT'], ['Campus Node', 'UNI', 'SEEED_XIAO_S3', 'CLIENT'], ['Rooftop North', 'RFN', 'STATION_G2', 'ROUTER_LATE'],
  ['Marina Boat', 'BOAT', 'TBEAM', 'CLIENT'], ['Forest Hut', 'HUT', 'RAK4631', 'CLIENT_BASE'], ['Train Station', 'STN', 'HELTEC_V3', 'CLIENT'],
  ['Weather Mast', 'WX', 'RAK4631', 'SENSOR'], ['Island View', 'ISL', 'T_ECHO', 'CLIENT'], ['Night Owl', 'OWL', 'HELTEC_WIRELESS_TRACKER', 'CLIENT'],
  ['Vineyard', 'VINE', 'RAK4631', 'CLIENT'], ['Market Square', 'MKT', 'HELTEC_V3', 'CLIENT'], ['Tower East', 'TWR', 'STATION_G2', 'ROUTER'],
  ['Hiker Anna', 'ANNA', 'T1000_E', 'TRACKER'], ['Library', 'LIB', 'SEEED_XIAO_S3', 'CLIENT'], ['Bridge Watch', 'BRG', 'HELTEC_V3', 'CLIENT'],
  ['Allotment', 'ALT', 'RAK4631', 'SENSOR'],
];
const nodes = NAMES.map(([long, short, hw, role], i) => ({
  num: 0x6a000000 + i * 7919, long, short, hw, role,
  lat: HOME.lat + between(-0.06, 0.06), lon: HOME.lon + between(-0.09, 0.09), alt: Math.round(between(395, 620)),
  hops: i < 6 ? 0 : Math.floor(between(1, 4)), snr: between(-14, 9), rssi: Math.round(between(-121, -78)),
  heard: now - (i < 15 ? between(0.02, 1.8) * H : between(3, 40) * H), battery: rnd() < 0.3 ? 101 : Math.round(between(35, 100)),
}));

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${SCHEMA}` });
  await c.connect();
  await c.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  await c.query(fs.readFileSync(path.join(__dirname, '..', 'app', 'schema.sql'), 'utf8'));
  await c.query(fs.readFileSync(path.join(__dirname, '..', 'app', 'panel-schema.sql'), 'utf8'));
  await c.query('TRUNCATE packets, positions, telemetry, traceroutes, neighbors, nodes, panel_out, panel_read, panel_audit RESTART IDENTITY');
  const ts = (ms) => new Date(ms);
  let pid = 1000;
  const pkt = (from, to, port, t, extra = {}) => c.query(
    `INSERT INTO packets (from_num, packet_id, to_num, channel, port, category, rx_time, snr, rssi, hops, hop_start, receiver, payload, summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING`,
    [from, pid++, to, extra.channel ?? 0, port, extra.cat || 'other', ts(t), extra.snr ?? between(-12, 8), extra.rssi ?? Math.round(between(-118, -80)),
      extra.hops ?? 0, 3, ME, extra.payload ? JSON.stringify(extra.payload) : null, extra.summary || null]);

  // Nodes
  const all = [...nodes, { num: ME, long: 'Lakeside Base', short: 'LKB1', hw: 'SEEED_XIAO_S3', role: 'CLIENT_BASE', lat: HOME.lat, lon: HOME.lon, alt: 402, hops: 0, snr: null, rssi: null, heard: now, battery: 101 },
    { num: SENDER, long: 'River Walker', short: 'RIVR', hw: 'HELTEC_V3', role: 'CLIENT', lat: HOME.lat + 0.01, lon: HOME.lon - 0.02, alt: 410, hops: 1, snr: 4.25, rssi: -104, heard: now - 60e3, battery: 88 }];
  for (const n of all) {
    await c.query(`INSERT INTO nodes (num, node_id, long_name, short_name, hw_model, role, first_seen, last_heard, hops_away, last_snr, last_rssi,
        lat, lon, alt, pos_precision, pos_time, battery, voltage, ch_util, air_util, uptime, metrics_time, packet_count, public_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,32,$8,$15,$16,$17,$18,$19,$8,$20,$21)`,
    [n.num, '!' + (n.num >>> 0).toString(16).padStart(8, '0'), n.long, n.short, n.hw, n.role, ts(now - 60 * D), ts(n.heard), n.hops,
      n.snr == null ? null : Math.round(n.snr * 4) / 4, n.rssi, n.lat, n.lon, n.alt, n.battery, n.battery > 100 ? 5.1 : 3.6 + n.battery / 250,
      between(4, 22), between(0.2, 3), Math.round(between(2, 900) * 3600), Math.round(between(40, 4000)), rnd() < 0.8 ? 'demo' : null]);
    await c.query('INSERT INTO positions (num, time, lat, lon, alt, precision, source) VALUES ($1,$2,$3,$4,$5,32,$6) ON CONFLICT DO NOTHING',
      [n.num, ts(n.heard), n.lat, n.lon, n.alt, 'packet']);
  }
  // Spuren: Fähre pendelt, Wanderin läuft
  for (const [idx, fn] of [[2, (k) => [HOME.lat + 0.01 + 0.03 * Math.sin(k / 9), HOME.lon - 0.05 + 0.07 * (k % 30) / 30]], [18, (k) => [HOME.lat + 0.03 + k * 0.0009, HOME.lon + 0.02 + Math.sin(k / 5) * 0.006]]]) {
    for (let k = 0; k < 40; k++) {
      const [lat, lon] = fn(k);
      await c.query('INSERT INTO positions (num, time, lat, lon, alt, precision, source) VALUES ($1,$2,$3,$4,$5,32,$6) ON CONFLICT DO NOTHING',
        [nodes[idx].num, ts(now - (40 - k) * 0.15 * H), lat, lon, 400, 'packet']);
    }
  }
  // Messwerte der eigenen Node (7 Tage, alle 15 Min.) und einiger anderer
  for (let t = now - 7 * D; t <= now; t += 15 * 60e3) {
    const day = Math.sin(((t / H) % 24 - 9) / 24 * 2 * Math.PI);
    await c.query('INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,$3,$4),($1,$2,$5,$6),($1,$2,$7,$8) ON CONFLICT DO NOTHING', [ME, ts(t),
      'environmentMetrics', JSON.stringify({ temperature: +(9 + 6 * day + between(-0.4, 0.4)).toFixed(2), relativeHumidity: +(72 - 18 * day + between(-2, 2)).toFixed(1), barometricPressure: +(1014 + 4 * Math.sin(t / (2 * D)) + between(-0.3, 0.3)).toFixed(1) }),
      'deviceMetrics', JSON.stringify({ batteryLevel: 101, voltage: 5.08, channelUtilization: +(between(6, 16) + 4 * day).toFixed(2), airUtilTx: +between(0.3, 1.6).toFixed(2), uptimeSeconds: Math.round((t - (now - 9 * D)) / 1000) }),
      'localStats', JSON.stringify({ numPacketsRx: Math.round((t - now + 7 * D) / 9000), numPacketsRxBad: Math.round((t - now + 7 * D) / 420000), numRxDupe: Math.round((t - now + 7 * D) / 60000), numTxRelay: Math.round((t - now + 7 * D) / 150000), noiseFloor: Math.round(-112 + 3 * day + between(-2, 2)), numPacketsTx: Math.round((t - now + 7 * D) / 60000), numOnlineNodes: Math.round(between(14, 21)), numTotalNodes: 24, channelUtilization: +between(6, 18).toFixed(2), airUtilTx: +between(0.3, 1.6).toFixed(2) })]);
  }
  for (const n of nodes.slice(0, 8)) {
    for (let t = now - 2 * D; t <= now; t += 30 * 60e3) {
      await c.query('INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [n.num, ts(t), 'deviceMetrics',
        JSON.stringify({ batteryLevel: n.battery > 100 ? 101 : Math.max(5, Math.round(n.battery - (now - t) / H * 0.4)), voltage: 3.9, channelUtilization: +between(5, 18).toFixed(2), airUtilTx: +between(0.2, 2).toFixed(2) })]);
      await pkt(n.num, BROADCAST, 'TELEMETRY_APP', t, { cat: 'telemetry', hops: n.hops, snr: n.snr + between(-3, 3) });
    }
  }
  // Nachbarn der eigenen Node, Traceroute
  for (const n of nodes.slice(0, 6)) await c.query('INSERT INTO neighbors (num, neighbor, snr, time) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [ME, n.num, n.snr, ts(now - 20 * 60e3)]);
  // Traceroutes (ganzer Weg wie beim echten Empfang: eigene Node, Weiterleiter, Ziel)
  const trs = [[11, [0, 1], [1]], [13, [0], [0]], [17, [1, 8], [8, 1]], [15, [5], [5, 0]], [11, [0, 1], [1]], [20, [8], []], [14, [1, 8], [8]]];
  trs.forEach(([target, via, back], i) => c.query('INSERT INTO traceroutes (target, time, towards, back, snr_towards, snr_back) VALUES ($1,$2,$3,$4,$5,$6)',
    [nodes[target].num, ts(now - (2 + i * 7) * H), [ME, ...via.map((x) => nodes[x].num), nodes[target].num],
      back.length ? [nodes[target].num, ...back.map((x) => nodes[x].num), ME] : [],
      via.concat(0).map(() => Math.round(between(-12, 9) * 4) / 4), back.length ? back.concat(0).map(() => Math.round(between(-12, 9) * 4) / 4) : []]));
  // Abdeckung: Positionspakete eines Trackers auf einer Rundfahrt (SNR nimmt mit der Entfernung ab) und fester Nodes
  for (let k = 0; k < 260; k++) {
    const a = (k / 260) * 2 * Math.PI, r = 0.012 + 0.035 * Math.abs(Math.sin(a * 1.5));
    const lat = HOME.lat + r * Math.sin(a) * 0.75, lon = HOME.lon + r * Math.cos(a) * 1.3;
    const km = Math.hypot((lat - HOME.lat) * 111, (lon - HOME.lon) * 75);
    const t = now - (3 * D - k * 15 * 60e3);
    const hops = km > 4.2 ? 1 : 0;
    await pkt(nodes[2].num, BROADCAST, 'POSITION_APP', t, { cat: 'position', hops, snr: Math.round((9 - km * 4.2 + between(-2.5, 2.5)) * 4) / 4, rssi: Math.round(-78 - km * 9 + between(-4, 4)),
      payload: { latitudeI: Math.round(lat * 1e7), longitudeI: Math.round(lon * 1e7), precisionBits: 32, time: Math.round(t / 1000) } });
  }
  for (const n of nodes.slice(0, 6)) {
    for (let k = 0; k < 6; k++) {
      const t = now - between(0, 2) * D;
      await pkt(n.num, BROADCAST, 'POSITION_APP', t, { cat: 'position', hops: 0, snr: n.snr + between(-2, 2), rssi: n.rssi,
        payload: { latitudeI: Math.round(n.lat * 1e7), longitudeI: Math.round(n.lon * 1e7), precisionBits: 32, time: Math.round(t / 1000) } });
    }
  }
  // Funkverkehr der letzten Stunde
  for (let i = 0; i < 140; i++) {
    const n = pick(nodes);
    await pkt(n.num, BROADCAST, pick(['TELEMETRY_APP', 'POSITION_APP', 'NODEINFO_APP', 'ROUTING_APP']), now - between(0, 1) * H, { hops: n.hops });
  }
  // Nachrichten
  const chat = [
    [0, nodes[3], -95, 'Good morning mesh! Anyone up already?'], [0, nodes[6], -93, 'Morning! Coffee machine is on 😄'],
    [0, nodes[9], -80, 'Out on the lake today, signal is great from the water'], [0, nodes[1], -62, 'Hilltop repeater back online after the storm'],
    [0, nodes[7], -40, 'Thanks for fixing it, I can reach the station again'], [0, nodes[12], -21, 'Wind picking up, gusts around 40 km/h'],
    [1, nodes[0], -300, 'Meeting at the harbor at 6?'], [1, nodes[10], -280, 'Count me in'],
  ];
  for (const [ch, n, mins, text] of chat) await pkt(n.num, BROADCAST, 'TEXT_MESSAGE_APP', now + mins * 60e3, { channel: ch, cat: 'text', hops: n.hops, payload: { text } });
  await c.query(`INSERT INTO panel_out (kind, to_num, channel, text, packet_id, status, receiver, time)
    VALUES ('text', $1, 0, 'Same here, everything green on my side 👍', 99001, 'acked', $2, $3)`, [BROADCAST, ME, ts(now - 30 * 60e3)]);
  for (const [n, mins, text] of [[nodes[18], -55, 'Reached the summit, battery still at 70 %'], [nodes[18], -52, 'Can you see my track on the map?']]) {
    await pkt(n.num, ME, 'TEXT_MESSAGE_APP', now + mins * 60e3, { cat: 'text', hops: n.hops, payload: { text } });
  }
  await c.query(`INSERT INTO panel_out (kind, to_num, channel, text, packet_id, status, receiver, time)
    VALUES ('text', $1, 0, 'Yes, looks great! Safe trip down', 99002, 'acked', $2, $3)`, [nodes[18].num, ME, ts(now - 50 * 60e3)]);
  await c.query(`INSERT INTO meta (key, value) VALUES ('my_num', $1), ('panel_installed', $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(ME), ts(now - 30 * D).toISOString()]);
  await c.end();
  console.log(`Demo-Daten in ${SCHEMA}: ${all.length} Nodes`);
})().catch((e) => { console.error(e); process.exit(1); });
