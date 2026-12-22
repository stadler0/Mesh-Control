// Benutzer, Rollen und Rechte je Node.
//   Rollen   admin = darf alles (Benutzer, Verbindungen, Automatisierung, Backups ...); user = nur, was je Node erlaubt ist.
//   Stufen   none (Node unsichtbar) < read (alles der Node lesen, auch Direktnachrichten) < send (senden, Anfragen, Notizen)
//            < manage (Einstellungen der Node, Neustart, Fernverwaltung).
//   Recht eines Benutzers an einer Node:
//     1. Ausnahme für genau diesen Benutzer und diese Node, falls gesetzt
//     2. sonst Besitzer: send bzw. manage (owner_manage); mindestens aber, was für alle gilt
//     3. sonst die Stufe der Node für alle (ohne Eintrag: read); entfällt bei "nur eigene Nodes" (own_only)
//     und nie mehr als die Obergrenze des Benutzers (max_level).
// Alle Prüfungen passieren hier und in server.js, die Oberfläche blendet nur aus. Mit AUTH=false gibt es keine Benutzer:
// jede Anfrage läuft als Admin.
'use strict';

const LEVELS = ['none', 'read', 'send', 'manage'];
const DEFAULT_LEVEL = 'read'; // Node ohne eigenen Eintrag
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,38}[\p{L}\p{N}]$/u; // kein "@": trennt Name und Adresse im Protokoll
const rank = (l) => Math.max(0, LEVELS.indexOf(l));
const atLeast = (have, need) => rank(have) >= rank(need);
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const nodeId = (n) => '!' + (Number(n) >>> 0).toString(16).padStart(8, '0');

// Welche Stufe braucht ein Aufruf unter /api/panel/? Was hier nicht steht, braucht "manage" (neue Wege sind also erst zu,
// bis sie jemand bewusst freigibt).
const READ_GET = new Set(['events', 'state', 'conversations', 'messages', 'message-info', 'nodes', 'plan', 'plan/coverage', 'node-settings', 'beacons', 'marks',
  'envpoll', 'history', 'positions', 'position-history', 'track', 'export', 'dashboard', 'report', 'links', 'traceroutes', 'coverage', 'search', 'waypoints']);
