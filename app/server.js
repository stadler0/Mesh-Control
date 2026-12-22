// Mesh Control: Web-Oberfläche für eine Meshtastic-Node mit WLAN/Ethernet (TCP-Stream-API, Port 4403).
// - /login                Anmeldung (beim ersten Start: Passwort festlegen)
// - /panel, /api/panel/*  Control Panel der verbundenen Node (Chat, Nodes, Karte, Status, Einstellungen)
// - /api/connections*     gespeicherte Nodes, verbinden/trennen; /api/discover  Suche im LAN (mDNS); /api/serial/ports  USB-Geräte
// - /api/team*            Team-Ansicht: Daten aller sichtbaren Nodes zusammengeführt (team.js)
// - /api/users*           Benutzer und Rechte je Node (nur Admins)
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
const mfa = require('./mfa.js');
const { createCompanion } = require('./companion.js');
const { createUsers, needOf, atLeast } = require('./users.js');
const { createTeam } = require('./team.js');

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
// Benutzer und Rechte (users.js). Nach einer Änderung enden die Live-Verbindungen des betroffenen Benutzers (id = null: die
// aller Benutzer ohne Admin-Rolle); der Browser verbindet sich neu und wird dabei neu geprüft
const users = createUsers({ adminPool, hashPassword: (pw) => hashPassword(pw), newPassword: () => mfa.newPassword(),
  onChange: (id) => { if (id != null) dropTickets(id); for (const s of manager.sessions()) s.panel.dropStreams(id); } });
const notifier = createNotifier({ adminPool, log, publicUrl: PUBLIC_URL, canSee: (userId, num) => (AUTH ? users.canSee(userId, num) : true) });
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
  allowNode: (row, num) => companion.allowNode(row.host, num, row.name),
} });
// Companion-App (Handy leitet eine Bluetooth-Node per WebSocket weiter): meldet sich das Handy, sofort verbinden
const companion = createCompanion({ adminPool, root, version: VERSION, log, onPhone: (connId) => { try { manager.reconnect(connId); } catch { /* nicht aktiv */ } },
  notify: (msg) => notifier.alert(msg), claim: (num, ownerId) => users.claim(num, ownerId) });
transport.setCompanion(companion);
const team = createTeam({ dbUrl: DB_URL, log });
const retention = createRetention({ adminPool, log });
const alerts = createAlerts({ adminPool, log, notifier, getSessions: () => manager.sessions(), getLang: () => getLang() });
const automation = createAutomation({ adminPool, log, getSession: () => manager.session(), getSessions: () => manager.sessions(), getLang: () => getLang() });
const reports = createReports({ adminPool, log, notifier, getSessions: () => manager.sessions(), getLang: () => getLang() });
const syslog = createSyslog({ adminPool, log, port: SYSLOG_PORT, isAllowed: (ip) => PRIVATE.test(ip), getConnections: () => manager.list(),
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
    req.on('end', () => {
      let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* unten */ }
      if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v); else reject(httpErr(400, 'Ungültiges JSON'));
    });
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
// Weiterleitung (Handy-App, ohne Passwort) und Syslog nehmen seit v0.10 immer nur private Adressen an, auch mit
// LAN_ONLY=false: Sonst wäre die Node im öffentlichen Modus über den Relay-Port ohne Anmeldung steuerbar.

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
// Direkt aus dem LAN (nicht über einen Proxy): private Absenderadresse am Socket und keine Weiterleitungs-Header.
// Hinter einem Reverse Proxy kommt JEDE Anfrage von dessen privater Adresse, trägt aber X-Forwarded-For.
function directLan(req) {
  const h = req.headers;
  if (h['x-forwarded-for'] || h['cf-connecting-ip'] || h['x-real-ip'] || h.forwarded || h['x-forwarded-proto']) return false;
  return PRIVATE.test((req.socket.remoteAddress || '').replace(/^::ffff:/, ''));
}
// Öffentlicher Modus (LAN_ONLY=false): nur über HTTPS (direkt aus dem LAN auch HTTP), Passwortregel und Zwei-Faktor sind Pflicht
const PUBLIC = !LAN_ONLY;
const transportOk = (req) => !PUBLIC || isHttps(req) || directLan(req);

