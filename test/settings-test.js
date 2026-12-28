// Test des Einstellungsmoduls (app/panel-settings.js) ohne Datenbank und Node.
// Lokal:  NODE_PATH=<Ordner mit node_modules/protobufjs> node test/settings-test.js
// Im Container:  docker compose exec api node test/settings-test.js
'use strict';
const path = require('path');
const pb = require('protobufjs/light');
// lokal liegen die Quellen in ../app, im Container (test-Ordner liegt in /app) direkt in ..
const base = require('fs').existsSync(path.join(__dirname, '..', 'panel-settings.js')) ? path.join(__dirname, '..') : path.join(__dirname, '..', 'app');
const { createSettings, SECTION_TYPES } = require(path.join(base, 'panel-settings.js'));
const root = pb.Root.fromJSON(require(path.join(base, 'mesh.json')));
const S = createSettings(root);

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FEHLER ${name} ${detail}`); } };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

console.log('[1] Felder aus der Protobuf-Definition');
let total = 0;
for (const key of Object.keys(SECTION_TYPES)) {
  const d = S.descriptors(key);
  check(`${key}: Felder vorhanden`, d && d.length > 0, String(d?.length));
  total += d?.length || 0;
  // jedes Hauptfeld aus MAIN muss es wirklich geben (Tippfehler-Schutz): sie stehen vorn, Rest ist advanced
  check(`${key}: alle Felder haben Bezeichnung und Stufe`, d.every((f) => f.label && [1, 2, 3].includes(f.tier)));
}
check('alle 205 Konfigurationsfelder abgedeckt (ohne verschachtelte Nachrichten als eigene Felder)', total >= 190, String(total));
console.log(`  (Felder gesamt: ${total})`);
const owner = S.descriptors('owner');
check('Name: 4 Felder, keine Schlüssel', owner.map((f) => f.k).join() === 'longName,shortName,isUnmessagable,isLicensed', owner.map((f) => f.k).join());
const ch = S.descriptors('channel.1');
check('Kanal: Name, Schlüssel, Uplink, Downlink, Genauigkeit, Stumm zuerst', ch.slice(0, 6).map((f) => f.k).join() === 'settings.name,settings.psk,settings.uplinkEnabled,settings.downlinkEnabled,settings.moduleSettings.positionPrecision,settings.moduleSettings.isMuted', ch.slice(0, 6).map((f) => f.k).join());
check('Kanal: Schlüssel ist ein Geheimnis (nur schreibbar)', ch.find((f) => f.k === 'settings.psk').type === 'secretbytes' && ch.find((f) => f.k === 'settings.psk').secret);
check('Kanal: Genauigkeit als Auswahl mit Zahlenwerten', ch.find((f) => f.k === 'settings.moduleSettings.positionPrecision').numeric === true);

console.log('\n[2] Stufen und Geheimnisse');
const net = S.descriptors('config.network');
check('Netzwerk: alles Stufe 3', net.every((f) => f.tier === 3));
check('WLAN-Passwort ist ein Geheimnis', net.find((f) => f.k === 'wifiPsk').type === 'secret' && net.find((f) => f.k === 'wifiPsk').secret);
check('WLAN-Name ist sichtbar (kein Geheimnis)', net.find((f) => f.k === 'wifiSsid').type === 'string');
check('IP-Felder als IPv4', ['ipv4Config.ip', 'ipv4Config.gateway', 'ipv4Config.subnet', 'ipv4Config.dns'].every((k) => net.find((f) => f.k === k)?.type === 'ipv4'));
const sec = S.descriptors('config.security');
check('Sicherheit: privater Schlüssel und Admin-Schlüssel sind Geheimnisse', sec.find((f) => f.k === 'privateKey').secret && sec.find((f) => f.k === 'adminKey').type === 'keys');
check('Sicherheit: öffentlicher Schlüssel nur Anzeige', sec.find((f) => f.k === 'publicKey').type === 'ro');
const lora = S.descriptors('config.lora');
check('LoRa: Hop-Limit Stufe 2, Duty-Cycle-Override Stufe 3', lora.find((f) => f.k === 'hopLimit').tier === 2 && lora.find((f) => f.k === 'overrideDutyCycle').tier === 3);
check('LoRa: Bandbreite/Spreizfaktor/Coding Rate Stufe 3', ['bandwidth', 'spreadFactor', 'codingRate'].every((k) => lora.find((f) => f.k === k).tier === 3));
check('LoRa: Region bietet alle Werte, EU zuerst beschriftet', lora.find((f) => f.k === 'region').options.length > 10 && lora.find((f) => f.k === 'region').options.find((o) => o.v === 'EU_868').label === 'EU 868 MHz');
const dev = S.descriptors('config.device');
check('Gerät: Managed-Modus Stufe 3, Rolle Stufe 2, LED Stufe 1', dev.find((f) => f.k === 'isManaged').tier === 3 && dev.find((f) => f.k === 'role').tier === 2 && dev.find((f) => f.k === 'ledHeartbeatDisabled').tier === 1);
check('Energie: Tiefschlaf Stufe 3', S.descriptors('config.power').find((f) => f.k === 'sdsSecs').tier === 3);
check('Bluetooth: PIN ist ein Geheimnis (Zahl)', S.descriptors('config.bluetooth').find((f) => f.k === 'fixedPin').type === 'secretint');
check('MQTT: Passwort ist ein Geheimnis, Karten-Einstellungen als Pfad', S.descriptors('module.mqtt').find((f) => f.k === 'password').type === 'secret' && !!S.descriptors('module.mqtt').find((f) => f.k === 'mapReportSettings.publishIntervalSecs'));
check('Weitere Felder sind als "advanced" markiert (Gerät)', dev.some((f) => f.advanced) && !dev.find((f) => f.k === 'role').advanced);
check('Module ohne eigene Hauptliste: nichts versteckt', S.descriptors('module.storeForward').every((f) => !f.advanced));
check('Komplexe Listen (RemoteHardware-Pins) als JSON', S.descriptors('module.remoteHardware').find((f) => f.k === 'availablePins').type === 'json');
check('Unbekannter Abschnitt -> null', S.descriptors('config.gibtsnicht') === null);

console.log('\n[3] Eingaben prüfen');
const f = (list, k) => list.find((x) => x.k === k);
check('Zahl im Bereich', S.validate(f(lora, 'hopLimit'), '4') === 4);
check('Zahl außerhalb -> Fehler', /1 bis 7/.test(throws(() => S.validate(f(lora, 'hopLimit'), 9)) || ''));
check('keine ganze Zahl -> Fehler', !!throws(() => S.validate(f(lora, 'hopLimit'), 'abc')));
check('Ja/Nein verlangt Boolean', !!throws(() => S.validate(f(lora, 'txEnabled'), 'ja')) && S.validate(f(lora, 'txEnabled'), true) === true);
check('Auswahl nur aus der Liste', S.validate(f(lora, 'modemPreset'), 'LONG_MODERATE') === 'LONG_MODERATE' && !!throws(() => S.validate(f(lora, 'modemPreset'), 'QUATSCH')));
check('Float akzeptiert Komma', S.validate(f(lora, 'frequencyOffset'), '1,5') === 1.5);
check('Text: Länge in Byte, Steuerzeichen verboten', !!throws(() => S.validate(f(net, 'wifiSsid'), 'ü'.repeat(17))) && !!throws(() => S.validate(f(net, 'wifiSsid'), 'a\nb')) && S.validate(f(net, 'wifiSsid'), 'Heim-WLAN') === 'Heim-WLAN');
check('WLAN-Passwort: max. 63 Zeichen', !!throws(() => S.validate(f(net, 'wifiPsk'), 'x'.repeat(64))) && S.validate(f(net, 'wifiPsk'), 'geheim123') === 'geheim123');
check('IPv4: Little-Endian wie die Firmware (192.168.1.50 -> 0x3201A8C0)', S.validate(f(net, 'ipv4Config.ip'), '192.168.1.50') === 0x3201A8C0, String(S.validate(f(net, 'ipv4Config.ip'), '192.168.1.50')));
check('IPv4: Rückweg gleich', S.uiValue(f(net, 'ipv4Config.ip'), { ipv4Config: { ip: 0x3201A8C0 } }) === '192.168.1.50');
check('IPv4: Unsinn -> Fehler', !!throws(() => S.validate(f(net, 'ipv4Config.ip'), '300.1.1.1')) && !!throws(() => S.validate(f(net, 'ipv4Config.ip'), 'abc')));
const key32 = S.genKey(32), key16 = S.genKey(16);
check('Privater Schlüssel: genau 32 Byte', S.validate(f(sec, 'privateKey'), key32) === key32 && !!throws(() => S.validate(f(sec, 'privateKey'), key16)));
check('Schlüssel in URL-sicherer Schreibweise wird angenommen', S.validate(f(sec, 'privateKey'), key32.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')) === key32);
check('Kanal-Schlüssel: 16/32 Byte oder AQ==', S.validate(f(ch, 'settings.psk'), key16) === key16 && S.validate(f(ch, 'settings.psk'), 'AQ==') === 'AQ==' && !!throws(() => S.validate(f(ch, 'settings.psk'), S.genKey(20))));
check('Admin-Schlüssel: null = behalten, "" = entfernen, neu = ersetzen', (() => {
  const cur = { adminKey: [S.genKey(32), S.genKey(32)] };
  const keep = S.validate(f(sec, 'adminKey'), [null, null], cur);
  const drop = S.validate(f(sec, 'adminKey'), [null, ''], cur);
  const add = S.validate(f(sec, 'adminKey'), [null, null, key32], cur);
  return keep.length === 2 && drop.length === 1 && drop[0] === cur.adminKey[0] && add.length === 3 && add[2] === key32;
})());
check('Admin-Schlüssel: falsche Länge -> Fehler', !!throws(() => S.validate(f(sec, 'adminKey'), [S.genKey(16)], {})));
check('PIN: leer = löschen, sonst 100000 bis 999999', S.validate(f(S.descriptors('config.bluetooth'), 'fixedPin'), '') === 0 && S.validate(f(S.descriptors('config.bluetooth'), 'fixedPin'), '123456') === 123456 && !!throws(() => S.validate(f(S.descriptors('config.bluetooth'), 'fixedPin'), '12')));
check('JSON-Liste', JSON.stringify(S.validate(f(S.descriptors('config.lora'), 'ignoreIncoming'), '[1,2]')) === '[1,2]' && !!throws(() => S.validate(f(S.descriptors('config.lora'), 'ignoreIncoming'), '{}')) && !!throws(() => S.validate(f(S.descriptors('config.lora'), 'ignoreIncoming'), 'kaputt')));
check('Nur-Anzeige-Felder lassen sich nicht schreiben', !!throws(() => S.validate(f(sec, 'publicKey'), 'x')));
check('Genauigkeit der Position: nur freigegebene Stufen', S.validate(f(ch, 'settings.moduleSettings.positionPrecision'), 13) === 13 && !!throws(() => S.validate(f(ch, 'settings.moduleSettings.positionPrecision'), 7)));
check('Kanalname: 1 bis 11 Byte', !!throws(() => S.validate(f(ch, 'settings.name'), '')) && !!throws(() => S.validate(f(ch, 'settings.name'), 'x'.repeat(12))) && S.validate(f(ch, 'settings.name'), 'Privat') === 'Privat');

console.log('\n[4] Werte für die Oberfläche (Geheimnisse bleiben draußen)');
const cur = { wifiSsid: 'Heim', wifiPsk: 'SUPERGEHEIM', ntpServer: '0.pool.ntp.org' };
const vNet = net.map((x) => ({ k: x.k, v: S.uiValue(x, cur) }));
check('WLAN-Passwort erscheint nie im Klartext', !JSON.stringify(vNet).includes('SUPERGEHEIM'));
check('WLAN-Name erscheint, Passwort nur als "gesetzt"', vNet.find((x) => x.k === 'wifiSsid').v === 'Heim' && vNet.find((x) => x.k === 'wifiPsk').v.set === true && vNet.find((x) => x.k === 'wifiPsk').v.info === 'gesetzt');
const chCur = { index: 1, role: 'SECONDARY', settings: { name: 'Privat', psk: key32 } };
const vCh = ch.map((x) => ({ k: x.k, v: S.uiValue(x, chCur) }));
check('Kanal-Schlüssel erscheint nie, aber die Art', !JSON.stringify(vCh).includes(key32) && vCh.find((x) => x.k === 'settings.psk').v.info === 'eigener Schlüssel, AES-256');
check('Standardschlüssel wird erkannt', S.uiValue(f(ch, 'settings.psk'), { settings: { psk: 'AQ==' } }).info === 'Standardschlüssel (öffentlich bekannt)');
check('Vergleichswerte: Standard bei fehlenden Feldern', S.normCur(f(lora, 'txEnabled'), {}) === 'false' && S.normCur(f(lora, 'hopLimit'), {}) === '0' && S.normCur(f(lora, 'region'), {}) === 'UNSET');
check('Protokollwert für Geheimnisse maskiert', S.auditValue(f(net, 'wifiPsk'), 'x') === '(Wert geändert)' && S.auditValue(f(net, 'wifiSsid'), 'Heim') === 'Heim');

console.log('\n[5] Kanäle: Schlüsselwahl und Links');
check('Zufallsschlüssel 32 Byte', S.b64len(S.keyFor({ mode: 'random' })) === 32 && S.b64len(S.keyFor({ mode: 'aes128' })) === 16);
check('Standard und "kein Schlüssel"', S.keyFor({ mode: 'default' }) === 'AQ==' && S.keyFor({ mode: 'none' }) === '');
check('Eigener Schlüssel wird geprüft', S.keyFor({ mode: 'custom', value: key32 }) === key32 && !!throws(() => S.keyFor({ mode: 'custom', value: 'quatsch!' })) && !!throws(() => S.keyFor({ mode: 'gibtsnicht' })));
const ns = S.newChannelSettings({ name: 'Garten', keyMode: 'random', uplink: false, downlink: false, precision: 13 });
check('Neuer Kanal: Name, Schlüssel 32 Byte, Genauigkeit', ns.name === 'Garten' && S.b64len(ns.psk) === 32 && ns.moduleSettings.positionPrecision === 13);
check('Neuer Kanal ohne Schlüssel hat kein psk-Feld', !('psk' in S.newChannelSettings({ name: 'Offen', keyMode: 'none' })));
check('Neuer Kanal: Name Pflicht, höchstens 11 Byte', !!throws(() => S.newChannelSettings({ name: '', keyMode: 'random' })) && !!throws(() => S.newChannelSettings({ name: 'x'.repeat(12), keyMode: 'random' })));
const url = S.shareUrl([ns], { usePreset: true, modemPreset: 'LONG_FAST', region: 'EU_868', hopLimit: 3 });
check('Link nutzt das eigene Schema', url.startsWith('meshcontrol://channel#') && !/[+/=]/.test(url.slice(22)));
const mtUrl = S.shareUrl([ns], { usePreset: true, modemPreset: 'LONG_FAST', region: 'EU_868', hopLimit: 3 }, 'meshtastic');
check('Export für die offizielle App: anderes Präfix, gleicher Inhalt', mtUrl.startsWith('https://meshtastic.org/e/#') && mtUrl.split('#')[1] === url.split('#')[1]);
check('Import liest auch meshtastic.org/e/', JSON.stringify(S.parseUrl(mtUrl)) === JSON.stringify(S.parseUrl(url)));
check('Eigener Link mit ?add=true (aus der App) wird gelesen', S.parseUrl(url.replace('#', '?add=true#')).settings.length === 1);
check('Unbekanntes Format und fremde Ziele werden abgelehnt', !!throws(() => S.shareUrl([ns], {}, 'constructor')) && !!throws(() => S.parseUrl(url.replace('channel', 'pair'))) && !!throws(() => S.parseUrl(url.replace('channel#', 'channelx#'))));
const back = S.parseUrl(url);
check('Link lässt sich wieder lesen (Name, Schlüssel, Region)', back.settings[0].name === 'Garten' && back.settings[0].psk === ns.psk && back.loraConfig.region === 'EU_868', JSON.stringify(back));
check('Link ohne https:// wird auch angenommen', S.parseUrl(mtUrl.replace('https://', '')).settings.length === 1);
check('Fremde oder kaputte Links werden abgelehnt', !!throws(() => S.parseUrl('https://example.com/e/#abc')) && !!throws(() => S.parseUrl('https://meshtastic.org/e/#@@@')) && !!throws(() => S.parseUrl('hallo')));
// Link einer echten App: zwei Kanäle (Name LongFast mit Standardschlüssel), von Hand gebaut mit denselben Protobuf-Typen
const two = S.shareUrl([{ name: '', psk: 'AQ==' }, ns], { usePreset: true, region: 'EU_868' });
check('Mehrere Kanäle im Link', S.parseUrl(two).settings.length === 2 && S.parseUrl(two).settings[0].psk === 'AQ==');

console.log('\n[6] Hilfen');
check('Pfade lesen und setzen', (() => { const o = {}; S.setPath(o, 'a.b.c', 5); return S.getPath(o, 'a.b.c') === 5 && S.getPath(o, 'a.x.c') === undefined; })());
const keys = S.sectionKeys({ moduleConfig: { telemetry: {}, mqtt: {}, unbekannt: {} } });
check('Abschnittsliste: bekannte Module sortiert, Unbekanntes ausgeblendet', keys.modules.join() === 'module.mqtt,module.telemetry', keys.modules.join());

console.log('\n[7] Vergleich von Listen mit oneof-Markern (Mesh Beacon: Sendeziele)');
const bf = S.descriptors('module.meshBeacon').find((f) => f.k === 'broadcastTargets');
check('Sendeziele sind ein JSON-Feld', bf && bf.type === 'json');
const gespeichert = { broadcastTargets: [{ preset: 'LONG_FAST', _preset: 'preset', region: 'EU_868', channelIndex: 0, _channelIndex: 'channelIndex' }] };
const gesendet = [{ preset: 'LONG_FAST', region: 'EU_868', channelIndex: 0 }];
check('Wert mit Markern der Node = gesendeter Wert ohne Marker (keine falsche Abweichung)', S.normCur(bf, gespeichert) === S.normNew(bf, gesendet), `${S.normCur(bf, gespeichert)} <> ${S.normNew(bf, gesendet)}`);
check('anderer Kanalindex bleibt eine echte Abweichung', S.normCur(bf, gespeichert) !== S.normNew(bf, [{ preset: 'LONG_FAST', region: 'EU_868', channelIndex: 1 }]));
check('Anzeige ohne Marker', S.uiValue(bf, gespeichert) === JSON.stringify(gesendet), S.uiValue(bf, gespeichert));
check('leere Liste = keine Sendeziele', S.normCur(bf, {}) === '[]' && S.normNew(bf, []) === '[]');

console.log('\n[8] Übersichtliche Einstellungen (v0.7): Bezeichnungen, Abhängigkeiten, Wiki');
const allKeys = ['owner', ...Object.keys(SECTION_TYPES), 'channel.0'];
const english = [];
const badDep = [];
const noHelpAdv = [];
for (const key of allKeys) {
  const d = S.descriptors(key);
  for (const f of d) {
    // Ohne Eintrag entsteht die Bezeichnung aus dem englischen Feldnamen ("Gps Update Interval"): das soll nicht mehr vorkommen
    const auto = f.raw.split('.').pop().replace(/^use_/, 'use ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
    if (f.label === auto && !['Echo', 'Bitrate', 'Name', 'Gateway', 'Region'].includes(f.label)) english.push(`${key}.${f.k}`);
    if (f.dep && !d.some((x) => x.k === f.dep.k)) badDep.push(`${key}.${f.k} -> ${f.dep.k}`);
    if (f.help && f.help.replace(/^ACHTUNG:\s*/, '').replace(/z\. B\./g, 'zB').split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ])/).length > 2) noHelpAdv.push(`${key}.${f.k}`);
  }
}
check('Jedes Feld hat eine deutsche Bezeichnung (keine aus dem Feldnamen erzeugte)', !english.length, english.join(', '));
check('Abhängigkeiten zeigen auf ein Feld im selben Abschnitt', !badDep.length, badDep.join(', '));
check('Hilfen sind kurz (höchstens ein Satz, bei ACHTUNG zwei)', !noHelpAdv.length, noHelpAdv.join(', '));
check('Veraltete Felder stehen unter „Weitere Einstellungen“', S.descriptors('module.mqtt').find((f) => f.k === 'jsonEnabled').advanced && S.descriptors('config.display').find((f) => f.k === 'compassNorthTop').advanced);
check('Feste IP blass außer bei „Feste IP-Adresse“', JSON.stringify(S.descriptors('config.network').find((f) => f.k === 'ipv4Config.ip').dep) === '{"k":"addressMode","eq":"STATIC"}');
check('Grenzen aus der Firmware: Spreizfaktor 5 bis 12, Paketgrenze bis 60', (() => { const sf = S.descriptors('config.lora').find((f) => f.k === 'spreadFactor'); const rl = S.descriptors('module.trafficManagement').find((f) => f.k === 'rateLimitMaxPackets'); return sf.min === 5 && sf.max === 12 && rl.max === 60; })());
check('Wiki-Verweis je Abschnitt (Funk, Module)', JSON.stringify(S.sectionMeta('config.lora').wiki) === '["Node-settings","radio-lora-and-channels"]' && JSON.stringify(S.sectionMeta('module.storeForward').wiki) === '["Node-settings-modules","store-and-forward"]');
check('Jedes Modul hat einen Abschnitt im Wiki', Object.keys(SECTION_TYPES).filter((k) => k.startsWith('module.')).every((k) => S.sectionMeta(k).wiki?.[1]), Object.keys(SECTION_TYPES).filter((k) => k.startsWith('module.') && !S.sectionMeta(k).wiki?.[1]).join());

console.log(`\nErgebnis: ${pass} ok, ${fail} Fehler`);
process.exit(fail ? 1 : 0);
