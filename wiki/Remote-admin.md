The **Remote admin** menu reads and changes the settings of other nodes over the radio, the same way the Meshtastic app
does it. You can also open it from the full view of a node (**Remote admin**).

## Your list of nodes

The page starts with the list of nodes you manage, for example your own devices at other places. Add a node with
**Add to list**, open it with **Open**, remove it with ×. Each entry shows when the node was last heard, its firmware
(once loaded) and whether something is missing (*Key missing*). Only the list is stored; the settings read from a node
stay in memory and are gone after Mesh Control restarts, because they contain keys and passwords.

## Requirements

- The target node runs firmware 2.5 or newer.
- The target node has the **public key of your node** in *Security › Admin keys* (up to three keys). The page shows your
  key with a copy button; enter it on the target node once, e.g. with the Meshtastic app via Bluetooth.
- Your node knows the **public key of the target node** (from its NodeInfo). If not, the page says so; request the user
  info in the node's full view or wait for its next NodeInfo.

All admin packets are end-to-end encrypted with these keys (PKI). Legacy admin channels are not supported.

## Reading

Every request costs airtime, so the panel only loads what you choose:

- **Load basics** fetches the name, device, radio (LoRa), channel 0 and the firmware version (5 requests).
- **Load section** fetches any other section: position, power, display, network, Bluetooth, security, each channel and
  every module.

The answers come in over the radio and appear one after another. What has been loaded stays in the memory of Mesh
Control until it restarts (nothing is written to the database).

## Changing

Loaded sections use the same forms as your own node. Saving sends one change packet:

- Each reply of the target node carries a **session key** that is valid for 300 seconds. If it has expired, the panel
  first fetches a new one and then sends the change.
- Changes to critical or dangerous fields need the word *CHANGE* typed in, because a wrong value on a remote node can
  only be undone on site (USB or Bluetooth).
- After the acknowledgement the panel waits about 45 seconds (many changes reboot the node) and reads the section again.
  The **change log** (Status › Maintenance) then shows *confirmed* or *mismatch*.
- **Reboot …** restarts the target node after 5 seconds.

## Error messages

| Message | Meaning |
|---|---|
| The target node does not know the key of this node as an admin key | Your public key is missing in *Security › Admin keys* of the target node |
| This node does not know the public key of the target node yet | Wait for or request its NodeInfo |
| The session has expired | Load the section again and save once more |
| No reply from the target node | Out of range, switched off or the route is too long |
