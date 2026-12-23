# Companion app

The **Mesh Control companion app** (Android) is a modified Meshtastic app. It forwards everything the node connected to
your phone via Bluetooth hears to Mesh Control. For Mesh Control the phone is a connection like WiFi or USB: the node
gets its own data store, shows up on the map, in the node list, in analytics and alerts, also while you are on the road.

> The companion app is not published yet; it is being tested.

## Requirements

- Mesh Control reachable from the phone over **HTTPS**. Android refuses unencrypted connections, so plain
  `http://192.168.x.x:8080` does not work, not even at home. Usual setup: public mode (`LAN_ONLY=false`,
  `TRUST_PROXY=true`, `PUBLIC_URL=https://…`) behind a reverse proxy with a certificate. Two-factor sign-in is then
  required for the panel; see [Panel settings](Panel-settings#password-and-two-factor-sign-in).
- Alternatively a VPN to your network, with HTTPS in front of Mesh Control.

## Pairing a phone

1. In Mesh Control: **Connection › Add node › Phone**, enter a name (e.g. "Jane's phone"), save.
2. A QR code appears. Scan it with the phone's camera; the companion app opens and shows the server address.
3. Tap **Koppeln** (pair). Choose what Mesh Control may do; the default is to only receive data. (The companion screens of
   the app are in German for now.)
4. Connect your node in the app via Bluetooth as usual. It appears in Mesh Control under **Saved nodes** as connected.

The pairing code is shown only once. **New pairing code** in the list replaces it; the old code stops working at once
and the phone is disconnected. Deleting the entry removes the pairing.

In the app, long-press the app icon and choose **Server-Verbindung** (server connection) to see the state (connected, packets sent, hints
from the server), change the permission or remove the pairing.

## Which nodes a phone may bring

The first node that comes in through a phone after pairing is approved automatically. If the phone later connects to
another node, Mesh Control does not open it but marks it **awaiting approval** under the phone in *Saved nodes* and
sends an alert (ntfy/push). The app shows "Node !… awaiting approval in Mesh Control".

- **Approve**: the node is opened at once, no new pairing needed.
- **Reject**: the node stays blocked for this phone.
- **Remove**: forgets the decision. If a phone has no approved node left, the next node is approved automatically again.

This way a pairing code that was passed on cannot feed data under arbitrary node numbers.

## Sending and settings from the panel

There are three levels: **only receive data** (default), **send messages**, and **send and change node settings**. The
owner of the phone chooses one in the app. An admin can also set one per phone in Mesh Control under **Permissions**. The
lower one applies, and if something is not allowed, the panel says which side blocks it. For users, the
[permissions per node](Users-and-permissions#permissions-per-node) apply as well.

- Messages sent from the panel go out through the phone's node and appear in the app as your own messages.
  Messages sent in the app appear in the panel as outgoing.
- With the highest level, settings can be changed from the panel, but admin messages only go to the phone's own node, never through it to
  other nodes.

## On the road

- While the phone has no network, the app keeps up to 2,000 packets and delivers them as soon as it is back online.
  Mesh Control confirms what it received; unconfirmed packets are sent again.
- When the phone is offline, Mesh Control does not keep retrying; the phone reconnects by itself.
- Phones do not count towards `MAX_CONNECTIONS` (WiFi and USB nodes). Their own limit is `COMPANION_MAX` (default 20).
