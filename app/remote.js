// Fernverwaltung anderer Nodes über Funk (Admin-Nachrichten, PKI-verschlüsselt, Firmware ab 2.5).
// Voraussetzung: Die Ziel-Node hat den öffentlichen Schlüssel UNSERER Node unter Sicherheit › Admin-Schlüssel eingetragen, und
// unsere Node kennt den öffentlichen Schlüssel der Ziel-Node (aus deren NodeInfo). Ablauf wie bei der Meshtastic-App:
// - Lesen: get_*_request mit want_response; jede Antwort trägt einen Sitzungsschlüssel (session_passkey, 300 s gültig).
// - Ändern: set_* mit diesem Sitzungsschlüssel. Ist er zu alt, holt das Panel erst einen neuen (SESSIONKEY_CONFIG) und
//   sendet die Änderung dann. Danach liest es den Abschnitt erneut und vergleicht (Änderungsprotokoll: bestätigt/Abweichung).
// Antworten kommen als Pakete (ADMIN_APP) an; Ablehnungen als Routing-Fehler (z. B. ADMIN_PUBLIC_KEY_UNAUTHORIZED).
// Der Stand jeder Ziel-Node liegt nur im Speicher (nicht in der Datenbank): Er ist nach einem Neustart des Dienstes weg.
'use strict';

const KEY_MS = 270e3;        // Sitzungsschlüssel gilt bei der Firmware 300 s; etwas Reserve
// Abstand zwischen Paketen über Funk; nach der Quittung einer Änderung so lange warten (die Node startet oft neu), dann nachlesen.
// Beide nur für die Tests per Umgebung verkürzbar.
const GAP_MS = Number(process.env.REMOTE_GAP_MS) || 3000;
const VERIFY_AFTER_MS = Number(process.env.REMOTE_VERIFY_MS) || 45e3;
const MAX_READ = 12;          // so viele Abschnitte höchstens je Auftrag
const OBJ = { longs: Number, enums: String, bytes: String, defaults: false, oneofs: false };

const CFG = { 'config.device': 'DEVICE_CONFIG', 'config.position': 'POSITION_CONFIG', 'config.power': 'POWER_CONFIG', 'config.network': 'NETWORK_CONFIG',
  'config.display': 'DISPLAY_CONFIG', 'config.lora': 'LORA_CONFIG', 'config.bluetooth': 'BLUETOOTH_CONFIG', 'config.security': 'SECURITY_CONFIG' };
const MOD = { mqtt: 'MQTT_CONFIG', serial: 'SERIAL_CONFIG', externalNotification: 'EXTNOTIF_CONFIG', storeForward: 'STOREFORWARD_CONFIG', rangeTest: 'RANGETEST_CONFIG',
  telemetry: 'TELEMETRY_CONFIG', cannedMessage: 'CANNEDMSG_CONFIG', audio: 'AUDIO_CONFIG', remoteHardware: 'REMOTEHARDWARE_CONFIG', neighborInfo: 'NEIGHBORINFO_CONFIG',
  ambientLighting: 'AMBIENTLIGHTING_CONFIG', detectionSensor: 'DETECTIONSENSOR_CONFIG', paxcounter: 'PAXCOUNTER_CONFIG', statusmessage: 'STATUSMESSAGE_CONFIG',
  trafficManagement: 'TRAFFICMANAGEMENT_CONFIG', tak: 'TAK_CONFIG', meshBeacon: 'MESHBEACON_CONFIG' };
const BASIC = ['meta', 'owner', 'config.device', 'config.lora', 'channel.0'];

