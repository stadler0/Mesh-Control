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

Out of scope:

- running Mesh Control with `AUTH=false` or exposed to the internet without TLS against the documentation
- weaknesses of the Meshtastic firmware or protocol themselves (please report those to the
  [Meshtastic project](https://github.com/meshtastic/firmware/security))
- denial of service through excessive requests from an already signed-in user

## Hardening tips

- Keep `AUTH=true` and use a strong password.
- Keep `LAN_ONLY=true`; for remote access prefer a VPN (for example WireGuard) over opening the port.
- Behind a reverse proxy use HTTPS and set `TRUST_PROXY=true`.
- Update regularly: `docker compose pull && docker compose up -d`.
