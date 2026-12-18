# Security Policy

Mesh Control can fully control a Meshtastic node, including settings that can cut the node off permanently.
Security reports are therefore taken seriously.

## Supported versions

| Version | Supported |
|---|---|
| latest release (0.1.x) | yes |
| older versions | no, please update |

## Reporting a vulnerability

**Please do not open a public issue.** Report it privately through GitHub:

1. Go to [Security → Report a vulnerability](https://github.com/stadler0/Mesh-Control/security/advisories/new).
2. Describe the problem, the affected version and the steps to reproduce it. A proof of concept helps.

You will get a first answer within 7 days. Once the problem is confirmed, a fix is prepared and released, and the
report is published as a security advisory. Credit is given if you wish.

## Scope

In scope, for example:

- bypassing the sign-in or the `LAN_ONLY` restriction
- cross-site request forgery or cross-site scripting in the web UI
- disclosure of node secrets (channel keys, WiFi password, private keys) through the UI, API, logs or database
- sending packets or changing node settings without the required confirmation
- feeding data through the companion app without a valid pairing code, or for a node that was not approved

Out of scope:

- running Mesh Control with `AUTH=false` or exposed to the internet without TLS against the documentation
- weaknesses of the Meshtastic firmware or protocol themselves (please report those to the
  [Meshtastic project](https://github.com/meshtastic/firmware/security))
- denial of service through excessive requests from an already signed-in user

## Hardening tips

- Keep `AUTH=true`; the password must meet the rule (10+ characters, lower/upper case, digit, special character).
- Keep `LAN_ONLY=true`; for remote access prefer a VPN (for example WireGuard) over opening the port.
- If it must be reachable from the internet, use public mode (`LAN_ONLY=false`): HTTPS through a reverse proxy with
  `TRUST_PROXY=true` and two-factor sign-in are then enforced. Turn on two-factor sign-in in LAN mode as well.
- Treat a phone pairing code like a password. If a phone is lost, use *New pairing code* or delete the phone under
  *Saved nodes*; the old code stops working at once.
- Update regularly: `docker compose pull && docker compose up -d`.
