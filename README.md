# Mesh Control

Weboberfläche für **Meshtastic®-Nodes mit WLAN oder Ethernet**. Der Server hält rund um die Uhr die Verbindung zur Node
(TCP-Schnittstelle, Port 4403), speichert alles in einer Datenbank und bietet im Browser, auch auf dem Handy:

- **Nachrichten**: Kanäle und Direktnachrichten lesen und schreiben, mit Zustellstatus und Ungelesen-Zähler
- **Nodes**: Liste mit Suche und Filtern, Vollansicht je Node mit Messwerten und Verlauf bis 120 Tage
  (Gerät, Umwelt, Luftqualität, Energie, Statistik, Signal, Nachbarn), Anfragen, Traceroute, Favorit/Ignorieren/Stumm
- **Karte**: Positionen aller Nodes mit Spur (OpenStreetMap)
- **Status**: Verbindung, Funk, Sendezeit, Funkverkehr der letzten Stunde, Ereignisse
- **Einstellungen**: alle Werte der Node (Gerät, LoRa, Kanäle, Module, Netzwerk, Sicherheit …), mit Risikostufen,
  Bestätigung bei gefährlichen Änderungen, Kontrolle nach dem Schreiben und Änderungsprotokoll. Kanäle anlegen,
  per Link importieren, teilen und entfernen
- **Verbindung**: beliebig viele Nodes speichern und per Klick wechseln; jede Node hat ihre eigene Datenablage

> Inoffizielles Projekt, nicht mit dem Meshtastic-Projekt verbunden. Meshtastic® ist eine eingetragene Marke von Meshtastic LLC.

![Nachrichten](docs/screenshots/chat.png)

<table>
  <tr>
    <td width="33%"><a href="docs/screenshots/node.png"><img src="docs/screenshots/node.png" alt="Node-Vollansicht mit Messwerten"></a><br><sub>Node mit Messwerten und Verlauf</sub></td>
    <td width="33%"><a href="docs/screenshots/map.png"><img src="docs/screenshots/map.png" alt="Karte"></a><br><sub>Karte mit Positionen und Spuren</sub></td>
    <td width="33%"><a href="docs/screenshots/nodes.png"><img src="docs/screenshots/nodes.png" alt="Node-Liste"></a><br><sub>Node-Liste mit Signal, Akku, Entfernung</sub></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/settings.png"><img src="docs/screenshots/settings.png" alt="Einstellungen"></a><br><sub>Alle Einstellungen mit Risikostufen</sub></td>
    <td><a href="docs/screenshots/status.png"><img src="docs/screenshots/status.png" alt="Status"></a><br><sub>Status: Funkverkehr, Sendezeit, Gerät</sub></td>
    <td><a href="docs/screenshots/connection.png"><img src="docs/screenshots/connection.png" alt="Verbindung"></a><br><sub>Mehrere Nodes speichern und wechseln</sub></td>
  </tr>
</table>

<sub>Screenshots mit Demo-Daten (erfundene Nodes), Oberfläche auf Englisch.</sub>

## Vergleich

Es gibt weitere selbst gehostete Weboberflächen für Meshtastic. Kurz, worin sie sich unterscheiden
(Stand Dezember 2026, laut deren Dokumentation; Korrekturen gern per Issue):

