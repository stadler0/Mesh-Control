<p align="center"><img src="app/web/icons/icon.svg" alt="Mesh Control logo" width="112"></p>

# Mesh Control

Self-hosted web panel for **Meshtastic® nodes over WiFi, Ethernet or USB**. The server keeps a permanent connection to
your node (TCP interface on port 4403, or the serial port for nodes without WiFi such as RAK, T-Echo or T1000-E), stores
everything in a database and gives you, in any browser including phones:

- **Messages**: read and write on channels and direct messages, with delivery status, unread counters, full-text
  search, **replies and emoji reactions**, **@mentions** (suggestions while typing, highlighted, per channel: notify on all
  messages, on mention only or never), markers for messages via MQTT or UDP and for **signed** messages (XEdDSA, firmware
  2.8), and per-message details (receive time to the millisecond, relaying node, hops)
- **Nodes**: searchable list with filters, full view per node with readings and up to 120 days of history
  (device, environment, air quality, power, statistics, signal, neighbours), GPS history, requests, traceroute,
  favourite/ignore/mute; nodes that are **not reachable** (not heard for a set time, or the last message to them failed)
  and nodes that are **not messageable** (routers, sensors) are marked in the list, the full view and on the map;
  infrastructure nodes on older firmware that does not send this flag are marked **probably unattended**; your own
  **notes** per node, **name history**, **status messages** and **mesh beacons** (firmware 2.8), **aircraft** marked by
  altitude, filter by transport (radio, MQTT, UDP), **hide** or **delete** nodes (optionally also from the node's NodeDB,
  or automatically after a set time without being heard); positions at 0,0 ("Null Island") are ignored
- **Map**: positions of all nodes with tracks, a **network graph** (who hears whom, from neighbour info, directly heard
  packets and traceroutes, with the key nodes that hold the mesh together), past traceroutes as lines between the nodes
  (SNR per hop), a **coverage map** (hexagons showing where your node heard others and how well) and **waypoints** (view, create, edit,
  delete), your own **planning marks** (never sent), a **distance tool** and a **planner** (line of sight with terrain
  profile and Fresnel zone, link budget, estimated coverage around a site), on OpenStreetMap
- **Alerts** via ntfy/push: node not heard for a while, low battery, voltage dropping over days (solar), new node,
  high airtime
- **Automation**: automatic replies to keywords (e.g. `ping` → `pong · direct · SNR 6.5 dB`) in direct messages and
  chosen channels, and scheduled messages at a set time and weekdays
