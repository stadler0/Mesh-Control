// Mesh-Kern: dekodiert FromRadio-Frames, führt Node-Datenbank, Paketliste und Statistik.
// Ohne DOM, damit er auch unter Node.js getestet werden kann.
(function (global) {
  'use strict';

  const BROADCAST = 0xffffffff;
  const MAX_PACKETS = 3000;
  const OBJ = { longs: Number, enums: String, bytes: String, defaults: false, oneofs: false };

  // Pakettyp-Kategorien: feste Reihenfolge = feste Farbe (siehe style.css --cat-N)
  const CATEGORIES = [
    { key: 'text', label: 'Text', icon: '💬' },
    { key: 'position', label: 'Position', icon: '📍' },
    { key: 'nodeinfo', label: 'NodeInfo', icon: '🪪' },
    { key: 'telemetry', label: 'Telemetrie', icon: '📊' },
    { key: 'routing', label: 'Routing', icon: '↩️' },
    { key: 'traceroute', label: 'Traceroute', icon: '🧭' },
    { key: 'neighbor', label: 'Nachbarn', icon: '🕸️' },
    { key: 'other', label: 'Sonstige', icon: '📦' },
  ];

  const PORTS = {
    TEXT_MESSAGE_APP: { cat: 'text', label: 'Text' },
    TEXT_MESSAGE_COMPRESSED_APP: { cat: 'text', label: 'Text (komprimiert)' },
    ALERT_APP: { cat: 'text', label: 'Alarm', type: 'text' },
    DETECTION_SENSOR_APP: { cat: 'other', label: 'Sensor', type: 'text' },
    RANGE_TEST_APP: { cat: 'other', label: 'Range-Test', type: 'text' },
    REPLY_APP: { cat: 'other', label: 'Ping', type: 'text' },
    POSITION_APP: { cat: 'position', label: 'Position', type: 'meshtastic.Position' },
    WAYPOINT_APP: { cat: 'position', label: 'Wegpunkt', type: 'meshtastic.Waypoint' },
    MAP_REPORT_APP: { cat: 'nodeinfo', label: 'Map-Report', type: 'meshtastic.MapReport' },
    NODEINFO_APP: { cat: 'nodeinfo', label: 'NodeInfo', type: 'meshtastic.User' },
    TELEMETRY_APP: { cat: 'telemetry', label: 'Telemetrie', type: 'meshtastic.Telemetry' },
    PAXCOUNTER_APP: { cat: 'telemetry', label: 'Paxcounter', type: 'meshtastic.Paxcount' },
    ROUTING_APP: { cat: 'routing', label: 'Routing', type: 'meshtastic.Routing' },
    STORE_FORWARD_APP: { cat: 'routing', label: 'Store&Forward', type: 'meshtastic.StoreAndForward' },
    TRACEROUTE_APP: { cat: 'traceroute', label: 'Traceroute', type: 'meshtastic.RouteDiscovery' },
    NEIGHBORINFO_APP: { cat: 'neighbor', label: 'Nachbarn', type: 'meshtastic.NeighborInfo' },
    ADMIN_APP: { cat: 'other', label: 'Admin' },
    // Firmware 2.7.20 / 2.8
    NODE_STATUS_APP: { cat: 'nodeinfo', label: 'Statusmeldung', type: 'meshtastic.StatusMessage' },
    MESH_BEACON_APP: { cat: 'other', label: 'Beacon', type: 'meshtastic.MeshBeacon' },
  };

  // Daten, die man bei einem Node anfragen kann (wie in der Android-App): Paket mit want_response
  const REQUESTS = {
    user: { port: 4, label: 'Benutzerinfo' },
    position: { port: 3, label: 'Position' },
    device: { port: 67, variant: 'deviceMetrics', label: 'Gerätedaten' },
    environment: { port: 67, variant: 'environmentMetrics', label: 'Umweltdaten' },
    air: { port: 67, variant: 'airQualityMetrics', label: 'Luftqualität' },
    power: { port: 67, variant: 'powerMetrics', label: 'Stromsensoren' },
    health: { port: 67, variant: 'healthMetrics', label: 'Gesundheitsdaten' },
    stats: { port: 67, variant: 'localStats', label: 'Statistik' },
    host: { port: 67, variant: 'hostMetrics', label: 'Host-Daten' },
    neighbors: { port: 71, label: 'Nachbarn' },
  };

  const PRESET_NAMES = {
    LONG_FAST: 'LongFast', LONG_SLOW: 'LongSlow', VERY_LONG_SLOW: 'VLongSlow', MEDIUM_SLOW: 'MediumSlow',
    MEDIUM_FAST: 'MediumFast', SHORT_SLOW: 'ShortSlow', SHORT_FAST: 'ShortFast', LONG_MODERATE: 'LongMod',
    SHORT_TURBO: 'ShortTurbo', LONG_TURBO: 'LongTurbo',
  };

  const ROUTING_ERRORS = {
    NONE: 'Bestätigt (ACK)', NO_ROUTE: 'Keine Route', GOT_NAK: 'Abgelehnt (NAK)', TIMEOUT: 'Zeitüberschreitung',
    NO_INTERFACE: 'Keine Schnittstelle', MAX_RETRANSMIT: 'Keine Antwort nach Wiederholungen',
    NO_CHANNEL: 'Kanal unbekannt', TOO_LARGE: 'Zu groß', NO_RESPONSE: 'Keine Antwort',
    DUTY_CYCLE_LIMIT: 'Duty-Cycle-Limit', BAD_REQUEST: 'Ungültige Anfrage', NOT_AUTHORIZED: 'Nicht berechtigt',
    PKI_FAILED: 'PKI-Verschlüsselung fehlgeschlagen', PKI_UNKNOWN_PUBKEY: 'Öffentlicher Schlüssel unbekannt',
    ADMIN_BAD_SESSION_KEY: 'Admin: Session-Key ungültig', ADMIN_PUBLIC_KEY_UNAUTHORIZED: 'Admin: Schlüssel nicht berechtigt',
    RATE_LIMIT_EXCEEDED: 'Rate-Limit erreicht',
  };

  const nodeId = (num) => '!' + (num >>> 0).toString(16).padStart(8, '0');

  // Entfernung in Metern (Haversine) und Richtung in Grad
  function distance(a, b) {
    const R = 6371008.8, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {
    const rad = Math.PI / 180;
    const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad);
    const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
      Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad);
    return (Math.atan2(y, x) / rad + 360) % 360;
  }
  // Ungefähre Genauigkeit einer absichtlich ungenauen Position (precision_bits)
  function precisionMeters(bits) {
    if (!bits || bits >= 32) return 0;
    return 23905787.925 / 2 ** bits;
  }

  // Positionen bei 0,0 ("Null Island") und knapp daneben (bis ca. 11 km) stammen von Nodes ohne GPS-Fix oder mit falschem
  // Eintrag: dort steht keine echte Node (offener Atlantik). Ebenso unmögliche Werte.
  const NULL_ISLAND = 0.1;
  const isNullIsland = (lat, lon) => Math.abs(lat) < NULL_ISLAND && Math.abs(lon) < NULL_ISLAND;
  function convertPosition(p) {
    if (!p || p.latitudeI == null || p.longitudeI == null) return null;
    const lat = p.latitudeI * 1e-7, lon = p.longitudeI * 1e-7;
    if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) || isNullIsland(lat, lon)) return null;
    return {
      lat, lon, alt: p.altitude ?? null,
      time: p.time || null, precision: precisionMeters(p.precisionBits), sats: p.satsInView ?? null,
      speed: p.groundSpeed ?? null,
    };
  }

  // Neue Position übernehmen, außer sie ist ungenauer als eine noch aktuelle genaue Position
  // und passt zu ihr. Die eigene Node meldet ihre Position einmal exakt (an die App) und einmal
  // vergröbert (Kanal-Broadcast); die exakte soll gewinnen.
  const KEEP_PRECISE_MS = 2 * 3600000;
  function mergePosition(old, pos, at) {
    pos = { ...pos, at: at || Date.now() };
    if (!old) return pos;
    const oldPrec = old.precision || 0, newPrec = pos.precision || 0;
    if (newPrec > oldPrec && pos.at - (old.at || 0) < KEEP_PRECISE_MS &&
        distance(old, pos) <= Math.max(newPrec * 1.5, 50)) {
      return { ...old, at: Math.max(old.at || 0, pos.at), coarseAt: pos.at };
    }
    return pos;
  }

  class MeshCore {
    constructor(protoRoot) {
      this.root = protoRoot;
      const t = (n) => protoRoot.lookupType('meshtastic.' + n);
      this.T = {
        FromRadio: t('FromRadio'), ToRadio: t('ToRadio'), MeshPacket: t('MeshPacket'), Data: t('Data'),
        RouteDiscovery: t('RouteDiscovery'), User: t('User'), Position: t('Position'), Telemetry: t('Telemetry'),
        NeighborInfo: t('NeighborInfo'),
      };
      this.payloadTypes = {};
      for (const [port, info] of Object.entries(PORTS)) {
        // Typen neuerer Firmware fehlen in älteren Protobufs: dann bleibt der Inhalt undekodiert
        if (info.type && info.type !== 'text') { try { this.payloadTypes[port] = protoRoot.lookupType(info.type); } catch { /* fehlt */ } }
      }
      this.listeners = {};
      this.reset();
    }

    reset() {
      this.nodes = new Map();
      // In Mesh Control gelöschte Nodes: erst wieder speichern, wenn ein Paket VON ihnen kommt (nicht schon, wenn andere sie erwähnen)
      this.deleted = new Set();
      this.packets = [];
      this.myNum = null;
      this.myInfo = null;
      this.metadata = null;
      this.channels = [];
      this.config = {};
      this.moduleConfig = {};
      this.lastSeq = 0;
      this.traceroutes = new Map(); // requestId -> {to, sentAt, result}
      this.sent = new Map();        // eigene Paket-IDs -> {kind, status}
      this.requests = new Map();    // Datenanfragen: Paket-ID -> {to, kind, sentAt, status, answeredAt, error}
      this.localStats = null;
      this.manualHome = null;
      this.counts = { frames: 0, packets: 0, errors: 0 };
    }

    on(evt, fn) { (this.listeners[evt] ||= []).push(fn); }
    emit(evt, data) { for (const fn of this.listeners[evt] || []) fn(data); }

    // ---- Nodes --------------------------------------------------------------

    node(num, create = true) {
      num >>>= 0;
      let n = this.nodes.get(num);
      if (!n && create) {
        n = {
          num, id: nodeId(num), longName: null, shortName: null, hwModel: null, role: null, publicKey: null,
          pos: null, lastHeard: 0, snr: null, rssi: null, hopsAway: null, viaMqtt: false, channel: 0,
          metrics: null, env: null, power: null, air: null, pax: null, isFavorite: false,
          packetCount: 0, signal: [], firstSeen: 0, neighbors: null, unmessagable: false,
          via: new Map(), // über welchen Nachbarn wir den Node hören: num -> {count, last, hops, guess}
        };
        this.nodes.set(num, n);
      }
      return n;
    }

    nodeName(num) {
      if (num === BROADCAST) return 'Alle';
      const n = this.nodes.get(num >>> 0);
      return n?.longName || n?.shortName || nodeId(num);
    }

    shortName(num) {
      if (num === BROADCAST) return 'Alle';
      const n = this.nodes.get(num >>> 0);
      return n?.shortName || nodeId(num).slice(-4);
    }

    get me() { return this.myNum != null ? this.nodes.get(this.myNum) : null; }

    homePosition() {
      return this.me?.pos || this.manualHome || null;
    }

    distanceTo(num) {
      const home = this.homePosition();
      const n = this.nodes.get(num >>> 0);
      if (!home || !n?.pos || num === this.myNum) return null;
      return { meters: distance(home, n.pos), bearing: bearing(home, n.pos), precision: n.pos.precision };
    }

    // Anzeigename des Presets wie in der Firmware (DisplayFormatters::getModemPresetDisplayName), z. B. "LongFast"
    presetName() {
      const lora = this.config.lora;
      if (lora && lora.usePreset === false) return 'Custom';
      return PRESET_NAMES[lora?.modemPreset || 'LONG_FAST'] || null;
    }

    channelName(index) {
      const ch = this.channels[index];
      if (ch?.settings?.name) return ch.settings.name;
      if (ch && ch.role === 'PRIMARY' || (!ch && index === 0)) {
        const lora = this.config.lora;
        if (lora && lora.usePreset === false) return 'Custom';
        return PRESET_NAMES[lora?.modemPreset || 'LONG_FAST'] || 'Primär';
      }
      return ch ? `Kanal ${index}` : `#${index}`;
    }

    // Kandidaten für den letzten Weiterleiter: Nodes, deren Nummer auf relayByte endet.
    // Direkte Nachbarn (0 Hops) zuerst, denn der Weiterleiter muss uns direkt erreicht haben.
    relayCandidates(relayByte, excludeNum) {
      if (!relayByte) return [];
      const out = [];
      for (const n of this.nodes.values()) {
        if ((n.num & 0xff) !== relayByte || n.num === this.myNum || n.num === excludeNum) continue;
        out.push(n);
      }
      // Rang: direkter Funk-Nachbar < unbekannt/weiter weg < nur über MQTT bekannt
      const rank = (n) => (n.viaMqtt ? 2 : n.hopsAway === 0 ? 0 : 1);
      out.sort((a, b) => (rank(a) - rank(b)) || (b.lastHeard - a.lastHeard));
      return out;
    }

    // Letzter Weiterleiter: bester Kandidat und ob er nur geraten ist. Eindeutig ist er, wenn nur eine Node passt oder genau eine
    // der passenden Nodes ein direkter Funk-Nachbar ist (nur so eine kann das Paket direkt an uns gegeben haben).
    relayPick(relayByte, excludeNum) {
      const cand = this.relayCandidates(relayByte, excludeNum);
      if (!cand.length) return { node: null, guess: false, count: 0 };
      const direct = cand.filter((n) => n.hopsAway === 0 && !n.viaMqtt);
      return { node: cand[0], guess: cand.length > 1 && direct.length !== 1, count: cand.length };
    }

    // ---- Frames -------------------------------------------------------------

    // Ein Frame vom ESP: seq, Empfangszeit (Unix s, 0 = unbekannt), FromRadio-Bytes
    ingest(seq, ts, bytes) {
      if (seq && seq <= this.lastSeq) return null;
      if (seq) this.lastSeq = seq;
      this.counts.frames++;
      let msg;
      try {
        msg = this.T.FromRadio.decode(bytes);
      } catch (e) {
        this.counts.errors++;
        this.emit('error', { seq, error: e });
        return null;
      }
      const variant = msg.payloadVariant;
      const recvMs = ts ? ts * 1000 : Date.now();
      switch (variant) {
        case 'packet': return this.handlePacket(msg.packet, seq, recvMs);
        case 'myInfo': {
          const info = this.T.FromRadio.toObject(msg, OBJ).myInfo;
          this.myInfo = info;
          this.myNum = info.myNodeNum >>> 0;
          this.node(this.myNum);
          this.emit('config', { variant });
          break;
        }
        case 'nodeInfo': this.handleNodeInfo(this.T.FromRadio.toObject(msg, OBJ).nodeInfo); break;
        case 'channel': {
          const ch = this.T.FromRadio.toObject(msg, OBJ).channel;
          this.channels[ch.index || 0] = ch;
          this.emit('config', { variant });
          break;
        }
        case 'config': {
          const c = this.T.FromRadio.toObject(msg, { ...OBJ, oneofs: true }).config;
          const key = c.payloadVariant;
          if (key) this.config[key] = c[key];
          this.emit('config', { variant, key });
          break;
        }
        case 'moduleConfig': {
          const c = this.T.FromRadio.toObject(msg, { ...OBJ, oneofs: true }).moduleConfig;
          if (c.payloadVariant) this.moduleConfig[c.payloadVariant] = c[c.payloadVariant];
          break;
        }
        case 'metadata':
          this.metadata = this.T.FromRadio.toObject(msg, OBJ).metadata;
          this.emit('config', { variant });
          break;
        case 'configCompleteId':
          this.emit('configComplete', msg.configCompleteId);
          break;
        case 'clientNotification': {
          const n = this.T.FromRadio.toObject(msg, OBJ).clientNotification;
          this.emit('notification', { level: n.level, message: n.message, time: recvMs });
          break;
        }
        case 'queueStatus': {
          const q = this.T.FromRadio.toObject(msg, OBJ).queueStatus;
          this.emit('queue', q);
          if (q.meshPacketId && q.res && this.sent.has(q.meshPacketId)) {
            this.sent.get(q.meshPacketId).status = 'error';
            this.emit('sent', { id: q.meshPacketId });
          }
          break;
        }
        default:
          this.emit('other', { variant });
      }
      return null;
    }

    handleNodeInfo(info) {
      const n = this.node(info.num);
      n.live = true;
      if (info.user) this.applyUser(n, info.user);
      const pos = convertPosition(info.position);
      if (pos && (!n.posRaw || !(info.position.precisionBits > 0 && info.position.precisionBits < 32))) n.posRaw = info.position;
      if (pos) n.pos = mergePosition(n.pos, pos, (info.position.time || info.lastHeard || 0) * 1000);
      if (info.snr != null) n.snr = info.snr;
      if (info.lastHeard) n.lastHeard = Math.max(n.lastHeard, info.lastHeard * 1000);
      if (info.deviceMetrics) n.metrics = { ...n.metrics, ...info.deviceMetrics, at: n.lastHeard };
      if (info.channel != null) n.channel = info.channel;
      if (info.hopsAway != null) n.hopsAway = info.hopsAway;
      n.viaMqtt = !!info.viaMqtt;
      n.isFavorite = !!info.isFavorite;
      n.isIgnored = !!info.isIgnored;
      n.isMuted = !!info.isMuted;
      n.keyVerified = !!info.isKeyManuallyVerified;
      if (!n.firstSeen) n.firstSeen = n.lastHeard;
      this.emit('node', n);
    }

    // Eine User-Nachricht (NODEINFO_APP oder NodeDB beim Verbinden) ist immer vollständig: fehlt is_unmessagable (optional bool,
    // ältere Firmware lässt es weg), heißt das "nicht gesetzt" = false. Sonst bliebe ein früheres true für immer hängen.
    applyUser(n, u) {
      const unmsg = !!u.isUnmessagable;
      n.user = { ...n.user, ...u, isUnmessagable: unmsg };
      n.unmessagable = unmsg;
      // Schickt die Firmware das Feld überhaupt? (seit Mai 2025; ältere Firmware lässt es weg, dann gilt die Rolle als Hinweis)
      n.unmsgKnown = u.isUnmessagable != null;
      n.user.unmsgKnown = n.unmsgKnown;
      if (u.longName) n.longName = u.longName;
      if (u.shortName) n.shortName = u.shortName;
      if (u.hwModel) n.hwModel = u.hwModel;
      n.role = u.role || 'CLIENT';
      if (u.publicKey) n.publicKey = u.publicKey;
    }

    // ---- Datenbank ----------------------------------------------------------
    // Node-Liste vom Datenbank-Dienst (oder dessen Kopie im ESP-Flash) einmischen. Live-Daten haben Vorrang;
    // aus der Datenbank kommen fehlende Namen, Positionen, Telemetrie und die Langzeitwerte.
    mergeDbNodes(rows) {
      const ms = (v) => (typeof v === 'number' ? v : v ? Date.parse(v) : 0);
      let added = 0;
      for (const r of rows) {
        if (!r.num || r.num === BROADCAST) continue;
        const known = this.nodes.has(r.num >>> 0);
        const n = this.node(r.num);
        if (!known) { n.fromDb = true; added++; }
        n.longName ||= r.long_name || null;
        n.shortName ||= r.short_name || null;
        n.hwModel ||= r.hw_model || null;
        n.role ||= r.role || null;
        n.publicKey ||= r.public_key || null;
        n.firmware ||= r.firmware || null;
        const lh = ms(r.last_heard);
        if (lh > n.lastHeard) {
          n.lastHeard = lh;
          if (r.hops_away != null) n.hopsAway = r.hops_away;
          if (r.via_mqtt != null) n.viaMqtt = r.via_mqtt;
        }
        if (n.hopsAway == null && r.hops_away != null) n.hopsAway = r.hops_away;
        if (n.snr == null && r.last_snr != null) { n.snr = r.last_snr; n.rssi = r.last_rssi ?? null; }
        if (!n.pos && r.lat != null) n.pos = { lat: r.lat, lon: r.lon, alt: r.alt ?? null, precision: r.pos_precision || 0, at: ms(r.pos_time) };
        if (!n.metrics && r.battery != null) {
          n.metrics = { batteryLevel: r.battery, voltage: r.voltage, channelUtilization: r.ch_util, airUtilTx: r.air_util, uptimeSeconds: r.uptime, at: ms(r.metrics_time) };
        }
        n.db = { firstSeen: ms(r.first_seen), lastHeard: lh, packetCount: r.packet_count || 0 };
      }
      this.emit('db', { rows: rows.length, added });
      return added;
    }

    // ---- Pakete -------------------------------------------------------------

    handlePacket(pkt, seq, recvMs) {
      // rx_rssi hat seit Firmware 2.8 explizite Präsenz: fehlt der Wert, gab es keine Messung (0 dBm wäre eine echte Messung)
      const hasRssi = pkt.rxRssi != null && Object.prototype.hasOwnProperty.call(pkt, 'rxRssi');
      const p = {
        seq,
        id: pkt.id >>> 0,
        from: pkt.from >>> 0,
        to: pkt.to >>> 0,
        channel: pkt.channel || 0,
        time: pkt.rxTime ? pkt.rxTime * 1000 : recvMs,
        // SNR 0 dB ist ein gültiger Wert; bei selbst erzeugten Paketen fehlen RSSI und SNR
        snr: hasRssi || pkt.rxSnr ? pkt.rxSnr : null,
        rssi: hasRssi ? pkt.rxRssi : null,
        hopStart: pkt.hopStart || 0,
        hopLimit: pkt.hopLimit || 0,
        hops: null,
        relay: pkt.relayNode || 0,
        nextHop: pkt.nextHop || 0,
        viaMqtt: !!pkt.viaMqtt,
        transport: pkt.transportMechanism || null,
        wantAck: !!pkt.wantAck,
        pki: !!pkt.pkiEncrypted,
        encrypted: !pkt.decoded && pkt.encrypted?.length > 0,
        port: null,
        cat: 'other',
        label: 'Verschlüsselt',
        data: null,
        payload: null,
        summary: '',
      };
      if (p.hopStart > 0 && p.hopStart >= p.hopLimit) p.hops = p.hopStart - p.hopLimit;
      // Pakete, die der eigene Node erzeugt (z. B. eigene Telemetrie für die App), haben rxTime/SNR 0
      p.local = p.from === this.myNum || p.from === 0;
      // Firmware 2.8 spielt beim Verbinden den NodeDB-Verlauf als synthetische Pakete ab (Position, Telemetrie, Status):
      // mit rx_snr und rx_time ("zuletzt gehört") aus der NodeDB, aber bewusst OHNE rx_rssi (die NodeDB speichert keinen RSSI).
      // Ältere Firmware lieferte solche Pakete ohne SNR und RSSI. Echte Funkpakete tragen immer einen gemessenen RSSI.
      p.replay = !p.local && !p.viaMqtt && !hasRssi;
      if (p.from === 0 && this.myNum != null) p.from = this.myNum;

      if (pkt.decoded) {
        const d = pkt.decoded;
        p.port = this.portName(d.portnum);
        const info = PORTS[p.port] || { cat: 'other', label: p.port?.replace(/_APP$/, '') || '?' };
        p.cat = info.cat;
        p.label = info.label;
        p.data = {
          wantResponse: !!d.wantResponse, requestId: d.requestId >>> 0 || 0, replyId: d.replyId >>> 0 || 0,
          emoji: !!d.emoji, dest: d.dest >>> 0 || 0, source: d.source >>> 0 || 0, bitfield: d.bitfield ?? null,
        };
        p.rawPayload = d.payload;
        try {
          p.payload = this.decodePayload(p.port, d.payload);
        } catch (e) {
          p.payload = { _error: String(e.message || e) };
        }
      }
      p.packetObj = this.T.MeshPacket.toObject(pkt, OBJ);

      this.counts.packets++;
      this.updateNodeFromPacket(p);
      const req = p.data?.requestId && this.requests.get(p.data.requestId);
      if (req && p.port !== 'ROUTING_APP' && p.from === req.to) {
        req.status = 'answered';
        req.answeredAt = p.time;
        req.seq = p.seq;
        this.emit('request', { id: p.data.requestId, ...req });
      }
      p.summary = this.summarize(p);

      this.packets.push(p);
      if (this.packets.length > MAX_PACKETS) this.packets.splice(0, this.packets.length - MAX_PACKETS);
      this.emit('packet', p);
      return p;
    }

    portName(portnum) {
      if (typeof portnum === 'string') return portnum;
      const e = this.root.lookupEnum('meshtastic.PortNum');
      return e.valuesById[portnum] || String(portnum);
    }

    decodePayload(port, bytes) {
      if (!bytes) return null;
      const info = PORTS[port];
      if (port === 'TEXT_MESSAGE_APP' || info?.type === 'text') return { text: new TextDecoder().decode(bytes) };
      const T = this.payloadTypes[port];
      if (!T) return null;
      return T.toObject(T.decode(bytes), { ...OBJ, oneofs: true });
    }

    updateNodeFromPacket(p) {
      const n = this.node(p.from);
      n.live = true;
      if (!n.firstSeen) n.firstSeen = p.time;
      n.packetCount++;
      // Die eigene Node hört sich nie selbst über Funk: ihre eigenen (lokalen) Pakete sind das Lebenszeichen, sonst bliebe
      // "zuletzt gehört" auf dem Stand der letzten Konfigurationsabfrage stehen
      if (p.local && p.from === this.myNum) n.lastHeard = Math.max(n.lastHeard, p.time);
      if (!p.local && !p.replay) {
        n.lastHeard = Math.max(n.lastHeard, p.time);
        if (p.hops != null) n.hopsAway = p.hops;
        n.viaMqtt = p.viaMqtt;
        n.transport = transportKind(p) || n.transport || null;
        if (p.snr != null || p.rssi != null) {
          n.snr = p.snr;
          n.rssi = p.rssi;
          n.signal.push({ t: p.time, snr: p.snr, rssi: p.rssi, hops: p.hops, mqtt: p.viaMqtt });
          if (n.signal.length > 200) n.signal.shift();
        }
        if (!p.viaMqtt && p.hops != null && p.hops > 0 && p.relay) {
          // Der letzte Weiterleiter hat uns direkt erreicht
          const cand = this.relayCandidates(p.relay, p.from);
          if (cand.length === 1 && cand[0].hopsAway == null) cand[0].hopsAway = 0;
        }
        if (!p.replay && !p.viaMqtt && p.hops != null) {
          // Merken, über wen wir diesen Node hören (bei 0 Hops: über ihn selbst)
          const cand = p.hops === 0 ? [n] : this.relayCandidates(p.relay, p.from);
          if (cand.length) {
            const e = n.via.get(cand[0].num) || { count: 0 };
            e.count++;
            e.last = p.time;
            e.hops = p.hops;
            e.guess = cand.length > 1;
            n.via.set(cand[0].num, e);
          }
        }
      }
      const pl = p.payload;
      if (!pl || pl._error) return;
      switch (p.port) {
        case 'NODEINFO_APP': this.applyUser(n, pl); break;
        case 'POSITION_APP': {
          const pos = convertPosition(pl);
          if (pos) {
            const before = n.pos;
            n.pos = mergePosition(n.pos, pos, p.time);
            if (n.pos !== before && !n.pos.coarseAt) n.posRaw = { ...pl, at: p.time };
            else if (!n.posRaw) n.posRaw = { ...pl, at: p.time };
          }
          break;
        }
        case 'TELEMETRY_APP':
          if (pl.deviceMetrics) n.metrics = { ...pl.deviceMetrics, at: p.time };
          if (pl.environmentMetrics) n.env = { ...pl.environmentMetrics, at: p.time };
          if (pl.powerMetrics) n.power = { ...pl.powerMetrics, at: p.time };
          if (pl.airQualityMetrics) n.air = { ...pl.airQualityMetrics, at: p.time };
          if (pl.healthMetrics) n.health = { ...pl.healthMetrics, at: p.time };
          if (pl.hostMetrics) n.host = { ...pl.hostMetrics, at: p.time };
          if (pl.localStats) n.stats = { ...pl.localStats, at: p.time };
          if (pl.localStats && p.from === this.myNum) this.localStats = { ...pl.localStats, at: p.time };
          break;
        case 'PAXCOUNTER_APP': n.pax = { ...pl, at: p.time }; break;
        case 'NODE_STATUS_APP': n.status = { text: String(pl.status || '').slice(0, 200), at: p.time }; break;
        case 'NEIGHBORINFO_APP':
          n.neighbors = { list: (pl.neighbors || []).map((x) => ({ num: x.nodeId >>> 0, snr: x.snr })), at: p.time };
          for (const x of n.neighbors.list) this.node(x.num);
          break;
        case 'MAP_REPORT_APP': {
          if (pl.longName) n.longName = pl.longName;
          if (pl.shortName) n.shortName = pl.shortName;
          if (pl.hwModel) n.hwModel = pl.hwModel;
          if (pl.role) n.role = pl.role;
          const pos = convertPosition(pl);
          if (pos) n.pos = mergePosition(n.pos, { ...pos, precision: precisionMeters(pl.positionPrecision) }, p.time);
          n.firmware = pl.firmwareVersion;
          break;
        }
        case 'TRACEROUTE_APP': this.handleTraceroute(p); break;
        case 'ROUTING_APP': this.handleRouting(p); break;
      }
    }

    handleTraceroute(p) {
      const rd = p.payload;
      const reqId = p.data.requestId;
      // Antwort auf unseren Traceroute: Paket kommt vom Ziel, requestId = unsere Paket-ID
      if (!reqId) return;
      const snr = (v) => (v == null || v === -128 ? null : v / 4);
      const result = {
        backHops: p.hops,
        towards: [this.myNum, ...(rd.route || []).map((x) => x >>> 0), p.from],
        snrTowards: (rd.snrTowards || []).map(snr),
        back: [p.from, ...(rd.routeBack || []).map((x) => x >>> 0), this.myNum],
        snrBack: (rd.snrBack || []).map(snr),
        at: p.time,
      };
      // Ältere Firmware hängt das SNR der letzten Teilstrecke zu uns nicht selbst an
      if (result.snrBack.length < result.back.length - 1) result.snrBack.push(p.snr);
      for (const num of [...result.towards, ...result.back]) if (num != null) this.node(num);
      p.trace = result;
      const tr = this.traceroutes.get(reqId) || { to: p.from };
      tr.result = result;
      this.traceroutes.set(reqId, tr);
      this.emit('traceroute', { requestId: reqId, ...tr });
    }

    handleRouting(p) {
      const reqId = p.data.requestId;
      const err = p.payload.errorReason || 'NONE';
      p.routingError = err;
      if (reqId && this.sent.has(reqId)) {
        const s = this.sent.get(reqId);
        // Bei Broadcasts ist das ACK nur "von einem Nachbarn weitergesendet"
        s.status = err === 'NONE' ? (p.from === this.myNum && s.to === BROADCAST ? 'relayed' : 'acked') : 'error';
        s.error = err === 'NONE' ? null : err;
        // Was die eigene Node über die Bestätigung weiß: Absender des ACKs, letzter Weiterleiter, Signal, Hops
        s.ackFrom = p.from;
        s.ackRelay = p.relay || 0;
        s.ackSnr = p.snr;
        s.ackRssi = p.rssi;
        s.ackHops = p.hops;
        s.ackAt = p.time;
        this.emit('sent', { id: reqId, ...s });
      }
      const req = reqId && this.requests.get(reqId);
      if (req && err !== 'NONE') {
        req.status = 'error';
        req.error = err;
        this.emit('request', { id: reqId, ...req });
      }
      if (reqId && this.traceroutes.has(reqId) && err !== 'NONE') {
        const tr = this.traceroutes.get(reqId);
        tr.error = err;
        this.emit('traceroute', { requestId: reqId, ...tr });
      }
    }

    summarize(p) {
      const pl = p.payload;
      if (p.encrypted) return p.pki ? 'Direktnachricht (PKI), nicht lesbar' : 'Nicht entschlüsselbar';
      if (!pl) return p.rawPayload?.length ? `${p.rawPayload.length} Bytes` : '';
      if (pl._error) return 'Dekodierfehler: ' + pl._error;
      const f1 = (v, unit, d = 1) => (v == null ? null : `${Number(v).toFixed(d)}${unit}`);
      switch (p.port) {
        case 'TEXT_MESSAGE_APP': return pl.text;
        case 'POSITION_APP': {
          const pos = convertPosition(pl);
          if (!pos) return 'Position (leer)';
          const parts = [`${pos.lat.toFixed(5)}, ${pos.lon.toFixed(5)}`];
          if (pos.alt != null) parts.push(`${pos.alt} m ü. NN`);
          if (pos.sats) parts.push(`${pos.sats} Sat.`);
          if (pos.precision) parts.push(`±${fmtDistance(pos.precision)}`);
          return parts.join(' · ');
        }
        case 'NODEINFO_APP':
          return [pl.longName, pl.shortName && `(${pl.shortName})`, pl.hwModel && pl.hwModel !== 'UNSET' && pl.hwModel,
            pl.role && pl.role !== 'CLIENT' && pl.role].filter(Boolean).join(' ');
        case 'TELEMETRY_APP': {
          if (pl.deviceMetrics) {
            const m = pl.deviceMetrics;
            return [m.batteryLevel != null && (m.batteryLevel > 100 ? '🔌 Netz' : `🔋 ${m.batteryLevel}%`),
              f1(m.voltage, ' V', 2), m.channelUtilization != null && `Kanal ${m.channelUtilization.toFixed(1)}%`,
              m.airUtilTx != null && `Sendezeit ${m.airUtilTx.toFixed(1)}%`,
              m.uptimeSeconds && `Laufzeit ${fmtDuration(m.uptimeSeconds)}`].filter(Boolean).join(' · ') || 'Gerät';
          }
          if (pl.environmentMetrics) {
            const m = pl.environmentMetrics;
            return [f1(m.temperature, ' °C'), f1(m.relativeHumidity, ' %', 0), f1(m.barometricPressure, ' hPa', 0),
              f1(m.lux, ' lx', 0), m.iaq != null && `IAQ ${m.iaq}`, f1(m.windSpeed, ' m/s'),
              f1(m.voltage, ' V', 2), f1(m.current, ' mA', 0)]
              .filter(Boolean).join(' · ') || 'Umwelt';
          }
          if (pl.powerMetrics) {
            const m = pl.powerMetrics;
            return [1, 2, 3].map((i) => m[`ch${i}Voltage`] != null &&
              `K${i} ${m[`ch${i}Voltage`].toFixed(2)} V${m[`ch${i}Current`] != null ? ` ${m[`ch${i}Current`].toFixed(0)} mA` : ''}`)
              .filter(Boolean).join(' · ') || 'Strom';
          }
          if (pl.airQualityMetrics) {
            const m = pl.airQualityMetrics;
            return [m.pm25Standard != null && `PM2.5 ${m.pm25Standard}`, m.pm10Standard != null && `PM10 ${m.pm10Standard}`,
              m.co2 != null && `CO₂ ${m.co2} ppm`].filter(Boolean).join(' · ') || 'Luftqualität';
          }
          if (pl.localStats) {
            const m = pl.localStats;
            return `Eigene Statistik: ${m.numPacketsRx ?? 0} empfangen, ${m.numPacketsTx ?? 0} gesendet, ` +
              `${m.numOnlineNodes ?? 0}/${m.numTotalNodes ?? 0} Nodes online`;
          }
          if (pl.healthMetrics) return 'Gesundheitsdaten';
          if (pl.hostMetrics) return 'Host-Daten';
          return 'Telemetrie';
        }
        case 'ROUTING_APP': {
          const err = pl.errorReason || 'NONE';
          if (pl.routeRequest) return 'Routenanfrage';
          if (pl.routeReply) return 'Routenantwort';
          const target = p.data.requestId ? ` für Paket ${p.data.requestId.toString(16)}` : '';
          return (ROUTING_ERRORS[err] || err) + target;
        }
        case 'TRACEROUTE_APP': {
          const route = (pl.route || []).map((x) => this.shortName(x >>> 0));
          const isReply = !!p.data.requestId;
          return (isReply ? 'Antwort: ' : 'Anfrage: ') +
            [this.shortName(isReply ? p.to : p.from), ...route, isReply ? this.shortName(p.from) : '…'].join(' → ');
        }
        case 'NEIGHBORINFO_APP': {
          const list = pl.neighbors || [];
          return `${list.length} Nachbarn: ` + list.slice(0, 6)
            .map((x) => `${this.shortName(x.nodeId >>> 0)} (${x.snr?.toFixed(1) ?? '?'} dB)`).join(', ') +
            (list.length > 6 ? ' …' : '');
        }
        case 'WAYPOINT_APP':
          return `${pl.name || 'Wegpunkt'}${pl.description ? ': ' + pl.description : ''}`;
        case 'MAP_REPORT_APP':
          return [pl.longName, pl.hwModel, pl.firmwareVersion && `FW ${pl.firmwareVersion}`, pl.region, pl.modemPreset,
            pl.numOnlineLocalNodes != null && `${pl.numOnlineLocalNodes} Nodes`].filter(Boolean).join(' · ');
        case 'PAXCOUNTER_APP':
          return `WLAN ${pl.wifi ?? 0} · BLE ${pl.ble ?? 0}`;
        case 'STORE_FORWARD_APP':
          return pl.rr ? String(pl.rr).replace(/_/g, ' ').toLowerCase() : 'Store & Forward';
        case 'NODE_STATUS_APP':
          return pl.status || '';
        case 'MESH_BEACON_APP':
          return [pl.message, pl.offerChannel?.name && `Kanal ${pl.offerChannel.name}`, pl.offerRegion, pl.offerPreset].filter(Boolean).join(' · ');
        default:
          if (pl.text != null) return pl.text;
          return '';
      }
    }

    // ---- Wege ---------------------------------------------------------------
    // Ein Weg ist eine Kette von Gliedern bis zu uns: {a, b, kind: 'hop'|'gap', snr, guess, hidden}
    // 'gap' = dazwischen liegen Weiterleiter, die wir nicht kennen.

    // Bekannte Funkverbindungen zwischen Nodes: num -> Set(num).
    // Quellen: NeighborInfo, Traceroutes, direkt empfangene Pakete und eindeutige Weiterleiter.
    linkGraph() {
      const g = new Map();
      const add = (a, b) => {
        if (a == null || b == null || a === b || a === BROADCAST || b === BROADCAST) return;
        (g.get(a) || g.set(a, new Set()).get(a)).add(b);
        (g.get(b) || g.set(b, new Set()).get(b)).add(a);
      };
      for (const n of this.nodes.values()) {
        for (const x of n.neighbors?.list || []) add(n.num, x.num);
        for (const [v, e] of n.via || []) {
          if (e.guess) continue;
          if (e.hops === 0) add(n.num, this.myNum);
          else if (e.hops === 1) add(n.num, v);
          add(v, this.myNum); // der letzte Weiterleiter hat uns direkt erreicht
        }
      }
      for (const t of this.traceroutes.values()) {
        const r = t.result;
        if (!r) continue;
        for (const path of [r.towards, r.back]) for (let i = 0; i < path.length - 1; i++) add(path[i], path[i + 1]);
      }
      return g;
    }

    // Sucht im Verbindungsnetz einen Pfad von a nach b mit genau `edges` Kanten (ohne uns selbst).
    inferPath(a, b, edges, graph = this.linkGraph()) {
      if (edges < 1 || edges > 7) return null;
      let budget = 20000;
      const path = [a];
      const seen = new Set([a]);
      const dfs = (cur, left) => {
        if (--budget < 0) return false;
        if (left === 0) return cur === b;
        for (const nx of graph.get(cur) || []) {
          if (seen.has(nx) || nx === this.myNum || (nx === b && left > 1)) continue;
          seen.add(nx);
          path.push(nx);
          if (dfs(nx, left - 1)) return true;
          path.pop();
          seen.delete(nx);
        }
        return false;
      };
      return dfs(a, edges) ? path : null;
    }

    // Ersetzt Lücken in einem Weg durch abgeleitete Zwischenschritte, wo das Netz es eindeutig hergibt
    fillGaps(route) {
      if (!route) return route;
      const graph = this.linkGraph();
      const links = [];
      for (const l of route.links) {
        if (l.kind === 'gap' && l.hidden > 0 && l.b !== this.myNum) {
          const path = this.inferPath(l.a, l.b, l.hidden + 1, graph);
          if (path) {
            for (let i = 0; i < path.length - 1; i++) links.push({ a: path[i], b: path[i + 1], kind: 'inferred' });
            route.inferred = true;
            continue;
          }
        }
        links.push(l);
      }
      route.links = links;
      return route;
    }

    routeFromPacket(p) {
      if (!p || p.local || p.replay || p.viaMqtt || p.hops == null || this.myNum == null) return null;
      const me = this.myNum;
      const base = { source: 'packet', at: p.time, hops: p.hops, from: p.from, seq: p.seq };
      if (p.hops === 0) return { ...base, links: [{ a: p.from, b: me, kind: 'hop', snr: p.snr }] };
      const cand = this.relayCandidates(p.relay, p.from);
      if (!cand.length) return { ...base, links: [{ a: p.from, b: me, kind: 'gap', hidden: p.hops }] };
      const guess = cand.length > 1;
      return this.fillGaps({
        ...base, guess,
        links: [
          { a: p.from, b: cand[0].num, kind: p.hops === 1 ? 'hop' : 'gap', hidden: p.hops - 1 },
          { a: cand[0].num, b: me, kind: 'hop', snr: p.snr, guess },
        ],
      });
    }

    routeFromTrace(t) {
      const r = t?.result;
      if (!r) return null;
      const back = r.back;
      const links = [];
      for (let i = 0; i < back.length - 1; i++) {
        const unknown = back[i] === BROADCAST || back[i + 1] === BROADCAST;
        links.push({ a: back[i], b: back[i + 1], kind: unknown ? 'gap' : 'hop', snr: r.snrBack[i] ?? null });
      }
      // Antwort ohne aufgezeichneten Rückweg, obwohl Hops nötig waren: Weg unbekannt
      if (back.length === 2 && r.backHops > 0) links[0] = { ...links[0], kind: 'gap', hidden: r.backHops };
      return { source: 'traceroute', at: r.at, hops: back.length - 2, from: back[0], links };
    }

    // Wie hören wir diesen Node? Neuester Traceroute, sonst das letzte live empfangene Paket.
    routeFor(num) {
      num >>>= 0;
      let trace = null;
      for (const t of this.traceroutes.values()) {
        if (t.result && t.result.back[0] === num && (!trace || t.result.at > trace.result.at)) trace = t;
      }
      let pkt = null;
      for (let i = this.packets.length - 1; i >= 0; i--) {
        const p = this.packets[i];
        if (p.from === num && !p.local && !p.replay && !p.viaMqtt && p.hops != null) { pkt = p; break; }
      }
      // Ein Traceroute ist genauer; er gilt, solange er nicht deutlich älter als das letzte Paket ist
      if (trace && (!pkt || trace.result.at >= pkt.time - 3600000)) return this.routeFromTrace(trace);
      return this.routeFromPacket(pkt);
    }

    // ---- Senden -------------------------------------------------------------

    newPacketId() {
      const a = new Uint32Array(1);
      (global.crypto || require('crypto').webcrypto).getRandomValues(a);
      return (a[0] & 0x7fffffff) || 1;
    }

    hopLimit() { return this.config.lora?.hopLimit || 3; }

    // replyId: Antwort auf dieses Paket; emoji: der Text ist eine Reaktion (Emoji) auf replyId
    encodePacket({ to, channel = 0, portnum, payload, wantAck = false, wantResponse = false, hopLimit, replyId = 0, emoji = false, pkiEncrypted = false }) {
      const id = this.newPacketId();
      const decoded = { portnum, payload, wantResponse };
      if (replyId) decoded.replyId = replyId >>> 0;
      if (emoji) decoded.emoji = 1;
      const packet = {
        to: to >>> 0, channel, id, wantAck, hopLimit: hopLimit ?? this.hopLimit(), decoded,
      };
      // Mit öffentlichem Schlüssel des Empfängers verschlüsseln (Fernverwaltung): die Firmware erledigt das, wenn das Feld gesetzt ist
      if (pkiEncrypted) packet.pkiEncrypted = true;
      const bytes = this.T.ToRadio.encode(this.T.ToRadio.create({ packet })).finish();
      return { id, bytes };
    }

    buildText(text, to = BROADCAST, channel = 0) {
      const payload = new TextEncoder().encode(text);
      const r = this.encodePacket({ to, channel, portnum: 1, payload, wantAck: true });
      this.sent.set(r.id, { kind: 'text', to, channel, text, status: 'pending', at: Date.now() });
      return r;
    }

    // Fragt Daten bei einem Node an. Wie die Android-App schicken wir bei Benutzerinfo und Position
    // die eigenen Daten mit: Ein Positionspaket aus der App übernimmt die Firmware als eigene Position,
    // ein leeres würde die GPS-Position der eigenen Node überschreiben.
    buildRequest(to, kind) {
      const def = REQUESTS[kind];
      if (!def) throw new Error('Unbekannte Anfrage ' + kind);
      const me = this.me;
      let payload;
      if (kind === 'user') {
        if (!me?.user) throw new Error('Eigene Benutzerinfo noch nicht geladen');
        payload = this.T.User.encode(this.T.User.fromObject(me.user)).finish();
      } else if (kind === 'position') {
        if (!me?.posRaw) throw new Error('Die Node kennt ihre eigene Position noch nicht');
        const { at, ...raw } = me.posRaw;
        payload = this.T.Position.encode(this.T.Position.fromObject({ ...raw, time: Math.floor(Date.now() / 1000) })).finish();
      } else if (def.port === 67) {
        payload = this.T.Telemetry.encode(this.T.Telemetry.fromObject({ [def.variant]: {} })).finish();
      } else if (kind === 'neighbors') {
        payload = this.T.NeighborInfo.encode(this.T.NeighborInfo.fromObject({ nodeId: this.myNum })).finish();
      }
      const n = this.nodes.get(to >>> 0);
      const r = this.encodePacket({ to, channel: n?.channel || 0, portnum: def.port, payload, wantResponse: true });
      this.requests.set(r.id, { to: to >>> 0, kind, sentAt: Date.now(), status: 'pending' });
      return r;
    }

    lastRequest(to, kind) {
      let best = null;
      for (const [id, r] of this.requests) if (r.to === to >>> 0 && r.kind === kind && (!best || r.sentAt > best.sentAt)) best = { id, ...r };
      return best;
    }

    buildTraceroute(to) {
      const n = this.nodes.get(to >>> 0);
      const payload = this.T.RouteDiscovery.encode({}).finish();
      const r = this.encodePacket({ to, channel: n?.channel || 0, portnum: 70, payload, wantResponse: true });
      this.traceroutes.set(r.id, { to: to >>> 0, sentAt: Date.now() });
      this.sent.set(r.id, { kind: 'traceroute', to, status: 'pending', at: Date.now() });
      return r;
    }

    // ---- Statistik ----------------------------------------------------------

    stats(now = Date.now()) {
      const minute = 60000;
      const perMinute = new Array(60).fill(0);
      const byCat = Object.fromEntries(CATEGORIES.map((c) => [c.key, 0]));
      const hops = new Map();
      const senders = new Map();
      let recent10 = 0, snrSum = 0, snrN = 0;
      for (const p of this.packets) {
        if (p.local || p.replay) continue;
        const age = now - p.time;
        if (age >= 0 && age < 60 * minute) perMinute[59 - Math.floor(age / minute)]++;
        if (age >= 0 && age < 10 * minute) recent10++;
        byCat[p.cat] = (byCat[p.cat] || 0) + 1;
        const h = p.viaMqtt ? 'MQTT' : p.hops == null ? '?' : String(p.hops);
        hops.set(h, (hops.get(h) || 0) + 1);
        senders.set(p.from, (senders.get(p.from) || 0) + 1);
        if (p.snr != null) { snrSum += p.snr; snrN++; }
      }
      let heard1h = 0, direct = 0, withPos = 0;
      for (const n of this.nodes.values()) {
        if (n.num === this.myNum) continue;
        if (now - n.lastHeard < 3600000) heard1h++;
        if (n.hopsAway === 0 && !n.viaMqtt && now - n.lastHeard < 3 * 3600000) direct++;
        if (n.pos) withPos++;
      }
      return {
        perMinute, byCat, hops, recent10, rate: recent10 / 10,
        senders: [...senders.entries()].sort((a, b) => b[1] - a[1]),
        avgSnr: snrN ? snrSum / snrN : null, heard1h, direct, withPos, total: this.nodes.size - (this.myNum != null ? 1 : 0),
        packets: this.packets.filter((p) => !p.local && !p.replay).length,
      };
    }
  }

  function fmtDistance(m) {
    if (m == null) return '';
    if (m < 1000) return `${Math.round(m)} m`;
    if (m < 10000) return `${(m / 1000).toFixed(2)} km`;
    if (m < 100000) return `${(m / 1000).toFixed(1)} km`;
    return `${Math.round(m / 1000)} km`;
  }

  function fmtDuration(s) {
    s = Math.max(0, Math.round(s));
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${Math.floor(s / 60)} min`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
    return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
  }

  // Frames aus /api/history bzw. WebSocket: [seq u32][ts u32][len u16][FromRadio]
  function parseFrames(buffer) {
    const dv = new DataView(buffer);
    const out = [];
    let i = 0;
    while (i + 10 <= dv.byteLength) {
      const seq = dv.getUint32(i, true), ts = dv.getUint32(i + 4, true), len = dv.getUint16(i + 8, true);
      if (i + 10 + len > dv.byteLength) break;
      out.push({ seq, ts, bytes: new Uint8Array(buffer, i + 10, len) });
      i += 10 + len;
    }
    return out;
  }

  // Übertragungsweg eines Pakets: rf (LoRa), mqtt (über das Internet), udp (LAN, Firmware 2.6+); null = unbekannt/lokal.
  // Ältere Firmware schickt transport_mechanism nicht: dann zählt ein gemessenes Funksignal als rf.
  function transportKind(p) {
    if (p.local || p.replay) return null;
    const t = p.packetObj?.transportMechanism;
    if (p.viaMqtt || t === 'TRANSPORT_MQTT') return 'mqtt';
    if (t === 'TRANSPORT_MULTICAST_UDP' || t === 'TRANSPORT_UNICAST_UDP') return 'udp';
    if (typeof t === 'string' && t.startsWith('TRANSPORT_LORA')) return 'rf';
    return p.rssi != null ? 'rf' : null;
  }

  global.Mesh = {
    MeshCore, CATEGORIES, PORTS, REQUESTS, ROUTING_ERRORS, BROADCAST, nodeId, distance, bearing,
    fmtDistance, fmtDuration, parseFrames, convertPosition, isNullIsland, transportKind,
  };
})(typeof window !== 'undefined' ? window : globalThis);
