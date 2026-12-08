# Changelog

## v0.3.0 (2026-12-08)

### Features
- **Analytics** (new tab): network-wide telemetry dashboard with packets received (direct, relayed, MQTT), SNR/RSSI,
  hop distribution, packet types, channel utilisation and airtime, noise floor, packet counters of your node (received,
  sent, relayed, errors, duplicates), nodes online and the most active nodes; 24 hours to 120 days
- **Past traceroutes on the map:** all traceroutes of a time range as lines between the nodes (colour = SNR, width = how
  often a segment was used), filter by target, outbound and return route of a single traceroute with SNR per hop
- **Coverage map:** hexagon grid of where your node heard other nodes, coloured by count, SNR or RSSI. Based on position
  packets heard directly (optionally all hops), no MQTT or NodeDB entries, imprecise positions and implausible timestamps
  left out, optional "fixed nodes with all packets", cell sizes 100 m to 2 km
- **Full-text search** across all messages (channels and direct messages), jumps to the message in the conversation
- **Database backup** from the UI (Settings › Maintenance): on demand or daily/weekly with retention, download and delete;
  restore with `pg_restore` (see README)

### Fixes
- The service no longer crashes when the node is unreachable on the first connection attempt
- English UI: all texts translated, correct singular ("1 packet")

### Configuration
- New: `BACKUP_DIR`. `docker-compose.yml` adds the volume `backups`; the image now contains `pg_dump` (PostgreSQL 17 client).

## v0.2.0 (2026-12-08)

### Features
- **Phone app at the same time:** TCP relay on port 4403. The Meshtastic app connects to Mesh Control instead of the node,
  both work at the same time (`RELAY_PORT`, `0` = off; local network only by default)
- **Notifications** for new direct messages and (optionally) channel messages via [ntfy](https://ntfy.sh) and browser push
- **Installable as an app** (PWA) with app icons; browser push and install need HTTPS
- **QR code** when sharing a channel, scannable with the Meshtastic app
- **Export** of messages, readings, positions and the node list as CSV or JSON (Settings › Maintenance)
- **Update notice** in the UI when a newer version is released on GitHub (`UPDATE_CHECK=false` to disable)

### Configuration
- New: `RELAY_PORT`, `PUBLIC_URL`, `UPDATE_CHECK`. `docker-compose.yml` additionally publishes port 4403.

## v0.1.0 (2026-12-07) · Pre-release

Erste öffentliche Version. / First public release.

### Deutsch

**Mesh Control** ist eine selbst gehostete Weboberfläche für Meshtastic-Nodes mit WLAN oder Ethernet. Der Server hält
rund um die Uhr die Verbindung zur Node (TCP-Port 4403), speichert alles in PostgreSQL und bietet im Browser, auch auf
dem Handy:

- **Nachrichten:** Kanäle und Direktnachrichten mit Zustellstatus und Ungelesen-Zähler
- **Nodes:** Liste mit Suche und Filtern, Vollansicht je Node mit Messwerten und Verlauf bis 120 Tage, Anfragen, Traceroute,
  Favorit/Ignorieren/Stumm
- **Karte** mit Positionen und Spuren, **Status** mit Funkverkehr, Sendezeit und Ereignissen
- **Einstellungen:** alle Werte der Node mit Risikostufen, Bestätigung bei gefährlichen Änderungen, Kontrolle nach dem
  Schreiben und Änderungsprotokoll; Kanäle anlegen, per Link importieren, teilen und entfernen
- **Mehrere Nodes:** beliebig viele speichern und per Klick wechseln, jede mit eigener Datenablage
- **Einrichtung beim ersten Start:** Sprache (Englisch/Deutsch), Passwort, Node verbinden (IP oder Suche im LAN)
- **Sicherheit:** Anmeldung mit Passwort (scrypt), standardmäßig nur aus dem LAN erreichbar; Schlüssel und Passwörter der
  Node werden nie angezeigt und nie gespeichert
- **Docker-Image** für amd64 und arm64 (Raspberry Pi): `ghcr.io/stadler0/mesh-control:0.1.0`

**Schnellstart**

```bash
git clone https://github.com/stadler0/Mesh-Control.git && cd Mesh-Control
cp .env.example .env        # POSTGRES_PASSWORD eintragen
docker compose up -d
```

Dann `http://<IP des Rechners>:8080` öffnen.

**Bekannte Grenzen**

- Eine Node nimmt per TCP nur **einen** Client an. Verbindet sich die Meshtastic-App per WLAN, wird Mesh Control
  getrennt (und umgekehrt). Die App parallel per Bluetooth oder USB nutzen.
- Die Suche im LAN (mDNS) funktioniert in Docker nur mit `network_mode: host`; sonst die IP von Hand eintragen.
- Es ist immer nur eine Node gleichzeitig verbunden.
- Getestet mit Firmware 2.8.x (Protobufs v2.8.2) an einer ESP32-S3-Node.

**Lizenz:** PolyForm Noncommercial 1.0.0: nicht-kommerzielle Nutzung und Änderung erlaubt, Quellenangabe Pflicht.
Die Meshtastic-Protobufs (GPL-3.0) sind nicht enthalten und werden beim Bauen geladen.

### English

**Mesh Control** is a self-hosted web panel for Meshtastic nodes with WiFi or Ethernet. The server keeps a permanent
connection to the node (TCP port 4403), stores everything in PostgreSQL and gives you, in any browser including phones:

- **Messages:** channels and direct messages with delivery status and unread counters
- **Nodes:** searchable list, full view per node with readings and up to 120 days of history, requests, traceroute,
  favourite/ignore/mute
- **Map** with positions and tracks, **status** with radio traffic, airtime and events
- **Settings:** every node setting with risk levels, confirmation for dangerous changes, verification after writing and a
  change log; create, import, share and remove channels
- **Multiple nodes:** save any number and switch with one click, each with its own data store
- **First-run setup:** language (English/German), password, connect node (IP or LAN search)
- **Security:** password sign-in (scrypt), LAN-only by default; node keys and passwords are never shown or stored
- **Docker image** for amd64 and arm64 (Raspberry Pi): `ghcr.io/stadler0/mesh-control:0.1.0`

**Quick start:** `cp .env.example .env`, set `POSTGRES_PASSWORD`, `docker compose up -d`, open `http://<host>:8080`.

**Known limitations:** the firmware accepts only **one** TCP client (use the phone app via Bluetooth/USB in parallel);
LAN search (mDNS) in Docker needs `network_mode: host`; one connected node at a time; tested with firmware 2.8.x
(protobufs v2.8.2) on an ESP32-S3 node.

**License:** PolyForm Noncommercial 1.0.0: noncommercial use and modification allowed, attribution required.
Meshtastic protobufs (GPL-3.0) are not included; they are downloaded at build time.
