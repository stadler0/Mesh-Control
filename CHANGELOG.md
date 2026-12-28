# Changelog

## v0.12.0 (2026-12-28)

### Features
- **License:** Mesh Control and its Docker image are now released under the GNU General Public License v3.0 or later
  (before: PolyForm Noncommercial 1.0.0). The image contains the license text
- **License and trademark notice** in the panel under *Version*, and the full Meshtastic trademark statement in the README
- **New logo and colors:** Mesh Control has its own logo, a woven knot, and the interface uses violet instead of green as
  its accent color. Green now only marks good states such as *connected*
- **Own channel links:** channels are shared as `meshcontrol://channel#…`. The share dialog also offers a link *for the
  official Meshtastic app* (`meshtastic.org/e/#…`), and both kinds can be imported. Versions up to v0.11.0 cannot read the new links

## v0.11.0 (2026-12-23)

### Features
- **Team view:** with two or more nodes, a switch on the map, the coverage map and the node list shows what all your nodes
  have heard together. Every node appears once, with who heard it and how well; packets heard by several nodes count once.
  Details and messages open through the node with the best reception. The switch is remembered per browser
- **Team page:** new menu item **Team** with the state of each of your nodes (connection, battery, charging or
  discharging, voltage over 24 hours, power sensors, uptime, channel use, airtime, owner), warnings, and how much the
  nodes heard together. Users only see data of nodes they may read
- **Several users with roles:** the existing sign-in becomes the first **admin** (name `admin`, same password, two-factor
  and sessions). Admins add users under the new menu item **Permissions**; each user gets a one-time password and sets
  their own at the first sign-in, with their own two-factor sign-in. As long as there is only one user, the sign-in page
  asks only for the password as before. The last admin cannot be deleted, blocked or downgraded
- **Permissions per node:** choose what users may do with each node (not visible, read only, send messages, change
  settings), assign an **owner** (may always send, optionally change settings) and add exceptions for single users. Users
  can also be limited in general or to their own nodes. New nodes start as *read only*; whoever may read a node also sees
  its direct messages. Changes apply immediately, also to open pages
- **Who did it:** messages sent from the panel and the change log show the user. Unread counters and language are now per
  user; browser push only reports nodes the user may see
- **Owner when pairing a phone:** the first node that comes in through the phone is assigned to the chosen user. The
  permissions per phone moved from *Connection* to *Permissions*
- **Permissions per phone (companion app):** choose for each phone whether Mesh Control may only receive data, also send
  messages, or also change the settings of its node. The lower of this setting and the one in the app applies. Phones
  paired before this version keep all permissions here, so the switch in the app decides as before
- **Clear reason when sending is blocked:** until now the app silently dropped messages it did not allow. The panel now
  refuses them right away and says whether Mesh Control or the app blocks them
- **No lost packets on unstable connections:** the server confirms what it received from the phone; the app sends
  everything unconfirmed again after reconnecting. Until now packets sent into a connection that had just dropped were lost
- **Version check between app and server:** the app version is shown under *Saved nodes*, an app that is too old is told
  to update. The interface is documented in `docs/companion-protocol.md`

### Fixes
- Malformed requests in general now get a clear *400* instead of an internal error (checked by a new test over all routes)
- In public mode `/api/health` no longer shows the version and node number to the internet; it only answers `ok`
- Many failed sign-ins from the internet no longer lock out people in your own network
- Push subscriptions only accept public addresses, one user can no longer use up all live connections, and subscriptions
  from before the user accounts belong to the first admin
- The map page no longer scrolls sideways on phones; the row of map views scrolls by itself
- **Map covered the node menu:** the list of connected nodes in the header, the node details and notices now appear above
  the map
- **Packets of a phone stored under the wrong node:** if the phone had switched to another node, packets arriving right
  after connecting could end up in the data of the previous node

## v0.10.4 (2026-12-22)

Security release, please update.

### Fixes
- **A single malformed request could stop the server**, without signing in (since v0.10.0). Docker restarts the
  container, but the request could be repeated. Data was not accessible this way. Such requests are now rejected
- Updated `protobufjs` and `ws` to versions without known security problems

## v0.10.3 (2026-12-22)

