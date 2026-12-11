Automatic replies and scheduled messages are under **Automation**, alerts have their own menu item **Alerts**.

## Automatic replies

Mesh Control answers keywords by itself, for example `ping` → `pong · direct · SNR 6.5 dB`. For each rule choose the
keyword, how it must match (exact, at the start, contains) and where it applies (direct messages, chosen channels).
Variables such as `{name}`, `{snr}`, `{rssi}`, `{hops}`, `{time}` and `{online}` are filled in. Replies come from the node
that received the message, are marked as *Bot* in the chat and count towards the panel's hourly limit.

## Scheduled messages

Messages sent at a set time on chosen weekdays, on a channel or as a direct message. They are sent by the **main node**.

## Alerts

Mesh Control checks the data of all connected nodes every few minutes and reports problems via
[notifications](Panel-settings#notifications) (ntfy or browser push). Each rule can be turned on and off:

| Rule | Reports when |
|---|---|
| Node not heard any more | a node was not heard for the set number of hours, optionally also when it is back |
| Battery low | the battery of a node drops below the set percentage (nodes on external power do not count) |
| Voltage dropping over days | the highest voltage of each day gets lower every day, a hint that solar charging is not enough |
| New node | a node is heard for the first time (optionally also nodes that only come via MQTT) |
| High utilisation of your node | airtime or channel utilisation of your node passes the set value, before the firmware's airtime limit stops sending |

For each rule choose the nodes it applies to: favourites, selected nodes or all nodes. An alert comes once when the
problem starts and again only after the set number of hours while it lasts (0 = only once until it is back to normal).
**Save and check now** runs the check immediately.