| | **Mesh Control** | [MeshMonitor](https://github.com/Yeraze/meshmonitor) | [MeshDash](https://meshdash.co.uk) |
|---|:---:|:---:|:---:|
| Verbindung per TCP (WLAN/Ethernet) | ✅ | ✅ | ✅ |
| Verbindung per USB/Seriell, Bluetooth | ❌ | ✅ (über Bridge) | ✅ |
| MQTT als Quelle | ❌ | ✅ | ✅ |
| Mehrere Nodes speichern und wechseln | ✅ | ✅ | ✅ |
| Mehrere Nodes gleichzeitig verbunden | ❌ | ✅ | ✅ |
| Nachrichten (Kanäle und Direktnachrichten) | ✅ | ✅ | ✅ |
| Karte mit Spuren | ✅ | ✅ | ✅ |
| Verlauf der Messwerte | bis 120 Tage | bis 7 Tage | bis 30 Tage |
| Messwerte von anderen Nodes anfragen (Telemetrie, Position, Node-Info …) | ✅ | ❓ | ❓ |
| Traceroute | ✅ | ✅ | ✅ |
| Einstellungen der Node bearbeiten | ✅ alle Felder | ✅ | ✅ |
| Risikostufen und Bestätigung bei gefährlichen Einstellungen | ✅ | ❓ | ❓ |
| Kontrolle nach dem Schreiben (liest die Node neu ein und vergleicht) | ✅ | ❓ | ❓ |
| Kanäle anlegen, per Link importieren und teilen | ✅ | teilweise | ❓ |
| Anmeldung | Passwort | Konten, SSO, MFA, Rollen | Passwort |
| Handy-App gleichzeitig verbinden (TCP-Weiterleitung) | ❌ | ✅ | ❌ |
| Für Handy-Bildschirme | ✅ | ✅ (PWA) | ❓ |
| Sprachen | Englisch, Deutsch | mehrere | ❓ |
| Docker-Image (amd64 und arm64) | ✅ | ✅ | ✅ |
| Datenbank | PostgreSQL | SQLite, PostgreSQL, MySQL | SQLite |
| Lizenz | PolyForm Noncommercial | BSD-3-Clause | GPL-3.0 |

✅ ja · ❌ nein · ❓ in der Dokumentation nicht gefunden

**Kurz gesagt:** Mesh Control ist auf eine Sache spezialisiert: **eine WLAN-Node vollständig und sicher aus dem
Browser zu verwalten**, mit langem Verlauf, allen Einstellungen und einer Kontrolle jeder Änderung. Wer viele
Verbindungsarten, MQTT, mehrere Benutzer oder Automatisierungen braucht, ist mit MeshMonitor oder MeshDash besser bedient.

## Schnellstart (Docker)

```bash
git clone https://github.com/stadler0/Mesh-Control.git
cd Mesh-Control
cp .env.example .env        # POSTGRES_PASSWORD eintragen
docker compose up -d
```

Docker lädt das fertige Image `ghcr.io/stadler0/mesh-control` (für amd64 und arm64, also auch Raspberry Pi 4/5).
Update: `docker compose pull && docker compose up -d`. Selbst bauen statt laden: `docker compose up -d --build`.

Dann `http://<IP des Rechners>:8080` öffnen. Die Einrichtung führt durch drei Schritte: **Sprache** (Englisch oder
Deutsch), **Passwort**, **Node verbinden** (IP-Adresse eintragen oder im Netzwerk suchen). Die IP steht in der
Meshtastic-App (Einstellungen > Netzwerk) oder im Router. Sprache und Nodes lassen sich später unter **Verbindung** ändern.

Voraussetzung an der Node: WLAN (oder Ethernet) ist eingerichtet. Die TCP-Schnittstelle auf Port 4403 ist bei WLAN-Nodes
mit der normalen Firmware immer an.

### Wichtig: nur ein TCP-Client je Node

Die Firmware nimmt per TCP nur **eine** Verbindung an. Verbindet sich die Meshtastic-App per WLAN, wird Mesh Control
getrennt (und umgekehrt). Nutze die App parallel per **Bluetooth oder USB**, oder trenne Mesh Control kurz unter
**Verbindung > Trennen**.

## Einstellungen (`.env`)

| Variable | Standard | Bedeutung |
|---|---|---|
| `POSTGRES_PASSWORD` | – | Passwort der Datenbank (Pflicht) |
| `PORT` | `8080` | Port der Oberfläche |
| `MC_VERSION` | `latest` | Version des Images, z. B. `0.1.0` |
| `ADMIN_PASSWORD` | – | Passwort der Oberfläche vorgeben (sonst beim ersten Aufruf festlegen) |
| `NODE_HOST` | – | Node beim Start verbinden (sonst in der Oberfläche) |
| `AUTH` | `true` | Anmeldung verlangen |
| `LAN_ONLY` | `true` | nur Anfragen aus privaten Netzen annehmen |
| `TRUST_PROXY` | `false` | hinter einem Reverse-Proxy: `X-Forwarded-For`/`-Proto` auswerten |
| `ENV_POLL_SECS` | `0` | Umweltwerte der eigenen Node alle N Sekunden lokal abfragen (ohne Funk) |

**Automatische Suche im LAN** (mDNS, `_meshtastic._tcp`): klappt nur, wenn der Container das Netz des Rechners sieht
(`network_mode: host`, Hinweise in `docker-compose.yml`). Ohne das trägt man die IP von Hand ein.

## Sicherheit

- Wer angemeldet ist, kann die Node **vollständig** steuern, auch WLAN-, Sicherheits- und LoRa-Einstellungen. Falsche
  Werte können die Node unerreichbar machen; der Rückweg geht dann nur per USB oder Bluetooth mit der App.
  Gefährliche Felder verlangen deshalb ein getipptes Bestätigungswort.
- Standard ist **Anmeldung an** und **nur LAN**. Für Zugriff von unterwegs besser VPN (z. B. WireGuard) als den Port
  freizugeben. Hinter einem Reverse-Proxy mit HTTPS: `TRUST_PROXY=true` und, falls von außen erreichbar, `LAN_ONLY=false`.
- Schlüssel und Passwörter der Node (Kanal-PSK, WLAN-Passwort, private Schlüssel) zeigt die Oberfläche nie an
  und sie landen nie in der Datenbank.
- Das Passwort der Oberfläche wird als scrypt-Hash gespeichert, Sitzungen nur als SHA-256-Hash des Cookies.

## Ohne Docker

Node.js ≥ 20 und PostgreSQL ≥ 14 (Datenbank mit UTF-8):

```bash
cd app && npm install --omit=dev
npm run protos     # lädt die Meshtastic-Protobufs und erzeugt mesh.json
DATABASE_URL=postgres://user:pass@localhost:5432/meshcontrol node server.js
```

## Aufbau

```
Browser ──HTTP/SSE──> app (Node.js) ──TCP 4403──> Meshtastic-Node
                        │
                        └── PostgreSQL: Schema "public" (Verbindungen, Anmeldung)
                                        Schema "node_<id>" je Node (Pakete, Nodes, Telemetrie, Positionen, Konfiguration)
```

| Datei | Aufgabe |
|---|---|
| `app/server.js` | HTTP, Anmeldung, Routen |
| `app/manager.js` | gespeicherte Verbindungen, Wechsel zwischen Nodes |
| `app/connection.js` | TCP-Verbindung zur Node (Rahmung, Heartbeat, Neuverbinden) |
| `app/session.js` | Datenablage je Node (eigenes Postgres-Schema) |
| `app/store.js` | Speichern von Paketen, Nodes, Telemetrie, Konfiguration |
| `app/core.js` | Dekodieren der Meshtastic-Protobufs, Pakete bauen |
| `app/panel.js`, `app/panel-settings.js` | API des Panels, Einstellungen aus der Protobuf-Definition |
| `app/web/panel.html` | Oberfläche (eine Datei, Vanilla-JS) |
| `app/web/i18n.js`, `app/web/i18n-en.js` | Übersetzung (Quelltexte Deutsch, Englisch per Wörterbuch) |
| `app/tools/fetch-protos.sh` | lädt die Meshtastic-Protobufs und erzeugt `app/mesh.json` (nicht im Repo) |

## Tests

Gegen eine **leere Test-Datenbank** (nie die echte):

```bash
cd app && npm install && cd ..
DATABASE_URL=postgres://user:pass@localhost:5432/meshcontrol_test bash test/run.sh
```

Startet eine simulierte Node (`test/mock-node.js`) und den Server und prüft Einstellungen (117 Prüfungen) und
Panel (214 Prüfungen: Senden, Anfragen, Einstellungen schreiben und kontrollieren, Kanäle, Karte, Verlauf, Zugriffsschutz).

## Lizenz

[PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0/), siehe `LICENSE`.

- **Erlaubt:** nutzen, verändern und weitergeben für nicht-kommerzielle Zwecke (privat, Hobby, Lernen, Forschung,
  gemeinnützige Organisationen).
- **Nicht erlaubt:** jede kommerzielle Nutzung, also damit Geld verdienen (z. B. als bezahlter Dienst, im Produkt
  oder als Auftragsarbeit). Für eine kommerzielle Lizenz bitte über GitHub anfragen.
- **Quellenangabe Pflicht:** Wer den Code oder Teile davon weitergibt (auch verändert), muss die Zeilen
  `Required Notice:` aus `LICENSE` mitgeben, also Stadler0 und dieses Repo als Quelle nennen.

Die **Meshtastic-Protobufs** sind nicht Teil dieses Repos. Sie gehören dem Meshtastic-Projekt, stehen unter GPL-3.0
und werden beim Bauen von https://github.com/meshtastic/protobufs geladen. Verwendete Bibliotheken: Leaflet (BSD-2),
protobufjs (BSD-3), pg (MIT), multicast-dns (MIT).

---

### English (short)

Self-hosted web panel for Meshtastic nodes with WiFi/Ethernet. Keeps a permanent TCP connection (port 4403),
stores everything in PostgreSQL and gives you chat, node list with telemetry history, map, status and **every**
device setting in the browser. Switch between any number of saved nodes. `cp .env.example .env`, set
`POSTGRES_PASSWORD`, `docker compose up -d`, open `http://<host>:8080`, set a password, add your node's IP.
Note: the firmware accepts only one TCP client, so use the phone app via Bluetooth/USB in parallel.
On first start a setup dialog asks for the language (English or German), a password and your node's address.
Screenshots and a comparison with MeshMonitor and MeshDash are at the top of this page.

**License:** PolyForm Noncommercial 1.0.0. Personal and other noncommercial use and modification are allowed;
commercial use is not. Anyone passing the code on must keep the `Required Notice:` lines (credit to Stadler0 and
this repository). Meshtastic protobufs (GPL-3.0) are not included; they are downloaded at build time.
