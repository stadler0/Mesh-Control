// Erzeugt app/mesh.json (Meshtastic-Protobufs als protobufjs-JSON) aus den offiziellen .proto-Dateien.
// Die Protobufs gehören dem Meshtastic-Projekt (GPL-3.0) und liegen deshalb NICHT in diesem Repo:
// der Docker-Build bzw. "npm run protos" lädt sie von github.com/meshtastic/protobufs (Version siehe PROTOBUFS_VERSION).
//
// Aufruf: node tools/gen-mesh-json.js <Ordner der entpackten protobufs> [Ausgabedatei]
'use strict';

const fs = require('fs');
const path = require('path');
const protobuf = require('protobufjs');

const src = process.argv[2];
const out = process.argv[3] || path.join(__dirname, '..', 'mesh.json');
if (!src || !fs.existsSync(path.join(src, 'meshtastic', 'mesh.proto'))) {
  console.error('Aufruf: node tools/gen-mesh-json.js <Ordner mit meshtastic/mesh.proto> [Ausgabe]');
  process.exit(1);
}

// Einstiegsdateien; alles, was sie importieren, kommt automatisch dazu
// (mesh_beacon gibt es erst ab Firmware 2.8; fehlende Dateien älterer Versionen werden übersprungen)
const ENTRY = ['mesh', 'portnums', 'telemetry', 'admin', 'config', 'module_config', 'channel', 'mqtt', 'paxcount', 'storeforward', 'remote_hardware', 'atak', 'mesh_beacon']
  .map((f) => `meshtastic/${f}.proto`).filter((f) => fs.existsSync(path.join(src, f)));

const root = new protobuf.Root();
root.resolvePath = (origin, target) => {
  if (path.isAbsolute(target)) return target;
  for (const base of [src, origin ? path.dirname(origin) : src]) {
    const p = path.join(base, target);
    if (fs.existsSync(p)) return p;
  }
  // google/protobuf/*.proto (z. B. descriptor.proto für Feld-Optionen) bringt protobufjs selbst mit
  return require.resolve(`protobufjs/${target}`, { paths: [__dirname] });
};
root.loadSync(ENTRY.map((f) => path.join(src, f)), { keepCase: false });
root.resolveAll();
const json = root.toJSON();
fs.writeFileSync(out, JSON.stringify(json));
const n = json.nested?.meshtastic?.nested || {};
console.log(`${out}: ${Object.keys(n).length} Typen unter meshtastic`);