const READ_POST = new Set(['read']);
const SEND_POST = new Set(['send', 'request', 'traceroute', 'waypoint', 'waypoint-delete', 'node-note', 'node-hide', 'mark', 'mark-delete', 'reach', 'envpoll', 'plan/profile', 'plan/coverage']);
function needOf(method, p) {
  const what = p.replace(/^\/api\/panel\//, '');
  if (method === 'GET') return READ_GET.has(what) || /^nodes\/\d+$/.test(what) ? 'read' : 'manage';
  if (method === 'POST') return READ_POST.has(what) ? 'read' : SEND_POST.has(what) ? 'send' : 'manage';
  return 'manage';
}

// Reine Rechnung (siehe oben), ohne Datenbank testbar
function levelFor(user, node, override) {
  if (!user || user.disabled) return 'none';
  if (user.role === 'admin') return 'manage';
  const all = node?.level || DEFAULT_LEVEL;
  let l;
  if (override) l = override;
  else if (node && node.owner_id != null && node.owner_id === user.id) {
    const own = node.owner_manage ? 'manage' : 'send';
    l = rank(all) > rank(own) ? all : own;
  } else l = user.own_only ? 'none' : all;
  return rank(l) > rank(user.max_level) ? user.max_level : l;
}

function createUsers({ adminPool, hashPassword, newPassword, onChange = () => {} }) {
  const COLS = `id, name, role, disabled, max_level, own_only, weak, must_change, totp_secret IS NOT NULL AS mfa, lang, created, last_login`;

  const count = async () => Number((await adminPool.query('SELECT count(*) FROM app_users')).rows[0].count);
  const get = async (id) => (await adminPool.query(`SELECT ${COLS} FROM app_users WHERE id = $1`, [id])).rows[0] || null;

  // Erster Zugang = Admin mit fester Nummer 1: Zwei gleichzeitige Anfragen können so nicht beide einen anlegen
  async function createFirst(name, pwHash) {
    if (await count()) return null;
    const r = await adminPool.query(`INSERT INTO app_users (id, name, role, pw_hash) VALUES (1, $1, 'admin', $2) ON CONFLICT DO NOTHING RETURNING id`, [checkName(name || 'admin'), pwHash]);
    if (r.rows[0]) await adminPool.query("SELECT setval(pg_get_serial_sequence('app_users', 'id'), GREATEST((SELECT max(id) FROM app_users), 1))");
    return r.rows[0]?.id ?? null;
  }
  // Benutzer zur Anmeldung. Ohne Namen nur, solange es genau einen gibt (so wie vor der Einführung der Benutzer)
  async function forLogin(name) {
    const n = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    if (!n) {
      const { rows } = await adminPool.query('SELECT id, pw_hash, disabled FROM app_users ORDER BY id LIMIT 2');
      return rows.length === 1 ? rows[0] : null;
    }
    return (await adminPool.query('SELECT id, pw_hash, disabled FROM app_users WHERE lower(name) = lower($1)', [n])).rows[0] || null;
  }

  function checkName(name) {
    const n = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!NAME_RE.test(n)) throw httpErr(400, 'Benutzername: 2 bis 40 Zeichen, nur Buchstaben, Ziffern, Leerzeichen, Punkt, _ und -.');
    return n;
  }
  const checkLevel = (l) => { if (!LEVELS.includes(l)) throw httpErr(400, 'Ungültige Stufe.'); return l; };
  const checkMax = (l) => { if (!['read', 'send', 'manage'].includes(l)) throw httpErr(400, 'Ungültige Stufe.'); return l; };
  const checkRole = (r) => { if (!['admin', 'user'].includes(r)) throw httpErr(400, 'Ungültige Rolle.'); return r; };
  const dup = (e) => { throw e.code === '23505' ? httpErr(409, 'Diesen Benutzernamen gibt es schon.') : e; };

  // Änderung, nach der es noch mindestens einen aktiven Admin geben muss (Sperre gegen gleichzeitige Änderungen)
  async function guarded(fn) {
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('LOCK TABLE app_users IN SHARE ROW EXCLUSIVE MODE');
      const out = await fn(c);
      const n = Number((await c.query("SELECT count(*) FROM app_users WHERE role = 'admin' AND NOT disabled")).rows[0].count);
      if (!n) throw httpErr(409, 'Es muss mindestens ein aktiver Admin übrig bleiben.');
      await c.query('COMMIT');
      return out;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }

  async function create(d) {
    const name = checkName(d.name), role = checkRole(d.role ?? 'user'), max = checkMax(d.maxLevel ?? 'manage');
    const password = newPassword();
    const r = await adminPool.query(`INSERT INTO app_users (name, role, pw_hash, must_change, max_level, own_only) VALUES ($1,$2,$3,true,$4,$5) RETURNING id`,
      [name, role, hashPassword(password), max, !!d.ownOnly]).catch(dup);
    return { id: r.rows[0].id, name, password };
  }
  async function update(id, d, self) {
    const set = [], val = [id];
    const put = (col, v) => { val.push(v); set.push(`${col} = $${val.length}`); };
    if (d.name !== undefined) put('name', checkName(d.name));
    if (d.role !== undefined) put('role', checkRole(d.role));
    if (d.disabled !== undefined) put('disabled', !!d.disabled);
    if (d.maxLevel !== undefined) put('max_level', checkMax(d.maxLevel));
    if (d.ownOnly !== undefined) put('own_only', !!d.ownOnly);
    if (!set.length) throw httpErr(400, 'Ungültige Angabe');
    if (id === self && (d.disabled || (d.role !== undefined && d.role !== 'admin'))) throw httpErr(409, 'Den eigenen Zugang kannst du weder sperren noch herabstufen.');
    await guarded(async (c) => {
      const r = await c.query(`UPDATE app_users SET ${set.join(', ')} WHERE id = $1`, val).catch(dup);
      if (!r.rowCount) throw httpErr(404, 'Benutzer nicht gefunden');
      if (d.disabled) await c.query('DELETE FROM app_sessions WHERE user_id = $1', [id]);
    });
    await onChange(id);
  }
  async function remove(id, self) {
    if (id === self) throw httpErr(409, 'Den eigenen Zugang kannst du nicht löschen.');
    await guarded(async (c) => { if (!(await c.query('DELETE FROM app_users WHERE id = $1', [id])).rowCount) throw httpErr(404, 'Benutzer nicht gefunden'); });
    await onChange(id);
  }
  // Passwort vergessen oder Handy mit der Authenticator-App verloren: neues Einmal-Passwort, Zwei-Faktor aus, überall abgemeldet
  async function reset(id, self) {
    if (id === self) throw httpErr(409, 'Das eigene Passwort änderst du unter „Oberfläche & Zugang“.');
    const password = newPassword();
    const r = await adminPool.query(`UPDATE app_users SET pw_hash = $2, must_change = true, weak = false, totp_secret = NULL, totp_pending = NULL WHERE id = $1 RETURNING name`, [id, hashPassword(password)]);
    if (!r.rows[0]) throw httpErr(404, 'Benutzer nicht gefunden');
    await adminPool.query('DELETE FROM app_recovery WHERE user_id = $1', [id]);
    await adminPool.query('DELETE FROM app_sessions WHERE user_id = $1', [id]);
    await onChange(id);
    return { id, name: r.rows[0].name, password };
  }

  // ---- Rechte je Node ------------------------------------------------------------------------------------------------------
  // Alle Rechte eines Benutzers mit zwei kleinen Abfragen laden; Ergebnis: Funktion Node-Nummer -> Stufe
  async function rightsOf(user) {
    if (user?.role === 'admin' && !user.disabled) return () => 'manage';
    if (!user || user.disabled) return () => 'none';
    const [n, o] = await Promise.all([
      adminPool.query('SELECT node_num, level, owner_id, owner_manage FROM app_node_access'),
      adminPool.query('SELECT node_num, level FROM app_node_user WHERE user_id = $1', [user.id])]);
    const nodes = new Map(n.rows.map((r) => [Number(r.node_num), r])), over = new Map(o.rows.map((r) => [Number(r.node_num), r.level]));
    return (num) => (num == null ? 'none' : levelFor(user, nodes.get(Number(num)), over.get(Number(num))));
  }
  // Darf dieser Benutzer von einer Node (null = Systemmeldung, nur Admins) benachrichtigt werden?
  async function canSee(userId, num) {
    const u = await get(userId);
    if (!u || u.disabled) return false;
    if (u.role === 'admin') return true;
    return num != null && atLeast((await rightsOf(u))(num), 'read');
  }
  async function owners() {
    const { rows } = await adminPool.query('SELECT a.node_num, u.id, u.name FROM app_node_access a JOIN app_users u ON u.id = a.owner_id');
    return new Map(rows.map((r) => [Number(r.node_num), { id: r.id, name: r.name }]));
  }
  function checkNum(num) {
    const n = Number(num);
    if (!Number.isInteger(n) || n <= 0 || n > 0xffffffff) throw httpErr(400, 'Ungültige Node.');
    return n;
  }
  const mustExist = async (id) => { if (!(await get(id))) throw httpErr(404, 'Benutzer nicht gefunden'); };
  async function setNode(d) {
    const num = checkNum(d.num);
    if (d.level !== undefined) checkLevel(d.level);
    const owner = d.ownerId === undefined ? undefined : d.ownerId === null ? null : Number(d.ownerId);
    if (owner != null) await mustExist(owner);
    await adminPool.query('INSERT INTO app_node_access (node_num, level) VALUES ($1, $2) ON CONFLICT DO NOTHING', [num, DEFAULT_LEVEL]);
    if (d.level !== undefined) await adminPool.query('UPDATE app_node_access SET level = $2 WHERE node_num = $1', [num, d.level]);
    if (owner !== undefined) await adminPool.query('UPDATE app_node_access SET owner_id = $2 WHERE node_num = $1', [num, owner]);
    if (d.ownerManage !== undefined) await adminPool.query('UPDATE app_node_access SET owner_manage = $2 WHERE node_num = $1', [num, !!d.ownerManage]);
    await onChange(null);
  }
  async function setNodeUser(d) {
    const num = checkNum(d.num), id = Number(d.userId);
    if (d.level !== null) checkLevel(d.level);
    await mustExist(id);
    if (d.level === null) await adminPool.query('DELETE FROM app_node_user WHERE node_num = $1 AND user_id = $2', [num, id]);
    else await adminPool.query('INSERT INTO app_node_user (node_num, user_id, level) VALUES ($1,$2,$3) ON CONFLICT (node_num, user_id) DO UPDATE SET level = EXCLUDED.level', [num, id, d.level]);
    await onChange(id);
  }
  // Beim Koppeln gewählter Besitzer: gilt für die erste Node des Handys, wenn sie noch keinen hat
  async function claim(num, ownerId) {
    await adminPool.query(`INSERT INTO app_node_access (node_num, level, owner_id) VALUES ($1, $2, $3)
      ON CONFLICT (node_num) DO UPDATE SET owner_id = COALESCE(app_node_access.owner_id, EXCLUDED.owner_id)`, [num, DEFAULT_LEVEL, ownerId]);
    await onChange(ownerId);
  }

  // Übersicht für den Menüpunkt "Berechtigungen"
  async function view() {
    const [u, c, a, o] = await Promise.all([
      adminPool.query(`SELECT ${COLS} FROM app_users ORDER BY id`),
      adminPool.query(`SELECT node_num, node_name, name FROM app_connections WHERE node_num IS NOT NULL ORDER BY id`),
      adminPool.query('SELECT node_num, level, owner_id, owner_manage FROM app_node_access'),
      adminPool.query('SELECT node_num, user_id, level FROM app_node_user ORDER BY user_id')]);
    const nodes = new Map();
    for (const r of c.rows) if (!nodes.has(Number(r.node_num))) nodes.set(Number(r.node_num), { name: r.node_name || r.name, connected: true });
    for (const r of [...a.rows, ...(await adminPool.query("SELECT DISTINCT node_num FROM app_companion_nodes WHERE status = 'allowed'")).rows]) {
      if (!nodes.has(Number(r.node_num))) nodes.set(Number(r.node_num), { name: null, connected: false });
    }
    const acc = new Map(a.rows.map((r) => [Number(r.node_num), r]));
    return {
      users: u.rows.map((r) => ({ id: r.id, name: r.name, role: r.role, disabled: r.disabled, maxLevel: r.max_level, ownOnly: r.own_only, mfa: r.mfa, mustChange: r.must_change, created: r.created, lastLogin: r.last_login })),
      nodes: [...nodes].map(([num, n]) => {
        const r = acc.get(num);
        return { num, id: nodeId(num), name: n.name, saved: n.connected, level: r?.level || DEFAULT_LEVEL, ownerId: r?.owner_id ?? null, ownerManage: r ? r.owner_manage : true,
          users: o.rows.filter((x) => Number(x.node_num) === num).map((x) => ({ userId: x.user_id, level: x.level })) };
      }),
    };
  }

  return { count, get, createFirst, forLogin, create, update, remove, reset, rightsOf, canSee, owners, setNode, setNodeUser, claim, view };
}

module.exports = { createUsers, levelFor, needOf, atLeast, LEVELS, DEFAULT_LEVEL };
