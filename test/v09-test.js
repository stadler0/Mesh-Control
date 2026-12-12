// Tests der Funktionen aus v0.9: Verbindung per USB/Seriell (Eingabeprüfung, Liste der Geräte, Verbindung über eine
// virtuelle serielle Schnittstelle) und das Log der Firmware über die API-Verbindung (Geräte-Log, Quelle "api:<id>").
// Der USB-Teil braucht Linux/macOS mit socat (in der CI installiert); sonst wird er übersprungen.
// Läuft nach v08-test.js gegen denselben Server (siehe test/run.sh).
'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');

const BASE = process.env.PANEL_URL || 'http://127.0.0.1:8080';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18081';
const MOCK3_PORT = Number(process.env.MOCK3_PORT || 14405), MOCK3_HTTP = Number(process.env.MOCK3_HTTP || 18083);
const MOCK3_NUM = 2119630851;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WIN = process.platform === 'win32';
let COOKIE = '', CONN = '';

let pass = 0, fail = 0, skipped = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
async function call(method, p, body, conn = CONN) {
  const r = await fetch(BASE + p, { method, headers: { ...(COOKIE ? { Cookie: COOKIE } : {}), ...(conn ? { 'X-Conn': conn } : {}), ...(method !== 'GET' ? { 'X-Panel-UI': '1', 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, text, json };
}
const get = (p, conn) => call('GET', p, undefined, conn), post = (p, b, conn) => call('POST', p, b, conn);
async function mock(p, body, base = MOCK) { const r = await fetch(base + p, { method: 'POST', body: JSON.stringify(body) }); return r.ok; }
async function until(fn, ms = 15000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } }

(async () => {
  if (process.env.PANEL_PASSWORD) {
    const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'X-Panel-UI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.PANEL_PASSWORD }) });
    COOKIE = (r.headers.get('set-cookie') || '').split(';')[0];
  }
  const conns = (await get('/api/connections')).json;
  const mockRow = conns.list.find((c) => c.name === 'Mock');
  CONN = String(mockRow?.id || '');
  const ME = (await get('/api/panel/nodes')).json.me;
  let r;

  console.log('Verbindungsart und Eingabeprüfung');
  check('TCP-Verbindung hat kind und address', mockRow?.kind === 'tcp' && /^127\.0\.0\.1:\d+$/.test(mockRow?.address || ''), JSON.stringify(mockRow));
  const st = (await get('/api/connections')).json.state;
  check('Zustand nennt Verbindungsart', st.active?.kind === 'tcp' && st.link?.kind === 'tcp' && !!st.link?.address, JSON.stringify(st.link));
  r = await get('/api/serial/ports');
  check('Liste der USB-Geräte', r.status === 200 && Array.isArray(r.json?.ports) && r.json.bauds.includes(115200) && r.json.baud === 115200, r.text.slice(0, 200));
  r = await post('/api/connections', { name: 'x', kind: 'serial', host: 'ttyACM0' });
  check('USB: relativer Pfad abgelehnt', r.status === 400, r.text);
  if (!WIN) {
    r = await post('/api/connections', { name: 'x', kind: 'serial', host: '/dev/does-not-exist-mc' });
    check('USB: fehlendes Gerät abgelehnt', r.status === 400 && /gibt es hier nicht/.test(r.json?.error || ''), r.text);
    r = await post('/api/connections', { name: 'x', kind: 'serial', host: '/etc/hostname' });
    check('USB: Datei statt Gerät abgelehnt', r.status === 400, r.text);
    r = await post('/api/connections', { name: 'x', kind: 'serial', host: '/dev/null', port: 1234 });
    check('USB: ungültige Baudrate abgelehnt', r.status === 400 && /Baudrate/.test(r.json?.error || ''), r.text);
    r = await post('/api/connections', { name: 'x', kind: 'serial', host: '/dev/null' });
    check('USB: Zeichengerät, das keine serielle Schnittstelle ist, abgelehnt', r.status === 400 && /keine serielle/.test(r.json?.error || ''), r.text);
  } else {
    r = await post('/api/connections', { name: 'x', kind: 'serial', host: '/dev/ttyACM0' });
    check('USB unter Windows: nur COMn', r.status === 400, r.text);
  }
  r = await post('/api/connections', { name: 'x', kind: 'tcp', host: '' });
  check('TCP-Prüfung unverändert', r.status === 400, r.text);

  console.log('Log der Firmware über die Verbindung (logRecord)');
  check('Mock schickt Log-Zeile', await mock('/_log', { message: 'v09 Testfehler im Router', level: 40, source: 'Router' }));
  await mock('/_log', { message: 'v09 Debugzeile', level: 10, source: 'GPS' });
  const src = `api:${CONN}`;
  const lines = await until(async () => {
    const x = (await get(`/api/syslog?src=${encodeURIComponent(src)}`)).json;
    return x?.lines?.length >= 2 ? x : null;
  });
  const err = lines?.lines.find((l) => l.msg === 'v09 Testfehler im Router');
  const dbg = lines?.lines.find((l) => l.msg === 'v09 Debugzeile');
  check('Log-Zeile gespeichert', !!err, JSON.stringify(lines?.lines?.slice(0, 3)));
  check('Stufe ERROR -> Schweregrad 3', err?.severity === 3, JSON.stringify(err));
  check('Stufe DEBUG -> Schweregrad 7', dbg?.severity === 7, JSON.stringify(dbg));
  check('Quelle der Firmware als app', err?.app === 'Router' && dbg?.app === 'GPS', JSON.stringify(err));
  check('Zeile der eigenen Node zugeordnet', err?.node_num === ME, `${err?.node_num} != ${ME}`);
  const view = (await get('/api/syslog')).json;
  const so = view?.sources?.find((x) => x.src === src);
  check('Quelle "über die Verbindung" mit Name', so?.via === 'api' && so?.conn === Number(CONN) && !!so?.name, JSON.stringify(so));
  r = await get('/api/syslog?level=3');
  check('Filter nach Schweregrad', r.json?.lines?.some((l) => l.msg === 'v09 Testfehler im Router') && !r.json.lines.some((l) => l.msg === 'v09 Debugzeile'));
  await post('/api/syslog/clear', { src });

  console.log('Warteschlangen-Meldung 35 (ERRNO_SHOULD_RELEASE) ist kein Fehler');
  await mock('/_queue', { res: 35, id: 909035 });
  await mock('/_queue', { res: 33, id: 909033 });
  const ev = await until(async () => { const e = (await get('/api/panel/state')).json?.events || []; return e.some((x) => /Fehler 33/.test(x.text || '')) ? e : null; });
  check('Fehler 33 im Ereignis-Log', !!ev, JSON.stringify((await get('/api/panel/state')).json?.events?.slice(0, 3)));
  check('Meldung 35 nicht als Fehler geloggt', !!ev && !ev.some((x) => /Fehler 35/.test(x.text || '')));

  console.log('Nachbar-Info: Hinweis, wenn sie trotz "Auch über Funk senden" nicht über Funk geht');
  const cfg = (await get('/api/panel/config')).json;
  const ni = cfg?.sections?.find((x) => x.key === 'module.neighborInfo');
  check('Standardkanal auf Standardfrequenz -> noLora', ni?.noLora === true, JSON.stringify(ni && { noLora: ni.noLora }));
  const ch0 = cfg?.sections?.find((x) => x.key === 'channel.0');
  check('Kanal-Abschnitte ohne noLora-Angabe', ch0 && !ch0.noLora);

  console.log('Export in Blöcken (gestreamt, ohne Zeilengrenze)');
  for (const what of ['telemetry', 'positions']) {
    const j = await get(`/api/panel/export?what=${what}&format=json&days=0`);
    const c = await get(`/api/panel/export?what=${what}&format=csv&days=0`);
    const lines = c.text.replace(/^\ufeff/, '').split('\r\n').filter(Boolean);
    check(`${what}: JSON gültig, CSV gleich viele Zeilen`, j.status === 200 && Array.isArray(j.json?.rows) && lines.length - 1 === j.json.rows.length,
      `${j.json?.rows?.length} / ${lines.length - 1}`);
    const times = j.json?.rows?.map((r) => new Date(r.time).getTime()) || [];
    check(`${what}: nach Zeit sortiert`, times.every((t, i) => !i || t >= times[i - 1]));
  }
  const tj = (await get('/api/panel/export?what=telemetry&format=json&days=0')).json;
  check('Messwerte: nur Zahlen und Wahrheitswerte als Wert', Array.isArray(tj?.rows) && tj.rows.every((r) => typeof r.value === 'number' || typeof r.value === 'boolean'), JSON.stringify(tj?.rows?.[0]));
  check('Export ohne Anmeldung weiter gesperrt', (await fetch(BASE + '/api/panel/export?what=telemetry')).status === 401 || !process.env.PANEL_PASSWORD);

  const al = (await get('/api/alerts')).json;
  check('Warnungen: Angabe, ob Benachrichtigungen eingerichtet sind', typeof al?.notifyReady === 'boolean', JSON.stringify(al?.notifyReady));

  console.log('Schutz gegen DNS-Rebinding (Hostname)');
  const withHost = (host) => new Promise((resolve) => {
    const u = new URL(BASE);
    const req = require('http').request({ host: u.hostname, port: u.port, path: '/api/auth/status', headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0)); req.end();
  });
  check('Fremder Hostname abgelehnt', (await withHost('rebind.example.com:8080')) === 403);
  check('IP-Adresse erlaubt', (await withHost('127.0.0.1')) === 200);
  check('Name ohne Punkt erlaubt (localhost, nas)', (await withHost('localhost:8080')) === 200 && (await withHost('nas')) === 200);
  check('LAN-Endung erlaubt (.local, .fritz.box, .home.arpa)', (await withHost('meshcontrol.local')) === 200 && (await withHost('pi.fritz.box')) === 200 && (await withHost('mc.home.arpa')) === 200);
  check('IPv6-Adresse erlaubt', (await withHost('[::1]:8080')) === 200);

  console.log('USB über eine virtuelle serielle Schnittstelle');
  const socat = !WIN && spawnSync('socat', ['-V'], { stdio: 'ignore' }).status === 0;
  if (!socat) {
    skipped++;
    console.log('  übersprungen (socat fehlt oder Windows)');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-tty-'));
    const tty = path.join(dir, 'ttyMesh0');
    const mock3 = spawn(process.execPath, [path.join(__dirname, 'mock-node.js')], { env: { ...process.env, MOCK_PORT: String(MOCK3_PORT), MOCK_HTTP_PORT: String(MOCK3_HTTP), MOCK_NUM: String(MOCK3_NUM), MOCK_NAME: 'USB Tracker', MOCK_SHORT: 'USB3', MOCK_REBOOT: '0' }, stdio: 'ignore' });
    await sleep(800);
    // Die Gegenseite der virtuellen Schnittstelle ist die TCP-Schnittstelle einer dritten Mock-Node: so spricht der Server
    // über "USB" mit einer echten Gegenstelle.
    const so3 = spawn('socat', [`pty,raw,echo=0,link=${tty}`, `tcp:127.0.0.1:${MOCK3_PORT}`], { stdio: 'ignore' });
    await until(() => fs.existsSync(tty), 5000);
    let id = null;
    try {
      r = await post('/api/connections', { name: 'USB-Test', kind: 'serial', host: tty, activate: true });
      check('USB-Verbindung angelegt und aktiviert', r.status === 200 && r.json?.id, r.text);
      id = String(r.json?.id || '');
      const ready = await until(async () => { const s = (await get('/api/connections', id)).json.state; return s.session?.num === MOCK3_NUM ? s : null; }, 20000);
      check('Node über USB erkannt (eigene Datenablage)', !!ready, JSON.stringify((await get('/api/connections', id)).json.state));
      check('Zustand: kind serial, Adresse = Pfad', ready?.link?.kind === 'serial' && ready?.link?.address === tty && ready?.active?.address === tty, JSON.stringify(ready?.link));
      const row = (await get('/api/connections')).json.list.find((c) => String(c.id) === id);
      check('Liste: kind serial, Baudrate 115200', row?.kind === 'serial' && row?.port === 115200 && row?.address === tty, JSON.stringify(row));
      // Neue Datenablage: die eigene Nummer steht erst nach der Node-Info der Node fest (kurz nach dem Verbinden)
      const nodes = await until(async () => { const n = (await get('/api/panel/nodes', id)).json; return n?.me === MOCK3_NUM ? n : null; }, 15000);
      check('Panel-Daten der USB-Node', nodes?.me === MOCK3_NUM, JSON.stringify(nodes?.me));
      r = await post('/api/connections', { name: 'USB doppelt', kind: 'serial', host: tty, activate: true });
      check('Dasselbe Gerät nicht zweimal verbunden', r.status === 409, r.text);
      const dupId = (await get('/api/connections')).json.list.find((c) => c.name === 'USB doppelt')?.id;
      if (dupId) await post(`/api/connections/${dupId}/delete`, {});
      check('Mock 3 schickt Log über USB', await mock('/_log', { message: 'v09 Log über USB', level: 30 }, `http://127.0.0.1:${MOCK3_HTTP}`));
      const usbLog = await until(async () => (await get(`/api/syslog?src=api:${id}`)).json?.lines?.find((l) => l.msg === 'v09 Log über USB'));
      check('Log über USB gespeichert (WARNING -> 4)', usbLog?.severity === 4 && usbLog?.node_num === MOCK3_NUM, JSON.stringify(usbLog));
      r = await post(`/api/connections/${id}`, { name: 'USB-Test umbenannt', kind: 'serial', host: tty, port: 115200 });
      const still = (await get('/api/connections', id)).json.state;
      check('Umbenennen hält die USB-Verbindung', r.status === 200 && still.session?.num === MOCK3_NUM && still.active?.name === 'USB-Test umbenannt', JSON.stringify(still.active));
      r = await post(`/api/connections/${id}/disconnect`, {});
      check('USB-Verbindung getrennt', r.status === 200 && !(await get('/api/connections')).json.list.find((c) => String(c.id) === id)?.active);
    } finally {
      if (id) await post(`/api/connections/${id}/delete`, {}).catch(() => {});
      so3.kill(); mock3.kill();
      if (id) await post('/api/syslog/clear', { src: `api:${id}` }).catch(() => {});
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* egal */ }
    }
  }

  console.log(`\nv0.9: ${pass} ok, ${fail} Fehler${skipped ? `, ${skipped} Teil übersprungen` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
