# Companion app protocol

How the [Mesh-Control Companion](https://github.com/stadler0/MeshControl-Companion) app talks to Mesh Control. This is
the contract between the two projects: both sides are changed together, and this file is updated with them.

Current version: **2** (Mesh Control 0.11). Oldest version still accepted by the server: **1**.

## Pairing

*Connection › Add node › Phone* creates a pairing and shows a QR code with this link once:

```
meshcontrol://pair?u=<server>&t=<token>&n=<name>&a=<access>
```

| Parameter | Meaning |
|---|---|
| `u` | Base address of the server, `https://…` |
| `t` | Access token of this phone (random, 43 characters). The server only stores its SHA-256 hash |
| `n` | Name of the phone in Mesh Control |
| `a` | Access level set in Mesh Control (since version 2, informational) |

Unknown parameters must be ignored.

## Connection

WebSocket at `<server>/api/companion/ws`, over TLS, with these request headers:

| Header | Meaning |
|---|---|
| `Authorization: Bearer <token>` | Required. Never put the token into the URL |
| `X-MeshControl-Protocol: 2` | Protocol version of the app. Missing means 1 |
| `X-MeshControl-App: 2.8.6-mc.1` | App version, shown in Mesh Control (at most 40 characters) |

Answers other than a successful upgrade:

| Status | Meaning | What the app does |
|---|---|---|
| 401 | Token unknown or revoked | Stop, ask to pair again |
| 403 | Not HTTPS, or host/origin not allowed | Try again later |
| 426 | App too old; `X-MeshControl-Min-Protocol` names the oldest accepted version | Stop, ask to update |

Close codes: `4000` another connection with the same token took over (stop), `4001` pairing removed or renewed (stop,
pair again), `1001` server shuts down. After every other code the app reconnects with growing pauses (5 to 60 s).

### Versions

Each side states its version and both use the features of the **lower** one. A newer app is always accepted; if the
server is too old for it, the app says so. The version is raised only when the meaning of something changes. New
optional fields and message types do not need a new version, because both sides ignore what they do not know.

## Binary messages: the node's data stream

The framed bytes of the Meshtastic stream API (`0x94 0xC3`, length as two bytes big endian, protobuf of at most
512 bytes):

- **App to server:** `FromRadio`. One message may hold several frames
- **Server to app:** `ToRadio`, one frame per message

Rules for the app:

- `want_config_id` from the server is passed to the node; the answer goes only to the server
- Texts sent in the app are also sent to the server as a packet of the own node (`from` = own node)
- Packets received while the server is unreachable are buffered (up to 2,000) and delivered after the server's
  configuration request is complete, with their original `rx_time`

### Confirmed delivery (since version 2)

A broken connection is often noticed only after up to a minute, and everything sent until then would be lost. Therefore
the app counts the binary messages it sends on a connection, starting at 1, and keeps the packets among them until the
server confirms the count with `ack` (at most one per second). Whatever is still unconfirmed when the connection ends is
put in front of the buffer and sent again after reconnecting. The server discards packets it already has (same sender,
packet ID and port). The count starts again with every connection. When the phone changes to another node, the app drops
what it still holds from the previous one.

The server only takes data from nodes approved for this phone. The first node after pairing is approved automatically,
every other one waits for approval in Mesh Control.

## Text messages: control (JSON)

Unknown `type` values and fields must be ignored.

**Server to app**

| Message | Meaning |
|---|---|
| `{"type":"hello","protocol":2,"minProtocol":1,"version":"0.11.0","access":"send"}` | First message after connecting (since 2) |
| `{"type":"access","access":"manage"}` | Access level changed in Mesh Control (since 2) |
| `{"type":"ack","n":123}` | The server has received the first 123 binary messages of this connection (since 2) |
| `{"type":"notice","code":"node_pending","node":"!7e570006","status":"…"}` | Hint to show. Codes: `node_pending`, `node_denied`, `null` = clear. `status` is a ready-made German text for apps that do not know the code |

A server older than version 2 sends no `hello`, and notices only as `{"status": "…"}` or `{"status": null}`.

**App to server**

| Message | Meaning |
|---|---|
| `{"type":"state","access":"send"}` | Access level allowed in the app; sent after connecting and on every change (since 2) |

## Access levels

| Level | The server may |
|---|---|
| `data` | only receive (default on both sides) |
| `send` | also send messages and requests through the node |
| `manage` | also change the settings of the phone's **own** node (admin messages) |

The level is set twice. In the **app**, the owner of the node decides what the server may do with it; nobody can override
that in Mesh Control. In **Mesh Control**, the setting per phone limits what the panel itself sends through that phone
(messages, automations, settings), even if the owner allows more. The **lower** one applies, and each side enforces its own. Admin messages to other nodes are never allowed through a phone. Packets whose content cannot be read (already
encrypted) need `manage`. `want_config_id` and `heartbeat` are always allowed; other `ToRadio` types never are.

Phones paired before Mesh Control 0.11 keep `manage` on the server side, so that only the switch in the app decides, as
before.
