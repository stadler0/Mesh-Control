Under **Settings** Mesh Control shows every setting of the connected node. The fields come straight from the firmware's
definitions, so nothing is left out, but each section starts with a tidy overview of the fields most people need.
Everything else is folded away under **More settings** ("Rarely needed. If in doubt, leave as is."). A field that only
takes effect when another one is on (for example the static IP address only with *Address mode: Static IP*) is shown
pale together with a short note.

## How changing settings works

1. Change one or more fields. Changed fields are highlighted and the bar at the bottom counts them.
2. Press **Save …**. A summary shows the old and new value of every field.
3. Confirm. Depending on the risk, Mesh Control asks for more:
   - **normal**: a simple confirmation
   - **critical** (yellow): tick a box. Wrong values can cut the node off from the mesh.
   - **dangerous** (red): type a word. Wrong values can cut the node off from the panel for good; the way back is then
     USB or Bluetooth with the Meshtastic app.
4. The node takes over the values. Most sections make the node **reboot** (about half a minute). Mesh Control then reads
   the values back and reports *confirmed*, *mismatch* or *failed*. Every change is in the change log under
   **Status › Maintenance**.

Passwords and keys are never shown, only replaced: leave the field empty to keep the current value.

The search box above the section list searches all fields of all sections, including those under *More settings*.

## Device and user

**Name**: the long name appears in other people's node lists and maps, the short name (up to 4 characters) on the
displays of other nodes. *Unmessageable* marks a node that nobody reads (routers, sensors): apps then offer no direct
messages to it.

**Device**

- **Role** decides how the node relays packets. For almost every device **Client** is right. A node on a roof or in the
  attic that should relay well for your own nodes: **Client Base**. **Router** and **Router Late** are only for
  infrastructure with exceptional coverage (mountain, tower); on a normal roof they make the mesh worse. Tracker and
  Sensor send position or readings with priority. Repeater and Router Client are deprecated.
- **Rebroadcast** decides which packets of others the node relays. If in doubt, *All*.
- **Node info every**: how often name and key are sent (default 3 hours, at least 1 hour).
- **Time zone** is only used for the clock on the display (POSIX format, e.g. `CET-1CEST,M3.5.0,M10.5.0/3`).

**Display** settings only matter for devices with a screen: how long it stays on, units, rotation, clock format and
automatic page switching. Display type and compass orientation only need changing if the screen or compass shows wrongly.

## Radio (LoRa) and channels

**Radio (LoRa)** is critical: with a different region or preset the node no longer hears the other nodes.

- **Region** must match the country (EU_868 in Europe, US in North America). A wrong region can break radio regulations.
- **Preset**: all nodes of a mesh need the same preset. LongFast is the default.
- **Hop limit**: how many times your own packets are relayed at most. 3 is usual; more makes the mesh busier.
- **Transmit power**: 0 means the highest power allowed in your region, which is right for almost all devices.
- **Ignore MQTT / Allow forwarding to MQTT**: whether the node drops packets that travelled through the internet, and
  whether others may pass your packets on to the internet.
- Under *More settings*: manual bandwidth, spreading factor and coding rate (only without preset), frequency slot,
  frequency override, duty-cycle override (can be illegal), RX boosted gain and hardware-specific options.

**Channels**: up to 8. Each has a name and a key; nodes only understand each other with the same name and key. The
**position precision** per channel decides how exactly others see your location (coarser values protect your privacy).
On a public channel (no key, the default key or any one-byte key) the firmware sends the position with at most 15 bits
(about 730 m), whatever you set; the panel warns when a higher value is chosen there.
*Uplink/Downlink* connect the channel with MQTT. Channels can be added, shared as a link or QR code, and removed.

**Channel links** from Mesh Control start with `meshcontrol://channel#` and work in Mesh Control and in the companion app.
To share a channel with someone who uses the official Meshtastic app, choose *For the official Meshtastic app* in the
share dialog; that gives a `meshtastic.org/e/#…` link with the same content. Both kinds of links can be imported.

## Position and power

**Send position**: GPS on/off, the longest interval between two positions and *smart* position (send more often when the
node moves by the set distance). A **fixed position** for nodes without GPS is set with the box below the fields; it
also sets the coordinates. How exactly the position is shared is decided per channel (see above).

**Power**: power saving makes the node sleep as much as possible; it is then often not reachable via WiFi or the app, so
only use it for battery nodes that you do not manage over the network. *Turn off without external power after* shuts
the device down some time after the charger is removed. Sleep timers and battery measurement corrections are under
*More settings*.

## Network and Bluetooth

**WiFi and network** is dangerous: wrong WiFi data, a wrong static IP or turning WiFi off cuts the node off from Mesh
Control. The way back is then USB or Bluetooth with the Meshtastic app.

- **Address mode**: automatic (DHCP) or static IP. With a static IP, address, gateway and subnet must be right.
- **Syslog server**: `address:port` to which the node sends its log. Enter the address of Mesh Control with port 5514
  and read the log under **Status › Device log**.
- Under *More settings*: NTP server, UDP broadcast into the local network, IPv6.

**Bluetooth**: the phone app usually connects via Bluetooth because Mesh Control uses the WiFi (TCP) connection. Pairing
with a random PIN (shown on the display), a fixed PIN or no PIN.

## Security

- **Public and private key**: the node's identity for encrypted direct messages. A new private key means a new identity;
  others can only write to you encrypted again once they have your new node info.
- **Admin keys**: public keys (up to three) of nodes that may manage this node remotely.
- **Managed mode**: afterwards the node ignores all local changes, including Mesh Control. Only turn it on if you manage
  the node with an admin key.
- **Signed packets** (firmware 2.8): *Compatible* accepts unsigned packets, *Balanced* prefers signed ones but still
  accepts unsigned packets from nodes not known to sign, *Strict* only accepts signed packets (older nodes drop out).
- Under *More settings*: **serial console** (must stay on while the node is connected by [USB](USB-connection); turning
  it off cuts that connection, so it asks for confirmation), **debug log over the connection** (the node's log in
  **Status › Device log**, also over USB), legacy admin channel.