### Fixes
- **Conversations started in the app:** a direct message sent from a phone app on the same node now appears in the
  conversation list right away. Until now the conversation was missing there until the other side replied, and the
  preview did not show your own latest message from the app

## v0.10.2 (2026-12-20)

### Fixes
- **Radio weather jumped every hour:** sensor readings were averaged per hour across all reports, so a node that only
  reports every hour or two was included in some hours and missing in others. Temperature, refractivity (N) and the
  gradient then jumped up and down, and the gradient could be wrongly classed as ducting. Readings are now averaged per
  node first, then across nodes (each node counts the same), and a node's last value is kept for up to 3 hours
- **Indoor sensors:** a sensor whose temperature is far from the weather model (more than 6 °C on median) is treated as
  indoors. It no longer counts for temperature and humidity (pressure still counts). The page shows a note and the
  source picker marks the node *indoors?*

### Changes
- **Radio weather sources:** Open-Meteo is now always on (it provides the height profile and the forecast). Your own
  sensor and other nodes remain optional, as a whole or node by node

## v0.10.1 (2026-12-19)

### Fixes
- **Delivery status of direct messages:** a direct message was shown as *delivered* as soon as your own node heard a
  neighbour rebroadcast it, even without any confirmation from the recipient. It now shows *relayed* in that case and
  only *delivered* when the recipient confirms (also if that confirmation comes later). Requests that were only passed on
  show *passed on, no answer* instead of *received, no answer*. Messages sent before the update are re-evaluated from
  the stored packets
- **Info dialog (ⓘ) of your own messages:** shows who confirmed the message and, if known, the first node that relayed it

## v0.10.0 (2026-12-18)

### Features
- **Companion app (phones):** a node connected to a phone via Bluetooth shows up in Mesh Control like a USB node, also
  on the road. *Connection › Add node › Phone* creates a pairing QR code (shown once, *New pairing code* replaces it);
  the phone connects over HTTPS (WebSocket) with that code. Packets the phone collects without network are delivered
  later. Sending and settings from the panel only with the permission switch in the app; admin messages only to the
  phone's own node. Texts sent from the panel appear in the app as your own and the other way round.
  The Android app itself is not published yet
- **Approval per node:** the first node through a phone is approved automatically, any other one waits for approval
  under *Saved nodes* (with an alert)
- **Own limit for phones:** `COMPANION_MAX` (default 20), phones do not count towards `MAX_CONNECTIONS`; offline phones
  are not retried, they reconnect by themselves


### Security
- **Two-factor sign-in (TOTP):** optional in LAN mode, set up under *Settings › Interface & access* with any
  authenticator app. 10 one-time recovery codes (stored only as hashes), each code from the app works only once,
  wrong codes count towards the sign-in limit
- **Password rule:** at least 10 characters with lower- and upper-case letters, a digit and a special character, for
  new passwords and `ADMIN_PASSWORD`. Older passwords that do not meet it must be changed right after the next sign-in
- **Public mode** (`LAN_ONLY=false`): only over HTTPS (reverse proxy, `TRUST_PROXY=true`; plain HTTP only directly from
  the LAN), two-factor sign-in required before the panel unlocks, the first password can only be set directly from
  the LAN or with `ADMIN_PASSWORD`, and the server refuses to start with `AUTH=false`
- The phone app relay and syslog now only accept private networks, also with `LAN_ONLY=false` (before, the relay was
  open to the internet in that case, without a password)

### Fixes
- Traceroutes from before v0.9.1 that got an answer are now shown as *answered* as well

## v0.9.1 (2026-12-17)

### Fixes
- **Traceroute status:** a traceroute that got an answer showed *accepted by the node*, one without an answer showed
  *answered/confirmed*. The answer now marks it *answered*; a bare radio acknowledgement shows *passed on, no answer*

## v0.9.0 (2026-12-12)

### Features
- **USB/serial connection:** nodes without WiFi (RAK, T-Echo, T1000-E, ThinkNode and other nRF52 boards) can be
  connected by USB cable. Choose *USB* when adding a node (or in the setup dialog) and pick the device from the list of
  connected serial ports; 115200 baud by default. Everything works as over WiFi, including the phone app relay and
  several nodes at once (WiFi and USB mixed). Reconnects by itself after a restart of the node. A hint appears when the
  port opens but the node stays silent (serial console off). Docker: pass the device through under `devices:` (example
  in `docker-compose.yml`); `group_add: dialout` gives access. `NODE_SERIAL` presets a USB node like `NODE_HOST`
