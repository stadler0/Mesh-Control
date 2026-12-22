// Datenbank-Backup: Sicherung der ganzen Datenbank mit pg_dump (eigenes Format, komprimiert) in BACKUP_DIR,
// auf Knopfdruck oder automatisch nach Zeitplan mit Aufbewahrung. Herunterladen und Löschen über die Oberfläche.
// Wiederherstellen geht bewusst nicht über die Oberfläche (überschreibt alles), sondern mit pg_restore (siehe README).
// Einstellungen in app_settings: backup.interval (off | daily | weekly), backup.hour (0-23), backup.keep (Anzahl).
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const NAME_RE = /^mesh-control-(auto|manual)-\d{8}-\d{6}\.dump$/;
const INTERVALS = { off: 0, daily: 86400e3, weekly: 7 * 86400e3 };

function createBackup({ adminPool, dbUrl, log, dir = process.env.BACKUP_DIR || '/data/backups', pgDump = process.env.PG_DUMP || 'pg_dump' }) {
  const st = { running: false, lastError: null, lastRun: null, tool: null, toolError: null };
  let timer = null;

  // Zugangsdaten nicht in die Befehlszeile (sonst in der Prozessliste sichtbar), sondern über PG*-Umgebungsvariablen
  function pgEnv() {
    const u = new URL(dbUrl);
    const env = { ...process.env, PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username),
      PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')) };
    const ssl = u.searchParams.get('sslmode');
    if (ssl) env.PGSSLMODE = ssl;
    return env;
  }

  function checkTool() {
    return new Promise((resolve) => {
      execFile(pgDump, ['--version'], { timeout: 10000 }, (err, out) => {
        if (err) { st.tool = null; st.toolError = err.code === 'ENOENT' ? 'pg_dump ist nicht installiert' : err.message; }
        else { st.tool = String(out).trim(); st.toolError = null; }
        resolve();
      });
    });
  }

  async function settings() {
    const r = await adminPool.query("SELECT key, value FROM app_settings WHERE key LIKE 'backup.%'");
    const m = Object.fromEntries(r.rows.map((x) => [x.key.slice(7), x.value]));
    return {
      interval: m.interval in INTERVALS ? m.interval : 'off',
      hour: Number.isInteger(Number(m.hour)) ? Math.min(23, Math.max(0, Number(m.hour))) : 3,
      keep: Number(m.keep) > 0 ? Math.min(100, Number(m.keep)) : 7,
    };
  }

  async function saveSettings(body = {}) {
    const cur = await settings();
    const next = {
      interval: body.interval in INTERVALS ? body.interval : cur.interval,
      hour: body.hour != null && Number.isInteger(Number(body.hour)) && Number(body.hour) >= 0 && Number(body.hour) <= 23 ? Number(body.hour) : cur.hour,
      keep: body.keep != null && Number.isInteger(Number(body.keep)) && Number(body.keep) >= 1 && Number(body.keep) <= 100 ? Number(body.keep) : cur.keep,
    };
    for (const [k, v] of Object.entries(next)) {
      await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', ['backup.' + k, String(v)]);
    }
    return view();
  }

  function files() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    return names.filter((n) => NAME_RE.test(n)).map((n) => {
      const s = fs.statSync(path.join(dir, n));
      return { name: n, size: s.size, time: s.mtime.getTime(), auto: n.includes('-auto-') };
    }).sort((a, b) => b.time - a.time);
  }

  function dirState() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.code === 'EACCES' ? 'Keine Schreibrechte im Backup-Ordner' : e.message }; }
  }

  async function view() {
    const list = files();
    return {
      dir, writable: dirState(), tool: st.tool, toolError: st.toolError, running: st.running, lastError: st.lastError, lastRun: st.lastRun,
      settings: await settings(), files: list, totalBytes: list.reduce((s, f) => s + f.size, 0), next: await nextRun(list),
    };
  }

  const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

  // Backup schreiben: erst unter .part-Namen, nach Erfolg umbenennen (halbe Dateien tauchen nie in der Liste auf)
  async function create(kind = 'manual') {
    if (st.running) throw httpErr(409, 'Es läuft schon ein Backup.');
    if (!st.tool) await checkTool();
    if (!st.tool) throw httpErr(503, `Backup nicht möglich: ${st.toolError}`);
    const d = dirState();
    if (!d.ok) throw httpErr(503, `Backup nicht möglich: ${d.error}`);
    const name = `mesh-control-${kind}-${stamp(new Date())}.dump`;
    const full = path.join(dir, name), part = full + '.part';
    st.running = true;
    const started = Date.now();
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(part, { mode: 0o600 });
        const p = spawn(pgDump, ['--format=custom', '--compress=6', '--no-owner', '--no-privileges'], { env: pgEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        p.stderr.on('data', (c) => { err = (err + c).slice(-2000); });
        p.stdout.pipe(out);
        p.on('error', reject);
        p.on('close', (code) => out.end(() => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `pg_dump endete mit Code ${code}`)))));
      });
      fs.renameSync(part, full);
      const size = fs.statSync(full).size;
      st.lastError = null;
      st.lastRun = { time: Date.now(), name, size, secs: Math.round((Date.now() - started) / 100) / 10, kind };
      log(`Backup erstellt: ${name} (${Math.round(size / 1024)} KiB)`);
      if (kind === 'auto') prune((await settings()).keep);
      return { name, size };
    } catch (e) {
      try { fs.unlinkSync(part); } catch { /* egal */ }
      st.lastError = { time: Date.now(), message: e.message };
      log('Backup fehlgeschlagen:', e.message);
      throw httpErr(500, `Backup fehlgeschlagen: ${e.message}`);
    } finally { st.running = false; }
  }

  // Automatische Backups über der Aufbewahrungszahl löschen (von Hand erstellte bleiben, bis man sie selbst löscht)
  function prune(keep) {
    const auto = files().filter((f) => f.auto);
    for (const f of auto.slice(keep)) {
      try { fs.unlinkSync(path.join(dir, f.name)); log(`Altes Backup gelöscht: ${f.name}`); } catch (e) { log('Backup löschen:', e.message); }
    }
  }

  function remove(name) {
    if (!NAME_RE.test(name || '')) throw httpErr(400, 'Ungültiger Dateiname');
    try { fs.unlinkSync(path.join(dir, name)); } catch (e) { throw httpErr(e.code === 'ENOENT' ? 404 : 500, e.code === 'ENOENT' ? 'Backup nicht gefunden' : e.message); }
    return { ok: true };
  }

  // Herunterladen: fester Name aus der Liste, nie ein Pfad aus der Anfrage
  function download(name, res, headers) {
    if (!NAME_RE.test(name || '')) throw httpErr(400, 'Ungültiger Dateiname');
    const full = path.join(dir, name);
    let size;
    try { size = fs.statSync(full).size; } catch { throw httpErr(404, 'Backup nicht gefunden'); }
    res.writeHead(200, { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    fs.createReadStream(full).on('error', (e) => { log('Backup lesen:', e.message); res.destroy(); }).pipe(res);
  }

  // Zeitplan: täglich zur eingestellten Stunde (Ortszeit des Servers, TZ). Fällig ist ein Lauf, wenn das letzte automatische Backup
  // vor dem jüngsten Termin liegt (wöchentlich: mehr als 6 Tage davor). Verpasste Termine (Dienst war aus) werden beim Start nachgeholt.
  function latestSlot(hour, now = Date.now()) {
    const d = new Date(now); d.setMinutes(0, 0, 0); d.setHours(hour);
    if (d.getTime() > now) d.setDate(d.getDate() - 1);
    return d.getTime();
  }
  async function nextRun(list = files(), now = Date.now()) {
    const s = await settings();
    const iv = INTERVALS[s.interval];
    if (!iv) return null;
    const lastAuto = list.find((f) => f.auto);
    const slack = iv - 86400e3;
    let slot = latestSlot(s.hour, now);
    if (!lastAuto || lastAuto.time < slot - slack) return slot;  // fällig (ab jetzt)
    for (let i = 0; i < 8; i++) {
      const d = new Date(slot); d.setDate(d.getDate() + 1); d.setHours(s.hour); slot = d.getTime();
      if (lastAuto.time < slot - slack) return slot;
    }
    return slot;
  }

  async function tick() {
    try {
      const next = await nextRun();
      if (next && Date.now() >= next && !st.running) await create('auto').catch(() => {});
    } catch (e) { log('Backup-Zeitplan:', e.message); }
  }

  async function init() {
    await checkTool();
    if (!st.tool) log(`Backup: ${st.toolError} (Backups aus der Oberfläche sind nicht möglich)`);
    timer = setInterval(tick, 5 * 60e3);
    if (timer.unref) timer.unref();
    setTimeout(tick, 30e3).unref?.();
  }

  return { init, view, saveSettings, create, remove, download, _test: { nextRun, prune, files } };
}

module.exports = { createBackup, NAME_RE };
