// Benachrichtigungen bei neuen Nachrichten: ntfy (geht immer, auch ohne HTTPS) und Web Push an Browser/Handy
// (braucht HTTPS bzw. localhost, weil Browser Push nur in sicheren Kontexten erlauben).
// Einstellungen in app_settings ('notify'), VAPID-Schlüssel in app_settings ('vapid'), Push-Abos in app_push_subs.
'use strict';

const webpush = require('web-push');

// mentions: Erwähnungen (@Name) auf Kanälen immer melden. chanModes: je Kanal einer Node ("<Node-Nummer>:<Kanal>") all | mention | off;
// ohne Eintrag gilt der allgemeine Schalter channels (an = all, aus = nur Erwähnungen, wenn mentions an ist).
const DEFAULTS = { dm: true, channels: false, mentions: true, chanModes: {}, ntfy: { enabled: false, url: 'https://ntfy.sh', topic: '', token: '' } };
const CHAN_MODES = ['all', 'mention', 'off'];

// Erwähnt der Text die Node? @Kurzname, @Langer Name oder @!abcd1234, ohne Rücksicht auf Groß- und Kleinschreibung
function mentions(text, names) {
  const t = String(text || '');
  if (!t.includes('@')) return false;
  for (const n of names) {
    if (!n) continue;
    const esc = String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^\\p{L}\\p{N}_])@${esc}(?![\\p{L}\\p{N}_])`, 'iu').test(t)) return true;
  }
  return false;
}
const MAX_PER_MINUTE = 20;

function createNotifier({ adminPool, log, publicUrl, canSee = () => true }) {
  // canSee(userId, num): darf dieser Benutzer von der Node hören? num = null: Meldung für Admins (Warnungen, Berichte)
  let settings = JSON.parse(JSON.stringify(DEFAULTS));
  let vapid = null;
  const sentIds = new Map(); // Paket-ID -> Zeit (gegen doppelte Meldungen)
  const recent = [];

  async function get(key) { return (await adminPool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value; }
  async function put(key, value) {
    await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }

  async function init() {
    await adminPool.query(`CREATE TABLE IF NOT EXISTS app_push_subs (endpoint TEXT PRIMARY KEY, sub JSONB NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT now(), client TEXT)`);
    // v0.11: Abo gehört einem Benutzer. Ohne Eintrag (von vor v0.11 oder AUTH=false): wie bisher alle Meldungen
    await adminPool.query('ALTER TABLE app_push_subs ADD COLUMN IF NOT EXISTS user_id INT REFERENCES app_users(id) ON DELETE CASCADE');
    const s = await get('notify');
    if (s) { try { const o = JSON.parse(s); settings = { ...DEFAULTS, ...o, ntfy: { ...DEFAULTS.ntfy, ...(o.ntfy || {}) } }; } catch { /* Standard */ } }
    const v = await get('vapid');
    if (v) vapid = JSON.parse(v);
    else { vapid = webpush.generateVAPIDKeys(); await put('vapid', JSON.stringify(vapid)); }
    // Absender-Angabe für die Push-Dienste: muss https: oder mailto: sein
    webpush.setVapidDetails(/^https:\/\//.test(publicUrl || '') ? publicUrl : 'https://github.com/stadler0/Mesh-Control', vapid.publicKey, vapid.privateKey);
  }

  // Ansicht für die Oberfläche: Token nie im Klartext zurückgeben
  // Benutzer ohne Admin-Rolle sehen nur ihre eigenen Push-Abos, nichts über ntfy (das Thema ist der Zugang dazu)
  const isUser = (u) => u?.role === 'user';
  async function view(user) {
    if (isUser(user)) {
      const n = (await adminPool.query('SELECT count(*)::int AS n FROM app_push_subs WHERE user_id = $1', [user.id])).rows[0].n;
      return { dm: settings.dm, channels: settings.channels, mentions: settings.mentions, chanModes: settings.chanModes || {}, ntfy: null, push: { publicKey: vapid.publicKey, subscriptions: n } };
    }
    const subs = (await adminPool.query('SELECT count(*)::int AS n FROM app_push_subs')).rows[0].n;
    return { dm: settings.dm, channels: settings.channels, mentions: settings.mentions, chanModes: settings.chanModes || {},
      ntfy: { enabled: settings.ntfy.enabled, url: settings.ntfy.url, topic: settings.ntfy.topic, tokenSet: !!settings.ntfy.token },
      push: { publicKey: vapid.publicKey, subscriptions: subs } };
  }

  async function save(d) {
    const n = d.ntfy || {};
    const url = String(n.url ?? settings.ntfy.url).trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) throw Object.assign(new Error('Ungültige ntfy-Adresse.'), { status: 400 });
    const topic = String(n.topic ?? settings.ntfy.topic).trim();
    if (topic && !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw Object.assign(new Error('Das ntfy-Thema darf nur Buchstaben, Ziffern, - und _ enthalten.'), { status: 400 });
    const chanModes = { ...(settings.chanModes || {}) };
    if (d.chanMode) {
      const key = String(d.chanMode.key || '');
      if (!/^\d+:[0-7]$/.test(key)) throw Object.assign(new Error('Ungültiger Kanal.'), { status: 400 });
      if (d.chanMode.mode == null || d.chanMode.mode === 'default') delete chanModes[key];
      else if (CHAN_MODES.includes(d.chanMode.mode)) chanModes[key] = d.chanMode.mode;
      else throw Object.assign(new Error('Ungültige Auswahl.'), { status: 400 });
    }
    settings = {
      dm: d.dm === undefined ? settings.dm : !!d.dm,
      channels: d.channels === undefined ? settings.channels : !!d.channels,
      mentions: d.mentions === undefined ? settings.mentions : !!d.mentions,
      chanModes,
      ntfy: {
        enabled: n.enabled === undefined ? settings.ntfy.enabled : !!n.enabled, url: url || DEFAULTS.ntfy.url, topic,
        token: n.token === undefined ? settings.ntfy.token : n.clearToken ? '' : (String(n.token).trim() || settings.ntfy.token),
      },
    };
    await put('notify', JSON.stringify(settings));
    return view();
  }

  // Push-Dienste der Browser liegen im Internet. Adressen im eigenen Netz ablehnen: Sonst könnte ein Benutzer den Server
  // dorthin Anfragen schicken lassen
  function publicEndpoint(u) {
    try { const h = new URL(u).hostname; return h.includes('.') && !/^[\d.]+$/.test(h) && !h.startsWith('[') && !/\.(local|lan|home|internal|localdomain|intranet|box|localhost|arpa)\.?$/i.test(h); } catch { return false; }
  }
  async function subscribe(sub, client, user) {
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string'
      || sub.endpoint.length > 1000 || sub.keys.p256dh.length > 200 || sub.keys.auth.length > 100 || !publicEndpoint(sub.endpoint)) {
      throw Object.assign(new Error('Ungültiges Push-Abo.'), { status: 400 });
    }
    await adminPool.query('INSERT INTO app_push_subs (endpoint, sub, client, user_id) VALUES ($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET sub = EXCLUDED.sub, user_id = EXCLUDED.user_id',
      [sub.endpoint, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }), client || null, user?.id ?? null]);
    return view(user);
  }
  // Die Adresse kennt nur der Browser selbst: Wer sie nennt, darf das Abo beenden (auch das eines früher angemeldeten Benutzers)
  async function unsubscribe(endpoint, user) {
    await adminPool.query('DELETE FROM app_push_subs WHERE endpoint = $1', [String(endpoint || '')]);
    return view(user);
  }

  // ---- Senden ----------------------------------------------------------------------------------------------------------
  // Ziel beim Antippen der Meldung: ein Gespräch (conv) oder eine feste Seite (url, z. B. /panel#/node/123)
  const linkOf = ({ conv, url }) => url || (conv ? `/panel#/chat/${encodeURIComponent(conv)}` : null);
  async function sendNtfy({ title, body, conv, url, tags }) {
    const n = settings.ntfy;
    if (!n.enabled || !n.topic) return false;
    const headers = { Title: encodeHeader(title), Tags: tags || 'satellite_antenna' };
    if (n.token) headers.Authorization = n.token.includes(':') ? `Basic ${Buffer.from(n.token).toString('base64')}` : `Bearer ${n.token}`;
    const link = linkOf({ conv, url });
    if (publicUrl && link) headers.Click = `${publicUrl.replace(/\/+$/, '')}${link}`;
    const r = await fetch(`${n.url}/${n.topic}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`ntfy antwortet ${r.status}`);
    return true;
  }
  async function sendPush({ title, body, conv, url, tag, num = null }, onlyUser) {
    const { rows } = await adminPool.query('SELECT endpoint, sub, user_id FROM app_push_subs');
    let ok = 0;
    for (const r of rows) {
      if (onlyUser !== undefined ? r.user_id !== onlyUser : r.user_id != null && !(await canSee(r.user_id, num))) continue;
      try {
        await webpush.sendNotification(r.sub, JSON.stringify({ title, body, tag: tag || conv || 'mesh-control', url: linkOf({ conv, url }) || '/panel' }), { TTL: 3600, timeout: 10000 });
        ok++;
      } catch (e) {
        // Abo abgelaufen oder vom Browser zurückgezogen: entfernen
        if (e.statusCode === 404 || e.statusCode === 410) await adminPool.query('DELETE FROM app_push_subs WHERE endpoint = $1', [r.endpoint]).catch(() => {});
        else log('Web Push:', e.statusCode || e.message);
      }
    }
    return ok;
  }
  async function deliver(msg) {
    const now = Date.now();
    while (recent.length && now - recent[0] > 60000) recent.shift();
    if (recent.length >= MAX_PER_MINUTE) return;
    recent.push(now);
    await Promise.allSettled([sendNtfy(msg).catch((e) => log('ntfy:', e.message)), sendPush(msg)]);
  }

  async function test(lang, user) {
    const msg = lang === 'de'
      ? { title: 'Mesh Control', body: 'Test: Benachrichtigungen funktionieren.' }
      : { title: 'Mesh Control', body: 'Test: notifications are working.' };
    const [n, p] = await Promise.allSettled(isUser(user) ? [false, sendPush(msg, user.id)] : [sendNtfy(msg), sendPush(msg)]);
    return {
      ntfy: n.status === 'fulfilled' ? (n.value ? 'ok' : 'off') : n.reason.message,
      push: p.status === 'fulfilled' ? p.value : 0,
    };
  }

  // Neue Textnachrichten aus dem Funknetz (vom Ingest). Eigene Sendungen (local) lösen nichts aus.
  // Wie werden Nachrichten auf diesem Kanal gemeldet? all | mention | off
  function chanMode(me, ch) {
    return settings.chanModes?.[`${me}:${ch || 0}`] || (settings.channels ? 'all' : settings.mentions ? 'mention' : 'off');
  }
  function onTexts(texts, session) {
    const me = session.core.myNum;
    const self = session.core.nodes.get(me) || {};
    for (const t of texts) {
      if (t.local || t.from === me) continue;
      const dm = t.to === me;
      const channel = t.to === 0xffffffff;
      if (!dm && !channel) continue;
      const mentioned = channel && mentions(t.text, [self.shortName, self.longName, me ? '!' + (me >>> 0).toString(16).padStart(8, '0') : null]);
      if (dm && !settings.dm) continue;
      if (channel) {
        const mode = chanMode(me, t.channel);
        // Ausdrücklich „nur bei Erwähnung“ für diesen Kanal: gilt unabhängig vom allgemeinen Schalter „Erwähnungen immer melden“
        const explicit = settings.chanModes?.[`${me}:${t.channel || 0}`] === 'mention';
        if (mode === 'off' || (mode === 'mention' && !(mentioned && (explicit || settings.mentions)))) continue;
      }
      const key = `${t.from}:${t.id}`;
      if (sentIds.has(key)) continue;
      sentIds.set(key, Date.now());
      if (sentIds.size > 2000) for (const [k, v] of sentIds) { if (Date.now() - v > 3600000) sentIds.delete(k); }
      const from = session.core.nodeName(t.from);
      const title = dm ? from : `${mentioned ? '@ ' : ''}${session.core.channelName(t.channel || 0)} · ${from}`;
      deliver({ num: me, title, body: String(t.text).slice(0, 300), conv: dm ? `dm:${t.from}` : `ch:${t.channel || 0}`, tags: mentioned ? 'bell' : undefined }).catch((e) => log('Benachrichtigung:', e.message));
    }
  }

  // Warnungen (alerts.js): gehen immer raus, unabhängig von den Schaltern für Direkt- und Kanalnachrichten
  const alert = (msg) => deliver({ ...msg, tags: 'warning', tag: `alert-${msg.url || ''}` });
  // Regelmäßiger Bericht (reports.js)
  const report = (msg) => deliver({ ...msg, tags: 'bar_chart', tag: 'report' });

  return { init, view, save, subscribe, unsubscribe, test, onTexts, alert, report, chanMode };
}

// HTTP-Header dürfen nur Latin-1 enthalten; ntfy versteht RFC 2047 für UTF-8-Titel
function encodeHeader(s) {
  const str = String(s || '').slice(0, 200);
  return /^[\x20-\x7e]*$/.test(str) ? str : `=?UTF-8?B?${Buffer.from(str).toString('base64')}?=`;
}

module.exports = { createNotifier, mentions };
