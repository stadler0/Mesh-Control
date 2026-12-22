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

-- v0.11: mehrere Benutzer mit Rolle, Rechte je Node (users.js). must_change = Einmal-Passwort vom Admin, muss geändert werden.
-- app_auth bleibt nur als Stand von vor dem Update liegen (falls man auf eine ältere Version zurückgeht).
CREATE TABLE IF NOT EXISTS app_users (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  pw_hash       TEXT NOT NULL,
  weak          BOOLEAN NOT NULL DEFAULT false,
  must_change   BOOLEAN NOT NULL DEFAULT false,
  totp_secret   TEXT,
  totp_pending  TEXT,
  totp_last     BIGINT NOT NULL DEFAULT 0,
  disabled      BOOLEAN NOT NULL DEFAULT false,
  max_level     TEXT NOT NULL DEFAULT 'manage' CHECK (max_level IN ('read', 'send', 'manage')), -- Obergrenze über alle Nodes
  own_only      BOOLEAN NOT NULL DEFAULT false,   -- sieht nur eigene und ausdrücklich freigegebene Nodes
  lang          TEXT,
  created       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login    TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS app_users_name ON app_users (lower(name));
ALTER TABLE app_sessions ADD COLUMN IF NOT EXISTS user_id INT REFERENCES app_users(id) ON DELETE CASCADE;
ALTER TABLE app_recovery ADD COLUMN IF NOT EXISTS user_id INT REFERENCES app_users(id) ON DELETE CASCADE;
-- Der bisherige einzige Zugang wird einmalig zum ersten Admin; Sitzungen und Wiederherstellungscodes bleiben gültig
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'users_migrated') THEN
    IF NOT EXISTS (SELECT 1 FROM app_users) THEN
      INSERT INTO app_users (id, name, role, pw_hash, weak, totp_secret, totp_last)
        SELECT 1, 'admin', 'admin', pw_hash, weak, totp_secret, totp_last FROM app_auth WHERE id = 1;
      PERFORM setval(pg_get_serial_sequence('app_users', 'id'), 1) FROM app_users WHERE id = 1;
      UPDATE app_sessions SET user_id = 1 WHERE user_id IS NULL AND EXISTS (SELECT 1 FROM app_users WHERE id = 1);
      UPDATE app_recovery SET user_id = 1 WHERE user_id IS NULL AND EXISTS (SELECT 1 FROM app_users WHERE id = 1);
    END IF;
    INSERT INTO app_settings (key, value) VALUES ('users_migrated', '1');
  END IF;
END $$;

-- Was Benutzer ohne Admin-Rolle mit einer Node dürfen, und wem sie gehört (ohne Zeile: read, kein Besitzer)
CREATE TABLE IF NOT EXISTS app_node_access (
  node_num      BIGINT PRIMARY KEY,
  level         TEXT NOT NULL DEFAULT 'read' CHECK (level IN ('none', 'read', 'send', 'manage')),
  owner_id      INT REFERENCES app_users(id) ON DELETE SET NULL,
  owner_manage  BOOLEAN NOT NULL DEFAULT true      -- Besitzer darf auch die Einstellungen der Node ändern
);
-- Ausnahmen für einzelne Benutzer (gehen dem Besitzer und der Stufe der Node vor)
CREATE TABLE IF NOT EXISTS app_node_user (
  node_num  BIGINT NOT NULL,
  user_id   INT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  level     TEXT NOT NULL CHECK (level IN ('none', 'read', 'send', 'manage')),
  PRIMARY KEY (node_num, user_id)
);
