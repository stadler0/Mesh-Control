// Mesh Control: Web-Oberfläche für eine Meshtastic-Node mit WLAN/Ethernet (TCP-Stream-API, Port 4403).
// - /login                Anmeldung (beim ersten Start: Passwort festlegen)
// - /panel, /api/panel/*  Control Panel der verbundenen Node (Chat, Nodes, Karte, Status, Einstellungen)
// - /api/connections*     gespeicherte Nodes, verbinden/trennen; /api/discover  Suche im LAN (mDNS); /api/serial/ports  USB-Geräte
// - /api/health           Lebenszeichen (ohne Anmeldung, ohne Inhalte)
'use strict';

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool, types } = require('pg');
const pb = require('protobufjs/light');

require('./core.js');
const { createManager } = require('./manager.js');
const { createAutomation } = require('./automation.js');
const { createReports } = require('./reports.js');
const { createMetrics } = require('./metrics.js');
const { discover } = require('./discover.js');
const transport = require('./transport.js');
const { createRelay } = require('./relay.js');
const { createNotifier } = require('./notify.js');
const { createUpdateCheck } = require('./updates.js');
const { createBackup } = require('./backup.js');
const { createRetention } = require('./retention.js');
const { createAlerts } = require('./alerts.js');
const { createSyslog } = require('./syslog.js');
const { createWeather } = require('./weather.js');

types.setTypeParser(20, (v) => Number(v)); // BIGINT -> Zahl (Node-Nummern sind 32 Bit)

const VERSION = require('./package.json').version;
const PORT = Number(process.env.PORT || 8080);
const DB_URL = process.env.DATABASE_URL;
const flag = (name, def) => { const v = process.env[name]; return v == null || v === '' ? def : /^(1|true|yes|on|ja)$/i.test(v); };
const AUTH = flag('AUTH', true);             // Anmeldung verlangen (nur abschalten, wenn der Zugang anders geschützt ist)
const LAN_ONLY = flag('LAN_ONLY', true);     // nur Anfragen aus privaten Adressbereichen
const TRUST_PROXY = flag('TRUST_PROXY', false); // hinter einem Reverse-Proxy: X-Forwarded-For/-Proto auswerten
const SESSION_DAYS = 30;
const RELAY_PORT = Number(process.env.RELAY_PORT ?? 4403); // Weiterleitung für die Meshtastic-App (0 = aus)
// Zusätzliche Ports der Weiterleitung, je Port eine App mit eigenem Verlauf (z. B. "4404,4405")
const RELAY_EXTRA_PORTS = String(process.env.RELAY_EXTRA_PORTS || '').split(',').map((x) => Number(x.trim())).filter((p) => Number.isInteger(p) && p > 0 && p < 65536 && p !== RELAY_PORT);
const SYSLOG_PORT = Number(process.env.SYSLOG_PORT ?? 5514); // Syslog der Funkgeräte (UDP, 0 = aus)
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, ''); // z. B. https://mesh.example.org (Links in Benachrichtigungen)
// Weitere Hostnamen, unter denen die Oberfläche im LAN erreichbar ist (Schutz gegen DNS-Rebinding), z. B. "mesh.example.org,*.home.example.org"
const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const PUBLIC_HOST = (() => { try { return PUBLIC_URL ? new URL(PUBLIC_URL).hostname.toLowerCase() : null; } catch { return null; } })();