// Routing-Fehler -> verständlicher Grund
const WHY = {
  NOT_AUTHORIZED: 'Die Ziel-Node lässt keine Fernverwaltung von dieser Node zu (Admin-Schlüssel fehlt).',
  ADMIN_PUBLIC_KEY_UNAUTHORIZED: 'Die Ziel-Node kennt den Schlüssel dieser Node nicht als Admin-Schlüssel.',
  ADMIN_BAD_SESSION_KEY: 'Die Sitzung ist abgelaufen. Bitte den Abschnitt neu laden und noch einmal speichern.',
  PKI_UNKNOWN_PUBKEY: 'Die Ziel-Node kennt den öffentlichen Schlüssel dieser Node noch nicht.',
  PKI_SEND_FAIL_PUBLIC_KEY: 'Diese Node kennt den öffentlichen Schlüssel der Ziel-Node noch nicht (NodeInfo abwarten oder anfordern).',
  PKI_FAILED: 'Die Verschlüsselung ist fehlgeschlagen (Schlüssel passen nicht zusammen).',
  MAX_RETRANSMIT: 'Keine Antwort der Ziel-Node (nicht erreichbar).', TIMEOUT: 'Keine Antwort der Ziel-Node (Zeitüberschreitung).',
  NO_RESPONSE: 'Die Ziel-Node hat nicht geantwortet.', NO_ROUTE: 'Kein Weg zur Ziel-Node.', NO_CHANNEL: 'Kein passender Kanal.',
  DUTY_CYCLE_LIMIT: 'Sendezeit-Grenze erreicht, später noch einmal versuchen.', RATE_LIMIT_EXCEEDED: 'Zu viele Anfragen, später noch einmal versuchen.',
};

