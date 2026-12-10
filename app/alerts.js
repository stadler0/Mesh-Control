// Warnungen: Regeln, die die Daten der verbundenen Node regelmäßig prüfen und über die vorhandenen Benachrichtigungen
// (ntfy, Web Push) melden. Jede Regel ist einzeln ein- und ausschaltbar, mit Schwellwerten und Auswahl der Nodes.
//   offline  Node seit X Stunden nicht gehört (z. B. Repeater ausgefallen); meldet auch, wenn sie wieder da ist
//   battery  Akku unter X %
//   voltage  höchste Tagesspannung sinkt seit X Tagen (Solarladung reicht nicht)
//   newNode  neue Node zum ersten Mal gehört
//   airtime  Sendezeit oder Kanalauslastung der eigenen Node hoch (bevor die 10-%-Grenze greift)
// Eine Warnung kommt einmal, wenn die Bedingung eintritt, und frühestens nach repeatHours erneut, solange sie anhält.
// Regeln in app_settings ('alerts'), Zustand in app_settings ('alerts.state'), Verlauf in app_alert_log.
'use strict';

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const nodeId = (num) => `!${(num >>> 0).toString(16).padStart(8, '0')}`;
const SCOPES = ['favorites', 'selected', 'all'];
const DEFAULTS = {
  offline: { enabled: false, hours: 6, scope: 'favorites', nodes: [], back: true },
  battery: { enabled: false, percent: 20, scope: 'favorites', nodes: [] },
  voltage: { enabled: false, days: 3, scope: 'favorites', nodes: [] },
  newNode: { enabled: false, mqtt: false },
  airtime: { enabled: false, airUtil: 7, chUtil: 40 },
  repeatHours: 12,
};
const INTERVAL_MS = Math.max(10, Number(process.env.ALERT_CHECK_SECS || 300)) * 1000;
const MAX_NEW_PER_RUN = 5;

// Texte der Meldungen (Sprache der Oberfläche)
const TXT = {
  de: {
    offline: ['Node nicht mehr gehört', (n, h, last) => `${n} wurde seit ${h} Std. nicht gehört (zuletzt ${last}).`],
    back: ['Node wieder da', (n) => `${n} ist wieder zu hören.`],
    battery: ['Akku schwach', (n, b, v) => `${n}: Akku ${b} %${v ? ` (${v} V)` : ''}.`],
    voltage: ['Spannung sinkt', (n, d, list) => `${n}: Die höchste Tagesspannung sinkt seit ${d} Tagen (${list} V). Reicht die Solarladung?`],
    newNode: ['Neue Node', (n, id, how) => `${n} (${id}) zum ersten Mal gehört${how ? `, ${how}` : ''}.`],
    newMany: ['Neue Nodes', (k) => `Und ${k} weitere neue Nodes.`],
    airtime: ['Hohe Auslastung', (a, c) => `Eigene Node: Sendezeit ${a} %, Kanalauslastung ${c} %.`],
    direct: 'direkt', hops: (h) => `über ${h} Hops`, mqtt: 'über MQTT',
  },
  en: {
    offline: ['Node not heard', (n, h, last) => `${n} has not been heard for ${h} h (last ${last}).`],
    back: ['Node is back', (n) => `${n} is heard again.`],
    battery: ['Battery low', (n, b, v) => `${n}: battery ${b} %${v ? ` (${v} V)` : ''}.`],
    voltage: ['Voltage dropping', (n, d, list) => `${n}: the highest daily voltage has been dropping for ${d} days (${list} V). Is the solar charging enough?`],
    newNode: ['New node', (n, id, how) => `${n} (${id}) heard for the first time${how ? `, ${how}` : ''}.`],
    newMany: ['New nodes', (k) => `And ${k} more new nodes.`],
    airtime: ['High utilisation', (a, c) => `Own node: airtime ${a} %, channel utilisation ${c} %.`],
    direct: 'direct', hops: (h) => `via ${h} hops`, mqtt: 'via MQTT',
  },
};