if (!DB_URL) { console.error('DATABASE_URL fehlt'); process.exit(1); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const adminPool = new Pool({ connectionString: DB_URL, max: 3 });
adminPool.on('error', (e) => log('Datenbank:', e.message));
const root = pb.Root.fromJSON(require('./mesh.json'));
const notifier = createNotifier({ adminPool, log, publicUrl: PUBLIC_URL });
const updates = createUpdateCheck({ current: VERSION, enabled: flag('UPDATE_CHECK', true), log });
const backup = createBackup({ adminPool, dbUrl: DB_URL, log });
let relay = null;
const manager = createManager({ adminPool, dbUrl: DB_URL, root, log, hooks: {
  frame: (bytes) => relay?.broadcast(bytes),
  sent: (bytes) => relay?.mirror(bytes),
  linkDown: () => relay?.dropAll(),
  primaryChanged: () => relay?.dropAll(),
  texts: (list, session) => { notifier.onTexts(list, session); automation?.onTexts(list, session); },
  log: (rec, who) => syslog.ingest(rec, who),
} });
const retention = createRetention({ adminPool, log });
const alerts = createAlerts({ adminPool, log, notifier, getSessions: () => manager.sessions(), getLang: () => getLang() });
const automation = createAutomation({ adminPool, log, getSession: () => manager.session(), getSessions: () => manager.sessions(), getLang: () => getLang() });
const reports = createReports({ adminPool, log, notifier, getSessions: () => manager.sessions(), getLang: () => getLang() });
const syslog = createSyslog({ adminPool, log, port: SYSLOG_PORT, isAllowed: (ip) => !LAN_ONLY || PRIVATE.test(ip), getConnections: () => manager.list(),
  // Gerätenamen der verbundenen Nodes: "Meshtastic_" + letzte 2 Bytes der MAC (so meldet sich die Firmware im Syslog)
  getHostTags: () => manager.sessions().map((s) => {
    const me = s.core.nodes.get(s.num);
    const mac = me?.user?.macaddr ? Buffer.from(me.user.macaddr, 'base64') : null;
    const tags = mac && mac.length >= 6 ? [`Meshtastic_${mac.subarray(4, 6).toString('hex')}`] : [];
    // Die MAC kommt erst mit der eigenen NodeInfo (über ein Relay teils erst nach 30 bis 60 s). Bis dahin hilft der
    // voreingestellte Kurzname: Er besteht aus denselben 4 Hex-Stellen der MAC (aus der Datenbank, also gleich nach dem Start da).
    if (!tags.length && /^[0-9a-f]{4}$/i.test(me?.shortName || '')) tags.push(`Meshtastic_${me.shortName.toLowerCase()}`);
    return { conn: s.connId, name: s.core.nodeName(s.num), num: s.num, tags };
  }) });
const weather = createWeather({ adminPool, log, getSession: (id) => manager.session(id) });
const metrics = createMetrics({ token: process.env.METRICS_TOKEN || '', getSessions: () => manager.sessions(), getState: () => manager.state(),
  getRelay: () => relay, version: VERSION, log });

// ---------------------------------------------------------------------------
// Antworten

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP, ...extra,
  });
  res.end(data);
}
const redirect = (res, to) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); };
const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(httpErr(413, 'Anfrage zu groß')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(httpErr(400, 'Ungültiges JSON')); } });
    req.on('error', reject);
  });
}

const WEB = path.join(__dirname, 'web');
const page = (name) => fs.readFileSync(path.join(WEB, name)); // bei jedem Aufruf neu gelesen (Oberfläche ohne Neustart austauschbar)
const VENDOR = {
  '/panel/vendor/leaflet.js': { file: 'leaflet/dist/leaflet.js', type: 'text/javascript; charset=utf-8' },
  '/panel/vendor/leaflet.css': { file: 'leaflet/dist/leaflet.css', type: 'text/css; charset=utf-8' },
  '/panel/vendor/qrcode.js': { file: 'qrcode-generator', type: 'text/javascript; charset=utf-8' },
};
// Als App installierbar (PWA): ohne Anmeldung abrufbar, enthalten keine Daten
const PUBLIC_FILES = {
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/icon-maskable-512.png': ['icons/icon-maskable-512.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['icons/apple-touch-icon.png', 'image/png'],
  '/icons/icon.svg': ['icons/icon.svg', 'image/svg+xml'],
};