- **Device log over the connection:** with *Security › Debug log over the connection* on, the node's log arrives over
  the existing connection (USB or WiFi) and shows up in *Status › Device log* next to syslog, with level and source

### Security
- **Protection against DNS rebinding:** with `LAN_ONLY=true` (default) the UI only answers under IP addresses, names
  without a dot and local endings (`.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.box`). A web page opened by
  someone in your network could otherwise reach Mesh Control through their browser (on a fresh install even set the
  password, with `AUTH=false` change everything). **If you open Mesh Control under another name, add it to
  `ALLOWED_HOSTS`** (the host of `PUBLIC_URL` is allowed automatically)
- `TRUST_PROXY=true`: the client address now comes from the last `X-Forwarded-For` entry (added by your proxy). The first
  one can be set by the client itself and allowed it to get around `LAN_ONLY` and the sign-in limit
- Failed sign-ins are also limited overall (100 in 15 minutes), not only per address
- USB: only devices that look like a serial port can be opened (`/dev/tty…`, `/dev/serial/…`, `/dev/cu.…`, pseudo terminals)

### Changes
- *Security › Serial console* now asks for confirmation, because turning it off cuts a USB connection
- *Alerts*: the note about setting up notifications only appears when neither ntfy nor push is set up
- README: new screenshots (planner, alerts, device log, WiFi and USB nodes)
- Tested before release: upgrade from the data of v0.5.0, v0.6.1, v0.7.0 and v0.8.0 (no errors, no rows lost), restore
  of a backup exactly as described in the README, and a database with 120 days of a busy mesh (most views under 1 s)
- *Neighbor info*: a note explains when *Also send over radio* has no effect (primary channel is the default channel on
  the default frequency slot; the firmware then keeps neighbour info off the radio)

### Fixes
- **Exports of readings and positions were cut off at 500,000 lines** without notice (in a busy mesh over a few months,
  most readings were missing). Exports are now read in blocks and streamed to the browser: complete, and the server needs
  far less memory (a 1.2 million line export: about 290 MB instead of over 600 MB for the old, cut-off one) and stays
  responsive meanwhile. New indexes on the time of readings and positions (created automatically on start)
- The event log no longer shows *Node queue: error 35* every 6 hours. Code 35 (`ERRNO_SHOULD_RELEASE`) means "no
  error" in the firmware; it comes e.g. with the node's own neighbour info, which is not sent over the radio

## v0.8.0 (2026-12-12)

### Features
- **Remote admin (own menu item):** read and change the settings of other nodes over the radio. A saved list holds the
  nodes you manage (e.g. your own devices) for one-click access; *Remote admin* in a node's full view opens it too. Needs firmware 2.5+ on the target node and the public key of your
  node in its admin keys; all packets are PKI encrypted. Sections are loaded one by one to save airtime and use the same
  forms as your own node. Changes use the node's session key (fetched again when expired), are confirmed by reading the
  section back and appear in the change log. Remote reboot included
- **Planner (Map › Planner):** line of sight between two points with terrain profile, earth curvature and first Fresnel
  zone, free-space and diffraction loss and the margin above the sensitivity of your preset; estimated coverage around a
  site (5 to 40 km) with the measured coverage underneath for comparison. Antenna heights, a small antenna catalogue, TX
  power and cable loss can be changed. Elevation data from the Open-Meteo elevation API, only requested when you
  calculate (`ELEVATION_URL`, `off` = planner off). Requests are paced to Open-Meteo's limits (about 600 points per
  minute, 5000 per hour) and retried after HTTP 429; coverage runs in the background with a progress bar
- **Phone app relay for several apps:** each app only gets the answers to its own requests (acknowledgements,
  traceroutes, its configuration download, which no longer reaches the other apps); texts sent by one app or by the panel
  show up in the other apps; an app that was away gets the texts it missed (up to 24 hours, at most 100) after
  reconnecting. `RELAY_EXTRA_PORTS` adds ports with exactly one app and its own history each
