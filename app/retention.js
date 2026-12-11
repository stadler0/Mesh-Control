// Aufbewahrungsdauer: alte Daten automatisch löschen, damit die Datenbank nicht unbegrenzt wächst.
// Gilt für die Daten ALLER gespeicherten Nodes (jedes Schema node_<hex>), nicht nur für die gerade verbundene.
// Einstellung in app_settings ('retention', JSON): Tage je Datenart, 0 = unbegrenzt aufbewahren (Standard, wie bisher).
// Gelöscht wird in Häppchen (höchstens BATCH Zeilen je Abfrage), damit die Datenbank nicht lange blockiert.
'use strict';

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const SCHEMA_RE = /^node_[0-9a-f]{8}$/;
const BATCH = 20000;
const MIN_DAYS = 7, MAX_DAYS = 3650;

// Datenart -> Tabellen mit Zeitspalte und Bedingung
const KINDS = {
  messages: [
    { table: 'packets', time: 'rx_time', where: "port = 'TEXT_MESSAGE_APP'" },
    { table: 'panel_out', time: 'time', where: "kind = 'text'" },
  ],
  packets: [
    { table: 'packets', time: 'rx_time', where: "port <> 'TEXT_MESSAGE_APP'" },
    { table: 'panel_out', time: 'time', where: "kind <> 'text'" },
    { table: 'bridge_log', time: 'time' },
  ],
  telemetry: [
    { table: 'telemetry', time: 'time' },
    { table: 'neighbors', time: 'time' },
  ],
  positions: [
    { table: 'positions', time: 'time' },
    { table: 'traceroutes', time: 'time' },
  ],
  // Nodes, die so lange nicht gehört wurden, aus der Node-Liste löschen (nie die eigene, nie Favoriten). Hört die Node sie
  // wieder, erscheint sie neu. Ihre Nachrichten und Messwerte bleiben (die haben eigene Fristen).
  nodes: [
    { table: 'nodes', time: 'last_heard', where: (schema) => `NOT COALESCE(is_favorite, false) AND num::text <> COALESCE((SELECT value FROM ${schema}.meta WHERE key = 'my_num'), '')` },
  ],
};
const DEFAULTS = { messages: 0, packets: 0, telemetry: 0, positions: 0, nodes: 0 };

function createRetention({ adminPool, log }) {
  const st = { running: false, lastRun: null, lastError: null };
  let timer = null;

  async function settings() {
    const r = await adminPool.query("SELECT value FROM app_settings WHERE key = 'retention'");
    let o = {};
    try { o = JSON.parse(r.rows[0]?.value || '{}'); } catch { /* Standard */ }
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) { const v = Number(o[k]); if (Number.isInteger(v) && v >= MIN_DAYS && v <= MAX_DAYS) out[k] = v; }
    return out;
  }

  async function save(body = {}) {
    const cur = await settings();
    const next = { ...cur };
    for (const k of Object.keys(DEFAULTS)) {
      if (body[k] === undefined) continue;
      const v = Number(body[k]);
      if (v === 0) { next[k] = 0; continue; }
      if (!Number.isInteger(v) || v < MIN_DAYS || v > MAX_DAYS) throw httpErr(400, `Aufbewahrung: erlaubt sind 0 (unbegrenzt) oder ${MIN_DAYS} bis ${MAX_DAYS} Tage.`);
      next[k] = v;
    }
    await adminPool.query("INSERT INTO app_settings (key, value) VALUES ('retention', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(next)]);
    return view();
  }

  async function schemas() {
    const r = await adminPool.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'node\\_%' ORDER BY nspname");
    return r.rows.map((x) => x.nspname).filter((s) => SCHEMA_RE.test(s));
  }
  async function tableExists(schema, table) {
    const r = await adminPool.query('SELECT to_regclass($1) AS t', [`${schema}.${table}`]);
    return !!r.rows[0].t;
  }

  // Größe der Datenbank und je gespeicherter Node (für die Anzeige)
  async function sizes() {
    const db = await adminPool.query('SELECT pg_database_size(current_database())::bigint AS n');
    const list = [];
    for (const s of await schemas()) {
      const r = await adminPool.query(`SELECT COALESCE(sum(pg_total_relation_size(c.oid)), 0)::bigint AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                       WHERE n.nspname = $1 AND c.relkind IN ('r', 'm')`, [s]);
      const name = (await adminPool.query('SELECT node_name FROM app_connections WHERE node_num = $1 ORDER BY last_seen DESC NULLS LAST LIMIT 1', [parseInt(s.slice(5), 16)])).rows[0]?.node_name || null;
      list.push({ schema: s, num: parseInt(s.slice(5), 16), name, bytes: Number(r.rows[0].n) });
    }
    return { total: Number(db.rows[0].n), nodes: list };
  }

  async function view() {
    return { settings: await settings(), running: st.running, lastRun: st.lastRun, lastError: st.lastError, limits: { min: MIN_DAYS, max: MAX_DAYS }, sizes: await sizes() };
  }

  // Ein Durchlauf: für jede Datenart mit Ablaufdatum in jedem Schema alles löschen, was älter ist
  async function run() {
    if (st.running) throw httpErr(409, 'Das Aufräumen läuft gerade.');
    st.running = true;
    const started = Date.now();
    const deleted = {};
    try {
      const s = await settings();
      for (const schema of await schemas()) {
        for (const [kind, days] of Object.entries(s)) {
          if (!days) continue;
          const cut = new Date(Date.now() - days * 86400e3);
          for (const t of KINDS[kind]) {
            if (!(await tableExists(schema, t.table))) continue;
            const where = typeof t.where === 'function' ? t.where(schema) : t.where;
            const cond = `${t.time} < $1${where ? ` AND ${where}` : ''}`;
            for (;;) {
              // Namen kommen nur aus der festen Liste oben bzw. aus geprüften Schemanamen (node_ + 8 Hex-Ziffern)
              const r = await adminPool.query(`DELETE FROM ${schema}.${t.table} WHERE ctid IN (SELECT ctid FROM ${schema}.${t.table} WHERE ${cond} LIMIT ${BATCH})`, [cut]);
              deleted[kind] = (deleted[kind] || 0) + r.rowCount;
              if (r.rowCount < BATCH) break;
            }
          }
        }
      }
      const total = Object.values(deleted).reduce((a, b) => a + b, 0);
      st.lastRun = { time: Date.now(), secs: Math.round((Date.now() - started) / 100) / 10, deleted, total };
      st.lastError = null;
      if (total) log(`Aufbewahrung: ${total} alte Einträge gelöscht (${Object.entries(deleted).map(([k, v]) => `${k} ${v}`).join(', ')})`);
      return st.lastRun;
    } catch (e) {
      st.lastError = { time: Date.now(), message: e.message };
      log('Aufbewahrung fehlgeschlagen:', e.message);
      throw httpErr(500, `Aufräumen fehlgeschlagen: ${e.message}`);
    } finally { st.running = false; }
  }

  function init() {
    // stündlich; der erste Lauf kurz nach dem Start
    timer = setInterval(() => { run().catch(() => {}); }, 3600e3);
    if (timer.unref) timer.unref();
    setTimeout(() => { run().catch(() => {}); }, 60e3).unref?.();
  }

  return { init, view, save, run, settings };
}

module.exports = { createRetention };