// ---------------------------------------------------------------------------
// Herkunft der Anfrage

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
// Hinter einem Proxy zählt der LETZTE Eintrag von X-Forwarded-For: den hängt der eigene Proxy an. Die Einträge davor
// kann der Client selbst mitschicken (sonst ließen sich LAN-Sperre und Bremse bei Fehlversuchen umgehen).
const lastOf = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean).pop() || '';
function clientIp(req) {
  const sock = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return lastOf(req.headers['x-forwarded-for']).replace(/^::ffff:/, '');
  return sock;
}
// Schutz gegen DNS-Rebinding: Eine fremde Webseite kann den Browser eines Geräts im LAN dazu bringen, Mesh Control unter
// ihrem eigenen Hostnamen anzusprechen (die Anfrage kommt dann wirklich aus dem LAN). Mit LAN_ONLY gelten deshalb nur
// IP-Adressen, Namen ohne Punkt (localhost, nas), übliche LAN-Endungen, der Host aus PUBLIC_URL und ALLOWED_HOSTS.
const LAN_SUFFIX = /\.(local|lan|home|home\.arpa|internal|localdomain|intranet|box|localhost)$/;
function hostOf(req) {
  let host = String(req.headers.host || '').trim().toLowerCase();
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']'));
  return host.replace(/:\d+$/, '').replace(/\.$/, '');
}
function hostAllowed(req) {
  if (!LAN_ONLY) return true;
  const host = hostOf(req);
  if (!host || net.isIP(host) || !host.includes('.') || LAN_SUFFIX.test(host) || host === PUBLIC_HOST) return true;
  return ALLOWED_HOSTS.some((a) => a === host || (a.startsWith('*.') && host.endsWith(a.slice(1))));
}
function allowedOrigin(req) {
  if (!LAN_ONLY) return true;
  const h = req.headers;
  if (!TRUST_PROXY && (h['x-forwarded-for'] || h['cf-connecting-ip'] || h['x-real-ip'] || h.forwarded)) return false;
  return PRIVATE.test(clientIp(req));
}
const isHttps = (req) => !!req.socket.encrypted || (TRUST_PROXY && lastOf(req.headers['x-forwarded-proto']) === 'https');

