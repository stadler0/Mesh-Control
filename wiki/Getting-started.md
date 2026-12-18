## What you need

- A Meshtastic node with **WiFi or Ethernet** set up. The TCP interface (port 4403) is always on for WiFi nodes running
  the standard firmware. Nodes without WiFi are plugged in by USB instead, see [USB connection](USB-connection).
- A machine in the same network with Docker (amd64 or arm64, so a Raspberry Pi 4/5 works).

## Install

```bash
git clone https://github.com/stadler0/Mesh-Control.git
cd Mesh-Control
cp .env.example .env        # set POSTGRES_PASSWORD
docker compose up -d
```

Open `http://<host>:8080`. A setup dialog asks for the **language**, a **password** and the **node** (IP address, or
search the network, or **USB** for a node on a cable). The node's IP address is shown in the Meshtastic app under *Settings › Network* or in your router.
The password needs at least 10 characters with lower- and upper-case letters, a digit and a special character.
Two-factor sign-in can be turned on afterwards under *Settings › Interface & access*
([details](Panel-settings#password-and-two-factor-sign-in)); it is required if Mesh Control is reachable from the
internet (`LAN_ONLY=false`).

Update later with `docker compose pull && docker compose up -d`. All options of the `.env` file are listed in the
[README](https://github.com/stadler0/Mesh-Control#configuration-env).

## First steps

1. **Messages**: your channels and direct messages appear as soon as the node has sent its data (a few seconds).
2. **Settings**: Mesh Control loads all settings of the node once. Change something, press **Save …**, check the
   summary and confirm. Afterwards the panel reads the values back from the node and tells you whether they were taken
   over. See [Node settings](Node-settings).
3. **Settings › Notifications**: set up ntfy or browser push if you want to be told about new messages and alerts. See
   [Panel settings](Panel-settings#notifications).

## Using the phone app at the same time

The firmware accepts only **one** TCP connection, and that is Mesh Control. Connect the Meshtastic app via WiFi to the
machine running Mesh Control (port 4403) instead of the node. Mesh Control relays everything in both directions. Details
and limits: [Panel settings › Phone app relay](Panel-settings#phone-app-relay). Alternatively use the app via Bluetooth or USB.

## Several nodes

Under **Connection** you can connect up to 8 nodes at the same time (`MAX_CONNECTIONS`). Each keeps its own data. With two
or more, the node name in the header becomes a switch. The **main node** (star) serves the phone app relay and sends
scheduled messages.

## If something goes wrong

- **The node is not reachable**: check that it is in the same network and that nothing else (for example the phone app)
  is connected to it directly over WiFi. Only one TCP client is possible.
- **Settings are not loaded**: press **Reload from node** in the settings header.
- **Troubleshooting the radio**: let the node send its log to Mesh Control (*Settings › WiFi and network › Syslog server*)
  and read it under **Status › Device log**. Nodes on USB: *Settings › Security › Debug log over the connection*.
- **"Unknown host name" (403)**: you open Mesh Control under a name that is not an IP address or a local name. Add it to
  `ALLOWED_HOSTS` in `.env` (protection against DNS rebinding), then `docker compose up -d`.
- **A USB node does not answer**: turn on *Security › Serial console* on the node, see [USB connection](USB-connection#if-the-node-does-not-answer).
