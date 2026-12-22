-- Control Panel der Node (Seite /panel). Wird beim Start des Dienstes angewendet (idempotent), Datenbank "meshdb".

-- Alles, was das Panel ins Funknetz schickt (Texte, Datenanfragen, Traceroutes). Die Node spiegelt eigene Sendungen nicht
-- an die Bridge zurück, deshalb führen wir sie selbst. Den Zustellstatus liefern Warteschlange der Node und Routing-Quittung.
CREATE TABLE IF NOT EXISTS panel_out (
  id           BIGSERIAL PRIMARY KEY,
  time         TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind         TEXT NOT NULL DEFAULT 'text',      -- text | request | traceroute | admin
  to_num       BIGINT NOT NULL,                   -- 4294967295 = alle (Kanal)
  channel      INT NOT NULL DEFAULT 0,
  text         TEXT,
  packet_id    BIGINT,
  hop_limit    INT,
  status       TEXT NOT NULL DEFAULT 'pending',   -- pending | queued | acked | failed | unknown
  detail       TEXT,
  status_time  TIMESTAMPTZ,
  receiver     BIGINT,
  client       TEXT
);
CREATE INDEX IF NOT EXISTS panel_out_to_time ON panel_out (to_num, time);
CREATE INDEX IF NOT EXISTS panel_out_packet ON panel_out (packet_id);

-- v0.4: Antworten und Reaktionen aus dem Panel
ALTER TABLE panel_out ADD COLUMN IF NOT EXISTS reply_id BIGINT;
ALTER TABLE panel_out ADD COLUMN IF NOT EXISTS emoji    BOOLEAN;

-- v0.10.1: Wer die Quittung geschickt hat. = to_num: der Empfänger selbst (zugestellt); eigene Node: implizite Quittung, sie hat
-- nur gehört, dass ein Nachbar das Paket weitersendet; 0 = unbekannt (Sendungen vor v0.10.1 ohne gespeicherte Quittung)
ALTER TABLE panel_out ADD COLUMN IF NOT EXISTS ack_from BIGINT;

-- Bis wann ein Gespräch gelesen ist (für die Ungelesen-Zähler; gilt für alle Geräte gleich)
CREATE TABLE IF NOT EXISTS panel_read (
  conv     TEXT PRIMARY KEY,                      -- "ch:0" oder "dm:<Node-Nummer>"
  seen_at  TIMESTAMPTZ NOT NULL
);

-- v0.11: dasselbe je Benutzer (app_users.id). panel_read gilt weiter, solange ein Benutzer hier keinen eigenen Stand hat
CREATE TABLE IF NOT EXISTS panel_read_user (
  user_id  INT NOT NULL,
  conv     TEXT NOT NULL,
  seen_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, conv)
);

-- Wer hat wann welche Einstellung der Node geändert (nur Werte der freigegebenen Felder, nie Schlüssel oder Passwörter)
CREATE TABLE IF NOT EXISTS panel_audit (
  id      BIGSERIAL PRIMARY KEY,
  time    TIMESTAMPTZ NOT NULL DEFAULT now(),
  action  TEXT NOT NULL,                          -- config | node-flag | reboot | fixed-position
  target  TEXT,
  old     JSONB,
  new     JSONB,
  status  TEXT NOT NULL DEFAULT 'sent',           -- sent | verified | mismatch | failed
  detail  TEXT,
  client  TEXT
);
CREATE INDEX IF NOT EXISTS panel_audit_time ON panel_audit (time);

INSERT INTO meta (key, value) VALUES ('panel_installed', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
ON CONFLICT (key) DO NOTHING;

-- v0.9.1: Bis v0.9.0 bekam ein Traceroute nie den Vermerk "beantwortet"; die Anzeige liest "acked" ohne Vermerk jetzt als
-- "weitergegeben, keine Antwort". Alte Traceroutes mit gespeicherter Antwort des Ziels kurz nach dem Senden nachtragen.
UPDATE panel_out o SET detail = 'beantwortet'
WHERE o.kind = 'traceroute' AND o.status = 'acked' AND o.detail IS NULL
  AND EXISTS (SELECT 1 FROM traceroutes t WHERE t.target = o.to_num
              AND t.time BETWEEN o.time - interval '30 seconds' AND o.time + interval '3 minutes');
