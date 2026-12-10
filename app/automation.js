// Automatisierung: automatische Antworten auf Stichworte und geplante Nachrichten, über die verbundene Node.
//   Antworten  Regel = Stichwort (genau, am Anfang oder enthalten) -> Antworttext mit Platzhaltern, z. B. "ping" -> "pong · SNR {snr} dB".
//              Gilt für Direktnachrichten und/oder gewählte Kanäle. Auf Kanälen geht die Antwort als "Antwort auf" an den Kanal.
//   Geplant    Text zu einer Uhrzeit an bestimmten Wochentagen an einen Kanal oder eine Node.
// Gesendet wird über panel.sendText (gleiche Prüfungen und Grenzen wie aus der Oberfläche, zählt zum Stundenlimit), mit der
// Kennung "automation" (in der Oberfläche als "Bot" markiert). Schutz gegen Schleifen und Flut: nie auf eigene Nachrichten,
// Reaktionen oder alte Nachrichten (nach dem Verbinden), je Absender und Regel höchstens einmal pro Wartezeit, insgesamt
// höchstens MAX_PER_HOUR automatische Sendungen pro Stunde.
// Einstellungen in app_settings ('automation'), Verlauf in app_auto_log.
'use strict';

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const BROADCAST = 0xffffffff;
const AUTO_CLIENT = 'automation';
const MAX_RULES = 20, MAX_SCHEDULES = 20;
const MAX_PER_HOUR = 30;
const MAX_AGE_MS = 120000;        // ältere Nachrichten (z. B. nach dem Verbinden nachgeliefert) nicht beantworten
const MODES = ['exact', 'start', 'contains'];
const DAYS = [1, 2, 3, 4, 5, 6, 0]; // Mo..So (Date.getDay)
const TICK_MS = 20000;
const LATE_MS = 15 * 60000;       // eine geplante Nachricht, die so lange verpasst ist (Dienst aus), entfällt für heute

const DEFAULTS = {
  replies: { enabled: false, dm: true, channels: [], cooldownSecs: 60,
    rules: [{ id: 'ping', enabled: true, match: 'ping', mode: 'exact', reply: 'pong · {hops} · SNR {snr} dB · RSSI {rssi}' }] },
  schedules: [],
};

const TXT = {
  de: { direct: 'direkt', hop: '1 Hop', hops: (n) => `${n} Hops`, mqtt: 'über MQTT', unknown: 'Weg unbekannt' },
  en: { direct: 'direct', hop: '1 hop', hops: (n) => `${n} hops`, mqtt: 'via MQTT', unknown: 'path unknown' },
};

const byteLen = (s) => Buffer.byteLength(String(s), 'utf8');
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

