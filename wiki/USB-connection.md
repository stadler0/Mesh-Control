Nodes without WiFi (RAK WisBlock, T-Echo, T1000-E, ThinkNode and all other nRF52 boards) can be connected by **USB
cable** to the machine running Mesh Control. ESP32 nodes work over USB too. Everything else in Mesh Control works the same
as over WiFi: messages, map, history, settings, alerts, and the [phone app relay](Panel-settings#phone-app-relay), so the
Meshtastic app can reach a USB node through Mesh Control over your network.

## Connect a node

1. Plug the node into the machine running Mesh Control. Use a **data cable**: some cables only charge.
2. In Mesh Control open **Connection › Add node** (or the setup dialog) and choose **USB**.
3. Pick the device from the list and press **Save and connect**.

Mesh Control talks to the node at 115200 baud, like the official apps. Change the baud rate only if you have changed it on
the node.

### If the node does not answer

- **Security › Serial console** must be **on** in the node settings (in the Meshtastic app over Bluetooth, or in Mesh
  Control once it is connected some other way). With it off, the USB port opens but the node sends nothing; Mesh Control
  then shows a hint in the connection tile. Some devices ship with it off.
- The **Serial module** (Modules › Serial) is not needed for this. With both pins at 0 it switches itself off and does
  not get in the way. Only *Override console serial port* takes the USB port away from Mesh Control.
- Only one program can use the port at a time. Close other tools (Meshtastic CLI, web flasher, serial monitor).

## Docker

A container only sees the USB devices you pass through. Find the fixed name of the device on the host:

```bash
ls -l /dev/serial/by-id/
```

Then add it in `docker-compose.yml` under the `app` service and restart with `docker compose up -d`:

```yaml
    devices:
      - /dev/serial/by-id/usb-RAKwireless_WisCore_RAK4631_Board_XXXXXXXX-if00:/dev/ttyACM0
    group_add:
      - dialout
```

Inside the container the node is then `/dev/ttyACM0`; pick it in the UI. Several nodes: one line each, e.g. `/dev/ttyACM1`.
`group_add: dialout` (already in the file) gives the app access to serial devices. It assumes the device belongs to group
id 20, as on Debian, Ubuntu and Raspberry Pi OS. On other systems check with `ls -ln /dev/ttyACM0` and put that number
instead (`group_add: ["18"]`).

You can also preset the connection in `.env`: `NODE_SERIAL=/dev/ttyACM0` (optional `NODE_BAUD`).

**Docker Desktop on Windows and macOS cannot pass USB devices into a container.** There, run Mesh Control without Docker
(see the [README](https://github.com/stadler0/Mesh-Control#without-docker)); the port is then `COM3` (Windows) or
`/dev/cu.usbmodem…` (macOS).

### Unplugging and restarting

- If the node restarts (for example after a settings change), Mesh Control reconnects by itself within seconds.
- If you **unplug** it, the container keeps the device as it was when it started. Plug it back in and, if Mesh Control
  does not reconnect within half a minute, restart the container (`docker compose restart app`).

### Proxmox LXC

In an LXC container with Docker inside, first pass the device into the LXC container (on the Proxmox host, then restart
the container):

```bash
pct set <id> -dev0 /dev/serial/by-id/usb-…-if00,gid=20,mode=0660
```

It appears inside the LXC container under the same path (as a device, not a link). In an **unprivileged** LXC container,
Docker cannot create device nodes and mounts the device instead, so the path inside the Docker container must be **the
same** as in the LXC container:

```yaml
    devices:
      - /dev/serial/by-id/usb-…-if00:/dev/serial/by-id/usb-…-if00
```

Otherwise Docker stops with `error creating device nodes: … no such file or directory`. The device then shows up in the
list under its full name.

## Device log over USB

Nodes without WiFi cannot send [syslog](Getting-started#if-something-goes-wrong). Instead turn on **Security › Debug log
over the connection** in the node settings. The node then sends its log along the existing connection (USB or WiFi), and
Mesh Control shows it under **Status › Device log** as a source "via the connection". This only works for a node connected
directly, not through a relay, and is meant for troubleshooting: in debug mode the firmware writes a lot.

## Tested devices

| Device | Chip | Firmware | Notes |
|---|---|---|---|
| Seeed SenseCAP T1000-E | nRF52840 | 2.8.3 | Works out of the box. Shows up as `…T1000-E-BOOT…`; that is only the USB name, not the bootloader. |
| Elecrow ThinkNode M1 | nRF52840 | 2.8.3 | The serial console was off on our device: turn on *Security › Serial console* first. |

Tested something else? Please tell us in an [issue](https://github.com/stadler0/Mesh-Control/issues/new/choose) so it can be
added here.
