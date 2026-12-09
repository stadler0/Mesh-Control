// Sitzung = eine verbundene Node mit ihrer eigenen Datenablage.
// Jede Node bekommt ein eigenes Postgres-Schema (node_<8 hex>, z. B. node_12ab34cd). Alle Abfragen laufen über einen Pool mit
// search_path auf dieses Schema, deshalb brauchen schema.sql, store.js und panel.js keine Spalte "zu welcher Node gehört das".
// Wechselt man in der Oberfläche auf eine andere Node, wird die Sitzung beendet und für die neue Node eine neue aufgebaut;
// die Daten der alten bleiben erhalten und sind beim nächsten Verbinden wieder da.
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

require('./core.js');
const { createStore } = require('./store.js');
const { createPanel } = require('./panel.js');

const schemaName = (num) => `node_${(num >>> 0).toString(16).padStart(8, '0')}`;

function encodeBatch(batch) {
  let size = 0;
  for (const f of batch) size += 10 + f.bytes.length;
  const buf = Buffer.alloc(size);
  let off = 0;
  for (const f of batch) {
    buf.writeUInt32LE(f.ms || 0, off); // Feld "seq" trägt hier die Millisekunden der Empfangszeit (0–999); store.js prüft keine Reihenfolge
    buf.writeUInt32LE(f.ts, off + 4);
    buf.writeUInt16LE(f.bytes.length, off + 8);
    f.bytes.copy(buf, off + 10);
    off += 10 + f.bytes.length;
  }
  return buf;
}

async function createSession({ adminPool, dbUrl, num, root, log, onTexts }) {
  const { MeshCore } = globalThis.Mesh;
  const schema = schemaName(num);
  await adminPool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`); // Name nur aus Hex-Ziffern gebaut
  const pool = new Pool({ connectionString: dbUrl, max: 5, options: `-c search_path=${schema}` });
  pool.on('error', (e) => log('Datenbank:', e.message));
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

  const core = new MeshCore(root);
  let panel = null;
  let self = null;
  const store = createStore({ pool, core, log, afterIngest: (x) => { panel?.afterIngest(x); if (onTexts && x.texts?.length && self) { try { onTexts(x.texts, self); } catch (e) { log('Benachrichtigung:', e.message); } } } });
  panel = createPanel({ pool, core, log, scrub: store.scrub, mesh: globalThis.Mesh });
  await store.init();
  await panel.init();

  let closed = false;
  let pending = [];
  let flushing = false;
  async function flush() {
    if (flushing || !pending.length || closed) return;
    flushing = true;
    try {
      while (pending.length && !closed) {
        const batch = pending.splice(0, 500);
        try {
          const r = await store.ingest(encodeBatch(batch), num);
          if (r.stored > 0 || r.frames > 50) log(`${r.frames} Frames, ${r.stored} neue Pakete`);
        } catch (e) {
          // Ein unverdaulicher Stapel darf den Rest nicht blockieren: Frames einzeln versuchen, defekte verwerfen
          log('Speichern fehlgeschlagen, versuche einzeln:', e.message);
          for (const f of batch) await store.ingest(encodeBatch([f]), num).catch((e2) => log('Frame verworfen:', e2.message));
        }
      }
    } finally { flushing = false; }
  }
  const flushTimer = setInterval(() => flush().catch((e) => log('Speichern:', e.message)), 1000);

  self = {
    num, schema, pool, core, panel,
    addFrame(bytes) {
      if (closed) return;
      const now = Date.now();
      pending.push({ ts: Math.floor(now / 1000), ms: now % 1000, bytes });
      if (pending.length > 50000) pending.splice(0, pending.length - 50000);
    },
    async status(data) {
      if (closed) return;
      await pool.query('INSERT INTO radio_status (receiver, data) VALUES ($1,$2)', [num, JSON.stringify(data || {})]);
      panel.onStatus();
    },
    async event(kind, text, data) {
      if (closed) return;
      await store.logEvent(num, kind, text, data).catch((e) => log('Ereignis nicht gespeichert:', e.message));
    },
    async cleanup() {
      // Zustandsmessungen (alle ~60 s) nach 180 Tagen löschen; Konfigurationsverlauf und Ereignisse bleiben
      await pool.query("DELETE FROM radio_status WHERE time < now() - interval '180 days'");
    },
    async close(reason) {
      if (closed) return;
      await flush().catch(() => {});
      closed = true;
      clearInterval(flushTimer);
      panel.dispose(reason);
      await pool.end().catch(() => {});
    },
  };
  return self;
}

module.exports = { createSession, schemaName };
