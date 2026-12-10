// Regelmäßiger Bericht über die vorhandenen Benachrichtigungen (ntfy, Web Push): einmal pro Woche oder jeden Tag zu einer
// Uhrzeit (Zeitzone TZ) eine kurze Zusammenfassung der letzten 7 Tage bzw. 24 Stunden aus panel.report:
// Pakete und Nodes, Problem-Nodes (Akku, Solarladung, selten gehört, nicht erreichbar). Ausführlich steht alles unter Auswertung › Berichte.
// Einstellungen in app_settings ('report'), zuletzt gesendet in app_settings ('report.state').
'use strict';

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const DEFAULTS = { enabled: false, every: 'week', weekday: 1, hour: 8 };
const TICK_MS = 60000;
const MAX_LINES = 8;

const TXT = {
  de: {
    title: (w) => (w ? 'Mesh Control: Wochenbericht' : 'Mesh Control: Tagesbericht'),
    head: (k) => `${k.packets} Pakete von ${k.nodes} Nodes (${k.directNodes} direkt gehört).`,
    none: 'Keine Auffälligkeiten.',
    more: (n) => `… und ${n} weitere.`,
    battery: (p) => `${p.name}: Akku ${p.value} %`,
    nofull: (p) => `${p.name}: ${p.value} Tage ohne volle Ladung`,
    falling: (p) => `${p.name}: Spannung sinkt (${String(p.value).replace('.', ',')} V/Tag)`,
    rare: (p) => `${p.name}: nur in ${p.value} % der Stunden gehört`,
    stale: (p) => `${p.name}: seit über ${p.value} Std. nicht gehört`,
    failed: (p) => `${p.name}: letzte Sendung nicht zugestellt`,
  },
  en: {
    title: (w) => (w ? 'Mesh Control: weekly report' : 'Mesh Control: daily report'),
    head: (k) => `${k.packets} packets from ${k.nodes} nodes (${k.directNodes} heard directly).`,
    none: 'Nothing unusual.',
    more: (n) => `… and ${n} more.`,
    battery: (p) => `${p.name}: battery ${p.value} %`,
    nofull: (p) => `${p.name}: ${p.value} days without a full charge`,
    falling: (p) => `${p.name}: voltage dropping (${p.value} V/day)`,
    rare: (p) => `${p.name}: heard in only ${p.value} % of hours`,
    stale: (p) => `${p.name}: not heard for more than ${p.value} h`,
    failed: (p) => `${p.name}: last message not delivered`,
  },
};

function createReports({ adminPool, log, getSessions, notifier, getLang }) {
  let cfg = { ...DEFAULTS };
  let state = { last: null };
  let timer = null;

  async function get(key) { return (await adminPool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value; }
  async function put(key, value) {
    await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }
  async function init() {
    try { cfg = { ...DEFAULTS, ...JSON.parse((await get('report')) || '{}') }; } catch { /* Standard */ }
    try { state = { last: null, ...JSON.parse((await get('report.state')) || '{}') }; } catch { /* Standard */ }
    timer = setInterval(() => { tick().catch((e) => log('Bericht:', e.message)); }, TICK_MS);
    if (timer.unref) timer.unref();
  }

  async function save(d = {}) {
    const n = { ...cfg };
    if (d.enabled !== undefined) n.enabled = !!d.enabled;
    if (d.every !== undefined) { if (!['week', 'day'].includes(d.every)) throw httpErr(400, 'Ungültiger Rhythmus.'); n.every = d.every; }
    if (d.weekday !== undefined) { const v = Number(d.weekday); if (!Number.isInteger(v) || v < 0 || v > 6) throw httpErr(400, 'Ungültiger Wochentag.'); n.weekday = v; }
    if (d.hour !== undefined) { const v = Number(d.hour); if (!Number.isInteger(v) || v < 0 || v > 23) throw httpErr(400, 'Ungültige Stunde.'); n.hour = v; }
    cfg = n;
    await put('report', JSON.stringify(cfg));
    return view();
  }
  const view = () => ({ config: cfg, last: state.last, tz: process.env.TZ || 'UTC' });

  function clock() {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: process.env.TZ || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(new Date()).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
  }

  // Text des Berichts aus panel.report
  async function build(s, several = false) {
    if (!s) throw httpErr(503, 'Es ist keine Node verbunden.');
    const L = (await getLang().catch(() => 'en')) === 'de' ? 'de' : 'en';
    const T = TXT[L];
    const week = cfg.every !== 'day';
    const r = await s.panel.report(week ? '7d' : '24h');
    const k = r.kpi;
    // Je Node nur der wichtigste Befund, in dieser Reihenfolge
    const order = ['failed', 'battery', 'nofull', 'falling', 'stale', 'rare'];
    const best = new Map();
    for (const p of r.problems) { const cur = best.get(p.num); if (!cur || order.indexOf(p.kind) < order.indexOf(cur.kind)) best.set(p.num, p); }
    const list = [...best.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    const lines = list.slice(0, MAX_LINES).map((p) => `• ${T[p.kind](p)}`);
    if (list.length > MAX_LINES) lines.push(T.more(list.length - MAX_LINES));
    const own = several ? ` · ${s.core.nodeName(s.num)}` : '';
    return { title: T.title(week) + own, body: [T.head(k), lines.length ? lines.join('\n') : T.none].join('\n'),
      url: `/panel${s.connId != null ? `?conn=${s.connId}` : ''}#/stats?view=report` };
  }

  // Ein Bericht je verbundener Node
  async function sendNow() {
    const list = getSessions();
    if (!list.length) throw httpErr(503, 'Es ist keine Node verbunden.');
    const sent = [];
    for (const s of list) {
      const msg = await build(s, list.length > 1);
      await notifier.report(msg);
      sent.push(msg);
    }
    state.last = Date.now();
    await put('report.state', JSON.stringify(state));
    return { ...view(), sent: sent[0], sentAll: sent };
  }

  async function tick() {
    if (!cfg.enabled || !getSessions().length) return;
    const c = clock();
    if (c.hour !== cfg.hour) return;
    if (cfg.every === 'week' && c.wd !== cfg.weekday) return;
    if (state.date === c.date) return;
    state.date = c.date;
    await sendNow();
    log('Bericht gesendet');
  }

  return { init, view, save, sendNow, build };
}

module.exports = { createReports };
