// Speichern der Frames einer Node in ihrer Datenbank (eigenes Postgres-Schema je Node, siehe session.js):
// Pakete, Nodes, Positionen, Telemetrie, Traceroutes, Nachbarn, Konfiguration der Node und Ereignisse.
// Schlüssel, Passwörter und WLAN-Zugangsdaten kommen nie in die Datenbank (scrub()).
'use strict';

function createStore({ pool, core, log, afterIngest = () => {} }) {
  const { parseFrames, nodeId, convertPosition, BROADCAST } = globalThis.Mesh;
  const ts = (ms) => (ms ? new Date(ms) : null);

  async function init() {
    const me = await pool.query("SELECT value FROM meta WHERE key = 'my_num'");
    if (me.rows[0]) core.myNum = savedMyNum = Number(me.rows[0].value);
    const { rows } = await pool.query('SELECT * FROM nodes');
    for (const r of rows) {
      const n = core.node(r.num);
      Object.assign(n, {
        longName: r.long_name, shortName: r.short_name, hwModel: r.hw_model, role: r.role, publicKey: r.public_key,
        lastHeard: r.last_heard ? r.last_heard.getTime() : 0, firstSeen: r.first_seen ? r.first_seen.getTime() : 0,
        hopsAway: r.hops_away, viaMqtt: !!r.via_mqtt, snr: r.last_snr, rssi: r.last_rssi, firmware: r.firmware,
        isFavorite: !!r.is_favorite, isIgnored: !!r.is_ignored, isMuted: !!r.is_muted, keyVerified: !!r.key_verified,
        unmessagable: !!r.is_unmessagable, unmsgKnown: r.unmsg_known ?? undefined, // nur zum Lesen; n.user bleibt leer, damit ein unbekannter Wert in der Datenbank nicht überschrieben wird
        transport: r.last_transport || null,
      });
      if (r.status_text != null) n.status = { text: r.status_text, at: r.status_time ? r.status_time.getTime() : 0 };
      if (r.lat != null) n.pos = { lat: r.lat, lon: r.lon, alt: r.alt, precision: r.pos_precision || 0, at: r.pos_time ? r.pos_time.getTime() : 0 };
    }
    log(`Bereit: ${rows.length} Nodes geladen, eigener Node ${core.myNum ? nodeId(core.myNum) : 'unbekannt'}`);
    await backfill().catch((e) => log('Nachtragen fehlgeschlagen:', e.message));
  }

  // ---------------------------------------------------------------------------
  // Ingest

  const touched = new Set();
  core.on('node', (n) => touched.add(n.num));

  async function storePacket(c, p, raw, receiver, recvMs) {
    const pick = p.hops > 0 && p.relay && !p.viaMqtt ? core.relayPick(p.relay, p.from) : null;
    const cand = pick ? (pick.node ? (pick.guess ? [pick.node, null] : [pick.node]) : []) : p.hops === 0 && !p.viaMqtt ? [core.nodes.get(p.from)] : [];
    const port = p.port || (p.encrypted ? 'ENCRYPTED' : 'UNKNOWN');
    const res = await c.query(
      `INSERT INTO packets (from_num, packet_id, to_num, channel, port, category, rx_time, snr, rssi, hops, hop_start, hop_limit,
         relay_byte, relay_num, relay_guess, via_mqtt, replay, is_local, pki, encrypted, request_id, summary, payload, receiver, raw,
         next_hop, transport, want_ack, xeddsa_signed, reply_id, emoji, rx_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
       ON CONFLICT (from_num, packet_id, port) DO NOTHING RETURNING id`,
      [p.from, p.id, p.to, p.channel, port, p.cat, ts(p.time), p.snr, p.rssi, p.hops, p.hopStart, p.hopLimit,
        p.relay || null, cand[0]?.num ?? null, cand.length > 1, p.viaMqtt, !!p.replay, !!p.local, p.pki, p.encrypted,
        p.data?.requestId || null, p.summary || null, p.payload ? JSON.stringify(p.payload) : null, receiver || core.myNum || null,
        Buffer.from(raw), p.nextHop || null, p.packetObj?.transportMechanism ?? null, !!p.wantAck, !!p.packetObj?.xeddsaSigned,
        p.data?.replyId || null, p.data?.emoji ? true : null, recvMs ? new Date(recvMs) : null]);
    if (!res.rowCount) return false;
    await c.query('UPDATE nodes SET packet_count = packet_count + 1 WHERE num = $1', [p.from]);

    const pl = p.payload;
    if (!pl || pl._error) return true;
    if (p.port === 'WAYPOINT_APP' && !p.replay) await storeWaypoint(c, p.from, p.channel, pl, ts(p.time));
    if (p.port === 'POSITION_APP' || p.port === 'MAP_REPORT_APP') {
      const pos = convertPosition(pl);
      if (pos) {
        await c.query(
          `INSERT INTO positions (num, time, lat, lon, alt, precision, sats, speed, source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (num, time) DO NOTHING`,
          [p.from, ts(pl.time ? pl.time * 1000 : p.time), pos.lat, pos.lon, pos.alt, pos.precision || 0, pos.sats, pos.speed,
            p.replay ? 'nodedb' : p.port === 'MAP_REPORT_APP' ? 'mapreport' : 'packet']);
      }
    }
    if (p.port === 'TELEMETRY_APP') {
      for (const kind of ['deviceMetrics', 'environmentMetrics', 'airQualityMetrics', 'powerMetrics', 'localStats', 'healthMetrics', 'hostMetrics',
        'trafficManagementStats', 'soilWaterMetrics']) {
        if (!pl[kind]) continue;
        await c.query(
          `INSERT INTO telemetry (num, time, kind, data) VALUES ($1,$2,$3,$4) ON CONFLICT (num, time, kind) DO NOTHING`,
          [p.from, ts(pl.time ? pl.time * 1000 : p.time), kind, JSON.stringify(pl[kind])]);
      }
    }
    if (p.trace) {
      await c.query(
        `INSERT INTO traceroutes (target, time, towards, back, snr_towards, snr_back) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (target, time) DO NOTHING`,
        [p.from, ts(p.time), p.trace.towards, p.trace.back, p.trace.snrTowards, p.trace.snrBack]);
    }
    if (p.port === 'NEIGHBORINFO_APP') {
      for (const x of pl.neighbors || []) {
        await c.query(`INSERT INTO neighbors (num, neighbor, snr, time) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [p.from, x.nodeId >>> 0, x.snr ?? null, ts(p.time)]);
      }
    }
    return true;
  }

  // Wegpunkt: letzter Stand je ID. Ein Wegpunkt mit abgelaufenem Ablaufdatum gilt als gelöscht (so löschen die Meshtastic-Apps).
  // Gesperrte Wegpunkte (lockedTo) darf nur ihre Node ändern; ältere Stände überschreiben neuere nie.
  async function storeWaypoint(c, from, channel, w, when) {
    const id = Number(w.id) >>> 0;
    if (!id || w.latitudeI == null || w.longitudeI == null) return;
    const lat = w.latitudeI * 1e-7, lon = w.longitudeI * 1e-7;
    if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) return;
    const expire = w.expire ? new Date(w.expire * 1000) : null;
    const deleted = !!expire && expire.getTime() <= (when?.getTime() || Date.now());
    await c.query(
      `INSERT INTO waypoints (id, from_num, channel, lat, lon, name, description, icon, expire, locked_to, created, updated, deleted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12)
       ON CONFLICT (id) DO UPDATE SET from_num = EXCLUDED.from_num, channel = EXCLUDED.channel, lat = EXCLUDED.lat, lon = EXCLUDED.lon,
         name = EXCLUDED.name, description = EXCLUDED.description, icon = EXCLUDED.icon, expire = EXCLUDED.expire, locked_to = EXCLUDED.locked_to,
         updated = EXCLUDED.updated, deleted = EXCLUDED.deleted
       WHERE waypoints.updated <= EXCLUDED.updated AND (COALESCE(waypoints.locked_to, 0) = 0 OR waypoints.locked_to = EXCLUDED.from_num)`,
      [id, from, channel || 0, lat, lon, String(w.name || '').slice(0, 60), String(w.description || '').slice(0, 200), Number(w.icon) > 0 && Number(w.icon) <= 0x10ffff ? Number(w.icon) : null, expire,
        w.lockedTo ? Number(w.lockedTo) >>> 0 : null, when || new Date(), deleted]);
  }

  // Einmalig je Datenablage: Antwort-/Reaktionsfelder älterer Textnachrichten aus den Rohdaten nachtragen, Wegpunkte aus alten Paketen übernehmen
  async function backfill() {
    // Gehörte Nodes (heard_nodes, für die Warnung "neue Node") einmalig aus den vorhandenen Paketen füllen; danach pflegt sie ein Trigger
    if (!(await pool.query("SELECT 1 FROM meta WHERE key = 'heard_nodes_backfill'")).rows[0]) {
      const r = await pool.query(`INSERT INTO heard_nodes (num, first_id, first_heard)
        SELECT from_num, min(id), min(rx_time) FROM packets WHERE NOT replay GROUP BY from_num
        ON CONFLICT (num) DO UPDATE SET first_id = EXCLUDED.first_id, first_heard = EXCLUDED.first_heard WHERE heard_nodes.first_id > EXCLUDED.first_id`);
      await pool.query("INSERT INTO meta (key, value) VALUES ('heard_nodes_backfill', now()::text) ON CONFLICT (key) DO NOTHING");
      if (r.rowCount) log(`Nachgetragen: ${r.rowCount} gehörte Nodes`);
    }
    const done = await pool.query("SELECT 1 FROM meta WHERE key = 'v04_backfill'");
    if (done.rows[0]) return;
    let n = 0, last = 0;
    for (;;) {
      const { rows } = await pool.query(`SELECT id, raw FROM packets WHERE port = 'TEXT_MESSAGE_APP' AND raw IS NOT NULL AND id > $1 ORDER BY id LIMIT 2000`, [last]);
      if (!rows.length) break;
      for (const r of rows) {
        last = Number(r.id);
        let d;
        try { d = FR.decode(r.raw).packet?.decoded; } catch { continue; }
        if (!d || (!d.replyId && !d.emoji)) continue;
        await pool.query('UPDATE packets SET reply_id = $2, emoji = $3 WHERE id = $1', [r.id, d.replyId >>> 0 || null, d.emoji ? true : null]);
        n++;
      }
    }
    const wp = await pool.query("SELECT from_num, channel, payload, rx_time FROM packets WHERE port = 'WAYPOINT_APP' AND NOT replay AND payload IS NOT NULL ORDER BY rx_time");
    for (const r of wp.rows) await storeWaypoint(pool, Number(r.from_num), r.channel, r.payload, r.rx_time).catch(() => {});
    await pool.query("INSERT INTO meta (key, value) VALUES ('v04_backfill', now()::text) ON CONFLICT (key) DO NOTHING");
    if (n || wp.rows.length) log(`Nachgetragen: ${n} Antworten/Reaktionen, ${wp.rows.length} Wegpunkt-Pakete`);
  }

  async function upsertNode(c, n) {
    if (!n || n.num === BROADCAST || !n.num) return;
    const u = n.user || {};
    const m = n.metrics || {};
    await c.query(
      `INSERT INTO nodes (num, node_id, long_name, short_name, hw_model, role, public_key, is_licensed, is_unmessagable, firmware,
         first_seen, last_heard, hops_away, via_mqtt, last_snr, last_rssi, lat, lon, alt, pos_precision, pos_time,
         battery, voltage, ch_util, air_util, uptime, metrics_time, is_favorite, is_ignored, is_muted, key_verified, unmsg_known,
         status_text, status_time, last_transport, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35, now())
       ON CONFLICT (num) DO UPDATE SET
         is_favorite = COALESCE(EXCLUDED.is_favorite, nodes.is_favorite),
         is_ignored = COALESCE(EXCLUDED.is_ignored, nodes.is_ignored),
         is_muted = COALESCE(EXCLUDED.is_muted, nodes.is_muted),
         key_verified = COALESCE(EXCLUDED.key_verified, nodes.key_verified),
         long_name = COALESCE(EXCLUDED.long_name, nodes.long_name),
         short_name = COALESCE(EXCLUDED.short_name, nodes.short_name),
         hw_model = COALESCE(EXCLUDED.hw_model, nodes.hw_model),
         role = COALESCE(EXCLUDED.role, nodes.role),
         public_key = COALESCE(EXCLUDED.public_key, nodes.public_key),
         is_licensed = COALESCE(EXCLUDED.is_licensed, nodes.is_licensed),
         is_unmessagable = COALESCE(EXCLUDED.is_unmessagable, nodes.is_unmessagable),
         unmsg_known = COALESCE(EXCLUDED.unmsg_known, nodes.unmsg_known),
         firmware = COALESCE(EXCLUDED.firmware, nodes.firmware),
         first_seen = LEAST(nodes.first_seen, EXCLUDED.first_seen),
         last_heard = GREATEST(nodes.last_heard, EXCLUDED.last_heard),
         hops_away = CASE WHEN nodes.last_heard IS NULL OR EXCLUDED.last_heard >= nodes.last_heard
                          THEN COALESCE(EXCLUDED.hops_away, nodes.hops_away) ELSE nodes.hops_away END,
         via_mqtt = CASE WHEN nodes.last_heard IS NULL OR EXCLUDED.last_heard >= nodes.last_heard
                         THEN COALESCE(EXCLUDED.via_mqtt, nodes.via_mqtt) ELSE nodes.via_mqtt END,
         last_snr = COALESCE(EXCLUDED.last_snr, nodes.last_snr),
         last_rssi = COALESCE(EXCLUDED.last_rssi, nodes.last_rssi),
         lat = CASE WHEN EXCLUDED.lat IS NOT NULL AND (nodes.pos_time IS NULL OR EXCLUDED.pos_time >= nodes.pos_time) THEN EXCLUDED.lat ELSE nodes.lat END,
         lon = CASE WHEN EXCLUDED.lat IS NOT NULL AND (nodes.pos_time IS NULL OR EXCLUDED.pos_time >= nodes.pos_time) THEN EXCLUDED.lon ELSE nodes.lon END,
         alt = CASE WHEN EXCLUDED.lat IS NOT NULL AND (nodes.pos_time IS NULL OR EXCLUDED.pos_time >= nodes.pos_time) THEN EXCLUDED.alt ELSE nodes.alt END,
         pos_precision = CASE WHEN EXCLUDED.lat IS NOT NULL AND (nodes.pos_time IS NULL OR EXCLUDED.pos_time >= nodes.pos_time) THEN EXCLUDED.pos_precision ELSE nodes.pos_precision END,
         pos_time = GREATEST(nodes.pos_time, EXCLUDED.pos_time),
         battery = CASE WHEN EXCLUDED.metrics_time >= nodes.metrics_time OR nodes.metrics_time IS NULL THEN COALESCE(EXCLUDED.battery, nodes.battery) ELSE nodes.battery END,
         voltage = CASE WHEN EXCLUDED.metrics_time >= nodes.metrics_time OR nodes.metrics_time IS NULL THEN COALESCE(EXCLUDED.voltage, nodes.voltage) ELSE nodes.voltage END,
         ch_util = CASE WHEN EXCLUDED.metrics_time >= nodes.metrics_time OR nodes.metrics_time IS NULL THEN COALESCE(EXCLUDED.ch_util, nodes.ch_util) ELSE nodes.ch_util END,
         air_util = CASE WHEN EXCLUDED.metrics_time >= nodes.metrics_time OR nodes.metrics_time IS NULL THEN COALESCE(EXCLUDED.air_util, nodes.air_util) ELSE nodes.air_util END,
         uptime = CASE WHEN EXCLUDED.metrics_time >= nodes.metrics_time OR nodes.metrics_time IS NULL THEN COALESCE(EXCLUDED.uptime, nodes.uptime) ELSE nodes.uptime END,
         metrics_time = GREATEST(nodes.metrics_time, EXCLUDED.metrics_time),
         status_text = CASE WHEN EXCLUDED.status_time IS NOT NULL AND (nodes.status_time IS NULL OR EXCLUDED.status_time >= nodes.status_time) THEN EXCLUDED.status_text ELSE nodes.status_text END,
         status_time = GREATEST(nodes.status_time, EXCLUDED.status_time),
         last_transport = CASE WHEN nodes.last_heard IS NULL OR EXCLUDED.last_heard >= nodes.last_heard
                               THEN COALESCE(EXCLUDED.last_transport, nodes.last_transport) ELSE nodes.last_transport END,
         updated_at = now()`,
      [n.num, n.id, n.longName || null, n.shortName || null, n.hwModel || null, n.role || null, n.publicKey || null,
        u.isLicensed ?? null, u.isUnmessagable ?? null, n.firmware || null,
        ts(n.firstSeen || n.lastHeard), ts(n.lastHeard), n.hopsAway ?? null, n.viaMqtt ?? null, n.snr ?? null, n.rssi ?? null,
        n.pos?.lat ?? null, n.pos?.lon ?? null, n.pos?.alt ?? null, n.pos?.precision ?? null, ts(n.pos?.at || n.pos?.time * 1000),
        m.batteryLevel ?? null, m.voltage ?? null, m.channelUtilization ?? null, m.airUtilTx ?? null, m.uptimeSeconds ?? null,
        ts(m.at || n.lastHeard), n.isFavorite ?? null, n.isIgnored ?? null, n.isMuted ?? null, n.keyVerified ?? null, u.unmsgKnown ?? null,
        n.status ? n.status.text : null, n.status ? ts(n.status.at) : null, n.transport || null]);
  }

  // ---------------------------------------------------------------------------
  // Funkgerät: Gerätedaten, Konfiguration, Kanäle und Meldungen (alles außer Funkpaketen und Node-Liste).
  // Die Node schickt beim Verbinden einen Block: myInfo, metadata, config*, moduleConfig*, channel*, ..., configCompleteId.
  // Beim configCompleteId wird der Block gespeichert; geänderte Abschnitte landen zusätzlich im Verlauf.

  const FR = core.T.FromRadio;
  const DOBJ = { longs: Number, enums: String, bytes: String, defaults: true, oneofs: true };
  // Geheimnisse (Schlüssel, Passwörter, WLAN, PINs) kommen nie in die Datenbank, die Grafana lesen darf
  const SECRET_KEY = /^(psk|password|wifiPsk|wifiSsid|privateKey|adminKey|fixedPin|pinCode|screenLockPin|passkey|sessionPasskey)$/i;
  const scrub = (v) => (Array.isArray(v) ? v.map(scrub)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !SECRET_KEY.test(k)).map(([k, x]) => [k, scrub(x)]))
    : v);
  function prepareSection(section, obj) {
    const o = JSON.parse(JSON.stringify(obj));
    if (section.startsWith('channel.') && o.settings) {
      // Nur die Art des Schlüssels merken: 0 Byte = unverschlüsselt, 1 Byte = Standardschlüssel (öffentlich bekannt), 16/32 Byte = eigener
      const len = o.settings.psk ? Buffer.from(o.settings.psk, 'base64').length : 0;
      o.settings.keyBytes = len;
      o.settings.keyIsDefault = len === 1;
    }
    return scrub(o);
  }
  const canon = (v) => (Array.isArray(v) ? v.map(canon)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

  let dump = null; // laufender Konfigurationsblock {receiver, myInfo, metadata, sections, files}

  async function logEvent(c, receiver, kind, text, data, when) {
    await c.query('INSERT INTO bridge_log (time, receiver, kind, text, data) VALUES ($1,$2,$3,$4,$5)',
      [when || new Date(), receiver || null, kind, text || null, data ? JSON.stringify(data) : null]);
  }

  async function persistDump(c, when) {
    const d = dump;
    dump = null;
    if (!d || !d.myInfo) return;
    const mi = d.myInfo, md = d.metadata || {}, num = d.receiver;
    if (d.files.length) d.sections['extra.files'] = { files: d.files };
    await c.query(
      `INSERT INTO radios (num, node_id, firmware, hw_model, pio_env, device_id, role, reboot_count, nodedb_count,
         has_wifi, has_bluetooth, has_ethernet, has_pkc, has_xeddsa, info, last_config)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (num) DO UPDATE SET node_id = EXCLUDED.node_id, firmware = EXCLUDED.firmware, hw_model = EXCLUDED.hw_model,
         pio_env = EXCLUDED.pio_env, device_id = EXCLUDED.device_id, role = EXCLUDED.role, reboot_count = EXCLUDED.reboot_count,
         nodedb_count = EXCLUDED.nodedb_count, has_wifi = EXCLUDED.has_wifi, has_bluetooth = EXCLUDED.has_bluetooth,
         has_ethernet = EXCLUDED.has_ethernet, has_pkc = EXCLUDED.has_pkc, has_xeddsa = EXCLUDED.has_xeddsa,
         info = EXCLUDED.info, last_config = EXCLUDED.last_config`,
      [num, nodeId(num), md.firmwareVersion || null, md.hwModel || null, mi.pioEnv || null, mi.deviceId || null, md.role || null,
        mi.rebootCount ?? null, mi.nodedbCount ?? null, md.hasWifi ?? null, md.hasBluetooth ?? null, md.hasEthernet ?? null,
        md.hasPKC ?? null, md.hasXeddsa ?? null, JSON.stringify(scrub({ myInfo: mi, metadata: md })), when]);
    const old = new Map((await c.query('SELECT section, data FROM radio_config WHERE receiver = $1', [num])).rows.map((r) => [r.section, r.data]));
    let changed = 0;
    for (const [section, raw] of Object.entries(d.sections)) {
      const data = prepareSection(section, raw);
      const prev = old.get(section);
      if (prev !== undefined && same(prev, data)) continue;
      changed++;
      await c.query(
        `INSERT INTO radio_config (receiver, section, data, updated) VALUES ($1,$2,$3,$4)
         ON CONFLICT (receiver, section) DO UPDATE SET data = EXCLUDED.data, updated = EXCLUDED.updated`,
        [num, section, JSON.stringify(data), when]);
      await c.query('INSERT INTO radio_config_history (receiver, section, time, data, old) VALUES ($1,$2,$3,$4,$5)',
        [num, section, when, JSON.stringify(data), prev === undefined ? null : JSON.stringify(prev)]);
    }
    // Firmware-Version der eigenen Node auch in der Node-Liste führen
    const me = core.nodes.get(num);
    if (me && md.firmwareVersion) { me.firmware = md.firmwareVersion; touched.add(num); }
    await logEvent(c, num, 'config', `Konfiguration empfangen: ${Object.keys(d.sections).length} Abschnitte, ${changed} neu oder geändert`,
      { firmware: md.firmwareVersion || null, rebootCount: mi.rebootCount ?? null, changed }, when);
  }

  async function trackRadio(c, m, f, receiverHdr) {
    const v = m.payloadVariant;
    const o = FR.toObject(m, DOBJ);
    const when = ts(f.ts ? f.ts * 1000 : Date.now());
    const recv = dump?.receiver ?? receiverHdr ?? core.myNum ?? null;
    switch (v) {
      case 'myInfo': dump = { receiver: o.myInfo.myNodeNum >>> 0, myInfo: o.myInfo, metadata: null, sections: {}, files: [] }; break;
      case 'metadata': if (dump) dump.metadata = o.metadata; break;
      case 'config': { const k = o.config.payloadVariant; if (dump && k) dump.sections['config.' + k] = o.config[k]; break; }
      case 'moduleConfig': { const k = o.moduleConfig.payloadVariant; if (dump && k) dump.sections['module.' + k] = o.moduleConfig[k]; break; }
      case 'channel': if (dump) dump.sections['channel.' + (o.channel.index || 0)] = o.channel; break;
      case 'deviceuiConfig': if (dump) dump.sections['extra.deviceUi'] = o.deviceuiConfig; break;
      case 'regionPresets': if (dump) dump.sections['extra.regionPresets'] = o.regionPresets; break;
      case 'lockdownStatus': if (dump) dump.sections['extra.lockdown'] = o.lockdownStatus; break;
      case 'fileInfo': if (dump) dump.files.push({ name: o.fileInfo.fileName, size: o.fileInfo.sizeBytes }); break;
      case 'configCompleteId': await persistDump(c, when); break;
      case 'clientNotification': {
        const n = o.clientNotification;
        await logEvent(c, recv, 'notification', n.message, { level: n.level, replyId: n.replyId }, when);
        break;
      }
      case 'queueStatus':
        // 35 = ERRNO_SHOULD_RELEASE: laut Firmware "kein Fehler", das Paket ging nur nicht über Funk (z. B. die eigene
        // Nachbar-Info alle 6 Std. an NODENUM_BROADCAST_NO_LORA). Kein Eintrag im Ereignis-Log.
        if (o.queueStatus.res && o.queueStatus.res !== 35) await logEvent(c, recv, 'queue', `Warteschlange der Node: Fehler ${o.queueStatus.res}`, o.queueStatus, when);
        break;
      case 'rebooted': await logEvent(c, recv, 'rebooted', 'Node meldet Neustart', null, when); break;
    }
  }

  // Fehler in der Konfigurations-Erfassung dürfen den Empfang der Pakete nie blockieren
  const RADIO_VARIANTS = new Set(['myInfo', 'metadata', 'config', 'moduleConfig', 'channel', 'deviceuiConfig', 'regionPresets',
    'lockdownStatus', 'fileInfo', 'configCompleteId', 'clientNotification', 'queueStatus', 'rebooted']);
  async function safeTrackRadio(c, f, receiverHdr) {
    let m;
    try { m = FR.decode(f.bytes); } catch { return; }
    if (!RADIO_VARIANTS.has(m.payloadVariant)) return;
    await c.query('SAVEPOINT radio');
    try {
      await trackRadio(c, m, f, receiverHdr);
      await c.query('RELEASE SAVEPOINT radio');
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT radio').catch(() => {});
      log('Funkgerät-Frame nicht gespeichert', m.payloadVariant, e.message);
    }
  }

  // Verarbeitung nacheinander, damit der gemeinsame Kern-Zustand konsistent bleibt
  let queue = Promise.resolve();
  let savedMyNum = null;
  function ingest(buffer, receiver) {
    const run = queue.then(() => ingestNow(buffer, receiver));
    queue = run.catch(() => {});
    return run;
  }

  async function ingestNow(buffer, receiver) {
    const ab = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length);
    const frames = parseFrames(ab);
    if (receiver && !core.myNum) core.myNum = receiver;
    const c = await pool.connect();
    let stored = 0;
    const routingNotes = [], panelTexts = [];
    try {
      await c.query('BEGIN');
      touched.clear();
      for (const f of frames) {
        const p = core.ingest(0, f.ts, f.bytes);
        await safeTrackRadio(c, f, receiver);
        if (p) {
          touched.add(p.from);
          core.deleted?.delete(p.from); // wieder gehört: gelöschte Node darf neu entstehen
          // Node zuerst anlegen, damit packet_count hochzählen kann
          await upsertNode(c, core.nodes.get(p.from));
          // Empfangszeit bei Mesh Control: Sekunden aus dem Frame-Kopf, Millisekunden im Feld seq (siehe session.js)
          const recvMs = f.ts ? f.ts * 1000 + (f.seq < 1000 ? f.seq : 0) : null;
          if (await storePacket(c, p, f.bytes, receiver, recvMs)) {
            stored++;
            // Routing-Quittungen zu eigenen Sendungen
            if (p.port === 'ROUTING_APP' && p.data?.requestId) routingNotes.push({ requestId: p.data.requestId, error: p.payload?.errorReason || 'NONE', from: p.from });
            // Für das Control Panel: alle Textnachrichten (auch Echos eigener Sendungen), für die Live-Anzeige
            if (p.port === 'TEXT_MESSAGE_APP' && !p.replay && p.payload?.text) {
              panelTexts.push({ from: p.from, to: p.to, channel: p.channel, id: p.id, text: p.payload.text, time: p.time, local: !!p.local, emoji: !!p.data?.emoji, replyId: p.data?.replyId || 0,
                snr: p.snr ?? null, rssi: p.rssi ?? null, hops: p.hops ?? null, viaMqtt: !!p.viaMqtt, recv: recvMs });
            }
          }
        }
      }
      for (const num of touched) if (!core.deleted?.has(num)) await upsertNode(c, core.nodes.get(num));
      if (core.myNum && core.myNum !== savedMyNum) {
        await c.query(`INSERT INTO meta (key, value) VALUES ('my_num', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(core.myNum)]);
        savedMyNum = core.myNum;
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    // Control Panel: Quittungen und Live-Meldungen (ein Fehler hier darf den Empfang nie stören)
    try { afterIngest({ texts: panelTexts, routing: routingNotes, touched: touched.size }); } catch (e) { log('Panel-Fehler:', e.message); }
    return { frames: frames.length, stored };
  }


  return { init, ingest, scrub, logEvent: (receiver, kind, text, data) => logEvent(pool, receiver, kind, text, data) };
}

module.exports = { createStore };
