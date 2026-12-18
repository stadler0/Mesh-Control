Besides the node's settings, **Settings › Mesh Control** holds the settings of Mesh Control itself. Functions such as
alerts, backups and the change log are not settings and live in their own areas (**Alerts**, **Status › Maintenance**);
the settings list links to maintenance and the change log under **Other areas**.

## Notifications

Where Mesh Control reports new messages, [alerts](Automation-and-alerts#alerts) and reports.

- **ntfy** works everywhere: enter server and topic and subscribe to the same topic in the [ntfy app](https://ntfy.sh).
  On the public ntfy.sh server anyone who knows the topic name can read it, so pick a hard-to-guess name or run your own
  server. An access token (or `user:password`) is optional.
- **Push in the browser** needs HTTPS (a browser rule, except for `localhost`). Put Mesh Control behind a reverse proxy
  with a certificate and set `TRUST_PROXY=true` and `PUBLIC_URL=https://…`. Push is turned on per device.
- Choose whether direct messages, channel messages or both are reported. **Send test** checks the setup.
- **Mentions**: a channel message that mentions your node (`@ShortName`, `@Long Name` or `@!node-id`) is reported even when
  channel messages are off, as long as *Always report mentions* is on. While typing `@` in the chat, Mesh Control suggests
  nodes; mentions are highlighted in the conversation.
- **Per channel** (bell menu at the top right of a channel in the chat): *as set*, *all messages*, *on mention only* or
  *none*. A channel on *mention only* shows `@` in the conversation list, a channel without notifications shows a muted bell.

## Nodes and map

- **Aircraft**: nodes whose last position is above the set altitude (default 2000 m; balloon, aircraft, drone) are marked
  with ✈ and found with the *Aircraft* filter. On the map they can be shown, limited to the last 24 hours or hidden. Their
  positions say little about the range on the ground.
- **Tidy up nodes**: single nodes are hidden or deleted in their full view (see [Nodes and map](Nodes-and-map#full-view-of-a-node)). Nodes not heard for a set time are
  deleted automatically under [Data retention](#data-retention).

## Phone app relay

The firmware accepts only one TCP connection, and that is Mesh Control. In the Meshtastic app, connect via WiFi to the
machine running Mesh Control (port 4403) instead of the node. Mesh Control relays everything in both directions.

- No password, just like the node's own TCP interface, so only from private networks (also with `LAN_ONLY=false`).
- With several nodes connected, the app uses the **main node** (star under **Connection**).
- **Several apps:** up to 4 apps on the main port at once. Each app only gets the answers to its own requests
  (acknowledgements, traceroutes, its configuration download), and texts sent by one app or by the panel also show up in
  the other apps.
- **Missed messages:** an app that was away gets the texts it missed (up to 24 hours, at most 100) once it has
  reconnected and loaded its configuration. On the main port the IP address identifies the app. To give each app its own
  history, set `RELAY_EXTRA_PORTS` (e.g. `4404,4405`): each extra port takes exactly one app. Publish these ports in
  `docker-compose.yml` as well.
- To protect the node the relay limits what apps send: text at most every 2 s (faster ones wait briefly), traceroute
  every 30 s, position and telemetry every 10 s. Turn it off with `RELAY_RATE_LIMIT=false`, the whole relay with
  `RELAY_PORT=0`.

## Data retention

How long Mesh Control keeps messages, other packets, readings and positions, and after how long nodes that are no longer
heard disappear from the node list (never your own node, never favourites; a node reappears as soon as it is heard again). Without a limit the database keeps
growing. Shorter values delete older data at the next clean-up (at the latest within an hour); make a
[database backup](Maintenance-and-backup#database-backup) first if you might need it. The node list, settings, channels,
change log and waypoints are always kept. The page also shows the database size per node.

## Interface and access

Language (English or German), theme (dark, light or as the system), the setup wizard, the password, two-factor
sign-in and sign-out. The same box is also under **Connection**, so it is reachable when no node is connected.

### Password and two-factor sign-in

- **Password rule:** at least 10 characters with lower- and upper-case letters, a digit and a special character. If
  your password is older and does not meet the rule, Mesh Control asks for a new one right after you sign in.
- **Two-factor sign-in (TOTP):** *Set up* shows a QR code for an authenticator app (Aegis, 2FAS, Google Authenticator,
  1Password …). Enter the code the app shows and your password; you then get **10 recovery codes**. Each one lets you
  in once without your phone, so keep them in your password manager. All other devices are signed out.
- *New recovery codes* replaces the old ones (password and a code needed). *Turn off* is only possible in LAN mode.
- **Public mode** (`LAN_ONLY=false`): Mesh Control only answers over HTTPS (through a reverse proxy with
  `TRUST_PROXY=true`; plain HTTP only directly from the LAN), two-factor sign-in is required and cannot be turned off,
  and the first password can only be set directly from the LAN or with `ADMIN_PASSWORD`. The relay and syslog stay
  LAN-only. The version box shows the
installed and the newest version.
