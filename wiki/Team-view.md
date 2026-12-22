# Team view

With two or more connected nodes, Mesh Control can show what all of them have heard **together**.

## The switch

**Team view** is at the top of the node list, the map and the coverage map. It is off at first and remembered per browser.

- Every node appears once, with **Heard by**: which of your nodes heard it and how well.
- Your own nodes are marked as *team node* and listed first.
- On the coverage map, a packet heard by several of your nodes counts once, with the best signal.
- **Full view** and **Message** open through the node with the best reception. The panel then shows that node.

"Best reception" means: heard within the last 24 hours, by radio rather than MQTT, over the fewest hops, then with the
highest SNR.

Links, traceroutes, planner, analytics and messages always show the node selected in the header.

## The Team page

**Team** in the menu shows the state of each of your nodes: connection, battery, charging or discharging, voltage over
24 hours, power sensors, uptime, channel use, airtime, firmware and owner. It also shows how much the node heard and how many nodes
only this one hears.

A red frame marks a node that needs attention:

| Warning | When |
|---|---|
| battery almost empty | 20 % or less and not charging |
| channel very busy | channel use of 25 % or more |
| high airtime | 8 % or more of the allowed 10 % |

Nodes that are not connected also get the red frame. *Charging* compares the voltage of the last 1.5 hours with that of
3 to 5 hours ago, so it needs a few hours of data.

Users only see nodes they may read, see [Users and permissions](Users-and-permissions). What only a hidden node has heard
does not appear for them.