- **Analytics**: network-wide telemetry dashboard: packets (direct, relayed, MQTT), SNR/RSSI, hop distribution, packet
  types, channel utilisation and airtime, noise floor, packet counters of your node, most active nodes. **Reports**: solar
  charging per day (days without a full charge, voltage trend), reachability of each node, coverage and problem nodes,
  optionally sent weekly or daily via ntfy/push. **Radio weather**: propagation conditions from weather data (own sensor,
  sensors of other nodes, [Open-Meteo](https://open-meteo.com) with height profile and forecast): refractivity
  gradient, ducting/temperature inversion, compared with what your node actually received (directly heard nodes, SNR
  deviation, farthest node)
- **Status**: connection, radio, airtime, radio traffic of the last hour, events. **Device log**: collects the syslog of
  your radios (WiFi/Ethernet nodes) for troubleshooting without a USB cable, live, with filters and search; for nodes on
  USB the log can come along the connection itself
- **Settings**: every node setting (device, LoRa, channels, modules, network, security …) as a tidy overview per section,
  with rarely needed fields folded away, a one-line explanation where a field is not obvious and links to the
  [wiki](https://github.com/stadler0/Mesh-Control/wiki); risk levels, confirmation for dangerous changes, verification after
  writing and a change log. Create channels, import them from a link, share
  and remove them
- **Remote admin** (own menu): a saved list of the nodes you manage; read and change their settings over the radio
  (admin key, PKI), reboot them, set favourites
- **Multiple nodes at the same time**: connect several nodes at once (default up to 8), switch the view in the header;
  each node has its own data store. Alerts, reports, automatic replies and metrics cover all connected nodes
- **Team view:** one switch shows map, coverage and node list of all your nodes together, each node once, with who heard it
  and how well; the *Team* page shows battery, charging, uptime and channel use of every node you run
- **Several users with permissions per node** (own menu *Permissions*): admins and users with their own password and
  two-factor sign-in; per node choose what users may do (not visible, read only, send messages, change settings), assign
  an owner, add exceptions for single users. Messages and the change log show who did it
- **Phone app at the same time**: the Meshtastic app connects to Mesh Control instead of the node (TCP relay), several
  apps at once, each with only its own answers and the messages it missed while away, and a rate limit so no app can
  overload the node
- **Nodes on your phone (companion app)**: a node connected to your phone via Bluetooth shows up in Mesh Control like a
  USB node, even on the road. Pair the phone with a QR code; each phone may only bring the nodes you approved, and
  messages sent from the panel show up in the app as your own (and the other way round)
- **Prometheus metrics** at `/metrics` for Grafana (with a token)
- **Notifications** for new messages via [ntfy](https://ntfy.sh) and browser push
- **Installable as an app** (PWA), **CSV/JSON export** of messages (filtered by conversation, sender, text and dates), readings, positions and nodes, QR codes for channels
- **Database backup** from the UI: on demand or on a schedule (daily/weekly) with retention, download as a file
- **Node configuration backup**: save all node settings as a file, compare a file with the node and restore selected
  sections (WiFi credentials, private keys and passwords never go into the file)
- **Data retention**: choose how long messages, packets, readings and positions are kept

> Unofficial project, not affiliated with or endorsed by the [Meshtastic](https://meshtastic.org) project.
>
> Meshtastic® is a registered trademark of Meshtastic LLC. Meshtastic software components are released under various licenses, see GitHub for details. No warranty is provided - use at your own risk.

![Messages](docs/screenshots/chat.png)

<table>
  <tr>
    <td width="33%"><a href="docs/screenshots/node.png"><img src="docs/screenshots/node.png" alt="Node full view with readings"></a><br><sub>Node with readings and history</sub></td>
    <td width="33%"><a href="docs/screenshots/map.png"><img src="docs/screenshots/map.png" alt="Map"></a><br><sub>Map with positions and tracks</sub></td>
    <td width="33%"><a href="docs/screenshots/nodes.png"><img src="docs/screenshots/nodes.png" alt="Node list"></a><br><sub>Node list with signal, battery, distance</sub></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/settings.png"><img src="docs/screenshots/settings.png" alt="Settings"></a><br><sub>All settings with risk levels</sub></td>
    <td><a href="docs/screenshots/status.png"><img src="docs/screenshots/status.png" alt="Status"></a><br><sub>Status: radio traffic, airtime, device</sub></td>
    <td><a href="docs/screenshots/connection.png"><img src="docs/screenshots/connection.png" alt="Connection"></a><br><sub>Several nodes at once, over WiFi or USB</sub></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/analytics.png"><img src="docs/screenshots/analytics.png" alt="Analytics"></a><br><sub>Analytics: telemetry of the whole mesh</sub></td>
    <td><a href="docs/screenshots/traceroutes.png"><img src="docs/screenshots/traceroutes.png" alt="Traceroutes on the map"></a><br><sub>Past traceroutes on the map (colour = SNR)</sub></td>
    <td><a href="docs/screenshots/coverage.png"><img src="docs/screenshots/coverage.png" alt="Coverage map"></a><br><sub>Coverage map: where your node hears others</sub></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/planner.png"><img src="docs/screenshots/planner.png" alt="Planner"></a><br><sub>Planner: line of sight and link budget</sub></td>
    <td><a href="docs/screenshots/alerts.png"><img src="docs/screenshots/alerts.png" alt="Alerts"></a><br><sub>Alerts via ntfy or push</sub></td>
    <td><a href="docs/screenshots/devicelog.png"><img src="docs/screenshots/devicelog.png" alt="Device log"></a><br><sub>Device log, also from nodes on USB</sub></td>
  </tr>
</table>

<sub>Screenshots with demo data (fictional nodes, places and terrain).</sub>

## Comparison

There are other self-hosted web interfaces for Meshtastic. In short, how they differ
(as of 12 December 2026, based on their documentation; corrections welcome as an issue):

| | **Mesh Control** | [MeshMonitor](https://github.com/Yeraze/meshmonitor) | [MeshDash](https://meshdash.co.uk) |
|---|:---:|:---:|:---:|
| Connection via TCP (WiFi/Ethernet) | ✅ | ✅ | ✅ |
| Connection via USB/serial | ✅ | ✅ (via bridge) | ✅ |
| Connection via Bluetooth | ❌ | ✅ (via bridge) | ✅ (experimental) |
| MQTT as a source | ❌ | ✅ | ✅ |
| Save and switch between multiple nodes | ✅ | ✅ | ✅ |
| Multiple nodes connected at the same time | ✅ | ✅ | ✅ |
| Messages (channels and direct messages) | ✅ | ✅ | ✅ |
| Map with tracks | ✅ | ✅ | ✅ |
| Past traceroutes on the map | ✅ | ✅ | ✅ |
| Coverage map (where your node hears others) | ✅ hexagons | ✅ grid | ❓ |
| Network-wide telemetry dashboard | ✅ | partly (favourites) | partly (network averages) |
| Network graph (who hears whom) | ✅ | ✅ | ✅ |
| Automatic replies, scheduled messages | ✅ | ✅ | ✅ |
| Solar/battery report per node | ✅ | ✅ | ❓ |
| Prometheus metrics (Grafana) | ✅ | ❓ | ❓ |
| Collect the radios' syslog | ✅ | ❓ | ❓ |
| Propagation conditions from weather data | ✅ | ❓ | ❓ |
| Line-of-sight and link budget planner | ✅ | ✅ | ❓ |
| Full-text search in messages | ✅ | ✅ | ❓ |
| Telemetry history in charts | up to 120 days | up to 7 days | up to 30 days |
| Request data from other nodes (telemetry, position, node info …) | ✅ | ❓ | ❓ |
| Traceroute | ✅ | ✅ | ✅ |
| Edit node settings | ✅ all fields | ✅ | ✅ |
| Risk levels and confirmation for dangerous settings | ✅ | ❓ | ❓ |
| Verification after writing (re-reads the node and compares) | ✅ | ❓ | ❓ |
| Create channels, import from link, share | ✅ | partly | ❓ |
| Sign-in | accounts, roles, TOTP | accounts, SSO, roles | password, TOTP |
| Phone app connected at the same time (TCP relay) | ✅ | ✅ | ❓ |
| Notifications for new messages | ✅ ntfy, push | ✅ push, Apprise | ❓ |
| Mobile-friendly, installable (PWA) | ✅ | ✅ | ❓ |
| Data export (CSV/JSON) | ✅ | ❓ | ❓ |
| Database backup from the UI (scheduled) | ✅ | ✅ | ❓ |
| Languages | English, German | several (Weblate) | ❓ |
| Docker image (amd64 and arm64) | ✅ | ✅ | ✅ |
| Database | PostgreSQL | SQLite, PostgreSQL, MySQL | SQLite |
| License | GPL-3.0 | BSD-3-Clause | GPL-3.0 |

✅ yes · ❌ no · ❓ not found in their documentation

**In short:** Mesh Control focuses on one thing: **managing your nodes (WiFi or USB) completely and safely from the
browser**, with long history, every setting and a verification of each change. If you need Bluetooth, MQTT or multiple
users, MeshMonitor or MeshDash will suit you better.

## Quick start (Docker)

```bash
git clone https://github.com/stadler0/Mesh-Control.git
cd Mesh-Control
cp .env.example .env        # set POSTGRES_PASSWORD
docker compose up -d
```

Docker pulls the ready-made image `ghcr.io/stadler0/mesh-control` (amd64 and arm64, so Raspberry Pi 4/5 works too).
Update: `docker compose pull && docker compose up -d`. Build it yourself instead: `docker compose up -d --build`.

Then open `http://<host>:8080`. A setup dialog guides you through three steps: **language** (English or German),
**password**, **connect node** (enter the IP address, search the network, or pick a USB device). The node's IP is shown in the Meshtastic
app (Settings > Network) or in your router. Nodes can be changed later under **Connection**, language and password there or under **Settings › Interface & access**.

Requirement on the node: WiFi (or Ethernet) is set up. The TCP interface on port 4403 is always on for WiFi nodes
running the standard firmware. Nodes without WiFi are connected by USB, see below.

### Nodes on USB

Plug the node into the machine running Mesh Control and choose **USB** when adding it under **Connection**. In Docker the
device must be passed through first: find its fixed name with `ls /dev/serial/by-id/` and add it under `devices:` in
`docker-compose.yml` (example there), then `docker compose up -d`. Docker Desktop on Windows and macOS cannot pass USB
devices through; run Mesh Control without Docker there.

If the node does not answer, turn on **Security › Serial console** on the node (some devices have it off). The phone app
relay, alerts and everything else work for USB nodes as well. Details, Proxmox LXC and tested devices:
[wiki › USB connection](https://github.com/stadler0/Mesh-Control/wiki/USB-connection).

### Using the Meshtastic phone app at the same time

The firmware accepts only **one** TCP connection, and that is Mesh Control. So in the Meshtastic app, connect via WiFi to
**the machine running Mesh Control** (port 4403) instead of the node: Mesh Control relays everything in both directions and
both work at the same time. Alternatively use the app via Bluetooth or USB.

The relay has no password, just like the node's own TCP interface, so it only accepts private networks (also with
`LAN_ONLY=false`). Never forward its port on your router. Disable it with `RELAY_PORT=0`.

Several apps can use the relay at once (up to 4 on the main port). Each app only gets the answers to its own requests
(acknowledgements, traceroutes, its configuration), and texts sent by one app or by the panel are shown in the other
apps too. An app that was away gets the texts it missed (up to 24 hours, at most 100) after it reconnects. On the main
port the IP address identifies the app; to give each app its own history, set `RELAY_EXTRA_PORTS` (e.g. `4404,4405`,
one app per port) and publish those ports in `docker-compose.yml`.

To protect the node, the relay limits what the apps send, shared by all apps (like the firmware's own limits): text at
most every 2 s (faster ones are held back briefly and then sent), traceroute every 30 s, position and telemetry every
10 s (faster ones are refused with `RATE_LIMIT_EXCEEDED`, as the firmware does). Requests to your own node are not
limited. Turn it off with `RELAY_RATE_LIMIT=false`.

### Nodes on your phone (companion app)

A node connected to your phone via Bluetooth (for example the one you carry with you) can feed Mesh Control through the
**Mesh Control companion app** for Android, a modified Meshtastic app. The app forwards everything the node hears over
an encrypted WebSocket connection; for Mesh Control it is a connection like WiFi or USB, with its own data store per node.

- **Requirement:** Mesh Control reachable over **HTTPS** (public mode, see [Security](#security), with `PUBLIC_URL`) or
  through a VPN with HTTPS. Android refuses unencrypted connections.
- **Pairing:** *Connection › Add node › Phone*, enter a name, save, scan the QR code with the phone's camera. The code
  is shown only once; *New pairing code* in the list replaces it (the old one stops working at once).
- **Approval per node:** the first node that comes in through a phone is approved automatically. Any other node waits
  for approval under *Saved nodes* (you also get an alert by ntfy/push), so a passed-on code cannot feed data under
  arbitrary node numbers.
- **Permissions:** *only receive data* (default), *send messages*, or *send and change node settings*. The owner of the
  phone sets in the app what Mesh Control may do with the node. The setting in Mesh Control additionally limits what the
  panel sends through that phone. The lower one applies. If something is not allowed, the panel says which side blocks it.
  Admin messages only go to the phone's own node. Messages sent from the panel appear in the app as your own, and messages
  sent in the app appear in the panel.
- While the phone has no network, the app keeps up to 2,000 packets and delivers them later. The server
  confirms what it received, unconfirmed packets are sent again. Phones do not count
  towards `MAX_CONNECTIONS`; they have their own limit `COMPANION_MAX` (default 20).
- App and server compare their versions when connecting; an app that is too old is told to update. The interface is
  described in [docs/companion-protocol.md](docs/companion-protocol.md).
- The companion app is not published yet; it is being tested.

Details: [Companion app](https://github.com/stadler0/Mesh-Control/wiki/Companion-app) in the wiki.

### Several nodes at the same time

Under **Connection** you can connect more than one node (WiFi and USB mixed); each keeps its own connection and data store. With two or
more, the node name in the header becomes a switch. One node is the **main node** (star): the phone app relay and
scheduled messages use it. Alerts, reports, automatic replies (answered by the node that received the message) and
`/metrics` (label `receiver`) cover all connected nodes.

### Device log (syslog)

ESP32 nodes with WiFi or Ethernet can send their log over UDP. Under **Status › Device log**, Mesh Control shows the
address to enter in the node's **Settings › Network › Syslog server** (e.g. `192.168.1.20:5514`). Lines are kept for 7
days by default (at most 200,000), only accepted from the local network with `LAN_ONLY`, and assigned to the saved node
with the same address.

Nodes without WiFi can send their log along the connection instead: turn on **Security › Debug log over the connection**
on the node. It then shows up in the same view as a source "via the connection" (directly connected nodes only, not
through a relay).

### Radio weather

**Analytics › Radio weather** estimates how far radio waves travel from the layering of the air (refractivity gradient;
normal is about −40 N/km, below −79 more range, below −157 ducting is possible). Ground values come from your own
sensor or sensors of nearby nodes; the height profile and a 36-hour forecast come from Open-Meteo (always
on; only the rounded position is sent, at most every 30 minutes; free API without a key, commercial access with
one). The page compares the weather with what your node actually received each hour.

### Prometheus and Grafana

Set `METRICS_TOKEN` in `.env` to a long random string. Mesh Control then serves metrics at `/metrics` (connection, nodes
known/online/direct, packets, channel utilisation, airtime and noise floor of your node, and per node heard in the last
24 hours: battery, voltage, SNR, RSSI, hops, seconds since last heard). Prometheus sends the token as a bearer token:

```yaml
scrape_configs:
  - job_name: mesh-control
    authorization:
      credentials: <METRICS_TOKEN>
    static_configs:
      - targets: ['mesh-control-host:8080']
```

`LAN_ONLY` applies here too. Without `METRICS_TOKEN` the endpoint is off.

### Notifications and app install

- **ntfy** works everywhere: enter server and topic under **Settings › Notifications** and subscribe to the same topic in
  the [ntfy app](https://ntfy.sh). On the public ntfy.sh server anyone who knows the topic name can read it, so pick a
  hard-to-guess name or run your own server.
- **Browser push** and **installing as an app** require HTTPS (a browser rule, except for `localhost`). Put Mesh Control
  behind a reverse proxy with a certificate, set `TRUST_PROXY=true` and `PUBLIC_URL=https://…`.

### Coverage map

**Map > Coverage** draws a hexagon grid over the places where other nodes were when your node heard their position
packets, coloured by the number of measurements or by average SNR/RSSI. Location and signal come from the same packet,
so mobile nodes (trackers, cars, hikers) are shown correctly. By default only packets heard **directly** (0 hops) count,
because for relayed packets the SNR describes the last relay, not the sender. MQTT and NodeDB entries never count,
positions coarser than the cell size and positions with an implausible timestamp are left out. Cells with fewer than 3
measurements are drawn pale. Optionally, nodes that never move can contribute all their other packets as well. Tip: drive
or walk around with a tracker that sends its position often.

### Planner

**Map > Planner** estimates links before you climb a roof: set point A (default: your node) and point B on the map. The
path view shows the terrain profile with line of sight and first Fresnel zone (earth curvature k = 4/3), free-space and
diffraction loss and the margin above the sensitivity of your preset. *Coverage around A* draws a fan within 5 to 40 km;
the measured coverage hexagons can be shown underneath. Elevation data comes from the
[Open-Meteo elevation API](https://open-meteo.com/en/docs/elevation-api) (about 90 m grid) and is only requested when you
calculate, with nothing but the coordinates of the path. Open-Meteo allows about 600 points per minute and 5000 per hour,
so Mesh Control paces the requests and shows the progress; a 5 km coverage needs about 700 points, areas already loaded
cost nothing again (until Mesh Control restarts). `ELEVATION_URL=off` turns it off. Trees and buildings are not in
the model, so treat the result as an upper bound.

### Remote admin

The **Remote admin** menu reads and changes the settings of other nodes over the radio, like the Meshtastic app. Keep
your own devices in its list and open them with one click (or use *Remote admin* in a node's full view). The target node needs firmware 2.5+ and the public key of your node
in *Security › Admin keys*. Sections are loaded one by one to save airtime; changes use the session key from the node's
last reply (fetched again when expired) and are checked by reading the section back. Details in the
[wiki](https://github.com/stadler0/Mesh-Control/wiki/Remote-admin).

### Database backup and restore

**Status › Maintenance › Database backup** creates a backup of the whole database with `pg_dump` (included in the
image), on demand or automatically every day or week at a set hour, keeping the last N automatic backups. Backups are
stored in the Docker volume `backups` (`/data/backups` in the container) and can be downloaded from the UI. A backup
contains your messages, the password hashes and the secrets of the two-factor sign-in, so store it safely.

Restoring replaces all current data and is therefore only possible on the server, in the folder with `docker-compose.yml`:

```bash
docker compose cp app:/data/backups/mesh-control-auto-20261208-030000.dump ./restore.dump   # or use a downloaded file
docker compose stop app
docker compose exec -T db pg_restore -U meshcontrol -d meshcontrol --clean --if-exists --no-owner < restore.dump
docker compose start app
```

A backup from an older version can be restored as well; the app updates it at the next start. `pg_restore` may then report
that a schema `node_…` already exists, which is harmless. Users created since that backup are kept, and everyone has to
sign in again.

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `POSTGRES_PASSWORD` | – | Database password (required) |
| `PORT` | `8080` | Port of the web UI |
| `MC_VERSION` | `latest` | Image version, e.g. `0.6.1` |
| `TZ` | `UTC` | Time zone of the server, e.g. `Europe/Berlin` |
| `ADMIN_PASSWORD` | – | Preset the UI password (otherwise set it on first visit); must meet the password rule |
| `NODE_HOST` | – | Connect this node on start (otherwise add it in the UI) |
| `NODE_SERIAL` | – | The same for a node on USB, e.g. `/dev/ttyACM0` (`NODE_BAUD` optional, default `115200`) |
| `AUTH` | `true` | Require sign-in |
| `LAN_ONLY` | `true` | Accept requests from private networks only. `false` = public mode: HTTPS, two-factor sign-in and `AUTH=true` required |
| `TRUST_PROXY` | `false` | Behind a reverse proxy: use `X-Forwarded-For`/`-Proto` (the entry added by your proxy, i.e. the last one) |
| `ALLOWED_HOSTS` | – | With `LAN_ONLY`: other host names the UI may be opened under, e.g. `mesh.example.org,*.home.example.org` (IP addresses, names without a dot and `.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.box` always work) |
| `ENV_POLL_SECS` | `0` | Query the own node's environment readings locally every N seconds (no radio) |
| `RELAY_PORT` | `4403` | Relay for the Meshtastic phone app (`0` = off) |
| `PUBLIC_URL` | – | Public address, e.g. `https://mesh.example.org` (links in notifications) |
| `UPDATE_CHECK` | `true` | Check GitHub for new versions every 12 hours (sends no data about your installation) |
| `BACKUP_DIR` | `/data/backups` | Folder for database backups; only needed without Docker (in Docker it is the volume `backups`) |
| `ALERT_CHECK_SECS` | `300` | How often alerts are checked (seconds); alert rules themselves are set in the UI |
| `RELAY_EXTRA_PORTS` | (empty) | Extra relay ports, one app each with its own history (e.g. `4404,4405`) |
| `RELAY_RATE_LIMIT` | `true` | Rate limit for apps using the relay (`false` = off) |
| `METRICS_TOKEN` | – | Enables `/metrics` for Prometheus; requests need `Authorization: Bearer <token>` |
| `MAX_CONNECTIONS` | `8` | Most nodes connected at the same time (WiFi and USB) |
| `COMPANION_MAX` | `20` | Most phones (companion app) connected at the same time |
| `SYSLOG_PORT` | `5514` | UDP port for the radios' syslog (`0` = off); publish it as `5514:5514/udp` |
| `ELEVATION_URL` | Open-Meteo | Elevation data for the planner (`off` = planner off) |
| `OPEN_METEO_URL` | – | Other Open-Meteo endpoint (e.g. a self-hosted one); the API key is set in the UI |

**Network search** (mDNS, `_meshtastic._tcp`) only works if the container sees the host network
(`network_mode: host`, see the notes in `docker-compose.yml`). Otherwise enter the IP by hand.

## Security

- **Admins** can **fully** control all nodes, including WiFi, security and LoRa settings. **Users** can only do what is set
  per node under *Permissions*; every request is checked on the server. New nodes start as *read only* for users, and
  whoever may read a node also sees its **direct messages**. Set a node to *not visible*, or limit a user to their own
  nodes, if that is not what you want. Whoever runs the server can read everything in the database.
- Automation, the relay for the phone app, alerts, backups and connections are for admins only. The relay port itself
  has no sign-in: any device in the LAN can use the main node through it (`RELAY_PORT=0` turns it off).
- Wrong settings can make the node unreachable; recovery then only works via USB or Bluetooth with the app. Dangerous
  fields therefore require a typed confirmation word.
- Defaults are **sign-in on** and **LAN only**. For remote access a VPN (e.g. WireGuard) is better than opening the port.
- **Public mode** (`LAN_ONLY=false`, reachable from the internet) enforces: `AUTH=true` (the server refuses to start
  otherwise), **HTTPS** through a reverse proxy with `TRUST_PROXY=true` (plain HTTP only directly from the LAN) and
  **two-factor sign-in** (TOTP). After the first sign-in the panel stays locked until two-factor is set up. The first
  password can only be set directly from the LAN or with `ADMIN_PASSWORD`. Relay and syslog stay LAN-only.
- **Password rule:** at least 10 characters with lower- and upper-case letters, a digit and a special character. Older
  passwords that do not meet it must be changed at the next sign-in.
- **Two-factor sign-in** (optional in LAN mode, required in public mode): set it up under **Settings › Interface &
  access** with any authenticator app (Aegis, 2FAS, Google Authenticator, 1Password …). You get 10 one-time recovery
  codes; store them safely. Each code from the app works only once.
- With `LAN_ONLY`, the UI only answers under IP addresses and local host names. This stops web pages from reaching it
  through the browser of someone in your network (DNS rebinding). Use `ALLOWED_HOSTS` for your own names.
- Failed sign-ins and wrong codes are slowed down per address (10 in 15 minutes) and overall (100 in 15 minutes).
- Set `ADMIN_PASSWORD` if the panel is reachable by others before you have opened it the first time: until a password
  exists, whoever opens it first sets it.
- Node keys and passwords (channel PSK, WiFi password, private keys) are never shown in the UI and never stored in the
  database.
- The UI password is stored as a scrypt hash, sessions, recovery codes and phone pairing codes only as SHA-256 hashes.
- Phones (companion app) sign in with their own pairing code over the same HTTPS connection; each phone may only feed
  the nodes you approved.

Please report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## Without Docker

Node.js ≥ 20 and PostgreSQL ≥ 14 (database with UTF-8 encoding). For backups from the UI, `pg_dump` must be installed
in at least the version of the database server (or set `PG_DUMP` to its path) and `BACKUP_DIR` must be writable:

```bash
cd app && npm install --omit=dev
npm run protos     # downloads the Meshtastic protobufs and generates mesh.json
DATABASE_URL=postgres://user:pass@localhost:5432/meshcontrol node server.js
```

## Architecture

```
Browser ──HTTP/SSE──> app (Node.js) ──TCP 4403 or USB──> Meshtastic node
                        │
                        └── PostgreSQL: schema "public" (connections, sign-in)
                                        schema "node_<id>" per node (packets, nodes, telemetry, positions, config)
```

| File | Purpose |
|---|---|
| `app/server.js` | HTTP, sign-in, routes |
| `app/users.js` | users, roles, permissions per node |
| `app/manager.js` | saved connections, several nodes connected at once, main node |
| `app/syslog.js` | receiving and storing the radios' syslog (UDP) |
| `app/weather.js` | radio weather: refractivity from sensors and Open-Meteo, comparison with reception |
| `app/connection.js` | connection to the node (framing, heartbeat, reconnect) |
| `app/transport.js` | connection types: TCP and USB/serial (`@serialport`), list of USB devices |
| `app/session.js` | data store per node (own Postgres schema) |
| `app/store.js` | storing packets, nodes, telemetry, configuration |
| `app/core.js` | decoding Meshtastic protobufs, building packets |
| `app/panel.js`, `app/panel-settings.js` | panel API, settings generated from the protobuf definition |
| `app/web/panel.html` | web UI (single file, vanilla JS) |
| `app/web/i18n.js`, `app/web/i18n-en.js` | translation (German source texts, English via dictionary) |
| `app/relay.js` | TCP relay for the Meshtastic phone app |
| `app/notify.js`, `app/web/sw.js` | notifications (ntfy, web push), service worker |
| `app/updates.js` | check for new versions on GitHub |
| `app/insights.js` | analytics dashboard, reports, network graph, traceroutes and coverage for the map, message search |
| `app/alerts.js` | alert rules (checked every few minutes) |
| `app/automation.js` | automatic replies and scheduled messages |
| `app/reports.js` | weekly/daily report via notifications |
| `app/metrics.js` | Prometheus metrics (`/metrics`) |
| `app/backup.js` | database backups with pg_dump, schedule and retention |
| `app/tools/fetch-protos.sh` | downloads the Meshtastic protobufs and generates `app/mesh.json` (not in the repo) |

## Tests

Against an **empty test database** (never your real one):

```bash
cd app && npm install && cd ..
DATABASE_URL=postgres://user:pass@localhost:5432/meshcontrol_test bash test/run.sh
```

Starts a simulated node (`test/mock-node.js`) and the server and checks the settings (125 checks), the panel
(214 checks: sending, requests, writing and verifying settings, channels, map, history, access control) and the newer
features (relay, export, notifications, app files, analytics, traceroutes, coverage, search, backups, alerts, waypoints,
reachability, rate limit, automation, network graph, reports, metrics, several nodes at once, syslog, radio weather,
"probably unattended", notes and name history, hiding and deleting nodes, Null Island, aircraft, mentions, map marks,
filtered export, signatures, beacons, status messages, transport, USB connections over a virtual serial port (needs
`socat`, skipped otherwise), the device log over the connection, phone pairing and node approval for the companion app
(a script plays the phone), users and permissions per node, password rule, two-factor sign-in and public mode (a second server behind a simulated
proxy)).
Contributions are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

If Mesh Control is useful to you, you can support its development with a coffee on [Ko-fi](https://ko-fi.com/stadler0). ☕

## License

[GNU General Public License v3.0 or later](LICENSE), Copyright (C) 2026 Stadler0. This applies to the source code and to
the Docker image.

- You may use, modify and share Mesh Control, also commercially.
- If you pass it on, modified or not, it stays under the GPL: include the license and the notices from [NOTICE](NOTICE)
  and make the matching source code available.
- There is no warranty.

Versions up to v0.11.0 were released under the PolyForm Noncommercial License 1.0.0.

The **Meshtastic protobufs** belong to the Meshtastic project and are licensed under GPL-3.0. They are downloaded from
https://github.com/meshtastic/protobufs at build time; the file generated from them (`mesh.json`) is part of the Docker
image. Libraries used: Leaflet (BSD-2),
protobufjs (BSD-3), pg (MIT), multicast-dns (MIT), web-push (MPL-2.0), qrcode-generator (MIT).
