Everything for looking after the node and the database is under **Status › Maintenance**.

## Reload and reboot

- **Reload from node** asks the node again for its complete configuration. It changes nothing on the node.
- **Reboot node** restarts it; it is not reachable for about half a minute and Mesh Control reconnects by itself.
  Shutting the node down is deliberately not possible, because a remote node does not turn itself on again.

## Export data

Downloads the stored messages, readings, positions or the node list of the current node as CSV or JSON, for a chosen
time range.

## Database backup

Creates a backup of the whole database with `pg_dump`, on demand or automatically every day or week at a set hour,
keeping the last N automatic backups. Backups are stored in the Docker volume `backups` and can be downloaded. A backup
contains your messages and the password hash, so store it safely.

Restoring replaces all current data and is only possible on the server, in the folder with `docker-compose.yml`:

```bash
docker compose cp app:/data/backups/<file>.dump ./restore.dump   # or use a downloaded file
docker compose stop app
docker compose exec -T db pg_restore -U meshcontrol -d meshcontrol --clean --if-exists --no-owner < restore.dump
docker compose start app
```

A backup from an older version can be restored as well; the app updates it at the next start. `pg_restore` may then report
that a schema `node_…` already exists, which is harmless. Users created since that backup are kept, and everyone has to
sign in again.

## Back up configuration

Saves all settings of the node (name, device, radio, channels, modules) as a JSON file. WiFi access, private keys,
admin keys and passwords never go into the file; channel keys only if you tick the box (whoever has such a file can read
the channels).

To restore, choose a saved file. Mesh Control shows what differs from the node, and you pick the sections to apply.
WiFi/network and security are never taken from a file. The node reboots once afterwards.

## Change log

Every change made through Mesh Control with old and new value and the result of the check: *sent*, *confirmed*,
*mismatch* or *failed*. Keys and passwords never appear in it.