// ---------------------------------------------------------------------------
// Anmeldung: Benutzer mit eigenem Passwort (scrypt), Sitzungs-Cookie (HttpOnly, SameSite=Strict), Token nur als Hash in der Datenbank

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
const { passwordProblem } = mfa;
// Was eine angemeldete Sitzung zuerst erledigen muss, bevor das Panel freigegeben ist. u: Zeile aus app_users
const restrictionOf = (u) => (u.weak || u.must_change ? 'password' : PUBLIC && !u.mfa ? 'mfa' : null);
const ADMIN = { id: null, name: null, role: 'admin', max_level: 'manage' }; // AUTH=false: jede Anfrage
const isAdmin = (u) => u.role === 'admin';
// Sprache: je Benutzer; die Einstellung des Servers (vom Admin) gilt für die Anmeldeseite, Benachrichtigungen und als Vorgabe
async function getLang(u) { return u?.lang || (await adminPool.query("SELECT value FROM app_settings WHERE key = 'lang'")).rows[0]?.value || 'en'; }
async function setLang(v, u = ADMIN) {
  const lang = v === 'de' ? 'de' : 'en';
  if (u.id != null) await adminPool.query('UPDATE app_users SET lang = $2 WHERE id = $1', [u.id, lang]);
  if (isAdmin(u)) await adminPool.query("INSERT INTO app_settings (key, value) VALUES ('lang', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [lang]);
  return lang;
}

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } }
  }
  return null;
}
const COOKIE = 'mc_session';
const setCookie = (req, value, maxAge) => `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

// Angemeldeter Benutzer (Zeile aus app_users) oder null
async function userOf(req) {
  if (!AUTH) return ADMIN;
  const tok = cookieOf(req, COOKIE);
  if (!tok || tok.length > 100) return null;
  const r = await adminPool.query(`UPDATE app_sessions s SET last_used = now() FROM app_users u
    WHERE s.token_hash = $1 AND s.last_used > now() - make_interval(days => ${SESSION_DAYS}) AND u.id = s.user_id AND NOT u.disabled
    RETURNING u.id, u.name, u.role, u.disabled, u.max_level, u.own_only, u.weak, u.must_change, u.totp_secret IS NOT NULL AS mfa, u.lang, u.created`, [sha256(tok)]);
  return r.rows[0] || null;
}
async function newSession(req, uid) {
  const tok = crypto.randomBytes(32).toString('base64url');
  await adminPool.query('INSERT INTO app_sessions (token_hash, client, user_id) VALUES ($1,$2,$3)', [sha256(tok), clientIp(req).slice(0, 64), uid]);
  await adminPool.query('UPDATE app_users SET last_login = now() WHERE id = $1', [uid]);
  return setCookie(req, tok, SESSION_DAYS * 86400);
}
// Alle Geräte eines Benutzers abmelden (offene Live-Verbindungen eingeschlossen)
async function endSessions(uid) {
  await adminPool.query('DELETE FROM app_sessions WHERE user_id = $1', [uid]);
  dropTickets(uid);
  for (const s of manager.sessions()) s.panel.dropStreams(uid);
}

// Fehlversuche je Adresse: höchstens 10 in 15 Minuten; insgesamt (alle Adressen aus dem Internet zusammen) höchstens 100
const fails = new Map();
let allFails = [];
function tooMany(ip) {
  const now = Date.now();
  const l = (fails.get(ip) || []).filter((t) => now - t < 15 * 60000);
  fails.set(ip, l);
  allFails = allFails.filter((t) => now - t < 15 * 60000);
  // Die Grenze für alle zusammen gilt nicht im eigenen Netz: Sonst könnte ein Angriff aus dem Internet auch dort alle aussperren
  return l.length >= 10 || (allFails.length >= 100 && !PRIVATE.test(ip));
}
const noteFail = (ip) => { fails.set(ip, [...(fails.get(ip) || []), Date.now()]); allFails.push(Date.now()); };
setInterval(() => { const now = Date.now(); for (const [ip, l] of fails) if (!l.some((t) => now - t < 15 * 60000)) fails.delete(ip); }, 600000).unref();

// Zweiter Schritt der Anmeldung bei eingeschalteter Zwei-Faktor-Anmeldung: Nach richtigem Passwort gibt es ein kurzlebiges
// Ticket (5 Minuten, höchstens 5 Code-Versuche), mit dem der Code eingelöst wird. Tickets nur im Speicher.
const tickets = new Map();
const TICKET_MS = 5 * 60000;
const dropTickets = (uid) => { for (const [k, t] of tickets) if (t.uid === uid) tickets.delete(k); };
setInterval(() => { const now = Date.now(); for (const [k, t] of tickets) if (t.exp < now) tickets.delete(k); }, 60000).unref();

// Code prüfen: 6 Ziffern = TOTP (jeder Zeitschritt nur einmal), sonst Wiederherstellungscode (einmal verwendbar).
// secretCol: 'totp_secret' (Anmeldung, Abschalten) oder 'totp_pending' (Einrichtung). Ergebnis: 'totp' | 'recovery' | null
async function checkCode(uid, code, secretCol = 'totp_secret') {
  const c = String(code || '').trim();
  const r = (await adminPool.query(`SELECT ${secretCol} AS secret, totp_last FROM app_users WHERE id = $1`, [uid])).rows[0];
  if (!r?.secret) return null;
  if (/^\d{6}$/.test(c.replace(/\s/g, ''))) {
    const step = mfa.verifyTotp(r.secret, c, r.totp_last);
    if (step == null) return null;
    // Zeitschritt verbrauchen (gleichzeitige Anfragen mit demselben Code: nur eine gewinnt)
    const u = await adminPool.query('UPDATE app_users SET totp_last = $1 WHERE id = $2 AND totp_last < $1 RETURNING 1', [step, uid]);
    return u.rows[0] ? 'totp' : null;
  }
  if (secretCol === 'totp_secret' && mfa.isRecoveryShape(c)) {
    const u = await adminPool.query('UPDATE app_recovery SET used = now() WHERE code_hash = $1 AND user_id = $2 AND used IS NULL RETURNING 1', [mfa.hashRecovery(c), uid]);
    return u.rows[0] ? 'recovery' : null;
  }
  return null;
}
const okPassword = (pw, hash) => typeof pw === 'string' && pw.length <= 200 && checkPassword(pw, hash);
const NO_USER = hashPassword(crypto.randomBytes(16).toString('hex')); // unbekannter Name: genauso lange rechnen wie bei einem bekannten
async function passwordMatches(uid, pw) {
  const r = await adminPool.query('SELECT pw_hash FROM app_users WHERE id = $1', [uid]);
  return !!r.rows[0] && okPassword(pw, r.rows[0].pw_hash);
}
async function newRecovery(uid) {
  const codes = mfa.newRecoveryCodes();
  await adminPool.query('DELETE FROM app_recovery WHERE user_id = $1', [uid]);
  for (const c of codes) await adminPool.query('INSERT INTO app_recovery (code_hash, user_id) VALUES ($1, $2)', [mfa.hashRecovery(c), uid]);
  return codes;
}
const recoveryLeft = async (uid) => Number((await adminPool.query('SELECT count(*) FROM app_recovery WHERE used IS NULL AND user_id = $1', [uid])).rows[0].count);

async function authRoute(req, res, p) {
  if (p === '/api/auth/status') {
    const u = await userOf(req);
    const n = AUTH ? await users.count() : 0;
    // names: die Anmeldeseite fragt erst nach dem Benutzernamen, wenn es mehrere Benutzer gibt
    return send(res, 200, { auth: AUTH, setup: AUTH && !n, names: n > 1, loggedIn: !!u, lang: await getLang(u), public: PUBLIC, mfa: !!u?.mfa,
      user: u ? { id: u.id, name: u.name, role: u.role } : null, mustChange: !!u?.must_change,
      restrict: u && AUTH ? restrictionOf(u) : null, recoveryLeft: u?.mfa ? await recoveryLeft(u.id) : undefined });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'Nicht erlaubt' });
  const ip = clientIp(req);
  if (p === '/api/auth/logout') {
    const tok = cookieOf(req, COOKIE);
    if (tok) {
      const r = await adminPool.query('DELETE FROM app_sessions WHERE token_hash = $1 RETURNING user_id', [sha256(tok)]);
      if (r.rows[0]) for (const s of manager.sessions()) s.panel.dropStreams(r.rows[0].user_id);
    }
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': setCookie(req, '', 0) });
  }
  if (!AUTH) return send(res, 400, { error: 'Die Anmeldung ist abgeschaltet (AUTH=false).' });
  const d = await readJson(req, 4096);
  if (p === '/api/auth/setup') {
    if (await users.count()) return send(res, 409, { error: 'Es ist bereits ein Passwort festgelegt.' });
    // Öffentlich erreichbar: Wer zuerst kommt, legt das Passwort fest. Deshalb nur direkt aus dem LAN (oder per ADMIN_PASSWORD).
    if (PUBLIC && !directLan(req)) return send(res, 403, { error: 'Im öffentlichen Modus lässt sich das erste Passwort nur direkt aus dem lokalen Netz oder über ADMIN_PASSWORD in der .env festlegen.' });
    const bad = passwordProblem(d.password);
    if (bad) return send(res, 400, { error: bad });
    const uid = await users.createFirst(d.name, hashPassword(d.password));
    if (uid == null) return send(res, 409, { error: 'Es ist bereits ein Passwort festgelegt.' });
    if (d.lang) await setLang(d.lang);
    log(`Passwort festgelegt (von ${ip})`);
    return send(res, 200, { ok: true, restrict: restrictionOf(await users.get(uid)) }, undefined, { 'Set-Cookie': await newSession(req, uid) });
  }
  if (p === '/api/auth/login') {
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    const who = await users.forLogin(d.name);
    if (!okPassword(d.password, who?.pw_hash || NO_USER) || !who) {
      noteFail(ip);
      log(`Anmeldung fehlgeschlagen (von ${ip})`);
      return send(res, 401, { error: (await users.count()) > 1 ? 'Benutzername oder Passwort falsch.' : 'Passwort falsch.' });
    }
    if (who.disabled) { log(`Anmeldung abgelehnt, Zugang gesperrt (von ${ip})`); return send(res, 403, { error: 'Dieser Zugang ist gesperrt. Bitte an den Admin wenden.' }); }
    // Ältere Passwörter, die der Regel nicht entsprechen, müssen nach der Anmeldung geändert werden
    await adminPool.query('UPDATE app_users SET weak = $1 WHERE id = $2', [!!passwordProblem(d.password), who.id]);
    const st = await users.get(who.id);
    if (st.mfa) {
      const ticket = crypto.randomBytes(24).toString('base64url');
      tickets.set(ticket, { uid: who.id, exp: Date.now() + TICKET_MS, tries: 0 });
      return send(res, 200, { mfa: true, ticket });
    }
    return send(res, 200, { ok: true, restrict: restrictionOf(st), mustChange: st.must_change }, undefined, { 'Set-Cookie': await newSession(req, who.id) });
  }
  if (p === '/api/auth/mfa') {
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    const t = typeof d.ticket === 'string' ? tickets.get(d.ticket) : null;
    if (!t || t.exp < Date.now()) { if (t) tickets.delete(d.ticket); return send(res, 401, { error: 'Die Anmeldung ist abgelaufen. Bitte das Passwort neu eingeben.', expired: true }); }
    const kind = await checkCode(t.uid, d.code);
    if (!kind) {
      noteFail(ip);
      if (++t.tries >= 5) { tickets.delete(d.ticket); return send(res, 401, { error: 'Zu viele falsche Codes. Bitte das Passwort neu eingeben.', expired: true }); }
      log(`Zwei-Faktor-Code falsch (von ${ip})`);
      return send(res, 401, { error: 'Code falsch.' });
    }
    tickets.delete(d.ticket);
    if (kind === 'recovery') log(`Anmeldung mit Wiederherstellungscode (von ${ip})`);
    const st = await users.get(t.uid);
    if (!st || st.disabled) return send(res, 403, { error: 'Dieser Zugang ist gesperrt. Bitte an den Admin wenden.' });
    return send(res, 200, { ok: true, recovery: kind === 'recovery', recoveryLeft: await recoveryLeft(t.uid), restrict: restrictionOf(st), mustChange: st.must_change }, undefined, { 'Set-Cookie': await newSession(req, t.uid) });
  }
  // Ab hier nur angemeldet
  const me = await userOf(req);
  if (!me) return send(res, 401, { error: 'Nicht angemeldet', login: true });
  const uid = me.id;
  if (p === '/api/auth/password') {
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    if (!(await passwordMatches(uid, d.old))) { noteFail(ip); return send(res, 401, { error: 'Bisheriges Passwort falsch.' }); }
    const bad = passwordProblem(d.password);
    if (bad) return send(res, 400, { error: bad });
    if (d.password === d.old) return send(res, 400, { error: 'Das neue Passwort muss sich vom bisherigen unterscheiden.' });
    await adminPool.query('UPDATE app_users SET pw_hash = $1, weak = false, must_change = false WHERE id = $2', [hashPassword(d.password), uid]);
    await endSessions(uid); // alle Geräte abmelden
    log(`Passwort geändert (von ${ip})`);
    return send(res, 200, { ok: true, restrict: restrictionOf(await users.get(uid)) }, undefined, { 'Set-Cookie': await newSession(req, uid) });
  }
  // Zwei-Faktor einrichten: 1. Schlüssel erzeugen (noch nicht aktiv), 2. mit Passwort und erstem Code bestätigen
  if (p === '/api/auth/mfa/setup') {
    if (me.mfa) return send(res, 409, { error: 'Die Zwei-Faktor-Anmeldung ist schon eingerichtet.' });
    const secret = mfa.newSecret();
    await adminPool.query('UPDATE app_users SET totp_pending = $1 WHERE id = $2', [secret, uid]);
    const host = PUBLIC_HOST || hostOf(req) || 'Mesh Control';
    const label = (await users.count()) > 1 ? `${me.name} · ${host}` : host;
    return send(res, 200, { secret, uri: mfa.otpauthUri(secret, label.slice(0, 80)) });
  }
  if (p === '/api/auth/mfa/enable') {
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    if (me.mfa) return send(res, 409, { error: 'Die Zwei-Faktor-Anmeldung ist schon eingerichtet.' });
    if (!(await passwordMatches(uid, d.password))) { noteFail(ip); return send(res, 401, { error: 'Passwort falsch.' }); }
    if (!(await checkCode(uid, d.code, 'totp_pending'))) { noteFail(ip); return send(res, 400, { error: 'Code falsch. Uhrzeit auf dem Handy prüfen und den aktuellen Code eingeben.' }); }
    await adminPool.query('UPDATE app_users SET totp_secret = totp_pending, totp_pending = NULL WHERE id = $1 AND totp_pending IS NOT NULL', [uid]);
    const codes = await newRecovery(uid);
    await endSessions(uid); // andere Geräte haben keinen zweiten Faktor gezeigt
    log(`Zwei-Faktor-Anmeldung eingeschaltet (von ${ip})`);
    return send(res, 200, { ok: true, codes, restrict: restrictionOf(await users.get(uid)) }, undefined, { 'Set-Cookie': await newSession(req, uid) });
  }
  if (p === '/api/auth/mfa/disable' || p === '/api/auth/mfa/recovery') {
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Fehlversuche. Bitte 15 Minuten warten.' });
    if (!me.mfa) return send(res, 409, { error: 'Die Zwei-Faktor-Anmeldung ist nicht eingerichtet.' });
    if (p.endsWith('/disable') && PUBLIC) return send(res, 400, { error: 'Im öffentlichen Modus (LAN_ONLY=false) ist die Zwei-Faktor-Anmeldung Pflicht.' });
    if (!(await passwordMatches(uid, d.password))) { noteFail(ip); return send(res, 401, { error: 'Passwort falsch.' }); }
    if (!(await checkCode(uid, d.code))) { noteFail(ip); return send(res, 400, { error: 'Code falsch.' }); }
    if (p.endsWith('/recovery')) { log(`Neue Wiederherstellungscodes erzeugt (von ${ip})`); return send(res, 200, { ok: true, codes: await newRecovery(uid) }); }
    await adminPool.query('UPDATE app_users SET totp_secret = NULL, totp_pending = NULL WHERE id = $1', [uid]);
    await adminPool.query('DELETE FROM app_recovery WHERE user_id = $1', [uid]);
    log(`Zwei-Faktor-Anmeldung ausgeschaltet (von ${ip})`);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------------------------------------------------------------------------
// Verbindungen

// Welche der verbundenen Nodes meint die Anfrage? Header X-Conn (fetch) oder ?conn= (EventSource, Links); sonst die Haupt-Node
const connOf = (req, url) => req.headers['x-conn'] || url.searchParams.get('conn') || null;

// Sicht eines Benutzers auf die verbundenen Nodes. Admin: alles wie gehabt. Sonst nur Nodes, die er sehen darf; gewünschte
// Node nicht erlaubt oder nicht da: die erste erlaubte. level je Verbindung und owner zeigt die Oberfläche an.
async function viewFor(u, id) {
  const rights = await users.rightsOf(u), owners = await users.owners();
  const numOf = (c) => c.session?.num ?? c.nodeNum;
  const extra = (c) => ({ level: isAdmin(u) ? 'manage' : rights(numOf(c)), owner: owners.get(numOf(c)) || null });
  if (isAdmin(u)) {
    const st = manager.state(id);
    return { rights, state: { ...st, level: 'manage', connections: st.connections.map((c) => ({ ...c, ...extra(c) })) } };
  }
  const list = manager.state().connections.filter((c) => atLeast(rights(numOf(c)), 'read')).map((c) => ({ ...c, ...extra(c) }));
  const pick = list.find((c) => String(c.id) === String(id)) || list.find((c) => c.session) || list[0];
  const st = pick ? manager.state(pick.id) : { active: null, link: null, session: null, opening: false, error: null, maxActive: 0, maxCompanion: 0 };
  return { rights, state: { ...st, primary: list.find((c) => c.primary)?.id ?? null, level: pick?.level || 'none', connections: list } };
}

async function connectionsRoute(req, res, p, url) {
  if (p === '/api/connections' && req.method === 'GET') {
    const v = await viewFor(req.mcUser, connOf(req, url));
    const list = await manager.list();
    return send(res, 200, { list: isAdmin(req.mcUser) ? list : list.filter((c) => atLeast(v.rights(c.node_num), 'read')), state: v.state });
  }
  if (!isAdmin(req.mcUser)) return send(res, 403, { error: ONLY_ADMIN });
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
    if (m[2] === 'delete') {
      const row = (await manager.list()).find((c) => c.id === id);
      const out = await manager.remove(id);
      if (row?.kind === 'companion') await companion.forget(row.host);
      return send(res, 200, out);
    }
    await manager.update(id, await readJson(req, 4096));
    return send(res, 200, { ok: true, state: manager.state() });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------------------------------------------------------------------------
// Companion-App: Handy koppeln (Token einmalig als Link/QR-Code), Token erneuern, Liste

// Adresse, unter der das Handy den Server erreicht: PUBLIC_URL, sonst wie die Oberfläche gerade aufgerufen wird
const ONLY_ADMIN = 'Das darf nur ein Admin.';
const baseUrl = (req) => PUBLIC_URL || `${isHttps(req) ? 'https' : 'http'}://${String(req.headers.host || '').slice(0, 200)}`;
const pairLink = (base, token, name, access) => `meshcontrol://pair?u=${encodeURIComponent(base)}&t=${encodeURIComponent(token)}&n=${encodeURIComponent(name)}&a=${access}`;

