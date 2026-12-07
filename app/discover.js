// Suche nach Meshtastic-Nodes im lokalen Netz per mDNS (Dienst _meshtastic._tcp, von der Firmware mit WLAN/Ethernet angekündigt).
// Funktioniert nur, wenn der Server Multicast im LAN sieht: in Docker also mit network_mode: host. Sonst bleibt die Liste leer
// und man trägt die IP-Adresse von Hand ein.
'use strict';

const SERVICE = '_meshtastic._tcp.local';

function discover(seconds = 3) {
  let mdnsFactory;
  try { mdnsFactory = require('multicast-dns'); } catch { return Promise.resolve({ ok: false, error: 'mDNS-Modul nicht installiert', nodes: [] }); }
  return new Promise((resolve) => {
    let mdns;
    try { mdns = mdnsFactory(); } catch (e) { resolve({ ok: false, error: e.message, nodes: [] }); return; }
    const found = new Map(); // Instanzname -> {name, host, port, addresses}
    const hosts = new Map(); // Hostname -> Adressen
    const get = (inst) => { if (!found.has(inst)) found.set(inst, { name: inst.replace(`.${SERVICE}`, ''), host: null, port: 4403, addresses: [], txt: {} }); return found.get(inst); };
    mdns.on('response', (res) => {
      for (const a of [...(res.answers || []), ...(res.additionals || [])]) {
        if (a.type === 'PTR' && a.name === SERVICE) get(a.data);
        else if (a.type === 'SRV' && a.name.endsWith(SERVICE)) { const e = get(a.name); e.host = a.data.target; e.port = a.data.port || 4403; }
        else if (a.type === 'TXT' && a.name.endsWith(SERVICE)) {
          const e = get(a.name);
          for (const b of [].concat(a.data || [])) { const s = b.toString(); const i = s.indexOf('='); if (i > 0) e.txt[s.slice(0, i)] = s.slice(i + 1).slice(0, 80); }
        } else if (a.type === 'A') { const l = hosts.get(a.name) || []; if (!l.includes(a.data)) l.push(a.data); hosts.set(a.name, l); }
      }
    });
    mdns.on('error', () => { /* z. B. kein Multicast: leere Liste */ });
    mdns.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
    setTimeout(() => mdns.query({ questions: [{ name: SERVICE, type: 'PTR' }] }), 1000);
    setTimeout(() => {
      try { mdns.destroy(); } catch { /* egal */ }
      const nodes = [...found.values()].map((e) => ({
        name: e.name, port: e.port, hostname: e.host, address: (e.host && hosts.get(e.host)?.[0]) || null, txt: e.txt,
      })).filter((n) => n.address || n.hostname);
      resolve({ ok: true, nodes });
    }, Math.min(Math.max(Number(seconds) || 3, 1), 8) * 1000);
  });
}

module.exports = { discover };