function createAlerts({ adminPool, log, getSessions, notifier, getLang }) {
  let rules = JSON.parse(JSON.stringify(DEFAULTS));
  let state = {};          // "<schema>|<regel>|<num>" -> { active, firedAt } bzw. "<schema>|newNode|wm" -> { id } (höchste Paket-ID beim letzten Lauf)
  let running = false;
  let lastCheck = null;
  let timer = null;

  async function get(key) { return (await adminPool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value; }
  async function put(key, value) {
    await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }
  const merge = (o) => {
    const out = JSON.parse(JSON.stringify(DEFAULTS));
    for (const k of Object.keys(DEFAULTS)) {
      if (k === 'repeatHours') { if (o?.repeatHours != null) out.repeatHours = o.repeatHours; continue; }
      if (o?.[k] && typeof o[k] === 'object') out[k] = { ...out[k], ...o[k] };
    }
    return out;
  };

  async function init() {
    await adminPool.query(`CREATE TABLE IF NOT EXISTS app_alert_log (
      id BIGSERIAL PRIMARY KEY, time TIMESTAMPTZ NOT NULL DEFAULT now(), node BIGINT, rule TEXT NOT NULL, target BIGINT, title TEXT, text TEXT)`);
    await adminPool.query('CREATE INDEX IF NOT EXISTS app_alert_log_time ON app_alert_log (time)');
    try { rules = merge(JSON.parse((await get('alerts')) || '{}')); } catch { /* Standard */ }
    try { state = JSON.parse((await get('alerts.state')) || '{}'); } catch { state = {}; }
    timer = setInterval(() => { check().catch((e) => log('Warnungen:', e.message)); }, INTERVAL_MS);
    if (timer.unref) timer.unref();
  }

  // ---- Einstellungen ---------------------------------------------------------------------------------------------------
  const int = (v, lo, hi, name) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw httpErr(400, `${name}: erlaubt sind ${lo} bis ${hi}.`);
    return n;
  };
  const num = (v, lo, hi, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw httpErr(400, `${name}: erlaubt sind ${lo} bis ${hi}.`);
    return n;
  };
  const nodesOf = (list) => {
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || list.length > 500) throw httpErr(400, 'Ungültige Auswahl der Nodes.');
    return [...new Set(list.map((x) => Number(x) >>> 0).filter((x) => x > 0 && x !== 0xffffffff))];
  };
  const scopeOf = (s, cur) => (s === undefined ? cur : SCOPES.includes(s) ? s : (() => { throw httpErr(400, 'Ungültige Auswahl der Nodes.'); })());

  async function save(d = {}) {
    const n = merge(rules);
    const b = (v, cur) => (v === undefined ? cur : !!v);
    if (d.offline) {
      const o = d.offline;
      n.offline = { enabled: b(o.enabled, n.offline.enabled), hours: o.hours === undefined ? n.offline.hours : num(o.hours, 0.5, 720, 'Nicht gehört seit (Stunden)'),
        scope: scopeOf(o.scope, n.offline.scope), nodes: nodesOf(o.nodes) ?? n.offline.nodes, back: b(o.back, n.offline.back) };
    }
    if (d.battery) {
      const o = d.battery;
      n.battery = { enabled: b(o.enabled, n.battery.enabled), percent: o.percent === undefined ? n.battery.percent : int(o.percent, 1, 99, 'Akku unter (%)'),
        scope: scopeOf(o.scope, n.battery.scope), nodes: nodesOf(o.nodes) ?? n.battery.nodes };
    }
    if (d.voltage) {
      const o = d.voltage;
      n.voltage = { enabled: b(o.enabled, n.voltage.enabled), days: o.days === undefined ? n.voltage.days : int(o.days, 2, 14, 'Sinkt seit (Tagen)'),
        scope: scopeOf(o.scope, n.voltage.scope), nodes: nodesOf(o.nodes) ?? n.voltage.nodes };
    }
    if (d.newNode) n.newNode = { enabled: b(d.newNode.enabled, n.newNode.enabled), mqtt: b(d.newNode.mqtt, n.newNode.mqtt) };
    if (d.airtime) {
      const o = d.airtime;
      n.airtime = { enabled: b(o.enabled, n.airtime.enabled), airUtil: o.airUtil === undefined ? n.airtime.airUtil : num(o.airUtil, 0.5, 100, 'Sendezeit ab (%)'),
        chUtil: o.chUtil === undefined ? n.airtime.chUtil : num(o.chUtil, 1, 100, 'Kanalauslastung ab (%)') };
    }
    if (d.repeatHours !== undefined) n.repeatHours = int(d.repeatHours, 0, 168, 'Wiederholen frühestens nach (Stunden)');
    // Neu eingeschaltet "neue Node": erst ab jetzt melden, nicht alles, was schon in der Datenbank steht
    if (n.newNode.enabled && !rules.newNode.enabled) for (const k of Object.keys(state)) if (k.endsWith('|newNode|wm')) delete state[k];
    rules = n;
    await put('alerts', JSON.stringify(rules));
    await put('alerts.state', JSON.stringify(state));
    return view();
  }

  async function view() {
    const { rows } = await adminPool.query('SELECT id, time, node, rule, target, title, text FROM app_alert_log ORDER BY id DESC LIMIT 30');
    return { rules, log: rows.map((r) => ({ ...r, node: r.node == null ? null : Number(r.node), target: r.target == null ? null : Number(r.target) })), lastCheck, intervalSecs: INTERVAL_MS / 1000 };
  }

  // ---- Prüfen ------------------------------------------------------------------------------------------------------------
  async function targets(pool, me, r, withSelf) {
    let sql, args = [];
    if (r.scope === 'all') sql = 'SELECT num FROM nodes';
    else if (r.scope === 'favorites') sql = 'SELECT num FROM nodes WHERE is_favorite';
    else { sql = 'SELECT num FROM nodes WHERE num = ANY($1::bigint[])'; args = [r.nodes || []]; }
    const list = (await pool.query(sql, args)).rows.map((x) => Number(x.num));
    if (withSelf && r.scope === 'selected' && (r.nodes || []).includes(me) && !list.includes(me)) list.push(me);
    return list.filter((x) => withSelf || x !== me);
  }

  // Alle verbundenen Nodes prüfen (jede mit ihrer eigenen Datenablage; der Zustand ist je Schema getrennt)
  async function check() {
    const list = getSessions();
    if (!list.length || running) return { fired: [] };
    running = true;
    const fired = [];
    try {
      for (const s of list) {
        try { fired.push(...await checkOne(s, list.length > 1)); } catch (e) { log(`Warnungen (${s.core.nodeName(s.num)}):`, e.message); }
      }
      await adminPool.query("DELETE FROM app_alert_log WHERE time < now() - interval '90 days'");
      await put('alerts.state', JSON.stringify(state));
      lastCheck = Date.now();
      return { fired };
    } finally { running = false; }
  }

  async function checkOne(s, several) {
    const fired = [];
    {
      const lang = (await getLang().catch(() => 'en')) === 'de' ? 'de' : 'en';
      const T = TXT[lang];
      const loc = lang === 'de' ? 'de-DE' : 'en-GB';
      const when = (d) => new Date(d).toLocaleString(loc, { dateStyle: 'short', timeStyle: 'short', ...(process.env.TZ ? { timeZone: process.env.TZ } : {}) });
      const fmt = (x, d = 1) => (lang === 'de' ? Number(x).toFixed(d).replace('.', ',') : Number(x).toFixed(d));
      const pool = s.pool, me = s.num, schema = s.schema;
      const name = (n) => s.core.nodeName(n >>> 0);
      const repeatMs = rules.repeatHours * 3600e3;
      const now = Date.now();
      // Bedingung trifft zu: melden, wenn neu oder die Wiederholungszeit um ist
      const hit = (rule, target, title, text) => {
        const key = `${schema}|${rule}|${target}`;
        const st = state[key];
        if (st?.active && (!repeatMs || now - st.firedAt < repeatMs)) return;
        state[key] = { active: true, firedAt: now };
        fired.push({ rule, target, title, text });
      };
      const clear = (rule, target) => { const key = `${schema}|${rule}|${target}`; const was = state[key]?.active; if (state[key]) delete state[key]; return !!was; };

      if (rules.offline.enabled) {
        const r = rules.offline;
        const list = await targets(pool, me, r, false);
        if (list.length) {
          const { rows } = await pool.query('SELECT num, last_heard FROM nodes WHERE num = ANY($1::bigint[]) AND last_heard IS NOT NULL', [list]);
          for (const x of rows) {
            const n = Number(x.num), last = new Date(x.last_heard).getTime(), age = now - last;
            // Bei "alle Nodes" nur solche, die in der letzten Woche noch da waren (sonst meldet jede längst verschwundene Node)
            if (r.scope === 'all' && age > r.hours * 3600e3 + 7 * 86400e3) { clear('offline', n); continue; }
            if (age > r.hours * 3600e3) hit('offline', n, T.offline[0], T.offline[1](name(n), fmt(r.hours, r.hours % 1 ? 1 : 0), when(last)));
            else if (clear('offline', n) && r.back) fired.push({ rule: 'back', target: n, title: T.back[0], text: T.back[1](name(n)) });
          }
        }
      }
      if (rules.battery.enabled) {
        const r = rules.battery;
        const list = await targets(pool, me, r, true);
        if (list.length) {
          const { rows } = await pool.query(`SELECT DISTINCT ON (num) num, (data->>'batteryLevel')::float AS b, (data->>'voltage')::float AS v FROM telemetry
            WHERE kind = 'deviceMetrics' AND num = ANY($1::bigint[]) AND time > now() - interval '24 hours' AND time < now() + interval '1 hour' AND data ? 'batteryLevel'
            ORDER BY num, time DESC`, [list]);
          for (const x of rows) {
            const n = Number(x.num);
            if (x.b > 0 && x.b <= 100 && x.b < r.percent) hit('battery', n, T.battery[0], T.battery[1](name(n), Math.round(x.b), x.v ? fmt(x.v, 2) : null));
            else if (x.b > 100 || x.b >= r.percent + 5) clear('battery', n); // etwas Abstand, damit es um die Grenze nicht dauernd meldet
          }
        }
      }
      if (rules.voltage.enabled) {
        const r = rules.voltage;
        const list = await targets(pool, me, r, true);
        if (list.length) {
          // höchste Spannung je abgeschlossenem Tag (der laufende Tag zählt nicht, die Mittagssonne kommt vielleicht noch)
          const { rows } = await pool.query(`SELECT num, date_trunc('day', time) AS d, max((data->>'voltage')::float) AS v FROM telemetry
            WHERE kind = 'deviceMetrics' AND num = ANY($1::bigint[]) AND data ? 'voltage' AND time >= date_trunc('day', now()) - make_interval(days => $2)
              AND time < date_trunc('day', now()) GROUP BY 1, 2 ORDER BY 1, 2`, [list, r.days + 1]);
          const by = new Map();
          for (const x of rows) { if (!(x.v > 0)) continue; const n = Number(x.num); (by.get(n) || by.set(n, []).get(n)).push(x.v); }
          for (const n of list) {
            const v = by.get(n) || [];
            let falling = v.length >= r.days + 1;
            for (let i = 1; falling && i < v.length; i++) if (!(v[i] < v[i - 1] - 0.005)) falling = false;
            if (falling && v[0] - v[v.length - 1] >= 0.05) hit('voltage', n, T.voltage[0], T.voltage[1](name(n), r.days, v.map((x) => fmt(x, 2)).join(' → ')));
            else clear('voltage', n);
          }
        }
      }
      if (rules.newNode.enabled) {
        // Marke = höchste Paket-ID beim letzten Lauf (nicht die Uhrzeit: Pakete werden verzögert gespeichert, und rx_time kommt von der Uhr der Node)
        const key = `${schema}|newNode|wm`;
        const since = state[key]?.id;
        const top = Number((await pool.query('SELECT COALESCE(max(id), 0) AS m FROM packets')).rows[0].m);
        if (since != null) {
          // Neu = erstes Paket überhaupt liegt in diesem Fenster. heard_nodes behält das erste Paket auch dann, wenn die Aufbewahrung es gelöscht hat.
          const { rows } = await pool.query(`SELECT x.from_num, min(x.rx_time) AS first, bool_or(x.via_mqtt) AS mqtt, min(x.hops) AS hops
            FROM packets x JOIN heard_nodes h ON h.num = x.from_num
            WHERE h.first_id > $1 AND h.first_id <= $3 AND x.id > $1 AND x.id <= $3
              AND NOT x.replay AND NOT x.is_local AND x.from_num <> $2 ${rules.newNode.mqtt ? '' : 'AND NOT x.via_mqtt'}
            GROUP BY x.from_num ORDER BY 2 LIMIT 50`, [since, me, top]);
          rows.slice(0, MAX_NEW_PER_RUN).forEach((x) => {
            const n = Number(x.from_num);
            const how = x.mqtt ? T.mqtt : x.hops === 0 ? T.direct : x.hops > 0 ? T.hops(x.hops) : '';
            fired.push({ rule: 'newNode', target: n, title: T.newNode[0], text: T.newNode[1](name(n), nodeId(n), how) });
          });
          if (rows.length > MAX_NEW_PER_RUN) fired.push({ rule: 'newNode', target: null, title: T.newMany[0], text: T.newMany[1](rows.length - MAX_NEW_PER_RUN) });
        }
        state[key] = { id: top }; // erst nach erfolgreicher Abfrage weitersetzen
      }
      if (rules.airtime.enabled) {
        const r = rules.airtime;
        const { rows } = await pool.query(`SELECT (data->>'airUtilTx')::float AS a, (data->>'channelUtilization')::float AS c FROM telemetry
          WHERE num = $1 AND kind IN ('localStats', 'deviceMetrics') AND time > now() - interval '30 minutes' AND time < now() + interval '1 hour'
            AND (data ? 'airUtilTx' OR data ? 'channelUtilization') ORDER BY time DESC LIMIT 1`, [me]);
        const x = rows[0];
        if (x) {
          const a = x.a ?? 0, c = x.c ?? 0;
          if (a >= r.airUtil || c >= r.chUtil) hit('airtime', me, T.airtime[0], T.airtime[1](fmt(a), fmt(c)));
          else if (a < r.airUtil - 1 && c < r.chUtil - 5) clear('airtime', me);
        }
      }

      // Mehrere Nodes verbunden: im Titel sagen, welche Datenablage das gemeldet hat; der Link öffnet die passende Node
      const own = several ? ` · ${s.core.nodes.get(me)?.shortName || name(me)}` : '';
      const q = s.connId != null ? `?conn=${s.connId}` : '';
      for (const f of fired) {
        f.title += own;
        await adminPool.query('INSERT INTO app_alert_log (node, rule, target, title, text) VALUES ($1,$2,$3,$4,$5)', [me, f.rule, f.target, f.title, f.text]);
        log(`Warnung (${f.rule}): ${f.text}`);
        notifier.alert({ title: f.title, body: f.text, url: f.target != null && f.target !== me ? `/panel${q}#/node/${f.target}` : `/panel${q}#/status` })
          .catch((e) => log('Warnung nicht zugestellt:', e.message));
      }
    }
    return fired;
  }

  return { init, view, save, check };
}

module.exports = { createAlerts };
