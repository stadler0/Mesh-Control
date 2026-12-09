// Tests des Mesh-Kerns ohne Datenbank und Netz (node test/core-test.js).
'use strict';
const pb = require('protobufjs/light');
require('../app/core.js');
const root = pb.Root.fromJSON(require('../app/mesh.json'));
const { MeshCore } = globalThis.Mesh;

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };

console.log('[1] "Nicht ansprechbar" (is_unmessagable) wird auch wieder zurückgesetzt');
const core = new MeshCore(root);
const n = core.node(0x7e57b001);
// Form wie ein echtes NODEINFO-Paket aus der Datenbank (Firmware 2.8 sendet das Feld mit oneof-Marker)
core.applyUser(n, { id: '!7e57b001', longName: 'Meshtastic 6bca', shortName: '6bca', hwModel: 'TRACKER_T1000_E', role: 'TRACKER', isUnmessagable: true, _isUnmessagable: 'isUnmessagable' });
check('true wird übernommen', n.user.isUnmessagable === true && n.unmessagable === true);
// Ältere Firmware lässt das optionale Feld ganz weg: das heißt "nicht gesetzt" = false
core.applyUser(n, { id: '!7e57b001', longName: 'Meshtastic 6bca', shortName: '6bca' });
check('fehlendes Feld setzt auf false zurück', n.user.isUnmessagable === false && n.unmessagable === false, JSON.stringify(n.user));
core.applyUser(n, { id: '!7e57b001', longName: 'Meshtastic 6bca', isUnmessagable: true });
core.applyUser(n, { id: '!7e57b001', longName: 'Stadler Mobil', isUnmessagable: false, _isUnmessagable: 'isUnmessagable' });
check('ausdrückliches false setzt zurück', n.user.isUnmessagable === false && n.unmessagable === false);
check('andere Felder bleiben erhalten', n.longName === 'Stadler Mobil' && n.shortName === '6bca');
// Über den normalen Weg: NodeInfo-Paket dekodieren
const User = root.lookupType('meshtastic.User');
const FromRadio = root.lookupType('meshtastic.FromRadio');
const frame = (u) => FromRadio.encode(FromRadio.fromObject({ packet: { from: 0x7e57b002, to: 0xffffffff, id: Math.floor(Math.random() * 1e6) + 1, rxTime: 1, rxRssi: -90, rxSnr: 3,
  decoded: { portnum: 4, payload: User.encode(User.fromObject(u)).finish() } } })).finish();
core.ingest(0, 0, frame({ id: '!7e57b002', longName: 'Router', isUnmessagable: true }));
check('NodeInfo-Paket mit true', core.nodes.get(0x7e57b002).unmessagable === true);
core.ingest(0, 0, frame({ id: '!7e57b002', longName: 'Router' }));
check('NodeInfo-Paket ohne Feld setzt zurück', core.nodes.get(0x7e57b002).unmessagable === false && core.nodes.get(0x7e57b002).user.isUnmessagable === false);

console.log('\n[2] Senden: Antwort und Reaktion im Datenpaket');
const ToRadio = root.lookupType('meshtastic.ToRadio');
const pkt = core.encodePacket({ to: 0xffffffff, portnum: 1, payload: Buffer.from('👍'), replyId: 4242, emoji: true });
const dec = ToRadio.decode(pkt.bytes).packet.decoded;
check('replyId und emoji gesetzt', dec.replyId === 4242 && dec.emoji === 1);
const plain = ToRadio.decode(core.encodePacket({ to: 0xffffffff, portnum: 1, payload: Buffer.from('x') }).bytes).packet.decoded;
check('ohne Bezug: keine Felder', !plain.replyId && !plain.emoji);

console.log('\n[3] Letzter Weiterleiter (Relay-Byte)');
// Wie im echten Netz am 09.12.2026: zwei Nodes enden auf 0xDF, nur der RAK4631 ist direkter Nachbar
const rc = new MeshCore(root);
rc.myNum = 0x4098cae3;
Object.assign(rc.node(0x2b1c3fdf), { longName: 'Meshtastic 3fdf', hwModel: 'RAK4631', hopsAway: 0, lastHeard: 1 });
Object.assign(rc.node(0x1f7844df), { hopsAway: 4, lastHeard: 2 });
let pk = rc.relayPick(0xdf, 0xb916492d);
check('direkter Nachbar ist eindeutig', pk.node?.num === 0x2b1c3fdf && pk.guess === false && pk.count === 2, JSON.stringify({ n: pk.node?.num, g: pk.guess }));
rc.node(0x1f7844df).hopsAway = 0;
pk = rc.relayPick(0xdf, 0xb916492d);
check('zwei direkte Nachbarn: geraten', pk.guess === true);
check('kein Kandidat', rc.relayPick(0x11, 1).node === null);

console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
process.exit(fail ? 1 : 0);
