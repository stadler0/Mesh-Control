**Mesh Control** is a self-hosted web panel for Meshtastic® nodes over WiFi, Ethernet or USB. It keeps a permanent connection
to your node, stores everything in a database and lets you read and write messages, see nodes on a map, analyse your
mesh and change every node setting from any browser.

This wiki explains the panel in more detail than the [README](https://github.com/stadler0/Mesh-Control#readme).
The settings pages in Mesh Control link here with **More in the wiki**.

## Pages

- [Getting started](Getting-started): install, first connection, using the phone app at the same time
- [USB connection](USB-connection): nodes without WiFi, Docker and Proxmox setup, device log over USB, tested devices
- [Node settings](Node-settings): name, device, radio (LoRa) and channels, position and power, network, Bluetooth, security
- [Node settings: modules](Node-settings-modules): MQTT, telemetry, neighbour info, Store & Forward and all other modules
- [Nodes and map](Nodes-and-map): notes, name history, hiding and deleting nodes, aircraft, signatures, map marks and distances, planner, filtered export
- [Team view](Team-view): all your nodes together on the map and in the node list, state of each node
- [Users and permissions](Users-and-permissions): several users, roles, rights per node, owners
- [Remote admin](Remote-admin): settings of other nodes over the radio (admin key)
- [Companion app](Companion-app): a node on your phone (Bluetooth) feeds Mesh Control, also on the road
- [Panel settings](Panel-settings): notifications, phone app relay, data retention, interface and access
- [Automation and alerts](Automation-and-alerts): automatic replies, scheduled messages, alerts
- [Maintenance and backup](Maintenance-and-backup): restart, export, database backup, node configuration backup, change log

## Where to find what

| Area | What is there |
|---|---|
| **Messages** | Channels and direct messages, search, replies and reactions |
| **Nodes** | List with filters, full view per node with history |
| **Map** | Nodes, network graph, traceroutes, coverage, planner (line of sight and coverage estimate), waypoints |
| **Analytics** | Telemetry dashboard, reports, radio weather |
| **Team** | State of all your nodes, switch for the team view (with two or more nodes) |
| **Status** | Connection and radio of your node, **Device log**, **Maintenance** (restart, backups, export, change log) |
| **Automation** | Automatic replies, scheduled messages |
| **Alerts** | Rules that report problems via ntfy or push |
| **Settings** | Only settings: those of the node and those of Mesh Control itself |
| **Remote admin** | Your list of managed nodes; their settings over the radio |
| **Permissions** | Users and what they may do with each node (admins only) |
| **Connection** | Saved nodes, connect and disconnect, language and password |

The user interface is available in English and German.