function createAutomation({ adminPool, log, getSession, getSessions = () => [getSession()].filter(Boolean), getLang }) {
  let cfg = JSON.parse(JSON.stringify(DEFAULTS));
  let state = { ran: {} };          // ran: Plan-ID -> 'YYYY-MM-DD' (zuletzt gesendet)
  const cooldown = new Map();       // "<regel>|<absender>" -> Zeitpunkt
  const seen = new Map();           // "<absender>:<paket-id>" -> Zeitpunkt (nicht doppelt antworten)
  const sentTimes = [];             // Zeitpunkte automatischer Sendungen (Stundenlimit)
  const queue = [];                 // { to, channel, text, replyId, why, tries }
  let busy = false, timer = null;

  async function get(key) { return (await adminPool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value; }
  async function put(key, value) {
    await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }

  async function init() {
    await adminPool.query(`CREATE TABLE IF NOT EXISTS app_auto_log (
      id BIGSERIAL PRIMARY KEY, time TIMESTAMPTZ NOT NULL DEFAULT now(), node BIGINT, kind TEXT NOT NULL, target TEXT, text TEXT, ok BOOLEAN, detail TEXT)`);
    await adminPool.query('CREATE INDEX IF NOT EXISTS app_auto_log_time ON app_auto_log (time)');
    try { const v = JSON.parse((await get('automation')) || 'null'); if (v) cfg = check(v); } catch (e) { log('Automatisierung: Einstellungen ungültig, Standard:', e.message); }
    try { state = { ran: {}, ...JSON.parse((await get('automation.state')) || '{}') }; } catch { /* Standard */ }
    timer = setInterval(() => { tick().catch((e) => log('Automatisierung:', e.message)); }, TICK_MS);
    if (timer.unref) timer.unref();
  }

  // ---- Einstellungen prüfen ---------------------------------------------------------------------------------------------
  const str = (v, max, name, allowEmpty) => {
    const s = String(v ?? '').replace(/\r\n?/g, '\n').trim();
    if (!s && !allowEmpty) throw httpErr(400, `${name}: darf nicht leer sein.`);
    if (byteLen(s) > max) throw httpErr(400, `${name}: höchstens ${max} Byte.`);
    return s;
  };
  const id = (v) => (/^[a-z0-9_-]{1,24}$/i.test(String(v || '')) ? String(v) : Math.random().toString(36).slice(2, 10));
  function check(d) {
    const out = JSON.parse(JSON.stringify(DEFAULTS));
    const r = d.replies || {};
    out.replies.enabled = !!r.enabled;
    out.replies.dm = r.dm === undefined ? true : !!r.dm;
    if (!Array.isArray(r.channels || [])) throw httpErr(400, 'Ungültige Kanäle.');
    out.replies.channels = [...new Set((r.channels || []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 7))];
    const cd = Number(r.cooldownSecs ?? 60);
    if (!Number.isInteger(cd) || cd < 10 || cd > 86400) throw httpErr(400, 'Wartezeit: erlaubt sind 10 bis 86400 Sekunden.');
    out.replies.cooldownSecs = cd;
    if (r.rules !== undefined) {
      if (!Array.isArray(r.rules) || r.rules.length > MAX_RULES) throw httpErr(400, `Höchstens ${MAX_RULES} Regeln.`);
      out.replies.rules = r.rules.map((x) => {
        const mode = MODES.includes(x.mode) ? x.mode : 'exact';
        return { id: id(x.id), enabled: x.enabled === undefined ? true : !!x.enabled, match: str(x.match, 60, 'Stichwort'), mode, reply: str(x.reply, 200, 'Antwort') };
      });
    }
    if (d.schedules !== undefined) {
      if (!Array.isArray(d.schedules) || d.schedules.length > MAX_SCHEDULES) throw httpErr(400, `Höchstens ${MAX_SCHEDULES} geplante Nachrichten.`);
      out.schedules = d.schedules.map((x) => {
        if (!/^(ch:[0-7]|dm:\d{1,10})$/.test(String(x.to || ''))) throw httpErr(400, 'Ungültiges Ziel einer geplanten Nachricht.');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(x.at || ''))) throw httpErr(400, 'Uhrzeit im Format HH:MM angeben.');
        const days = [...new Set((Array.isArray(x.days) ? x.days : []).map(Number).filter((v) => DAYS.includes(v)))];
        if (!days.length) throw httpErr(400, 'Mindestens einen Wochentag wählen.');
        return { id: id(x.id), enabled: x.enabled === undefined ? true : !!x.enabled, to: String(x.to), at: String(x.at), days, text: str(x.text, 200, 'Text') };
      });
    }
    return out;
  }

  async function save(d = {}) {
    cfg = check({ ...cfg, ...d, replies: { ...cfg.replies, ...(d.replies || {}) } });
    await put('automation', JSON.stringify(cfg));
    return view();
  }

  async function view() {
    const { rows } = await adminPool.query('SELECT id, time, kind, target, text, ok, detail FROM app_auto_log ORDER BY id DESC LIMIT 30');
    const s = getSession();
    const now = Date.now();
    return { config: cfg, log: rows, maxPerHour: MAX_PER_HOUR, sentLastHour: sentTimes.filter((t) => now - t < 3600e3).length,
      tz: process.env.TZ || 'UTC', channels: s ? s.panel.activeChannels().map((c) => ({ index: c.index, name: c.name })) : [] };
  }

  // ---- Platzhalter ------------------------------------------------------------------------------------------------------
  async function lang() { return (await getLang().catch(() => 'en')) === 'de' ? 'de' : 'en'; }
  function clock(d = new Date()) {
    const tz = process.env.TZ || 'UTC';
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(d).map((x) => [x.type, x.value]));
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
    return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, wd, dateDe: `${p.day}.${p.month}.${p.year}` };
  }
  async function fill(text, s, t, L) {
    const T = TXT[L];
    const c = clock();
    const num = (v, d = 1) => (v == null ? '?' : L === 'de' ? Number(v).toFixed(d).replace('.', ',') : Number(v).toFixed(d));
    const vars = {
      node: () => s.core.nodeName(s.num), time: () => c.hm, date: () => (L === 'de' ? c.dateDe : c.date),
    };
    if (t) {
      Object.assign(vars, {
        name: () => s.core.nodeName(t.from >>> 0), short: () => s.core.nodes.get(t.from >>> 0)?.shortName || '?',
        snr: () => num(t.snr), rssi: () => (t.rssi == null ? '?' : String(t.rssi)),
        hops: () => (t.viaMqtt ? T.mqtt : t.hops == null ? T.unknown : t.hops === 0 ? T.direct : t.hops === 1 ? T.hop : T.hops(t.hops)),
      });
    }
    if (/\{online\}/.test(text)) {
      const r = await s.pool.query("SELECT count(*)::int AS n FROM nodes WHERE last_heard > now() - interval '2 hours' AND num <> $1", [s.num]);
      vars.online = () => String(r.rows[0].n);
    }
    let out = text.replace(/\{(\w+)\}/g, (m, k) => (vars[k] ? vars[k]() : m));
    // Funk-Limit: lieber kürzen als gar nicht senden
    while (byteLen(out) > 200) out = out.slice(0, -1);
    return out;
  }

  // ---- Senden (mit Warteschlange: das Panel lässt Texte nur mit Abstand durch) --------------------------------------------
  const underLimit = () => { const now = Date.now(); while (sentTimes.length && now - sentTimes[0] > 3600e3) sentTimes.shift(); return sentTimes.length < MAX_PER_HOUR; };
  function enqueue(item) { if (queue.length < 20) { queue.push({ tries: 0, ...item }); pump(); } }
  async function logSend(s, kind, target, text, ok, detail) {
    await adminPool.query('INSERT INTO app_auto_log (node, kind, target, text, ok, detail) VALUES ($1,$2,$3,$4,$5,$6)', [s?.num ?? null, kind, target, text, ok, detail || null]).catch(() => {});
  }
  async function pump() {
    if (busy || !queue.length) return;
    busy = true;
    try {
      while (queue.length) {
        const it = queue[0];
        // Antworten gehen über die Node, die die Nachricht empfangen hat; geplante Nachrichten über die Haupt-Node
        const s = it.s ? (getSessions().includes(it.s) ? it.s : null) : getSession();
        if (!s) { queue.shift(); continue; }
        if (!underLimit()) {
          queue.shift();
          await logSend(s, it.why, it.target, it.text, false, `Grenze von ${MAX_PER_HOUR} automatischen Nachrichten pro Stunde erreicht`);
          continue;
        }
        try {
          await s.panel.sendText({ to: it.to, channel: it.channel, text: it.text, replyId: it.replyId || 0 }, AUTO_CLIENT);
          sentTimes.push(Date.now());
          queue.shift();
          await logSend(s, it.why, it.target, it.text, true);
          log(`Automatisierung (${it.why}): ${it.target}: ${it.text}`);
        } catch (e) {
          // Zu kurz nach der letzten Nachricht: gleich nochmal; andere Fehler (kein Funk, Sendezeit, Limit) nicht ewig wiederholen
          if (e.status === 429 && /Moment/.test(e.message) && it.tries++ < 10) { await new Promise((r) => setTimeout(r, 1500)); continue; }
          queue.shift();
          await logSend(s, it.why, it.target, it.text, false, e.message);
          log(`Automatisierung (${it.why}) nicht gesendet: ${e.message}`);
        }
      }
    } finally { busy = false; }
  }

  // ---- Antworten auf empfangene Nachrichten (aus session.js, wie die Benachrichtigungen) -----------------------------------
  function ruleFor(text) {
    const t = norm(text);
    return cfg.replies.rules.find((r) => {
      if (!r.enabled) return false;
      const m = norm(r.match);
      return r.mode === 'exact' ? t === m : r.mode === 'start' ? t === m || t.startsWith(m + ' ') : t.includes(m);
    });
  }
  function onTexts(texts, s) {
    if (!cfg.replies.enabled || !cfg.replies.rules.length) return;
    const me = s.core.myNum;
    const now = Date.now();
    for (const t of texts) {
      if (t.local || t.from === me || t.emoji) continue;
      const dm = t.to === me, ch = t.to === BROADCAST;
      if (dm ? !cfg.replies.dm : !(ch && cfg.replies.channels.includes(t.channel || 0))) continue;
      // Alter nach der Empfangszeit bei Mesh Control (die Uhr der Node kann falsch gehen)
      if (t.recv && now - t.recv > MAX_AGE_MS) continue;
      const key = `${t.from}:${t.id}`;
      if (seen.has(key)) continue;
      seen.set(key, now);
      if (seen.size > 2000) for (const [k, v] of seen) { if (now - v > 3600e3) seen.delete(k); }
      const n = s.core.nodes.get(t.from >>> 0);
      if (n?.isIgnored) continue;
      const rule = ruleFor(t.text);
      if (!rule) continue;
      const ck = `${rule.id}|${t.from}`;
      if (now - (cooldown.get(ck) || 0) < cfg.replies.cooldownSecs * 1000) continue;
      cooldown.set(ck, now);
      (async () => {
        const text = await fill(rule.reply, s, t, await lang());
        enqueue({ s, to: dm ? t.from >>> 0 : BROADCAST, channel: dm ? 0 : t.channel || 0, text, replyId: t.id >>> 0, why: 'reply',
          target: dm ? `dm:${t.from >>> 0}` : `ch:${t.channel || 0}` });
      })().catch((e) => log('Automatisierung:', e.message));
    }
  }

  // ---- Geplante Nachrichten -----------------------------------------------------------------------------------------------
  const minutes = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
  async function tick() {
    const s = getSession();
    if (!s || !cfg.schedules.length) return;
    const c = clock();
    const nowMin = minutes(c.hm);
    let changed = false;
    for (const p of cfg.schedules) {
      if (!p.enabled || !p.days.includes(c.wd) || state.ran[p.id] === c.date) continue;
      const due = minutes(p.at);
      if (nowMin < due) continue;
      state.ran[p.id] = c.date; changed = true;
      if ((nowMin - due) * 60000 > LATE_MS) { await logSend(s, 'schedule', p.to, p.text, false, 'verpasst (Dienst war nicht erreichbar), heute nicht mehr gesendet'); continue; }
      const [kind, v] = p.to.split(':');
      const text = await fill(p.text, s, null, await lang());
      enqueue({ to: kind === 'ch' ? BROADCAST : Number(v) >>> 0, channel: kind === 'ch' ? Number(v) : 0, text, why: 'schedule', target: p.to });
    }
    if (changed) {
      for (const k of Object.keys(state.ran)) if (!cfg.schedules.some((p) => p.id === k)) delete state.ran[k];
      await put('automation.state', JSON.stringify(state));
    }
    await adminPool.query("DELETE FROM app_auto_log WHERE time < now() - interval '90 days'").catch(() => {});
  }

  // Eine geplante Nachricht sofort testen (sendet wirklich)
  async function runNow(pid) {
    const s = getSession();
    if (!s) throw httpErr(503, 'Es ist keine Node verbunden.');
    const p = cfg.schedules.find((x) => x.id === pid);
    if (!p) throw httpErr(404, 'Geplante Nachricht nicht gefunden.');
    const [kind, v] = p.to.split(':');
    const text = await fill(p.text, s, null, await lang());
    enqueue({ to: kind === 'ch' ? BROADCAST : Number(v) >>> 0, channel: kind === 'ch' ? Number(v) : 0, text, why: 'schedule', target: p.to });
    return { ok: true, text };
  }

  // Vorschau einer Antwort (ohne zu senden), mit Beispielwerten
  async function preview({ text }) {
    const s = getSession();
    if (!s) throw httpErr(503, 'Es ist keine Node verbunden.');
    const sample = { from: s.num, snr: 6.25, rssi: -92, hops: 1, viaMqtt: false };
    return { text: await fill(str(text, 200, 'Text'), s, sample, await lang()) };
  }

  return { init, view, save, onTexts, tick, runNow, preview, _test: { ruleFor, check } };
}

module.exports = { createAutomation, AUTO_CLIENT };
