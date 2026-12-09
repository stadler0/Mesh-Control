// Benachrichtigungen bei neuen Nachrichten: ntfy (geht immer, auch ohne HTTPS) und Web Push an Browser/Handy
// (braucht HTTPS bzw. localhost, weil Browser Push nur in sicheren Kontexten erlauben).
// Einstellungen in app_settings ('notify'), VAPID-Schlüssel in app_settings ('vapid'), Push-Abos in app_push_subs.
'use strict';

const webpush = require('web-push');

const DEFAULTS = { dm: true, channels: false, ntfy: { enabled: false, url: 'https://ntfy.sh', topic: '', token: '' } };
const MAX_PER_MINUTE = 20;

function createNotifier({ adminPool, log, publicUrl }) {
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
    const s = await get('notify');
    if (s) { try { const o = JSON.parse(s); settings = { ...DEFAULTS, ...o, ntfy: { ...DEFAULTS.ntfy, ...(o.ntfy || {}) } }; } catch { /* Standard */ } }
    const v = await get('vapid');
    if (v) vapid = JSON.parse(v);
    else { vapid = webpush.generateVAPIDKeys(); await put('vapid', JSON.stringify(vapid)); }
    // Absender-Angabe für die Push-Dienste: muss https: oder mailto: sein
    webpush.setVapidDetails(/^https:\/\//.test(publicUrl || '') ? publicUrl : 'https://github.com/stadler0/Mesh-Control', vapid.publicKey, vapid.privateKey);
  }

  // Ansicht für die Oberfläche: Token nie im Klartext zurückgeben
  async function view() {
    const subs = (await adminPool.query('SELECT count(*)::int AS n FROM app_push_subs')).rows[0].n;
    return { dm: settings.dm, channels: settings.channels, ntfy: { enabled: settings.ntfy.enabled, url: settings.ntfy.url, topic: settings.ntfy.topic, tokenSet: !!settings.ntfy.token },
      push: { publicKey: vapid.publicKey, subscriptions: subs } };
  }

  async function save(d) {
    const n = d.ntfy || {};
    const url = String(n.url ?? settings.ntfy.url).trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) throw Object.assign(new Error('Ungültige ntfy-Adresse.'), { status: 400 });
    const topic = String(n.topic ?? settings.ntfy.topic).trim();
    if (topic && !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw Object.assign(new Error('Das ntfy-Thema darf nur Buchstaben, Ziffern, - und _ enthalten.'), { status: 400 });
    settings = {
      dm: d.dm === undefined ? settings.dm : !!d.dm,
      channels: d.channels === undefined ? settings.channels : !!d.channels,
      ntfy: {
        enabled: n.enabled === undefined ? settings.ntfy.enabled : !!n.enabled, url: url || DEFAULTS.ntfy.url, topic,
        token: n.token === undefined ? settings.ntfy.token : n.clearToken ? '' : (String(n.token).trim() || settings.ntfy.token),
      },
    };
    await put('notify', JSON.stringify(settings));
    return view();
  }

  async function subscribe(sub, client) {
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
      throw Object.assign(new Error('Ungültiges Push-Abo.'), { status: 400 });
    }
    await adminPool.query('INSERT INTO app_push_subs (endpoint, sub, client) VALUES ($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET sub = EXCLUDED.sub',
      [sub.endpoint, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }), client || null]);
    return view();
  }
  async function unsubscribe(endpoint) {
    await adminPool.query('DELETE FROM app_push_subs WHERE endpoint = $1', [String(endpoint || '')]);
    return view();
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
  async function sendPush({ title, body, conv, url, tag }) {
    const { rows } = await adminPool.query('SELECT endpoint, sub FROM app_push_subs');
    let ok = 0;
    for (const r of rows) {
      try {
        await webpush.sendNotification(r.sub, JSON.stringify({ title, body, tag: tag || conv || 'mesh-control', url: linkOf({ conv, url }) || '/panel' }), { TTL: 3600 });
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

  async function test(lang) {
    const msg = lang === 'de'
      ? { title: 'Mesh Control', body: 'Test: Benachrichtigungen funktionieren.' }
      : { title: 'Mesh Control', body: 'Test: notifications are working.' };
    const [n, p] = await Promise.allSettled([sendNtfy(msg), sendPush(msg)]);
    return {
      ntfy: n.status === 'fulfilled' ? (n.value ? 'ok' : 'off') : n.reason.message,
      push: p.status === 'fulfilled' ? p.value : 0,
    };
  }

  // Neue Textnachrichten aus dem Funknetz (vom Ingest). Eigene Sendungen (local) lösen nichts aus.
  function onTexts(texts, session) {
    const me = session.core.myNum;
    for (const t of texts) {
      if (t.local || t.from === me) continue;
      const dm = t.to === me;
      const channel = t.to === 0xffffffff;
      if ((dm && !settings.dm) || (channel && !settings.channels) || (!dm && !channel)) continue;
      const key = `${t.from}:${t.id}`;
      if (sentIds.has(key)) continue;
      sentIds.set(key, Date.now());
      if (sentIds.size > 2000) for (const [k, v] of sentIds) { if (Date.now() - v > 3600000) sentIds.delete(k); }
      const from = session.core.nodeName(t.from);
      const title = dm ? from : `${session.core.channelName(t.channel || 0)} · ${from}`;
      deliver({ title, body: String(t.text).slice(0, 300), conv: dm ? `dm:${t.from}` : `ch:${t.channel || 0}` }).catch((e) => log('Benachrichtigung:', e.message));
    }
  }

  // Warnungen (alerts.js): gehen immer raus, unabhängig von den Schaltern für Direkt- und Kanalnachrichten
  const alert = (msg) => deliver({ ...msg, tags: 'warning', tag: `alert-${msg.url || ''}` });
  // Regelmäßiger Bericht (reports.js)
  const report = (msg) => deliver({ ...msg, tags: 'bar_chart', tag: 'report' });

  return { init, view, save, subscribe, unsubscribe, test, onTexts, alert, report };
}

// HTTP-Header dürfen nur Latin-1 enthalten; ntfy versteht RFC 2047 für UTF-8-Titel
function encodeHeader(s) {
  const str = String(s || '').slice(0, 200);
  return /^[\x20-\x7e]*$/.test(str) ? str : `=?UTF-8?B?${Buffer.from(str).toString('base64')}?=`;
}

module.exports = { createNotifier };
