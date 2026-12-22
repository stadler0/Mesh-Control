# Users and permissions

Mesh Control can have several users. Each one has their own password, their own two-factor sign-in and their own unread
counters. **Permissions** in the menu (admins only) sets who may do what.

As long as there is only one user, the sign-in page asks only for the password. With two or more it also asks for the name.

## Admins and users

| Role | May do |
|---|---|
| **Admin** | Everything: users, connections, automation, alerts, backups and every node |
| **User** | Only what is allowed per node. Admin pages are not visible and are blocked on the server too |

After the update to the version with user accounts, the existing sign-in is the first admin, named `admin`, with the same
password, two-factor sign-in and sessions. At least one active admin always remains: the last one cannot be deleted,
blocked or downgraded.

## Add a user

1. **Permissions › Add user**: enter a name and choose the role.
2. Mesh Control shows a **one-time password**, only once. Pass it on safely.
3. At the first sign-in the user has to set their own password. In public mode they also set up two-factor sign-in.

If someone forgot their password or lost the phone with the authenticator app, use **Reset access**. That creates a new
one-time password, turns their two-factor sign-in off and signs them out everywhere. **Block** keeps the account but ends
all of its sessions.

## Permissions per node

Each node has a level that applies to all users:

| Level | Meaning |
|---|---|
| **not visible** | The node does not appear anywhere for users |
| **read only** (default for new nodes) | Messages, nodes, map, analytics and export |
| **send messages** | Also write messages, start requests and traceroutes, edit notes, marks and waypoints |
| **change settings** | Also node settings, restart and remote admin |

> Whoever may read a node also sees its **direct messages**. Use *not visible* if that is not what you want.

**Owner:** may always send through their node, and change its settings if you leave that switch on. The owner's name is
shown on the team page.

**Exception:** sets a different level for one user on one node, higher or lower. It takes precedence over the owner and
the general level.

**Limits per user:** the highest level a user can have on any node, and *own nodes only*. A user with *own nodes only*
sees just the nodes they own and those with an exception.

Changes apply at once, also to pages that are already open.

## Phones with the companion app

For nodes that come in through a phone there are two more limits: what the phone's owner allows in the app, and what you
allow for the phone under **Permissions**. The lowest of all limits applies, for admins too. See [Companion app](Companion-app).

## Good to know

- Messages sent from the panel and the change log show who did it.
- Notifications in the browser only come from nodes the user may read. ntfy is one common channel, set up by the admin.
- The relay for the phone app (port 4403) has no sign-in: any device in the local network can use the main node through it.
  `RELAY_PORT=0` turns it off.
- With `AUTH=false` there are no users; everyone who can open the page may do everything.
- Whoever runs the server can read everything in the database.