function createRemote({ core, SET, enqueue, audit, emit, myNum, nodeId, nameOf, fieldsView, httpErr, pool, log }) {
  const Admin = () => core.root.lookupType('meshtastic.AdminMessage');
  const enums = () => { const A = Admin(); return { CT: A.lookupEnum('ConfigType').values, MT: A.lookupEnum('ModuleConfigType').values }; };
  const remotes = new Map(); // num -> Zustand
  const ids = new Map();     // Paket-ID -> { num, kind: 'get'|'set'|'reboot'|'key', key, auditId }

  function st(num) {
    let s = remotes.get(num);
    if (!s) { s = { sections: {}, at: {}, loading: {}, metadata: null, passkey: null, keyAt: 0, waiting: [], verify: {}, error: null, errorAt: 0, lastReply: 0 }; remotes.set(num, s); }
    return s;
  }
  const keyFresh = (s) => !!s.passkey && Date.now() - s.keyAt < KEY_MS;
  const known = (key) => key === 'meta' || key === 'owner' || !!CFG[key] || (key.startsWith('module.') && !!MOD[key.slice(7)]) || /^channel\.[0-7]$/.test(key);
  function requestFor(key) {
    const { CT, MT } = enums();
    if (key === 'meta') return { getDeviceMetadataRequest: true };
    if (key === 'owner') return { getOwnerRequest: true };
    if (key === 'session') return { getConfigRequest: CT.SESSIONKEY_CONFIG };
    if (CFG[key]) return { getConfigRequest: CT[CFG[key]] };
    if (key.startsWith('module.')) return { getModuleConfigRequest: MT[MOD[key.slice(7)]] };
    return { getChannelRequest: Number(key.slice(8)) + 1 }; // die Firmware zählt hier ab 1
  }

  function send(num, obj, info, label) {
    const A = Admin();
    const payload = A.encode(A.fromObject(obj)).finish();
    const pkt = core.encodePacket({ to: num, channel: 0, portnum: 6, payload, wantAck: true, wantResponse: info.kind === 'get' || info.kind === 'key', pkiEncrypted: true });
    ids.set(pkt.id, { num, at: Date.now(), ...info });
    if (ids.size > 500) for (const [id, v] of ids) if (Date.now() - v.at > 600e3) ids.delete(id);
    enqueue({ id: pkt.id, b64: Buffer.from(pkt.bytes).toString('base64'), gapMs: GAP_MS, label });
    return pkt.id;
  }
  function precheck(num) {
    if (myNum() == null) throw httpErr(503, 'Die Node ist noch nicht bekannt. Bitte kurz warten.');
    if (num === myNum()) throw httpErr(400, 'Die eigene Node verwaltest du unter Einstellungen.');
    if (!core.nodes.has(num)) throw httpErr(404, 'Node nicht gefunden');
  }

  // Abschnitte lesen
  function read(num, { keys }) {
    num = Number(num) >>> 0;
    precheck(num);
    const list = keys === 'basic' || keys == null ? BASIC : Array.isArray(keys) ? [...new Set(keys.map(String))] : null;
    if (!list || !list.length || list.length > MAX_READ || !list.every(known)) throw httpErr(400, 'Ungültige Auswahl.');
    const s = st(num);
    for (const key of list) { s.loading[key] = Date.now(); send(num, requestFor(key), { kind: 'get', key }, `Fernabfrage ${key}`); }
    s.error = null;
    emit('remote', { num });
    return { ok: true, sent: list.length };
  }

  // Abschnitt ändern (wie writeConfig der eigenen Node, aber über Funk)
  async function write(num, { target, changes, confirm }, client) {
    num = Number(num) >>> 0;
    precheck(num);
    target = String(target || '');
    if (!known(target) || target === 'meta') throw httpErr(400, 'Diesen Bereich gibt es nicht.');
    const s = st(num);
    s.error = null;
    const cur = s.sections[target];
    if (!cur) throw httpErr(409, 'Den aktuellen Stand dieses Bereichs kennt das Panel nicht. Bitte erst laden.');
    if (s.verify[target]) throw httpErr(409, 'Für diesen Bereich läuft noch eine Änderung. Bitte warten, bis sie bestätigt ist.');
    const fields = SET.descriptors(target);
    if (!fields) throw httpErr(400, 'Diesen Bereich gibt es nicht.');
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw httpErr(400, 'Keine Änderungen angegeben');
    const oldV = {}, newV = {}, final = {};
    let maxTier = 1;
    const curObj = cur;
    for (const [k, raw] of Object.entries(changes)) {
      const f = fields.find((x) => x.k === k);
      if (!f) throw httpErr(400, `Das Feld „${k}“ gibt es in diesem Bereich nicht.`);
      let v;
      try { v = SET.validate(f, raw, curObj); } catch (e) { throw httpErr(e.status || 400, e.message); }
      if (SET.normCur(f, curObj) === SET.normNew(f, v)) continue;
      oldV[k] = f.secret || f.type === 'keys' ? '(Wert)' : SET.uiValue(f, curObj);
      newV[k] = f.secret || f.type === 'keys' ? '(Wert geändert)' : f.type === 'json' ? JSON.stringify(v) : (() => { const t = {}; SET.setPath(t, k, v); return SET.uiValue(f, t); })();
      final[k] = v;
      maxTier = Math.max(maxTier, f.tier);
    }
    if (!Object.keys(final).length) throw httpErr(400, 'Es hat sich nichts geändert.');
    // Über Funk ist ein Fehler schwerer zu beheben (kein Zugang per USB in der Nähe): kritische Felder wie gefährliche behandeln
    if (maxTier >= 2 && confirm !== 'danger') throw httpErr(428, 'Diese Änderung an einer entfernten Node braucht eine ausdrückliche Bestätigung.', { needConfirm: 3 });
    const merged = JSON.parse(JSON.stringify(cur));
    for (const [k, v] of Object.entries(final)) SET.setPath(merged, k, v);
    let setMsg;
    if (target === 'owner') setMsg = { setOwner: { longName: merged.longName, shortName: merged.shortName, isLicensed: !!merged.isLicensed, isUnmessagable: !!merged.isUnmessagable } };
    else if (target.startsWith('config.')) setMsg = { setConfig: { [target.slice(7)]: merged } };
    else if (target.startsWith('module.')) setMsg = { setModuleConfig: { [target.slice(7)]: merged } };
    else { merged.index = Number(target.slice(8)); setMsg = { setChannel: merged }; }
    const auditId = await audit('remote-config', `${nodeId(num)} ${target}`, oldV, newV, client, 'sent', maxTier >= 2 ? 'Kritische Änderung über Funk, vor dem Senden bestätigt' : null);
    s.verify[target] = { auditId, final, at: Date.now() };
    const go = () => send(num, { ...setMsg, sessionPasskey: s.passkey }, { kind: 'set', key: target, auditId }, `Fernänderung ${target}`);
    if (keyFresh(s)) go();
    else { s.waiting.push(go); send(num, requestFor('session'), { kind: 'key', key: 'session' }, 'Fernabfrage Sitzungsschlüssel'); }
    emit('remote', { num });
    return { ok: true, waitingForKey: !keyFresh(s) };
  }

  async function reboot(num, { confirm }, client) {
    num = Number(num) >>> 0;
    precheck(num);
    if (confirm !== 'danger') throw httpErr(428, 'Der Neustart einer entfernten Node braucht eine ausdrückliche Bestätigung.', { needConfirm: 3 });
    const s = st(num);
    s.error = null;
    const auditId = await audit('remote-reboot', nodeId(num), null, null, client);
    const go = () => send(num, { rebootSeconds: 5, sessionPasskey: s.passkey }, { kind: 'reboot', auditId }, 'Fern-Neustart');
    if (keyFresh(s)) go();
    else { s.waiting.push(go); send(num, requestFor('session'), { kind: 'key', key: 'session' }, 'Fernabfrage Sitzungsschlüssel'); }
    emit('remote', { num });
    return { ok: true, waitingForKey: !keyFresh(s) };
  }

  // Favorit/Ignorieren in der NodeDB der Ziel-Node setzen oder entfernen
  const FLAG_MSG = { favorite: ['setFavoriteNode', 'removeFavoriteNode'], ignored: ['setIgnoredNode', 'removeIgnoredNode'] };
  async function flag(num, { node, flag: which, value }, client) {
    num = Number(num) >>> 0;
    precheck(num);
    const f = FLAG_MSG[which];
    node = Number(node) >>> 0;
    if (!f || !node || node === num) throw httpErr(400, 'Ungültige Auswahl.');
    const s = st(num);
    s.error = null;
    const field = f[value ? 0 : 1];
    const auditId = await audit('remote-flag', `${nodeId(num)} ${which}`, null, { node: nodeId(node), value: !!value }, client);
    const go = () => send(num, { [field]: node, sessionPasskey: s.passkey }, { kind: 'flag', auditId }, `Fernänderung ${which}`);
    if (keyFresh(s)) go();
    else { s.waiting.push(go); send(num, requestFor('session'), { kind: 'key', key: 'session' }, 'Fernabfrage Sitzungsschlüssel'); }
    emit('remote', { num });
    return { ok: true, waitingForKey: !keyFresh(s) };
  }

  // Antwort der Ziel-Node
  function onPacket(p) {
    if (p.port !== 'ADMIN_APP' || p.from === myNum() || p.to !== myNum() || !p.rawPayload) return;
    const s = remotes.get(p.from);
    if (!s) return; // nicht angefragt
    let m;
    try { m = Admin().toObject(Admin().decode(p.rawPayload), { ...OBJ, oneofs: true }); } catch { return; }
    s.lastReply = Date.now();
    if (m.sessionPasskey) { s.passkey = m.sessionPasskey; s.keyAt = Date.now(); }
    let key = null;
    if (m.getConfigResponse) {
      const [k, v] = Object.entries(m.getConfigResponse).find(([x]) => x !== 'payloadVariant') || [];
      if (k && k !== 'sessionkey' && CFG[`config.${k}`]) { key = `config.${k}`; s.sections[key] = v || {}; }
    } else if (m.getModuleConfigResponse) {
      const [k, v] = Object.entries(m.getModuleConfigResponse).find(([x]) => x !== 'payloadVariant') || [];
      if (k && MOD[k]) { key = `module.${k}`; s.sections[key] = v || {}; }
    } else if (m.getChannelResponse) {
      const ch = m.getChannelResponse;
      key = `channel.${ch.index || 0}`;
      s.sections[key] = ch;
    } else if (m.getOwnerResponse) { key = 'owner'; s.sections.owner = m.getOwnerResponse; }
    else if (m.getDeviceMetadataResponse) { key = 'meta'; s.metadata = m.getDeviceMetadataResponse; }
    if (key) { s.at[key] = Date.now(); delete s.loading[key]; if (!Object.keys(s.loading).length) s.error = null; }
    if (keyFresh(s) && s.waiting.length) for (const go of s.waiting.splice(0)) go();
    if (key && s.verify[key]) checkVerify(p.from, s, key).catch((e) => log('Fernverwaltung:', e.message));
    emit('remote', { num: p.from, key });
  }

  async function checkVerify(num, s, key) {
    const v = s.verify[key];
    if (!v?.acked) return; // Antwort auf eine ältere Abfrage, noch vor der Änderung
    delete s.verify[key];
    const fields = SET.descriptors(key) || [];
    const bad = [];
    for (const [k, want] of Object.entries(v.final)) {
      const f = fields.find((x) => x.k === k);
      if (f && SET.normCur(f, s.sections[key] || {}) !== SET.normNew(f, want)) bad.push(f.label || k);
    }
    await pool.query("UPDATE panel_audit SET status = $2, detail = $3 WHERE id = $1 AND status = 'sent'",
      [v.auditId, bad.length ? 'mismatch' : 'verified', bad.length ? `Die Node meldet andere Werte: ${bad.join(', ')}` : null]);
  }

  // Routing-Quittung oder -Fehler zu einem unserer Pakete. true = gehört zur Fernverwaltung
  async function onRouting(requestId, error) {
    const info = ids.get(requestId);
    if (!info) return false;
    ids.delete(requestId);
    const s = st(info.num);
    const ok = !error || error === 'NONE';
    if (!ok) {
      s.error = WHY[error] || `Fehler der Ziel-Node: ${error}`; s.errorAt = Date.now();
      if (error === 'ADMIN_BAD_SESSION_KEY') s.passkey = null; // beim nächsten Mal einen neuen holen
      if (info.key) delete s.loading[info.key];
      if (info.kind === 'key') s.waiting.length = 0; // ohne Sitzungsschlüssel geht die Änderung nicht raus
      if (info.auditId) await pool.query("UPDATE panel_audit SET status = 'failed', detail = $2 WHERE id = $1 AND status = 'sent'", [info.auditId, s.error]);
      if (info.kind === 'set' || info.kind === 'key') for (const [k, v] of Object.entries(s.verify)) if (info.kind === 'key' || k === info.key) {
        await pool.query("UPDATE panel_audit SET status = 'failed', detail = $2 WHERE id = $1 AND status = 'sent'", [v.auditId, s.error]);
        delete s.verify[k];
      }
      emit('remote', { num: info.num, error: s.error });
      return true;
    }
    if (info.kind === 'set' && s.verify[info.key]) {
      // Angekommen: nach dem Neustart nachlesen und vergleichen
      s.verify[info.key].acked = true;
      const t = setTimeout(() => { if (s.verify[info.key]) send(info.num, requestFor(info.key), { kind: 'get', key: info.key }, `Fernabfrage ${info.key} (Kontrolle)`); }, VERIFY_AFTER_MS);
      if (t.unref) t.unref();
      const t2 = setTimeout(async () => {
        const v = s.verify[info.key];
        if (!v || v.auditId !== info.auditId) return;
        delete s.verify[info.key];
        await pool.query("UPDATE panel_audit SET detail = 'Angekommen, aber keine Rückmeldung zur Kontrolle' WHERE id = $1 AND status = 'sent'", [v.auditId]).catch(() => {});
        emit('remote', { num: info.num });
      }, VERIFY_AFTER_MS + 180e3);
      if (t2.unref) t2.unref();
    }
    if ((info.kind === 'reboot' || info.kind === 'flag') && info.auditId) await pool.query("UPDATE panel_audit SET status = 'verified' WHERE id = $1 AND status = 'sent'", [info.auditId]);
    emit('remote', { num: info.num });
    return true;
  }

  // Gespeicherte Liste der verwalteten Nodes (Tabelle remote_nodes)
  async function list() {
    const { rows } = await pool.query(`SELECT r.num, r.added, n.node_id, n.long_name, n.short_name, n.last_heard, n.hops_away, n.hw_model
      FROM remote_nodes r LEFT JOIN nodes n ON n.num = r.num ORDER BY lower(coalesce(n.long_name, n.node_id, ''))`);
    return {
      myKey: core.config.security?.publicKey || null,
      list: rows.map((r) => {
        const num = Number(r.num), n = core.nodes.get(num), s = remotes.get(num);
        return { num, id: r.node_id || nodeId(num), name: r.long_name || nameOf(num), short: r.short_name || null, hw: r.hw_model || null,
          lastHeard: r.last_heard || null, hops: r.hops_away ?? null, theirKey: !!n?.user?.publicKey, added: r.added,
          firmware: s?.metadata?.firmwareVersion || null, session: s && keyFresh(s) ? Math.round((KEY_MS - (Date.now() - s.keyAt)) / 1000) : 0,
          lastReply: s?.lastReply || null, error: s?.error || null };
      }),
    };
  }
  async function setListed({ num, add }) {
    num = Number(num) >>> 0;
    if (add) {
      precheck(num);
      if ((await pool.query('SELECT count(*)::int AS n FROM remote_nodes')).rows[0].n >= 100) throw httpErr(400, 'Höchstens 100 Nodes in der Liste.');
      await pool.query('INSERT INTO remote_nodes (num) VALUES ($1) ON CONFLICT DO NOTHING', [num]);
    } else await pool.query('DELETE FROM remote_nodes WHERE num = $1', [num]);
    return { ok: true };
  }

  async function view(num) {
    num = Number(num) >>> 0;
    if (!core.nodes.has(num)) throw httpErr(404, 'Node nicht gefunden');
    const n = core.nodes.get(num);
    const s = remotes.get(num) || st(num);
    const sections = [];
    const order = ['owner', ...Object.keys(CFG), ...Array.from({ length: 8 }, (_, i) => `channel.${i}`), ...Object.keys(MOD).map((k) => `module.${k}`)];
    for (const key of order) {
      const cur = s.sections[key];
      if (!cur) continue;
      if (key.startsWith('channel.') && (!cur.role || cur.role === 'DISABLED')) { sections.push({ key, title: `Kanal ${key.slice(8)}`, empty: true, loadedAt: s.at[key] }); continue; }
      const fields = SET.descriptors(key);
      if (!fields) continue;
      const meta = SET.sectionMeta(key);
      sections.push({ key, group: meta.group, title: key.startsWith('channel.') ? `Kanal ${key.slice(8)}${cur.settings?.name ? ' · ' + cur.settings.name : ''}` : SET.TITLES[key],
        hint: meta.hint || null, tier: meta.tier || 1, wiki: meta.wiki || null, loadedAt: s.at[key], verifying: !!s.verify[key],
        keyBytes: key.startsWith('channel.') ? SET.b64len(cur.settings?.psk || '') : null, fields: fieldsView(fields, cur) });
    }
    const all = [{ key: 'owner', title: SET.TITLES.owner }, ...Object.keys(CFG).map((k) => ({ key: k, title: SET.TITLES[k] })),
      ...Array.from({ length: 8 }, (_, i) => ({ key: `channel.${i}`, title: `Kanal ${i}` })), ...Object.keys(MOD).map((k) => ({ key: `module.${k}`, title: SET.TITLES[`module.${k}`] || k }))];
    const listed = (await pool.query('SELECT 1 FROM remote_nodes WHERE num = $1', [num])).rowCount > 0;
    return {
      num, id: nodeId(num), name: nameOf(num), me: myNum(), listed,
      myKey: core.config.security?.publicKey || null, // in die Admin-Schlüssel der Ziel-Node eintragen
      theirKey: !!n.user?.publicKey, hops: n.hopsAway ?? null, lastHeard: n.lastHeard || null,
      metadata: s.metadata, sections, available: all, basic: BASIC,
      loading: Object.keys(s.loading).filter((k) => Date.now() - s.loading[k] < 300e3),
      session: keyFresh(s) ? Math.round((KEY_MS - (Date.now() - s.keyAt)) / 1000) : 0,
      waiting: s.waiting.length, error: s.error, errorAt: s.errorAt || null, lastReply: s.lastReply || null,
    };
  }

  return { read, write, reboot, flag, view, list, setListed, onPacket, onRouting, _test: { remotes, ids } };
}

module.exports = { createRemote };