// ---------------------------------------------------------------------------
// Anmeldung: ein Administrator-Passwort (scrypt), Sitzungs-Cookie (HttpOnly, SameSite=Strict), Token nur als Hash in der Datenbank

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}
function checkPassword(pw, stored) {
  const [alg, N, r, p, salt, key] = String(stored || '').split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(key, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), want.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(want, got);
}
const pwOk = (pw) => typeof pw === 'string' && pw.length >= 8 && pw.length <= 200;
async function getLang() { return (await adminPool.query("SELECT value FROM app_settings WHERE key = 'lang'")).rows[0]?.value || 'en'; }
async function setLang(v) {
  const lang = v === 'de' ? 'de' : 'en';
  await adminPool.query("INSERT INTO app_settings (key, value) VALUES ('lang', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [lang]);
  return lang;
}
async function hasPassword() { return !!(await adminPool.query('SELECT 1 FROM app_auth WHERE id = 1')).rows[0]; }

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
const COOKIE = 'mc_session';
const setCookie = (req, value, maxAge) => `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

async function loggedIn(req) {
  if (!AUTH) return true;
  const tok = cookieOf(req, COOKIE);
  if (!tok || tok.length > 100) return false;
  const r = await adminPool.query(`UPDATE app_sessions SET last_used = now() WHERE token_hash = $1 AND last_used > now() - make_interval(days => ${SESSION_DAYS})
                                   RETURNING token_hash`, [sha256(tok)]);
  return !!r.rows[0];
}
async function newSession(req) {
  const tok = crypto.randomBytes(32).toString('base64url');
  await adminPool.query('INSERT INTO app_sessions (token_hash, client) VALUES ($1,$2)', [sha256(tok), clientIp(req).slice(0, 64)]);
  return setCookie(req, tok, SESSION_DAYS * 86400);
}

// Fehlversuche je Adresse: höchstens 10 in 15 Minuten; insgesamt (alle Adressen zusammen) höchstens 100
const fails = new Map();
let allFails = [];
function tooMany(ip) {
  const now = Date.now();
  const l = (fails.get(ip) || []).filter((t) => now - t < 15 * 60000);
  fails.set(ip, l);
  allFails = allFails.filter((t) => now - t < 15 * 60000);
  return l.length >= 10 || allFails.length >= 100;
}
const noteFail = (ip) => { fails.set(ip, [...(fails.get(ip) || []), Date.now()]); allFails.push(Date.now()); };
setInterval(() => { const now = Date.now(); for (const [ip, l] of fails) if (!l.some((t) => now - t < 15 * 60000)) fails.delete(ip); }, 600000).unref();

async function authRoute(req, res, p) {
  if (p === '/api/auth/status') return send(res, 200, { auth: AUTH, setup: AUTH && !(await hasPassword()), loggedIn: await loggedIn(req), lang: await getLang() });
  if (req.method !== 'POST') return send(res, 405, { error: 'Nicht erlaubt' });
  const ip = clientIp(req);
  if (p === '/api/auth/logout') {
    const tok = cookieOf(req, COOKIE);
    if (tok) await adminPool.query('DELETE FROM app_sessions WHERE token_hash = $1', [sha256(tok)]);
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': setCookie(req, '', 0) });
  }
  if (!AUTH) return send(res, 400, { error: 'Die Anmeldung ist abgeschaltet (AUTH=false).' });
  const d = await readJson(req, 4096);
  if (p === '/api/auth/setup') {
    if (await hasPassword()) return send(res, 409, { error: 'Es ist bereits ein Passwort festgelegt.' });
    if (!pwOk(d.password)) return send(res, 400, { error: 'Das Passwort braucht mindestens 8 Zeichen.' });
    await adminPool.query('INSERT INTO app_auth (id, pw_hash) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [hashPassword(d.password)]);
    if (d.lang) await setLang(d.lang);
    log(`Passwort festgelegt (von ${ip})`);
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': await newSession(req) });
  }
  if (p === '/api/auth/login') {
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    const r = await adminPool.query('SELECT pw_hash FROM app_auth WHERE id = 1');
    if (!r.rows[0] || typeof d.password !== 'string' || !checkPassword(d.password, r.rows[0].pw_hash)) {
      noteFail(ip);
      log(`Anmeldung fehlgeschlagen (von ${ip})`);
      return send(res, 401, { error: 'Passwort falsch.' });
    }
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': await newSession(req) });
  }
  if (p === '/api/auth/password') {
    if (!(await loggedIn(req))) return send(res, 401, { error: 'Nicht angemeldet', login: true });
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    const r = await adminPool.query('SELECT pw_hash FROM app_auth WHERE id = 1');
    if (!r.rows[0] || typeof d.old !== 'string' || !checkPassword(d.old, r.rows[0].pw_hash)) { noteFail(ip); return send(res, 401, { error: 'Bisheriges Passwort falsch.' }); }
    if (!pwOk(d.password)) return send(res, 400, { error: 'Das neue Passwort braucht mindestens 8 Zeichen.' });
    await adminPool.query('UPDATE app_auth SET pw_hash = $1, changed = now() WHERE id = 1', [hashPassword(d.password)]);
    await adminPool.query('DELETE FROM app_sessions'); // alle Geräte abmelden
    log(`Passwort geändert (von ${ip})`);
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': await newSession(req) });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------------------------------------------------------------------------
// Verbindungen

// Welche der verbundenen Nodes meint die Anfrage? Header X-Conn (fetch) oder ?conn= (EventSource, Links); sonst die Haupt-Node
const connOf = (req, url) => req.headers['x-conn'] || url.searchParams.get('conn') || null;

async function connectionsRoute(req, res, p, url) {
  if (p === '/api/connections' && req.method === 'GET') return send(res, 200, { list: await manager.list(), state: manager.state(connOf(req, url)) });
  if (p === '/api/discover' && req.method === 'GET') return send(res, 200, await discover(url.searchParams.get('secs')));
  if (p === '/api/serial/ports' && req.method === 'GET') {
    const used = manager.serialInUse();
    const ports = (await transport.listSerial()).map((x) => ({ path: x.path, name: x.name, used: used.find((u) => u.real === x.real)?.name || null }));
    return send(res, 200, { ports, platform: process.platform, docker: require('fs').existsSync('/.dockerenv'), bauds: transport.BAUDS, baud: transport.DEFAULT_BAUD });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'Nicht erlaubt' });
  if (p === '/api/connections') {
    const d = await readJson(req, 4096);
    const row = await manager.add(d);
    if (d.activate) await manager.activate(row.id);
    return send(res, 200, { ok: true, id: row.id, state: manager.state(row.id) });
  }
  // Ohne "id": alle trennen (so verhielt sich der Knopf vor v0.6, als nur eine Node verbunden sein konnte)
  if (p === '/api/connections/disconnect') { const d = await readJson(req, 1024); return send(res, 200, await manager.disconnect(d.id ?? null)); }
  if (p === '/api/connections/reconnect') { const d = await readJson(req, 1024); return send(res, 200, manager.reconnect(d.id ?? connOf(req, url))); }
  const m = /^\/api\/connections\/(\d+)(?:\/(activate|delete|disconnect|primary))?$/.exec(p);
  if (m) {
    const id = Number(m[1]);
    if (m[2] === 'activate') return send(res, 200, await manager.activate(id));
    if (m[2] === 'disconnect') return send(res, 200, await manager.disconnect(id));
    if (m[2] === 'primary') return send(res, 200, await manager.setPrimary(id));
    if (m[2] === 'delete') return send(res, 200, await manager.remove(id));
    await manager.update(id, await readJson(req, 4096));
    return send(res, 200, { ok: true, state: manager.state() });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------------------------------------------------------------------------

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/health') {
    const st = manager.state();
    return send(res, 200, { ok: true, version: VERSION, connected: manager.anyConnected(), node: st.session?.id || null, nodes: manager.sessions().length });
  }
  if (!allowedOrigin(req)) return send(res, 403, { error: 'Nur aus dem lokalen Netz erreichbar (LAN_ONLY).' });
  if (!hostAllowed(req)) {
    log(`Anfrage mit unbekanntem Hostnamen abgelehnt: ${hostOf(req).slice(0, 80)} (von ${clientIp(req)})`);
    return send(res, 403, { error: `Unbekannter Hostname „${hostOf(req).slice(0, 80)}“ (Schutz gegen DNS-Rebinding). Wenn du Mesh Control unter diesem Namen aufrufst: ALLOWED_HOSTS=${hostOf(req).slice(0, 80)} in der .env setzen.` });
  }
  // Prometheus: eigener Token statt Anmeldung (nur mit METRICS_TOKEN)
  if (p === '/metrics') {
    if (!metrics.enabled) return send(res, 404, { error: 'Nicht aktiviert (METRICS_TOKEN setzen).' });
    if (!metrics.authorized(req)) return send(res, 401, { error: 'Token fehlt oder ist falsch.' }, undefined, { 'WWW-Authenticate': 'Bearer' });
    return send(res, 200, await metrics.text(), 'text/plain; version=0.0.4; charset=utf-8');
  }

  if (p === '/' || p === '') return redirect(res, '/panel');
  if (p === '/login' || p === '/login/') return send(res, 200, page('login.html'), 'text/html; charset=utf-8');
  if (p === '/favicon.ico') return send(res, 200, page('icons/icon.svg'), 'image/svg+xml', { 'Cache-Control': 'max-age=86400' });
  if (PUBLIC_FILES[p]) {
    const [f, type] = PUBLIC_FILES[p];
    return send(res, 200, fs.readFileSync(path.join(WEB, f)), type, { 'Cache-Control': p === '/sw.js' ? 'no-cache' : 'max-age=86400', ...(p === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}) });
  }
  // Übersetzung (ohne Anmeldung, auch für die Login-Seite)
  if (p === '/static/i18n.js' || p === '/static/i18n-en.js') return send(res, 200, page(p.slice(8)), 'text/javascript; charset=utf-8', { 'Cache-Control': 'no-cache' });
  if (p.startsWith('/api/auth/')) {
    if (req.method !== 'GET' && req.headers['x-panel-ui'] !== '1') return send(res, 403, { error: 'Anfrage nicht zulässig' });
    return authRoute(req, res, p);
  }

  // Ab hier nur angemeldet
  const ok = await loggedIn(req);
  if (p === '/panel' || p === '/panel/') return ok ? send(res, 200, page('panel.html'), 'text/html; charset=utf-8') : redirect(res, '/login');
  if (VENDOR[p]) {
    if (!VENDOR[p].data) VENDOR[p].data = fs.readFileSync(require.resolve(VENDOR[p].file));
    return send(res, 200, VENDOR[p].data, VENDOR[p].type, { 'Cache-Control': 'max-age=86400' });
  }
  if (!p.startsWith('/api/')) return send(res, 404, { error: 'Nicht gefunden' });
  if (!ok) return send(res, 401, { error: 'Nicht angemeldet', login: true });
  // Schreibende Aufrufe nur aus der eigenen Oberfläche (eigener Header erzwingt bei fremden Seiten einen CORS-Preflight, den wir nie erlauben)
  if (req.method !== 'GET' && req.headers['x-panel-ui'] !== '1') return send(res, 403, { error: 'Anfrage nicht zulässig' });

  if (p.startsWith('/api/connections') || p === '/api/discover' || p === '/api/serial/ports') return connectionsRoute(req, res, p, url);
  if (p === '/api/settings/lang' && req.method === 'POST') return send(res, 200, { lang: await setLang((await readJson(req, 1024)).lang) });
  // Benachrichtigungen
  if (p === '/api/notify' && req.method === 'GET') return send(res, 200, await notifier.view());
  if (p === '/api/notify' && req.method === 'POST') return send(res, 200, await notifier.save(await readJson(req, 8192)));
  if (p === '/api/notify/subscribe' && req.method === 'POST') return send(res, 200, await notifier.subscribe(await readJson(req, 8192), clientIp(req)));
  if (p === '/api/notify/unsubscribe' && req.method === 'POST') return send(res, 200, await notifier.unsubscribe((await readJson(req, 8192)).endpoint));
  if (p === '/api/notify/test' && req.method === 'POST') return send(res, 200, await notifier.test(await getLang()));
  // Version, Update-Hinweis, Weiterleitung
  if (p === '/api/about' && req.method === 'GET') {
    return send(res, 200, { version: VERSION, update: updates.state(), relay: relay ? relay.state() : { port: 0, clients: [] }, metrics: metrics.enabled, syslog: syslog.state() });
  }
  if (p === '/api/about/check' && req.method === 'POST') { await updates.check(); return send(res, 200, { update: updates.state() }); }
  // Datenbank-Backup
  if (p === '/api/backup' && req.method === 'GET') return send(res, 200, await backup.view());
  if (p === '/api/backup/settings' && req.method === 'POST') return send(res, 200, await backup.saveSettings(await readJson(req, 4096)));
  if (p === '/api/backup/create' && req.method === 'POST') { await backup.create('manual'); return send(res, 200, await backup.view()); }
  if (p === '/api/backup/delete' && req.method === 'POST') { backup.remove((await readJson(req, 4096)).name); return send(res, 200, await backup.view()); }
  if (p === '/api/backup/download' && req.method === 'GET') {
    return backup.download(url.searchParams.get('name'), res, { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP });
  }
  // Aufbewahrungsdauer (alle Nodes)
  if (p === '/api/retention' && req.method === 'GET') return send(res, 200, await retention.view());
  if (p === '/api/retention' && req.method === 'POST') return send(res, 200, await retention.save(await readJson(req, 4096)));
  if (p === '/api/retention/run' && req.method === 'POST') { await retention.run(); return send(res, 200, await retention.view()); }
  // Warnungen
  if (p === '/api/alerts' && req.method === 'GET') {
    // Ob Warnungen überhaupt ankommen können (ntfy eingeschaltet mit Thema oder mindestens ein Browser für Push)
    const nv = await notifier.view();
    return send(res, 200, { ...await alerts.view(), notifyReady: !!(nv.ntfy.enabled && nv.ntfy.topic) || nv.push.subscriptions > 0 });
  }
  if (p === '/api/alerts' && req.method === 'POST') return send(res, 200, await alerts.save(await readJson(req, 32768)));
  if (p === '/api/alerts/check' && req.method === 'POST') { const r = await alerts.check(); return send(res, 200, { ...(await alerts.view()), fired: r.fired }); }
  // Automatisierung (automatische Antworten, geplante Nachrichten)
  if (p === '/api/automation' && req.method === 'GET') return send(res, 200, await automation.view());
  if (p === '/api/automation' && req.method === 'POST') return send(res, 200, await automation.save(await readJson(req, 65536)));
  if (p === '/api/automation/run' && req.method === 'POST') return send(res, 200, await automation.runNow((await readJson(req, 4096)).id));
  if (p === '/api/automation/preview' && req.method === 'POST') return send(res, 200, await automation.preview(await readJson(req, 4096)));
  // Regelmäßiger Bericht
  if (p === '/api/report' && req.method === 'GET') return send(res, 200, reports.view());
  if (p === '/api/report' && req.method === 'POST') return send(res, 200, await reports.save(await readJson(req, 4096)));
  if (p === '/api/report/send' && req.method === 'POST') return send(res, 200, await reports.sendNow());
  // Syslog der Funkgeräte
  if (p === '/api/syslog' && req.method === 'GET') {
    const q = Object.fromEntries(['src', 'level', 'q', 'before', 'after', 'limit'].map((k) => [k, url.searchParams.get(k) || undefined]));
    return send(res, 200, q.after ? await syslog.lines(q) : await syslog.view(q));
  }
  if (p === '/api/syslog/settings' && req.method === 'POST') return send(res, 200, await syslog.save(await readJson(req, 1024)));
  if (p === '/api/syslog/clear' && req.method === 'POST') return send(res, 200, await syslog.clear((await readJson(req, 1024)).src));
  // Funkwetter (Ausbreitungsbedingungen aus Wetterdaten), je verbundener Node
  if (p === '/api/weather' && req.method === 'GET') return send(res, 200, await weather.view(connOf(req, url), url.searchParams.get('range')));
  if (p === '/api/weather/settings' && req.method === 'POST') return send(res, 200, await weather.save(await readJson(req, 8192)));
  if (p.startsWith('/api/panel/')) {
    const conn = connOf(req, url);
    // Ausdrücklich gewählte Node ist nicht (mehr) verbunden: Lesen zeigt die Haupt-Node, Schreiben darf nicht dort landen
    // (z. B. ein Tab, in dem die Node noch ausgewählt ist, die in einem anderen Tab getrennt wurde)
    if (conn != null && req.method !== 'GET' && !manager.has(conn)) {
      return send(res, 409, { error: 'Die ausgewählte Node ist nicht mehr verbunden. Bitte die Seite neu laden.', noSession: true, connGone: true });
    }
    const panel = manager.panel(conn);
    if (!panel) {
      const st = manager.state(conn);
      return send(res, 503, { error: st.active ? 'Die Node ist noch nicht verbunden.' : 'Es ist keine Node verbunden.', noSession: true, state: st });
    }
    return panel.route(req, res, p, url);
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (!e.status) log('Fehler', req.method, req.url, e.stack || e.message);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  });
});

async function start() {
  for (let i = 0; ; i++) {
    try { await adminPool.query('SELECT 1'); break; } catch (e) {
      if (i > 30) throw e;
      log('Datenbank noch nicht bereit:', e.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await manager.init();
  await notifier.init();
  await backup.init();
  retention.init();
  await alerts.init();
  await automation.init();
  await reports.init();
  await syslog.init();
  await weather.init();
  if (RELAY_PORT > 0) {
    relay = createRelay({ port: RELAY_PORT, extraPorts: RELAY_EXTRA_PORTS, root, log, getLink: () => manager.link(), getMyNum: () => manager.session()?.num ?? null,
      rateLimit: flag('RELAY_RATE_LIMIT', true), isAllowed: (ip) => !LAN_ONLY || PRIVATE.test(ip) });
  }
  if (AUTH && process.env.ADMIN_PASSWORD && !(await hasPassword())) {
    if (!pwOk(process.env.ADMIN_PASSWORD)) throw new Error('ADMIN_PASSWORD braucht mindestens 8 Zeichen');
    await adminPool.query('INSERT INTO app_auth (id, pw_hash) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [hashPassword(process.env.ADMIN_PASSWORD)]);
    log('Passwort aus ADMIN_PASSWORD übernommen');
  }
  await adminPool.query(`DELETE FROM app_sessions WHERE last_used < now() - make_interval(days => ${SESSION_DAYS})`);
  server.listen(PORT, () => log(`Mesh Control ${VERSION} auf Port ${PORT} (Anmeldung ${AUTH ? 'an' : 'AUS'}, nur LAN ${LAN_ONLY ? 'ja' : 'nein'}${TRUST_PROXY ? ', hinter Proxy' : ''})`));
  if (!AUTH) log('WARNUNG: Anmeldung abgeschaltet. Jeder, der den Port erreicht, kann die Node steuern.');
}

async function shutdown(sig) {
  log(`${sig} empfangen, beende`);
  server.close();
  await relay?.close().catch(() => {});
  await syslog.close().catch(() => {});
  await manager.shutdown().catch(() => {});
  await adminPool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start().catch((e) => { log('Start fehlgeschlagen', e); process.exit(1); });