async function companionRoute(req, res, p) {
  if (p === '/api/companion' && req.method === 'GET') return send(res, 200, { list: await companion.list(), public: PUBLIC, publicUrl: PUBLIC_URL || null });
  if (req.method !== 'POST') return send(res, 405, { error: 'Nicht erlaubt' });
  if (p === '/api/companion/pair') {
    const d = await readJson(req, 2048);
    const name = String(d.name || '').trim().slice(0, 60) || 'Handy';
    const access = d.access === undefined ? 'data' : d.access;
    if (!companion.ACCESS.includes(access)) return send(res, 400, { error: 'Ungültige Angabe' });
    // Besitzer: bekommt die erste Node dieses Handys zugewiesen
    const owner = d.ownerId == null ? null : Number(d.ownerId);
    if (owner != null && !(await users.get(owner))) return send(res, 400, { error: 'Benutzer nicht gefunden' });
    const dev = await companion.pair(name, access, owner);
    const row = await manager.add({ name, kind: 'companion', host: dev.host, pairing: true });
    await manager.activate(row.id).catch((e) => log('Companion: Verbindung nicht aktiviert:', e.message));
    const base = baseUrl(req);
    log(`Companion: Handy „${name}“ gekoppelt (Verbindung ${row.id}, von ${clientIp(req)})`);
    return send(res, 200, { id: row.id, url: base, token: dev.token, link: pairLink(base, dev.token, name, access), state: manager.state(row.id) });
  }
  // Freigabe einer Node für ein Handy: { num, action: allow | deny | remove }
  const mn = /^\/api\/companion\/(\d+)\/node$/.exec(p);
  if (mn) {
    const row = (await manager.list()).find((c) => c.id === Number(mn[1]));
    if (row?.kind !== 'companion') return send(res, 404, { error: 'Nicht gefunden' });
    const d = await readJson(req, 1024);
    if (!(await companion.decide(row.host, Number(d.num), d.action))) return send(res, 400, { error: 'Ungültige Angabe' });
    log(`Companion: Node ${Number(d.num).toString(16)} für „${row.name}“: ${d.action} (von ${clientIp(req)})`);
    if (d.action === 'allow') manager.reconnect(row.id); // gleich neu abfragen, dann öffnet sich die Datenablage
    return send(res, 200, { ok: true, list: await companion.list() });
  }
  // Recht eines Handys: { access: data | send | manage }
  const ma = /^\/api\/companion\/(\d+)\/access$/.exec(p);
  if (ma) {
    const row = (await manager.list()).find((c) => c.id === Number(ma[1]));
    if (row?.kind !== 'companion') return send(res, 404, { error: 'Nicht gefunden' });
    const d = await readJson(req, 1024);
    if (!(await companion.setAccess(row.host, d.access))) return send(res, 400, { error: 'Ungültige Angabe' });
    log(`Companion: Recht von „${row.name}“: ${d.access} (von ${clientIp(req)})`);
    return send(res, 200, { ok: true, list: await companion.list() });
  }
  const m = /^\/api\/companion\/(\d+)\/renew$/.exec(p);
  if (m) {
    const row = (await manager.list()).find((c) => c.id === Number(m[1]));
    if (row?.kind !== 'companion') return send(res, 404, { error: 'Nicht gefunden' });
    const token = await companion.renew(row.host);
    if (!token) return send(res, 404, { error: 'Nicht gefunden' });
    log(`Companion: Token für „${row.name}“ erneuert (von ${clientIp(req)})`);
    return send(res, 200, { id: row.id, url: baseUrl(req), token, link: pairLink(baseUrl(req), token, row.name, await companion.accessOf(row.host)) });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------------------------------------------------------------------------
// Benutzer und Berechtigungen (nur Admins)

async function usersRoute(req, res, p) {
  const self = req.mcUser.id;
  if (p === '/api/users' && req.method === 'GET') return send(res, 200, { auth: AUTH, me: self, ...(await users.view()) });
  if (req.method !== 'POST') return send(res, 405, { error: 'Nicht erlaubt' });
  if (!AUTH) return send(res, 400, { error: 'Die Anmeldung ist abgeschaltet (AUTH=false).' });
  const by = `(von ${req.mcUser.name}, ${clientIp(req)})`;
  const d = await readJson(req, 4096);
  const done = async (extra = {}) => send(res, 200, { ok: true, auth: AUTH, me: self, ...(await users.view()), ...extra });
  if (p === '/api/users') { const c = await users.create(d); log(`Benutzer „${c.name}“ angelegt ${by}`); return done({ created: c }); }
  if (p === '/api/users/node') { await users.setNode(d); log(`Rechte der Node ${Number(d.num).toString(16)} geändert ${by}`); return done(); }
  if (p === '/api/users/node-user') { await users.setNodeUser(d); log(`Ausnahme für Benutzer ${Number(d.userId)} an Node ${Number(d.num).toString(16)}: ${d.level || 'keine'} ${by}`); return done(); }
  const m = /^\/api\/users\/(\d{1,9})(?:\/(reset|delete))?$/.exec(p);
  if (!m) return send(res, 404, { error: 'Nicht gefunden' });
  const id = Number(m[1]);
  if (m[2] === 'reset') { const c = await users.reset(id, self); log(`Passwort von „${c.name}“ zurückgesetzt ${by}`); return done({ created: c }); }
  if (m[2] === 'delete') { await users.remove(id, self); log(`Benutzer ${id} gelöscht ${by}`); return done(); }
  await users.update(id, d, self);
  log(`Benutzer ${id} geändert ${by}`);
  return done();
}

// Was Benutzer ohne Admin-Rolle außerhalb von /api/panel/ aufrufen dürfen; alles andere dort ist Sache des Admins
const USER_ROUTES = new Set(['GET /api/connections', 'POST /api/settings/lang', 'GET /api/notify', 'POST /api/notify/subscribe', 'POST /api/notify/unsubscribe', 'POST /api/notify/test',
  'GET /api/about', 'GET /api/weather', 'GET /api/team', 'GET /api/team/nodes', 'GET /api/team/positions', 'GET /api/team/coverage']);

// ---------------------------------------------------------------------------

// Adresse der Anfrage; null bei Unsinn wie "//" (new URL wirft dann)
const urlOf = (req) => { try { return new URL(req.url, 'http://x'); } catch { return null; } };

async function route(req, res) {
  const url = urlOf(req);
  if (!url) return send(res, 400, { error: 'Ungültige Adresse' });
  const p = url.pathname;

  if (p === '/api/health') {
    // Aus dem Internet nur das Lebenszeichen: Version und Node-Nummer gehen dort niemanden etwas an
    if (PUBLIC && !directLan(req)) return send(res, 200, { ok: true });
    const st = manager.state();
    return send(res, 200, { ok: true, version: VERSION, connected: manager.anyConnected(), node: st.session?.id || null, nodes: manager.sessions().length });
  }
  if (!allowedOrigin(req)) return send(res, 403, { error: 'Nur aus dem lokalen Netz erreichbar (LAN_ONLY).' });
  if (!hostAllowed(req)) {
    log(`Anfrage mit unbekanntem Hostnamen abgelehnt: ${hostOf(req).slice(0, 80)} (von ${clientIp(req)})`);
    return send(res, 403, { error: `Unbekannter Hostname „${hostOf(req).slice(0, 80)}“ (Schutz gegen DNS-Rebinding). Wenn du Mesh Control unter diesem Namen aufrufst: ALLOWED_HOSTS=${hostOf(req).slice(0, 80)} in der .env setzen.` });
  }
  // Öffentlicher Modus: Anmeldung und Panel nur über HTTPS (Passwort und Sitzungs-Cookie nie im Klartext übers Internet)
  if (!transportOk(req)) return send(res, 403, { error: 'Im öffentlichen Modus (LAN_ONLY=false) nur über HTTPS erreichbar. Reverse Proxy mit HTTPS davorschalten und TRUST_PROXY=true setzen.' });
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
  const u = await userOf(req);
  const ok = !!u;
  req.mcUser = u;
  req.mcIp = clientIp(req);
  // Angemeldet, aber zuerst Passwort ändern (entspricht nicht der Regel) bzw. Zwei-Faktor einrichten (öffentlicher Modus):
  // bis dahin nur die Anmeldeseite, die genau das anbietet
  const restrict = ok && AUTH ? restrictionOf(u) : null;
  if (restrict && (p === '/panel' || p === '/panel/')) return redirect(res, '/login');
  if (restrict && p.startsWith('/api/')) return send(res, 403, { error: restrict === 'mfa' ? 'Zuerst die Zwei-Faktor-Anmeldung einrichten.' : 'Zuerst das Passwort ändern.', restrict });
  if (p === '/panel' || p === '/panel/') return ok ? send(res, 200, page('panel.html'), 'text/html; charset=utf-8') : redirect(res, '/login');
  if (VENDOR[p]) {
    if (!VENDOR[p].data) VENDOR[p].data = fs.readFileSync(require.resolve(VENDOR[p].file));
    return send(res, 200, VENDOR[p].data, VENDOR[p].type, { 'Cache-Control': 'max-age=86400' });
  }
  if (!p.startsWith('/api/')) return send(res, 404, { error: 'Nicht gefunden' });
  if (!ok) return send(res, 401, { error: 'Nicht angemeldet', login: true });
  // Schreibende Aufrufe nur aus der eigenen Oberfläche (eigener Header erzwingt bei fremden Seiten einen CORS-Preflight, den wir nie erlauben)
  if (req.method !== 'GET' && req.headers['x-panel-ui'] !== '1') return send(res, 403, { error: 'Anfrage nicht zulässig' });

  if (!isAdmin(u) && !p.startsWith('/api/panel/') && !USER_ROUTES.has(`${req.method} ${p}`)) return send(res, 403, { error: ONLY_ADMIN });
  if (p === '/api/users' || p.startsWith('/api/users/')) return usersRoute(req, res, p);
  if (p.startsWith('/api/connections') || p === '/api/discover' || p === '/api/serial/ports') return connectionsRoute(req, res, p, url);
  if (p.startsWith('/api/companion')) return companionRoute(req, res, p);
  if (p === '/api/settings/lang' && req.method === 'POST') return send(res, 200, { lang: await setLang((await readJson(req, 1024)).lang, u) });
  // Benachrichtigungen
  if (p === '/api/notify' && req.method === 'GET') return send(res, 200, await notifier.view(u));
  if (p === '/api/notify' && req.method === 'POST') return send(res, 200, await notifier.save(await readJson(req, 8192)));
  if (p === '/api/notify/subscribe' && req.method === 'POST') return send(res, 200, await notifier.subscribe(await readJson(req, 8192), clientIp(req), u));
  if (p === '/api/notify/unsubscribe' && req.method === 'POST') return send(res, 200, await notifier.unsubscribe((await readJson(req, 8192)).endpoint, u));
  if (p === '/api/notify/test' && req.method === 'POST') return send(res, 200, await notifier.test(await getLang(u), u));
  // Version, Update-Hinweis, Weiterleitung
  if (p === '/api/about' && req.method === 'GET') {
    if (!isAdmin(u)) return send(res, 200, { version: VERSION, update: { enabled: false }, relay: null, metrics: false, syslog: null });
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
  if (p === '/api/weather' && req.method === 'GET') {
    let conn = connOf(req, url);
    if (!isAdmin(u)) {
      const v = await viewFor(u, conn);
      if (!v.state.session) return send(res, 503, { error: 'Es ist keine Node verbunden.', noSession: true });
      conn = v.state.active.id;
    }
    return send(res, 200, await weather.view(conn, url.searchParams.get('range')));
  }
  if (p === '/api/weather/settings' && req.method === 'POST') return send(res, 200, await weather.save(await readJson(req, 8192)));
  // Team-Ansicht: alle verbundenen Nodes, die der Benutzer sehen darf (viewFor filtert), zusammengeführt
  if ((p === '/api/team' || p.startsWith('/api/team/')) && req.method === 'GET') {
    const conns = (await viewFor(u, null)).state.connections, g = (k) => url.searchParams.get(k);
    if (p === '/api/team') return send(res, 200, await team.overview(conns));
    if (p === '/api/team/nodes') return send(res, 200, await team.nodes(conns));
    if (p === '/api/team/positions') return send(res, 200, await team.positions(conns, g('range')));
    if (p === '/api/team/coverage') return send(res, 200, await team.coverage(conns, { range: g('range'), hops: g('hops'), maxPrecision: g('maxPrecision'), fixed: g('fixed') }));
  }
  if (p.startsWith('/api/panel/')) {
    let conn = connOf(req, url), state = null, level = 'manage';
    if (!isAdmin(u)) {
      const v = await viewFor(u, conn);
      state = v.state;
      // Lesen: notfalls die erste erlaubte Node zeigen (wie beim Admin die Haupt-Node). Schreiben nie auf eine andere als die gemeinte
      if (req.method !== 'GET' && conn != null && String(state.active?.id) !== String(conn)) {
        return send(res, 403, { error: 'Diese Node ist nicht verbunden oder für dich nicht freigegeben. Bitte die Seite neu laden.', connGone: true });
      }
      if (!state.session) return send(res, 503, { error: 'Es ist keine Node verbunden, die für dich freigegeben ist.', noSession: true, state });
      conn = state.active.id;
      level = v.rights(state.session.num);
      if (!atLeast(level, needOf(req.method, p))) {
        return send(res, 403, { error: needOf(req.method, p) === 'send' ? 'Mit dieser Node darfst du nur lesen.' : 'Dafür fehlt dir das Recht an dieser Node.', level });
      }
    }
    req.mcLevel = level;
    // Ausdrücklich gewählte Node ist nicht (mehr) verbunden: Lesen zeigt die Haupt-Node, Schreiben darf nicht dort landen
    // (z. B. ein Tab, in dem die Node noch ausgewählt ist, die in einem anderen Tab getrennt wurde)
    if (conn != null && req.method !== 'GET' && !manager.has(conn)) {
      return send(res, 409, { error: 'Die ausgewählte Node ist nicht mehr verbunden. Bitte die Seite neu laden.', noSession: true, connGone: true });
    }
    const panel = manager.panel(conn);
    if (!panel) {
      const st = state || manager.state(conn);
      return send(res, 503, { error: st.active ? 'Die Node ist noch nicht verbunden.' : 'Es ist keine Node verbunden.', noSession: true, state: st });
    }
    return panel.route(req, res, p, url);
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// Postgres-Klasse 22: Wert passt nicht zur Spalte (Zahl zu groß, Nullzeichen ...), also ein Fehler der Anfrage
const badInput = (e) => /^22/.test(e.code || '');
const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (!e.status && badInput(e)) e = httpErr(400, 'Ungültige Angabe');
    if (!e.status) log('Fehler', req.method, req.url, e.stack || e.message);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  });
});

// WebSocket der Companion-App: dieselben Prüfungen wie für normale Anfragen (Herkunft, Hostname, HTTPS im
// öffentlichen Modus), angemeldet wird mit dem Token des Handys statt mit Passwort
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const p = urlOf(req)?.pathname; // ohne Anmeldung erreichbar: darf nie werfen, ein Fehler hier beendet den ganzen Server
  const refuse = (code, text) => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* weg */ } };
  if (p !== companion.PATH) return refuse(404, 'Not Found');
  if (!allowedOrigin(req) || !hostAllowed(req)) return refuse(403, 'Forbidden');
  if (!transportOk(req)) return refuse(403, 'HTTPS required');
  companion.upgrade(req, socket, head, clientIp(req)).catch((e) => { log('Companion:', e.message); refuse(500, 'Error'); });
});

