-- Mesh Monitor Datenbank. Wird beim Start des Dienstes angewendet (idempotent).

CREATE TABLE IF NOT EXISTS nodes (
  num             BIGINT PRIMARY KEY,
  node_id         TEXT,
  long_name       TEXT,
  short_name      TEXT,
  hw_model        TEXT,
  role            TEXT,
  public_key      TEXT,
  is_licensed     BOOLEAN,
  is_unmessagable BOOLEAN,
  firmware        TEXT,
  first_seen      TIMESTAMPTZ,
  last_heard      TIMESTAMPTZ,
  hops_away       INT,
  via_mqtt        BOOLEAN,
  last_snr        REAL,
  last_rssi       INT,
  lat             DOUBLE PRECISION,
  lon             DOUBLE PRECISION,
  alt             INT,
  pos_precision   REAL,
  pos_time        TIMESTAMPTZ,
  battery         INT,
  voltage         REAL,
  ch_util         REAL,
  air_util        REAL,
  uptime          BIGINT,
  metrics_time    TIMESTAMPTZ,
  packet_count    BIGINT NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Jedes empfangene Paket (Rohdaten + dekodiert). Duplikate (z. B. nach abgebrochenem Upload) fallen über
-- (Absender, Paket-ID, Port) heraus.
CREATE TABLE IF NOT EXISTS packets (
  id           BIGSERIAL PRIMARY KEY,
  from_num     BIGINT NOT NULL,
  packet_id    BIGINT NOT NULL,
  to_num       BIGINT,
  channel      INT,
  port         TEXT NOT NULL,
  category     TEXT,
  rx_time      TIMESTAMPTZ NOT NULL,
  snr          REAL,
  rssi         INT,
  hops         INT,
  hop_start    INT,
  hop_limit    INT,
  relay_byte   INT,
  relay_num    BIGINT,
  relay_guess  BOOLEAN,
  via_mqtt     BOOLEAN NOT NULL DEFAULT false,
  replay       BOOLEAN NOT NULL DEFAULT false,
  is_local     BOOLEAN NOT NULL DEFAULT false,
  pki          BOOLEAN NOT NULL DEFAULT false,
  encrypted    BOOLEAN NOT NULL DEFAULT false,
  request_id   BIGINT,
  summary      TEXT,
  payload      JSONB,
  receiver     BIGINT,
  raw          BYTEA,
  ingested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (from_num, packet_id, port)
);
CREATE INDEX IF NOT EXISTS packets_rx_time ON packets (rx_time);
CREATE INDEX IF NOT EXISTS packets_from_time ON packets (from_num, rx_time);
CREATE INDEX IF NOT EXISTS packets_port_time ON packets (port, rx_time);

CREATE TABLE IF NOT EXISTS positions (
  id         BIGSERIAL PRIMARY KEY,
  num        BIGINT NOT NULL,
  time       TIMESTAMPTZ NOT NULL,
  lat        DOUBLE PRECISION NOT NULL,
  lon        DOUBLE PRECISION NOT NULL,
  alt        INT,
  precision  REAL,
  sats       INT,
  speed      REAL,
  source     TEXT,
  UNIQUE (num, time)
);
CREATE INDEX IF NOT EXISTS positions_num_time ON positions (num, time);
CREATE INDEX IF NOT EXISTS positions_time_id ON positions (time, id);

-- Telemetrie aller Arten; kind = deviceMetrics, environmentMetrics, airQualityMetrics, powerMetrics,
-- localStats, healthMetrics, hostMetrics
CREATE TABLE IF NOT EXISTS telemetry (
  id    BIGSERIAL PRIMARY KEY,
  num   BIGINT NOT NULL,
  time  TIMESTAMPTZ NOT NULL,
  kind  TEXT NOT NULL,
  data  JSONB NOT NULL,
  UNIQUE (num, time, kind)
);
CREATE INDEX IF NOT EXISTS telemetry_num_kind_time ON telemetry (num, kind, time);
-- v0.9: Export in Blöcken (sortiert nach Zeit und ID) und Aufbewahrung (löscht nach Zeit) brauchen die Zeit vorn
CREATE INDEX IF NOT EXISTS telemetry_time_id ON telemetry (time, id);

CREATE TABLE IF NOT EXISTS traceroutes (
  id           BIGSERIAL PRIMARY KEY,
  target       BIGINT NOT NULL,
  time         TIMESTAMPTZ NOT NULL,
  towards      BIGINT[] NOT NULL,
  back         BIGINT[] NOT NULL,
  snr_towards  REAL[],
  snr_back     REAL[],
  UNIQUE (target, time)
);

CREATE TABLE IF NOT EXISTS neighbors (
  id        BIGSERIAL PRIMARY KEY,
  num       BIGINT NOT NULL,
  neighbor  BIGINT NOT NULL,
  snr       REAL,
  time      TIMESTAMPTZ NOT NULL,
  UNIQUE (num, neighbor, time)
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- ---- Ansichten für Grafana ----

CREATE OR REPLACE VIEW v_device_metrics AS
SELECT t.time, t.num, COALESCE(n.long_name, n.node_id) AS node,
       (t.data->>'batteryLevel')::int        AS battery,
       (t.data->>'voltage')::real            AS voltage,
       (t.data->>'channelUtilization')::real AS channel_util,
       (t.data->>'airUtilTx')::real          AS air_util,
       (t.data->>'uptimeSeconds')::bigint    AS uptime
FROM telemetry t LEFT JOIN nodes n USING (num)
WHERE t.kind = 'deviceMetrics';

CREATE OR REPLACE VIEW v_environment AS
SELECT t.time, t.num, COALESCE(n.long_name, n.node_id) AS node,
       (t.data->>'temperature')::real        AS temperature,
       (t.data->>'relativeHumidity')::real   AS humidity,
       (t.data->>'barometricPressure')::real AS pressure,
       (t.data->>'gasResistance')::real      AS gas_resistance,
       (t.data->>'iaq')::int                 AS iaq,
       (t.data->>'lux')::real                AS lux,
       (t.data->>'windSpeed')::real          AS wind_speed,
       (t.data->>'windDirection')::int       AS wind_direction,
       (t.data->>'rainfall_1h')::real        AS rain_1h,
       (t.data->>'soilMoisture')::int        AS soil_moisture,
       (t.data->>'soilTemperature')::real    AS soil_temperature,
       t.data
FROM telemetry t LEFT JOIN nodes n USING (num)
WHERE t.kind = 'environmentMetrics';

CREATE OR REPLACE VIEW v_local_stats AS
SELECT t.time, t.num, COALESCE(n.long_name, n.node_id) AS node,
       (t.data->>'numPacketsRx')::int        AS packets_rx,
       (t.data->>'numPacketsRxBad')::int     AS packets_rx_bad,
       (t.data->>'numRxDupe')::int           AS rx_dupe,
       (t.data->>'numPacketsTx')::int        AS packets_tx,
       (t.data->>'numTxRelay')::int          AS tx_relay,
       (t.data->>'numOnlineNodes')::int      AS online_nodes,
       (t.data->>'numTotalNodes')::int       AS total_nodes,
       (t.data->>'channelUtilization')::real AS channel_util,
       (t.data->>'airUtilTx')::real          AS air_util,
       (t.data->>'noiseFloor')::int          AS noise_floor
FROM telemetry t LEFT JOIN nodes n USING (num)
WHERE t.kind = 'localStats';

-- Signal live empfangener Funkpakete (letzter Hop)
CREATE OR REPLACE VIEW v_signal AS
SELECT p.rx_time AS time, p.from_num AS num, COALESCE(n.long_name, n.node_id) AS node,
       p.snr, p.rssi, p.hops, p.relay_num, p.port, p.receiver
FROM packets p LEFT JOIN nodes n ON n.num = p.from_num
WHERE NOT p.replay AND NOT p.via_mqtt AND NOT p.is_local AND p.snr IS NOT NULL;

CREATE OR REPLACE VIEW v_messages AS
SELECT p.rx_time AS time, p.from_num, COALESCE(nf.long_name, nf.node_id) AS sender,
       p.to_num, CASE WHEN p.to_num = 4294967295 THEN 'Alle' ELSE COALESCE(nt.long_name, nt.node_id) END AS recipient,
       p.channel, p.payload->>'text' AS text, p.hops, p.snr
FROM packets p
LEFT JOIN nodes nf ON nf.num = p.from_num
LEFT JOIN nodes nt ON nt.num = p.to_num
WHERE p.port = 'TEXT_MESSAGE_APP';

CREATE OR REPLACE VIEW v_positions AS
SELECT ps.time, ps.num, COALESCE(n.long_name, n.node_id) AS node, ps.lat, ps.lon, ps.alt, ps.precision, ps.sats
FROM positions ps LEFT JOIN nodes n USING (num);

-- Pakete pro Stunde und Typ (für Balkendiagramme)
CREATE OR REPLACE VIEW v_packets_hourly AS
SELECT date_trunc('hour', rx_time) AS time, category, count(*) AS packets
FROM packets WHERE NOT replay AND NOT is_local
GROUP BY 1, 2;


-- ---------------------------------------------------------------------------
-- Funkgeräte (Empfänger), Konfiguration und Bridge (ab November 2026)
-- Die Bridge liest die Meshtastic-Node per WLAN (TCP 4403) und liefert dieselben Frames wie früher der ESP32.
-- Schlüssel, Passwörter und WLAN-Zugangsdaten werden vor dem Speichern entfernt (siehe scrub() in server.js).

ALTER TABLE packets ADD COLUMN IF NOT EXISTS next_hop      INT;
ALTER TABLE packets ADD COLUMN IF NOT EXISTS transport     TEXT;
ALTER TABLE packets ADD COLUMN IF NOT EXISTS want_ack      BOOLEAN;
ALTER TABLE packets ADD COLUMN IF NOT EXISTS xeddsa_signed BOOLEAN;
CREATE INDEX IF NOT EXISTS packets_receiver_time ON packets (receiver, rx_time);

ALTER TABLE nodes ADD COLUMN IF NOT EXISTS is_favorite  BOOLEAN;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS is_ignored   BOOLEAN;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS is_muted     BOOLEAN;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS key_verified BOOLEAN;
-- Hat die Node das Feld is_unmessagable mitgeschickt? (NULL = noch keine NodeInfo seit v0.6, false = ältere Firmware ohne das Feld)
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS unmsg_known  BOOLEAN;

-- Ein Eintrag je Funkgerät, das Pakete liefert (Empfänger)
CREATE TABLE IF NOT EXISTS radios (
  num           BIGINT PRIMARY KEY,
  node_id       TEXT,
  firmware      TEXT,
  hw_model      TEXT,
  pio_env       TEXT,
  device_id     TEXT,
  role          TEXT,
  reboot_count  INT,
  nodedb_count  INT,
  has_wifi      BOOLEAN,
  has_bluetooth BOOLEAN,
  has_ethernet  BOOLEAN,
  has_pkc       BOOLEAN,
  has_xeddsa    BOOLEAN,
  info          JSONB NOT NULL DEFAULT '{}',   -- myInfo + metadata
  first_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_config   TIMESTAMPTZ
);

-- Aktuelle Konfiguration je Funkgerät; section = config.lora, module.mqtt, channel.0, extra.files ...
CREATE TABLE IF NOT EXISTS radio_config (
  receiver  BIGINT NOT NULL,
  section   TEXT NOT NULL,
  data      JSONB NOT NULL,
  updated   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (receiver, section)
);

-- Jede erkannte Änderung der Konfiguration (old = NULL beim ersten Erfassen)
CREATE TABLE IF NOT EXISTS radio_config_history (
  id        BIGSERIAL PRIMARY KEY,
  receiver  BIGINT NOT NULL,
  section   TEXT NOT NULL,
  time      TIMESTAMPTZ NOT NULL DEFAULT now(),
  data      JSONB NOT NULL,
  old       JSONB
);
CREATE INDEX IF NOT EXISTS radio_config_history_time ON radio_config_history (receiver, time);

-- Zustand des Funkgeräts alle ~60 s: HTTP-Bericht der Node (/json/report) + Zähler der Bridge
CREATE TABLE IF NOT EXISTS radio_status (
  id        BIGSERIAL PRIMARY KEY,
  time      TIMESTAMPTZ NOT NULL DEFAULT now(),
  receiver  BIGINT,
  data      JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS radio_status_time ON radio_status (receiver, time);

-- Ereignisse der Bridge und des Funkgeräts (connect, disconnect, stale, config, notification, queue, rebooted, error)
CREATE TABLE IF NOT EXISTS bridge_log (
  id        BIGSERIAL PRIMARY KEY,
  time      TIMESTAMPTZ NOT NULL DEFAULT now(),
  receiver  BIGINT,
  kind      TEXT NOT NULL,
  text      TEXT,
  data      JSONB
);
CREATE INDEX IF NOT EXISTS bridge_log_time ON bridge_log (time);

CREATE OR REPLACE VIEW v_radios AS
SELECT r.num, r.node_id, COALESCE(n.long_name, r.node_id) AS name, n.short_name,
       r.firmware, r.hw_model, r.pio_env, r.role, r.reboot_count, r.nodedb_count, r.first_seen, r.last_config,
       r.has_wifi, r.has_bluetooth, r.has_pkc, r.has_xeddsa,
       l.data->>'region'                              AS region,
       COALESCE(l.data->>'modemPreset', 'LONG_FAST')  AS preset,
       (l.data->>'usePreset')::boolean                AS use_preset,
       (l.data->>'txPower')::int                      AS tx_power,
       (l.data->>'hopLimit')::int                     AS hop_limit,
       (l.data->>'channelNum')::int                   AS channel_num,
       (l.data->>'txEnabled')::boolean                AS tx_enabled,
       (l.data->>'ignoreMqtt')::boolean               AS ignore_mqtt,
       (net.data->>'wifiEnabled')::boolean            AS wifi_enabled,
       (bt.data->>'enabled')::boolean                 AS bluetooth_enabled,
       (pos.data->>'fixedPosition')::boolean          AS fixed_position,
       (pos.data->>'positionBroadcastSecs')::int      AS position_secs,
       (dev.data->>'nodeInfoBroadcastSecs')::int      AS nodeinfo_secs,
       (mq.data->>'enabled')::boolean                 AS mqtt_enabled,
       mq.data->>'address'                            AS mqtt_address,
       (nb.data->>'enabled')::boolean                 AS neighbor_info,
       (tel.data->>'deviceUpdateInterval')::bigint    AS telemetry_device_secs,
       (tel.data->>'environmentUpdateInterval')::bigint AS telemetry_env_secs,
       (tel.data->>'deviceTelemetryEnabled')::boolean AS telemetry_device_enabled,
       r.info
FROM radios r
LEFT JOIN nodes n          ON n.num = r.num
LEFT JOIN radio_config l   ON l.receiver = r.num   AND l.section = 'config.lora'
LEFT JOIN radio_config net ON net.receiver = r.num AND net.section = 'config.network'
LEFT JOIN radio_config bt  ON bt.receiver = r.num  AND bt.section = 'config.bluetooth'
LEFT JOIN radio_config pos ON pos.receiver = r.num AND pos.section = 'config.position'
LEFT JOIN radio_config dev ON dev.receiver = r.num AND dev.section = 'config.device'
LEFT JOIN radio_config mq  ON mq.receiver = r.num  AND mq.section = 'module.mqtt'
LEFT JOIN radio_config nb  ON nb.receiver = r.num  AND nb.section = 'module.neighborInfo'
LEFT JOIN radio_config tel ON tel.receiver = r.num AND tel.section = 'module.telemetry';

CREATE OR REPLACE VIEW v_channels AS
SELECT c.receiver AS num, COALESCE(n.long_name, n.node_id) AS node, (c.data->>'index')::int AS idx, c.data->>'role' AS role,
       COALESCE(NULLIF(c.data->'settings'->>'name', ''), CASE WHEN (c.data->>'index')::int = 0 THEN '(Preset-Name)' ELSE '(ohne Name)' END) AS name,
       (c.data->'settings'->>'uplinkEnabled')::boolean   AS uplink,
       (c.data->'settings'->>'downlinkEnabled')::boolean AS downlink,
       (c.data->'settings'->'moduleSettings'->>'positionPrecision')::int AS position_precision,
       (c.data->'settings'->>'keyIsDefault')::boolean    AS default_key,
       (c.data->'settings'->>'keyBytes')::int            AS key_bytes,
       c.updated
FROM radio_config c LEFT JOIN nodes n ON n.num = c.receiver
WHERE c.section LIKE 'channel.%' AND c.data->>'role' <> 'DISABLED';

CREATE OR REPLACE VIEW v_config_changes AS
SELECT h.time, h.receiver AS num, COALESCE(n.long_name, n.node_id) AS node, h.section,
       CASE WHEN h.old IS NULL THEN 'erstmals erfasst' ELSE 'geändert' END AS art,
       h.data AS new_data, h.old AS old_data
FROM radio_config_history h LEFT JOIN nodes n ON n.num = h.receiver;

CREATE OR REPLACE VIEW v_radio_status AS
SELECT s.time, s.receiver AS num, COALESCE(n.long_name, n.node_id) AS node,
       (s.data->'report'->'wifi'->>'rssi')::int                      AS wifi_rssi,
       (s.data->'report'->'memory'->>'heap_free')::int               AS heap_free,
       (s.data->'report'->'memory'->>'heap_total')::int              AS heap_total,
       (s.data->'report'->'memory'->>'psram_free')::int              AS psram_free,
       (s.data->'report'->'memory'->>'psram_total')::int             AS psram_total,
       (s.data->'report'->'memory'->>'fs_free')::int                 AS fs_free,
       (s.data->'report'->'memory'->>'fs_total')::int                AS fs_total,
       (s.data->'report'->'airtime'->>'channel_utilization')::real   AS channel_util,
       (s.data->'report'->'airtime'->>'utilization_tx')::real        AS air_util_tx,
       (s.data->'report'->'airtime'->'tx_log'->>0)::bigint           AS tx_ms_hour,
       (s.data->'report'->'airtime'->'rx_log'->>0)::bigint           AS rx_ms_hour,
       (s.data->'report'->'airtime'->'rx_all_log'->>0)::bigint       AS rx_all_ms_hour,
       (s.data->'report'->'airtime'->>'seconds_since_boot')::bigint  AS uptime,
       (s.data->'report'->'device'->>'reboot_counter')::int          AS reboot_counter,
       (s.data->'report'->'power'->>'battery_percent')::int          AS battery_percent,
       (s.data->'report'->'power'->>'battery_voltage_mv')::int       AS battery_mv,
       (s.data->'report'->'radio'->>'frequency')::real               AS frequency,
       (s.data->'bridge'->>'frames')::bigint                         AS bridge_frames,
       (s.data->'bridge'->>'reconnects')::int                        AS bridge_reconnects,
       (s.data->'bridge'->>'connectedSecs')::bigint                  AS bridge_connected_secs,
       (s.data->'bridge'->>'lastFrameAgoSecs')::int                  AS bridge_last_frame_ago,
       (s.data->'bridge'->>'connected')::boolean                     AS bridge_connected
FROM radio_status s LEFT JOIN nodes n ON n.num = s.receiver;

CREATE OR REPLACE VIEW v_bridge_log AS
SELECT l.time, l.receiver AS num, COALESCE(n.long_name, n.node_id) AS node, l.kind, l.text, l.data
FROM bridge_log l LEFT JOIN nodes n ON n.num = l.receiver;

CREATE OR REPLACE VIEW v_neighbors AS
SELECT x.time, x.num, COALESCE(a.long_name, a.node_id) AS node, x.neighbor,
       COALESCE(b.long_name, b.node_id, '!' || lpad(to_hex(x.neighbor), 8, '0')) AS neighbor_name, x.snr
FROM neighbors x LEFT JOIN nodes a ON a.num = x.num LEFT JOIN nodes b ON b.num = x.neighbor;

CREATE OR REPLACE VIEW v_traceroutes AS
SELECT t.time, t.target AS num, COALESCE(n.long_name, n.node_id) AS target,
       cardinality(t.towards) AS hops_towards, cardinality(t.back) AS hops_back,
       (SELECT string_agg(COALESCE(a.short_name, to_hex(u.x)), ' → ' ORDER BY u.i)
          FROM unnest(t.towards) WITH ORDINALITY AS u(x, i) LEFT JOIN nodes a ON a.num = u.x) AS path_towards,
       (SELECT string_agg(COALESCE(a.short_name, to_hex(u.x)), ' → ' ORDER BY u.i)
          FROM unnest(t.back) WITH ORDINALITY AS u(x, i) LEFT JOIN nodes a ON a.num = u.x) AS path_back,
       t.snr_towards, t.snr_back
FROM traceroutes t LEFT JOIN nodes n ON n.num = t.target;

-- ---------------------------------------------------------------------------
-- v0.4: Antworten und Reaktionen (Felder reply_id und emoji im Datenpaket), Wegpunkte

ALTER TABLE packets ADD COLUMN IF NOT EXISTS reply_id BIGINT;
ALTER TABLE packets ADD COLUMN IF NOT EXISTS emoji    BOOLEAN;
-- Empfangszeit bei Mesh Control auf die Millisekunde (rx_time kommt von der Node nur in ganzen Sekunden)
ALTER TABLE packets ADD COLUMN IF NOT EXISTS rx_ms    TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS packets_text_pid ON packets (packet_id) WHERE port = 'TEXT_MESSAGE_APP';
CREATE INDEX IF NOT EXISTS packets_reply ON packets (reply_id) WHERE reply_id IS NOT NULL;

-- Letzter Stand je Wegpunkt (ID vom Ersteller gewählt). Gelöscht = mit abgelaufenem Ablaufdatum gesendet (so löschen die Apps).
CREATE TABLE IF NOT EXISTS waypoints (
  id           BIGINT PRIMARY KEY,
  from_num     BIGINT,
  channel      INT,
  lat          DOUBLE PRECISION NOT NULL,
  lon          DOUBLE PRECISION NOT NULL,
  name         TEXT,
  description  TEXT,
  icon         BIGINT,                 -- Unicode-Zeichen (Emoji) als Zahl
  expire       TIMESTAMPTZ,            -- NULL = läuft nie ab
  locked_to    BIGINT,                 -- nur diese Node darf ändern (NULL/0 = alle)
  created      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated      TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted      BOOLEAN NOT NULL DEFAULT false
);

-- Neu in Firmware 2.8: Statistik des Traffic-Management-Moduls (Telemetrie, falls die Node sie sendet)
CREATE OR REPLACE VIEW v_traffic_mgmt AS
SELECT t.time, t.num, COALESCE(n.long_name, n.node_id) AS node,
       (t.data->>'packetsInspected')::bigint      AS packets_inspected,
       (t.data->>'positionDedupDrops')::bigint    AS position_dedup_drops,
       (t.data->>'nodeinfoCacheHits')::bigint     AS nodeinfo_cache_hits,
       (t.data->>'rateLimitDrops')::bigint        AS rate_limit_drops,
       (t.data->>'unknownPacketDrops')::bigint    AS unknown_packet_drops,
       (t.data->>'hopExhaustedPackets')::bigint   AS hop_exhausted_packets,
       (t.data->>'routerHopsPreserved')::bigint   AS router_hops_preserved
FROM telemetry t LEFT JOIN nodes n USING (num)
WHERE t.kind = 'trafficManagementStats';

-- ---------------------------------------------------------------------------
-- Jede Node, von der je ein Paket gespeichert wurde, mit ihrem ersten Paket. Für die Warnung "neue Node":
-- die Aufbewahrung (retention.js) löscht alte Pakete, diese Tabelle aber nie, sonst gälte eine selten gehörte Node wieder als neu.
CREATE TABLE IF NOT EXISTS heard_nodes (
  num          BIGINT PRIMARY KEY,
  first_id     BIGINT NOT NULL,        -- packets.id des ersten Pakets
  first_heard  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS heard_nodes_first_id ON heard_nodes (first_id);

-- Wird bei jedem neuen Paket gepflegt (auch bei Paketen, die nicht über store.js kommen). search_path ist an das Schema der Node gebunden.
CREATE OR REPLACE FUNCTION heard_nodes_track() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO heard_nodes (num, first_id, first_heard) VALUES (NEW.from_num, NEW.id, NEW.rx_time)
  ON CONFLICT (num) DO UPDATE SET first_id = EXCLUDED.first_id, first_heard = EXCLUDED.first_heard WHERE heard_nodes.first_id > EXCLUDED.first_id;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER packets_heard_nodes AFTER INSERT ON packets FOR EACH ROW WHEN (NOT NEW.replay) EXECUTE FUNCTION heard_nodes_track();

-- ---------------------------------------------------------------------------
-- v0.7: Notizen und Namensverlauf je Node, Ausblenden, Statusmeldung (Firmware 2.7.20+), Übertragungsweg, Kartenmarkierungen

ALTER TABLE nodes ADD COLUMN IF NOT EXISTS is_hidden      BOOLEAN;      -- in Mesh Control ausgeblendet (Liste, Karte); nur über den Filter sichtbar
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS status_text    TEXT;         -- letzte Statusmeldung (NODE_STATUS_APP)
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS status_time    TIMESTAMPTZ;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS last_transport TEXT;         -- Weg des letzten Pakets: rf | mqtt | udp

-- Eigene Notiz je Node (nur in Mesh Control, wird nie gesendet)
CREATE TABLE IF NOT EXISTS node_notes (
  num      BIGINT PRIMARY KEY,
  note     TEXT NOT NULL,
  updated  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Verlauf der Namen: ein Eintrag je Wechsel von langem oder kurzem Namen (Trigger auf nodes)
CREATE TABLE IF NOT EXISTS node_names (
  num         BIGINT NOT NULL,
  time        TIMESTAMPTZ NOT NULL,
  long_name   TEXT,
  short_name  TEXT,
  PRIMARY KEY (num, time)
);
CREATE OR REPLACE FUNCTION node_names_track() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.long_name IS NULL AND NEW.short_name IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.long_name IS NOT DISTINCT FROM OLD.long_name AND NEW.short_name IS NOT DISTINCT FROM OLD.short_name THEN RETURN NULL; END IF;
  -- gleicher Stand wie der letzte Eintrag (z. B. Node gelöscht und wieder gehört): nichts eintragen
  IF EXISTS (SELECT 1 FROM (SELECT long_name, short_name FROM node_names WHERE num = NEW.num ORDER BY time DESC LIMIT 1) x
             WHERE x.long_name IS NOT DISTINCT FROM NEW.long_name AND x.short_name IS NOT DISTINCT FROM NEW.short_name) THEN RETURN NULL; END IF;
  INSERT INTO node_names (num, time, long_name, short_name) VALUES (NEW.num, clock_timestamp(), NEW.long_name, NEW.short_name) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER nodes_names AFTER INSERT OR UPDATE OF long_name, short_name ON nodes FOR EACH ROW EXECUTE FUNCTION node_names_track();
-- Bestehende Nodes: heutiger Name als erster Eintrag
INSERT INTO node_names (num, time, long_name, short_name)
SELECT n.num, COALESCE(n.first_seen, now()), n.long_name, n.short_name FROM nodes n
WHERE (n.long_name IS NOT NULL OR n.short_name IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM node_names x WHERE x.num = n.num)
ON CONFLICT DO NOTHING;

-- Fernverwaltung (v0.8): Liste der Nodes, die man aus der Ferne verwaltet (nur die Auswahl, nie deren Einstellungen)
CREATE TABLE IF NOT EXISTS remote_nodes (
  num    BIGINT PRIMARY KEY,
  added  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Eigene Markierungen auf der Karte (Planung, z. B. möglicher Standort eines Repeaters); werden nie ins Netz gesendet
CREATE TABLE IF NOT EXISTS map_marks (
  id       BIGSERIAL PRIMARY KEY,
  lat      DOUBLE PRECISION NOT NULL,
  lon      DOUBLE PRECISION NOT NULL,
  name     TEXT NOT NULL,
  note     TEXT,
  created  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Positionen bei 0,0 ("Null Island"): kommen von Nodes ohne GPS-Fix oder mit falsch eingetragener Position. Einmalig aufräumen,
-- neue verwirft core.convertPosition.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM meta WHERE key = 'v07_null_island') THEN
    DELETE FROM positions WHERE abs(lat) < 0.1 AND abs(lon) < 0.1;
    UPDATE nodes SET lat = NULL, lon = NULL, alt = NULL, pos_precision = NULL WHERE abs(lat) < 0.1 AND abs(lon) < 0.1;
    INSERT INTO meta (key, value) VALUES ('v07_null_island', now()::text) ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
