-- Tabellen der Anwendung selbst (Schema "public"). Die Daten jeder Node liegen in einem eigenen Schema node_<hex> (siehe session.js).

-- Gespeicherte Verbindungen zu Nodes (WLAN/Ethernet per TCP-Stream-API, seit v0.9 auch USB/Seriell). Seit v0.6 können mehrere gleichzeitig aktiv sein.
CREATE TABLE IF NOT EXISTS app_connections (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  host        TEXT NOT NULL,
  port        INT NOT NULL DEFAULT 4403,
  active      BOOLEAN NOT NULL DEFAULT false,
  node_num    BIGINT,          -- zuletzt gesehene Node hinter dieser Adresse
  node_name   TEXT,
  last_seen   TIMESTAMPTZ,
  created     TIMESTAMPTZ NOT NULL DEFAULT now()
);
DROP INDEX IF EXISTS app_connections_one_active;
-- v0.9: Verbindungsart. tcp: host + port; serial: host = Gerätepfad (/dev/ttyACM0, COM3), port = Baudrate
ALTER TABLE app_connections ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'tcp';

-- Anmeldung: ein Administrator (Passwort als scrypt-Hash), Sitzungen als zufällige Token (nur der SHA-256-Hash wird gespeichert)
CREATE TABLE IF NOT EXISTS app_auth (
  id          INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  pw_hash     TEXT NOT NULL,
  changed     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash  TEXT PRIMARY KEY,
  created     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used   TIMESTAMPTZ NOT NULL DEFAULT now(),
  client      TEXT
);
-- v0.10: Passwortregel und Zwei-Faktor-Anmeldung (TOTP). weak = Passwort entspricht nicht der Regel (erkannt bei der
-- Anmeldung) und muss geändert werden; totp_secret gesetzt = Zwei-Faktor an; totp_pending = Schlüssel während der
-- Einrichtung (noch nicht bestätigt); totp_last = zuletzt verbrauchter Zeitschritt (gegen doppelte Verwendung eines Codes)
ALTER TABLE app_auth ADD COLUMN IF NOT EXISTS weak BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE app_auth ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE app_auth ADD COLUMN IF NOT EXISTS totp_pending TEXT;
ALTER TABLE app_auth ADD COLUMN IF NOT EXISTS totp_last BIGINT NOT NULL DEFAULT 0;
-- Wiederherstellungscodes (nur SHA-256-Hash), je Code einmal verwendbar
CREATE TABLE IF NOT EXISTS app_recovery (
  code_hash   TEXT PRIMARY KEY,
  created     TIMESTAMPTZ NOT NULL DEFAULT now(),
  used        TIMESTAMPTZ
);

-- Einstellungen der Oberfläche (z. B. Sprache "lang": en | de)
CREATE TABLE IF NOT EXISTS app_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
