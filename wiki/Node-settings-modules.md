Modules add functions to the firmware. In Mesh Control they are listed under **Settings › Modules**; modules that only
do something with extra hardware attached (buttons, buzzer, sensors, serial devices) are under **Modules for extra
hardware**. How saving works is explained on [Node settings](Node-settings#how-changing-settings-works).

## MQTT

Connects the node via WiFi to an MQTT server and exchanges packets there (bridge between radio and internet). Leave the
address empty for the public server `mqtt.meshtastic.org`. *Send packets encrypted* keeps the content readable only for
nodes with the channel key. Which channels go to MQTT is set per channel (*Uplink/Downlink*).
**Report on the public map** sends name, approximate position, hardware, role and radio settings unencrypted; it only
works with the consent switch on. The precision on the map is given in bits (14 ≈ 1.5 km, 16 ≈ 360 m).
*Connect via the phone (client proxy)* uses the internet of the connected app instead of the node's WiFi.

## Telemetry

Which readings the node sends into the mesh and how often: device metrics (battery, voltage, utilisation; since
firmware 2.8 off by default and then only sent to the connected app), environment (temperature, humidity, pressure …),
power (current and voltage with an INA sensor), air quality and health sensors. Longer intervals keep the channel free.

## Neighbor info

Regularly reports which nodes are heard directly. Mesh Control uses this for the network graph (**Map › Links**).
At least every 4 hours. *Also send over radio* has no effect while the primary channel is the default channel (default
key and the preset's name, e.g. *LongFast*) on the default frequency slot: the firmware then sends neighbour info only to
connected programs and MQTT. Mesh Control shows a note under the switch in that case. Your own node's neighbour info still
reaches Mesh Control, so the network graph is not affected.

## Store and Forward

A Store & Forward **server** keeps messages and sends them to nodes that missed them. It needs an ESP32 device with
PSRAM. *Maximum stored messages* 0 uses three quarters of the free PSRAM; *Return window* 0 means 240 minutes.

## Range test

Sends numbered test messages to measure the range between two nodes. Turn it on for both nodes, set a send interval on
one. Leave it off in normal use because it occupies the channel.

## Status message

A short text others see for your node (firmware 2.7.20 and later), for example "Away until Sunday".

## Traffic management

Firmware 2.8 and later. Limits what the node relays for others and so relieves a busy mesh: positions of the same node
at most every N seconds, a packet limit per node and time window, dropping nodes that send many undecryptable packets,
and answering node info requests from the cache. 0 turns a limit off.

## Mesh beacon

Firmware 2.8 and later. Regularly sends an invitation with channel and radio settings so newcomers find your mesh.
*Functions* is a bitmask: 1 = receive beacons, 2 = send beacons. The offered channel, region and preset are under
*More settings*. Interval at least 1 hour.

## TAK

Team colour and role for working with ATAK/iTAK.

## Serial

Exchanges messages or data with a device on the node's serial port (modes such as text messages, NMEA positions,
WS85 weather station, Victron VE.Direct). Set the RX/TX pins and the baud rate to match the device.

## External notification

Switches an LED, buzzer or vibration motor on new messages or on a *bell* (a message with the bell character, for
example from a detection sensor). With *Buzzer via PWM* the buzzer pin from *Device* is used and plays tunes.

## Canned messages

For devices with a rotary encoder, up/down buttons or a keyboard. The message texts themselves are set in the Meshtastic
app.

## Audio

Experimental voice transmission with Codec2, only on ESP32 devices with I²S audio. Lower bitrates use less airtime but
sound worse.

## Remote hardware

Lets other nodes read and switch shared pins of this node. Only turn it on if you need it; *Also allow pins that are not
shared* lets anyone with access switch any pin.

## Ambient lighting

Colour and brightness of an RGB LED, on devices that have one.

## Detection sensor

Reports when a contact or motion sensor on a pin of the node triggers, with a name such as "Door". Turn the module on
for the receiving nodes too. *Send bell character* can trigger an external notification there.

## PAX counter

Counts WiFi and Bluetooth devices nearby (ESP32 only). WiFi and Bluetooth of the node must be off for it to work, so a
node managed by Mesh Control over WiFi cannot use it.