async function start() {
  for (let i = 0; ; i++) {
    try { await adminPool.query('SELECT 1'); break; } catch (e) {
      if (i > 30) throw e;
      log('Datenbank noch nicht bereit:', e.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (PUBLIC && !AUTH) throw new Error('LAN_ONLY=false (öffentlich erreichbar) geht nur mit AUTH=true');
  await adminPool.query(fs.readFileSync(path.join(__dirname, 'app-schema.sql'), 'utf8')); // app_companions verweist auf app_users
  await companion.init();
  await manager.init();
  await notifier.init();
  // Push-Abos aus der Zeit vor den Benutzern gehören dem ersten Admin (ohne Benutzer bekämen sie für immer alles)
  if (AUTH) await adminPool.query("UPDATE app_push_subs SET user_id = (SELECT min(id) FROM app_users WHERE role = 'admin') WHERE user_id IS NULL");
  await backup.init();
  retention.init();
  await alerts.init();
  await automation.init();
  await reports.init();
  await syslog.init();
  await weather.init();
  if (RELAY_PORT > 0) {
    relay = createRelay({ port: RELAY_PORT, extraPorts: RELAY_EXTRA_PORTS, root, log, getLink: () => manager.link(), getMyNum: () => manager.session()?.num ?? null,
      rateLimit: flag('RELAY_RATE_LIMIT', true), isAllowed: (ip) => PRIVATE.test(ip) });
  }
  if (AUTH && process.env.ADMIN_PASSWORD && !(await users.count())) {
    const bad = passwordProblem(process.env.ADMIN_PASSWORD);
    if (bad) throw new Error(`ADMIN_PASSWORD: ${bad}`);
    await users.createFirst('admin', hashPassword(process.env.ADMIN_PASSWORD));
    log('Passwort aus ADMIN_PASSWORD übernommen');
  }
  await adminPool.query(`DELETE FROM app_sessions WHERE last_used < now() - make_interval(days => ${SESSION_DAYS})`);
  server.listen(PORT, () => log(`Mesh Control ${VERSION} auf Port ${PORT} (Anmeldung ${AUTH ? 'an' : 'AUS'}, nur LAN ${LAN_ONLY ? 'ja' : 'nein, öffentlicher Modus: HTTPS + Zwei-Faktor Pflicht'}${TRUST_PROXY ? ', hinter Proxy' : ''})`));
  if (!AUTH) log('WARNUNG: Anmeldung abgeschaltet. Jeder, der den Port erreicht, kann die Node steuern.');
}

async function shutdown(sig) {
  log(`${sig} empfangen, beende`);
  server.close();
  companion.close();
  await relay?.close().catch(() => {});
  await syslog.close().catch(() => {});
  await manager.shutdown().catch(() => {});
  await team.close().catch(() => {});
  await adminPool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start().catch((e) => { log('Start fehlgeschlagen', e); process.exit(1); });
