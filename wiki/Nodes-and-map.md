## Node list

The list shows every node your node has heard. Filters: online, heard directly, favourites, with position, messageable,
not reachable, **aircraft**, **with note** and **hidden**. A second menu filters by the **transport** of the last packet:
radio (LoRa), MQTT (internet) or UDP (local network, firmware 2.6 and later). The search also finds text in notes and
status messages.

Markers in the list and the node views:

| Marker | Meaning |
|---|---|
| ✈ Aircraft | Last position above the altitude set under *Settings › Nodes & map* |
| *„text“* under the name | Status message of the node (firmware 2.7.20 and later) |
| UDP / MQTT | The last packet came via UDP or MQTT instead of radio |
| ✓ signed | The node signs its packets (XEdDSA, firmware 2.8) |
| ✎ | You wrote a note for this node |

## Full view of a node

Besides readings, traceroutes and the GPS history, the full view has:

- **Note**: your own text (location, owner, antenna …). It stays in Mesh Control and is never sent.
- **Earlier names**: every change of the long or short name since Mesh Control knows the node.
- **Mesh beacon**: the last invitation the node sent (text, offered channel, region, preset). Firmware never takes over
  an offered channel by itself.
- **Signature (7 days)**: how many of its packets were signed and verified. How strictly your own node treats unsigned
  packets is set under *Settings › Security › Signed packets*.
- **Hide**: the node disappears from the list and from the *Nodes* view of the map but stays reachable with the *Hidden*
  filter. Network graph, traceroutes and coverage still include it, because they show the mesh as it is.
- **Delete**: Mesh Control forgets the node; it reappears as soon as it is heard again. Optionally also delete its stored
  positions, readings, neighbour info and traceroutes, and remove it from the node list (NodeDB) of your node. Messages
  are always kept.

## Positions at 0,0

Nodes without a GPS fix sometimes send the position 0,0 ("Null Island" in the Atlantic). Mesh Control ignores positions
within about 11 km of 0,0, so such nodes do not end up far off on the map.

## Map tools

In the *Nodes* view of the map:

- **Transport** menu: only nodes last heard via radio, MQTT or UDP.
- **Set mark**: tap the map to place your own mark with a name and a note, for example a possible repeater site. Marks
  are only stored in Mesh Control and never sent; tap a mark to edit or delete it.
- **Measure distance**: tap points, nodes or marks one after another. Each leg and the total distance are shown;
  *Reset* starts again.

## Messages

- Messages that came via **MQTT** or **UDP** carry a tag; signed messages show **✓ signed**. The info dialog (ⓘ) shows the
  transport and whether a node that usually signs sent this message unsigned.
- **@mentions**: type `@` to get suggestions; mentions are highlighted, mentions of your own node more strongly. How
  mentions are reported is explained under [Panel settings › Notifications](Panel-settings#notifications).

## Filtered export

Under **Status › Maintenance › Export data** messages can be narrowed down by conversation (channel or direct
message), sender, text and a date range. The file also contains the transport (radio/MQTT/UDP) and the signature.

## Radio region and presets

Firmware 2.8 reports which modem presets are allowed in each region and which regions are for licensed radio amateurs
only. *Settings › Radio (LoRa)* warns when the chosen preset is not allowed in the region, when no region is set, or
when a licensed-only region is chosen without the licence marker.
