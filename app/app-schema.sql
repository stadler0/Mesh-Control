-- Tabellen der Anwendung selbst (Schema "public"). Die Daten jeder Node liegen in einem eigenen Schema node_<hex> (siehe session.js).

-- Gespeicherte Verbindungen zu Nodes (WLAN/Ethernet, TCP-Stream-API). Höchstens eine ist aktiv.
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
CREATE UNIQUE INDEX IF NOT EXISTS app_connections_one_active ON app_connections (active) WHERE active;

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

-- Einstellungen der Oberfläche (z. B. Sprache "lang": en | de)
CREATE TABLE IF NOT EXISTS app_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