- **Position precision on public channels:** the channel form warns when a precision above 15 bits is set on a channel
  without a key, with the default key or a one-byte key, because the firmware limits it to 15 bits (about 730 m) there

### Fixes
- English interface: confirmation words for dangerous changes are accepted in the language shown in the dialog
  (*CHANGE* was refused before, only *ÄNDERN* worked)
- English interface: texts are no longer translated twice (the map view *Links* showed as *Left*); the settings save
  button reads *Save …* instead of *Saving …*

## v0.7.0 (2026-12-11)

### Features
- **Settings are only settings now:** the settings menu holds the node's settings and the settings of Mesh Control itself
  (notifications, nodes & map, phone app relay, data retention, interface & access). **Alerts** have their own menu
  item; restart, data export, database backup, configuration backup and the change log moved to **Status ›
  Maintenance**. Old addresses (`#/settings/_alerts` …) redirect. Modules that need extra hardware are grouped separately
- **Tidier node settings:** every field has a proper label and, where it is not obvious, a one-sentence explanation
  (based on the descriptions in the firmware 2.8 protobufs). Each section shows an overview of the fields most people
  need; all other fields stay available under a collapsible **More settings**. Fields that only take effect together
  with another one (e.g. static IP only with "Static IP") are shown pale with a note. Units and limits come from the
  firmware where it provides them
- **Wiki:** a [wiki](https://github.com/stadler0/Mesh-Control/wiki) explains the panel in detail; settings, maintenance
  and automation link to it with "More in the wiki"
- **Notes and name history:** your own note per node (never sent, searchable, filter "With note") and a list of every
  name change since Mesh Control knows the node
- **Hide and delete nodes:** hidden nodes leave the list and the node map but stay reachable with the "Hidden" filter.
  Deleting makes Mesh Control forget a node until it is heard again, optionally with its stored readings and positions
  and also from the NodeDB of your node. Data retention can delete nodes not heard for a set time (never your own node
  or favourites)
- **Aircraft:** nodes whose last position is above a set altitude (default 2000 m) are marked ✈, have their own filter
  and can be shown, limited to 24 hours or hidden on the map
- **@mentions:** suggestions while typing `@`, highlighted mentions (your own node more strongly). Per channel you can
  choose to be notified about all messages, only mentions or nothing; mentions can always be reported via ntfy/push
- **Map tools:** your own planning marks with a name and a note (never sent) and a distance tool across points, nodes
  and marks
- **Filtered message export:** by conversation, sender, text and date range, with the new columns transport and
  signature
- **Firmware 2.8:** signed packets (XEdDSA) are marked on messages and nodes, with a warning in the message info when a
  node that usually signs sends unsigned; status messages are shown in the node list and views; mesh beacons with their
  offered channel, region and preset appear under Status and in the node's view; the radio settings warn when a preset
  is not allowed in the chosen region, no region is set, or a licensed-only region is chosen without the licence marker
  (from the region/preset list the node reports)
- **Transport per node:** radio, MQTT or UDP for the last packet of each node, filter in the node list and on the map,
  tags on messages
- Positions at or near 0,0 ("Null Island") are ignored; existing ones are removed once

### Fixes
- Settings: the section list no longer jumps to the top when a section is chosen or the node reports back
- Phone tab bar: with nine areas, narrow screens show icons only (names as tooltip and for screen readers)

### Configuration
- No new `.env` settings. New tables (`node_notes`, `node_names`, `map_marks`) and columns are created automatically.
- New endpoints under `/api/panel/`: `node-note`, `node-hide`, `node-delete`, `node-settings`, `beacons`, `marks`, `mark`,
  `mark-delete`; `/api/panel/export` takes `since`, `until`, `conv`, `from` and `q` for messages; `/api/notify` takes
  `mentions` and `chanMode`.

## v0.6.1 (2026-12-10)

### Fixes
- Several nodes: when the main node changes by itself (the chosen main node reconnects, or with no choice an earlier
  node becomes ready), phone apps on the relay are now disconnected, so they no longer suddenly get another node's data
- Several nodes: the same node connected under two addresses (e.g. IP and hostname) is now also detected when both
  connect at the same moment, e.g. right after a restart
- Several nodes: an action from a browser tab whose node has been disconnected meanwhile is refused instead of being
  sent to the main node
- Connecting: two connect requests at the same time can no longer exceed `MAX_CONNECTIONS` or connect one address twice
- Device log: lines are no longer lost when the database is briefly unavailable, and lines right after a restart are
  matched to their node at once (also for nodes behind a relay)

## v0.6.0 (2026-12-10)

### Features
- **Several nodes at the same time:** connect more than one node at once (default up to 8, `MAX_CONNECTIONS`); each keeps
  its own TCP connection and data store. With two or more, the node name in the header becomes a switch (state of each
  node, main node marked). The **main node** (star) serves the phone app relay and sends scheduled messages; alerts,
  reports, automatic replies (sent by the node that received the message) and `/metrics` cover all connected nodes.
  Links in notifications open the right node. The same address or the same node cannot be connected twice
- **Device log (syslog):** Mesh Control receives the syslog of WiFi/Ethernet nodes over UDP (`SYSLOG_PORT`, default
  5514) and shows it under Status › Device log: live, filter by node and severity, search, load older lines, clear.
  Lines are matched to saved nodes by address or, for nodes behind a relay, by the firmware's device name
  (`Meshtastic_<end of MAC>`); severity is taken from the firmware's text; kept 7 days (1–90)
- **Radio weather** (Analytics › Radio weather): propagation conditions from weather data. Sources can be combined: the
  own node's sensor, sensors of other nodes (automatic within a radius, or chosen ones) and optionally Open-Meteo
  (height profile 925/850 hPa and 36-hour forecast; free API or commercial access with an API key; optional location
  for nodes without a position). Shows refractivity N, the refractivity gradient with a scale (ducting, increased,
  normal, reduced range), temperature inversion, dew point and pressure trend, and compares it with what the node
  actually received per hour: directly heard nodes, SNR deviation from each node's own average, farthest direct node,
  with correlations and a table by conditions. Nodes that were on the move (trackers) do not count for those hours.
  Open-Meteo receives the location rounded to about 1 km
- **"Probably unattended":** older firmware (before May 2025) does not send the "not messageable" flag. Nodes with an
  infrastructure role (router, router late, repeater, sensor, tracker, TAK tracker) on such firmware are now marked
  "probably unattended" in the node list, views and map, and the chat shows a hint. Direct messages stay possible;
  newer firmware sets the flag itself for these roles

### Configuration
- New (optional): `MAX_CONNECTIONS` (8), `SYSLOG_PORT` (5514, publish as `5514:5514/udp`, see `docker-compose.yml`),
  `OPEN_METEO_URL`. New tables `app_syslog` and column `nodes.unmsg_known` are created automatically. The rule "only one
  active connection" in the database is removed on start.
- `POST /api/connections/disconnect` without an `id` still disconnects all nodes (as before); new endpoints
  `/api/connections/<id>/disconnect` and `/api/connections/<id>/primary`. API calls choose a node with the header
  `X-Conn: <id>` or `?conn=<id>`; without it they use the main node.

## v0.5.0 (2026-12-09)

### Features
- **Reachability per node:** nodes that have not been heard for a set time (2 h to 7 days, default 24 h) or whose last
  direct message, request or traceroute failed with a radio error (and that have not been heard since) are marked
  "not reachable" in the node list, the overview, the full view and on the map (red ring). New node list filters
  "Messageable" and "Not reachable"; "not messageable" nodes get a dashed ring on the map
- **Network graph** (new map view "Links"): who hears whom, from neighbour info, packets your node heard directly and
  traceroute segments. Colour = best SNR, width = how often reported; key nodes (without them the mesh falls apart) are
  highlighted; tap a node to see its links; filter by source
- **Automation** (new tab above Settings): automatic replies to keywords (exact, at the start or contained) in direct
  messages and chosen channels, with placeholders such as `{snr}`, `{hops}`, `{name}`; on channels the answer is sent as a
  reply. Scheduled messages at a set time on chosen weekdays to a channel or a node. Protection against loops and floods:
  never answers own messages, reactions or old messages, a wait time per sender and rule, at most 30 automatic messages
  per hour. Automatic messages are marked "Bot" in the chat
- **Reports** (Analytics › Reports): solar charging per node and day (days without a full charge, voltage trend, charge
  per day), reachability of each node (share of hours heard), coverage (nodes heard directly, the farthest ones) and
  problem nodes, for 7, 30 or 120 days. Optionally sent weekly or daily via ntfy/push
- **Rate limit for the relay:** apps connected through the TCP relay may send text at most every 2 s (held back briefly),
  traceroutes every 30 s, position and telemetry every 10 s (refused with `RATE_LIMIT_EXCEEDED`, like the firmware).
  Requests to your own node are not limited
- **Prometheus metrics** at `/metrics` (enabled with `METRICS_TOKEN`): connection, nodes, packets, channel utilisation,
  airtime, noise floor and per node battery, voltage, SNR, RSSI, hops and last heard

### Fixes
- Node list: a filter click right after a live update no longer fails (the list was emptied while it was open)

### Configuration
- New (optional): `METRICS_TOKEN`, `RELAY_RATE_LIMIT` (default `true`). The database gets new tables `app_auto_log`
  automatically.

## v0.4.1 (2026-12-09)

### Fixes
- Alert "new node": nodes whose packets were stored a moment after a check, or whose clock runs behind, are no longer
  missed
- Alert "new node": with data retention enabled, rarely heard nodes are no longer reported as new once their old
  packets have been deleted. Nodes ever heard are now kept in their own table, filled once from the stored packets on
  first start
- Waypoints: a waypoint from the mesh with an invalid icon no longer breaks the waypoint list
- Reactions are only attached to messages in the same conversation (packet IDs are only unique per sender)
- Replying to a node literally named "Ich" no longer shows the quote as your own message

## v0.4.0 (2026-12-09)

### Features
- **Replies and reactions:** reply to a message (the quoted message is shown) and react with an emoji; replies and
  reactions from other nodes and apps are shown as well. Older messages get their reply/reaction info from the stored
  raw packets on first start
- **Message details** (ⓘ next to each message): receive time to the millisecond, time according to the node, relaying
  node with hardware and relay byte (e.g. "Meshtastic 3fdf (RAK4631, 0xDF)"), hops, signal, packet ID. Message buttons
  appear on hover on a computer and on long press on a phone
- **Waypoints** (new map view): show waypoints from the mesh, create, edit and delete your own (icon, channel, expiry,
  lock). Deleting works like the Meshtastic apps (sent again with an expired date)
- **Alerts** via ntfy and browser push, each rule with its own thresholds and node selection (favourites, selected,
  all): node not heard for X hours (optionally "back again"), low battery, highest daily voltage dropping over days
  (solar), new node heard for the first time, high airtime or channel utilisation of your node. Minimum repeat interval
  and a list of recent alerts
- **Data retention** (Settings › Alerts & data): keep messages, other packets, readings and positions for a chosen time
  (default: unlimited, as before); clean-up runs hourly for all stored nodes; database size per node
- **Node configuration backup** (Settings › Maintenance): download all node settings as a JSON file (WiFi credentials,
  private keys, admin keys and passwords are never included; channel keys only on request), compare a file with the
  node and restore selected sections in one transaction (at most one restart) with verification. WiFi/network and
  security are never restored from a file
- **GPS history** in the node full view: every stored position with exact coordinates and "Show on map"
- **"Not messageable" nodes** (routers, repeaters, sensors) are marked in the node list, overview and full view; direct
  messages to them are no longer offered

### Fixes
- The "not messageable" flag is now cleared when a node stops setting it (older firmware omits the field)
- Requests: a plain routing acknowledgement and the firmware's deliberate `NO_RESPONSE` are no longer shown as
  "answered"; the request button stops waiting and explains why the node does not answer
- The relaying node counts as certain when exactly one candidate is a direct neighbour (it was marked as guessed before)
- Traceroutes no longer show the start and end node twice
- A message being typed is no longer lost when a new message arrives
- Node full view: long names no longer wrap letter by letter when there are many buttons

### Configuration
- New (optional): `ALERT_CHECK_SECS` (default 300). The database gets new columns and a `waypoints` table automatically.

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
