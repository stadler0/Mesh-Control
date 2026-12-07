// Einstellungen der Node für das Control Panel: erzeugt die Formulare für ALLE Werte aus der Protobuf-Definition der Firmware
// (Config.*, ModuleConfig.*, Kanäle, Name), kennt Risikostufen, Geheimnisse (nur schreibend), Eingabeprüfung und die Kanal-Links.
// Ohne Datenbank und Netz, damit es sich lokal testen lässt (node test/settings-test.js).
//
// Risikostufen (tier): 1 normal | 2 kritisch (Haken im Dialog) | 3 gefährlich (Wort tippen): kann die Node dauerhaft vom Netz,
// vom WLAN oder vom Panel trennen (WLAN, Schlüssel, Managed-Modus, Schlafmodi, GPIO-Pins, Funk-Rohwerte).
'use strict';
const crypto = require('crypto');
const pbl = require('protobufjs/light');

const MAX_CHANNELS = 8;

// Abschnitt -> Protobuf-Typ
const SECTION_TYPES = {
  'config.device': 'Config.DeviceConfig', 'config.position': 'Config.PositionConfig', 'config.power': 'Config.PowerConfig',
  'config.network': 'Config.NetworkConfig', 'config.display': 'Config.DisplayConfig', 'config.lora': 'Config.LoRaConfig',
  'config.bluetooth': 'Config.BluetoothConfig', 'config.security': 'Config.SecurityConfig',
  'module.mqtt': 'ModuleConfig.MQTTConfig', 'module.serial': 'ModuleConfig.SerialConfig', 'module.externalNotification': 'ModuleConfig.ExternalNotificationConfig',
  'module.storeForward': 'ModuleConfig.StoreForwardConfig', 'module.rangeTest': 'ModuleConfig.RangeTestConfig', 'module.telemetry': 'ModuleConfig.TelemetryConfig',
  'module.cannedMessage': 'ModuleConfig.CannedMessageConfig', 'module.audio': 'ModuleConfig.AudioConfig', 'module.remoteHardware': 'ModuleConfig.RemoteHardwareConfig',
  'module.neighborInfo': 'ModuleConfig.NeighborInfoConfig', 'module.ambientLighting': 'ModuleConfig.AmbientLightingConfig',
  'module.detectionSensor': 'ModuleConfig.DetectionSensorConfig', 'module.paxcounter': 'ModuleConfig.PaxcounterConfig',
  'module.trafficManagement': 'ModuleConfig.TrafficManagementConfig', 'module.statusmessage': 'ModuleConfig.StatusMessageConfig',
  'module.meshBeacon': 'ModuleConfig.MeshBeaconConfig', 'module.tak': 'ModuleConfig.TAKConfig',
};
const TITLES = {
  owner: 'Name', 'config.device': 'Gerät', 'config.position': 'Position senden', 'config.power': 'Energie', 'config.display': 'Display',
  'config.network': 'WLAN und Netzwerk', 'config.bluetooth': 'Bluetooth', 'config.security': 'Sicherheit und Schlüssel', 'config.lora': 'Funk (LoRa)',
  'module.mqtt': 'MQTT', 'module.serial': 'Seriell', 'module.externalNotification': 'Externe Benachrichtigung', 'module.storeForward': 'Store & Forward',
  'module.rangeTest': 'Reichweitentest', 'module.telemetry': 'Telemetrie', 'module.cannedMessage': 'Vorgefertigte Nachrichten', 'module.audio': 'Audio',
  'module.remoteHardware': 'Remote-Hardware', 'module.neighborInfo': 'Nachbar-Info', 'module.ambientLighting': 'Umgebungslicht',
  'module.detectionSensor': 'Erkennungssensor', 'module.paxcounter': 'Paxcounter', 'module.trafficManagement': 'Verkehrssteuerung',
  'module.statusmessage': 'Statusmeldung', 'module.meshBeacon': 'Mesh-Beacon', 'module.tak': 'TAK',
};
const NODE_ORDER = ['owner', 'config.device', 'config.position', 'config.power', 'config.display', 'config.network', 'config.bluetooth', 'config.security'];

// Felder, die als Geheimnis gelten: nie angezeigt, nur neu setzbar (leer lassen = unverändert)
const SECRET = new Set(['psk', 'wifiPsk', 'privateKey', 'adminKey', 'password', 'fixedPin']);
const STRING_MAX = { wifiSsid: 32, wifiPsk: 63, ntpServer: 32, rsyslogServer: 32, tzdef: 64, address: 63, username: 63, password: 63, root: 31, name: 19, nodeStatus: 80 };
const INT_RANGE = { uint32: [0, 4294967295], fixed32: [0, 4294967295], int32: [-2147483648, 2147483647], sint32: [-2147483648, 2147483647], sfixed32: [-2147483648, 2147483647],
  uint64: [0, Number.MAX_SAFE_INTEGER], int64: [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] };

// Stufe 3 (gefährlich) je Feld
const T3 = new Set([
  'config.device.isManaged', 'config.device.buttonGpio', 'config.device.buzzerGpio',
  'config.position.rxGpio', 'config.position.txGpio', 'config.position.gpsEnGpio',
  'config.power.isPowerSaving', 'config.power.sdsSecs', 'config.power.lsSecs', 'config.power.minWakeSecs', 'config.power.waitBluetoothSecs',
  'config.lora.overrideDutyCycle', 'config.lora.overrideFrequency', 'config.lora.frequencyOffset', 'config.lora.bandwidth', 'config.lora.spreadFactor',
  'config.lora.codingRate', 'config.lora.usePreset',
  'module.remoteHardware.allowUndefinedPinAccess',
]);
// Abschnitte, in denen alles mindestens diese Stufe hat
const SECTION_TIER = { 'config.network': 3, 'config.security': 3, 'config.lora': 2, 'config.bluetooth': 2, 'config.power': 2, 'module.mqtt': 2, 'module.serial': 2, 'module.remoteHardware': 2 };

const PRESET_LABEL = {
  LONG_FAST: 'LongFast', LONG_SLOW: 'LongSlow', VERY_LONG_SLOW: 'VeryLongSlow', MEDIUM_SLOW: 'MediumSlow', MEDIUM_FAST: 'MediumFast',
  SHORT_SLOW: 'ShortSlow', SHORT_FAST: 'ShortFast', LONG_MODERATE: 'LongModerate', SHORT_TURBO: 'ShortTurbo', LONG_TURBO: 'LongTurbo',
};
const precisionLabel = (bits) => {
  if (bits === 0) return 'Position nicht senden';
  if (bits >= 32) return 'Exakt';
  const m = 23905787.925 / 2 ** bits;
  return `${bits} Bit (Raster ca. ${m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 0 : 1).replace('.', ',') + ' km' : Math.round(m) + ' m'})`;
};
const PRECISION_OPTIONS = [0, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 24, 32].map((v) => ({ v, label: precisionLabel(v) }));

// Deutsche Bezeichnungen und Hilfen für die wichtigen Felder (alle anderen bekommen eine lesbare Bezeichnung aus dem Feldnamen)
// Schlüssel: "<Abschnitt>.<Feldpfad>"; für Kanäle "channel.<Feldpfad>"
const L = {
  'owner.longName': ['Langer Name', null, { type: 'string', maxBytes: 39 }],
  'owner.shortName': ['Kurzname', 'Bis zu 4 Zeichen. Steht auf den Displays anderer Nodes.', { type: 'string', maxBytes: 4 }],
  'owner.isLicensed': ['Lizenzierter Funkamateur', 'Nur für lizenzierte Funkamateure. Ändert nur das Kennzeichen, nicht die Verschlüsselung der Kanäle.', { type: 'bool', tier: 2 }],
  'owner.isUnmessagable': ['Nicht ansprechbar (keine Direktnachrichten)', 'Für Sensoren und Router, die keine Nachrichten lesen.', { type: 'bool' }],

  'config.device.role': ['Rolle', 'Router und Basis verändern, wie oft die Node Pakete weiterleitet. Im Zweifel CLIENT.', { tier: 2,
    labels: { CLIENT: 'Client', CLIENT_MUTE: 'Client stumm (leitet nichts weiter)', CLIENT_BASE: 'Client-Basis (bevorzugt Favoriten)', ROUTER_LATE: 'Router (sendet spät weiter)', ROUTER: 'Router', REPEATER: 'Repeater', TRACKER: 'Tracker', SENSOR: 'Sensor', TAK: 'TAK', CLIENT_HIDDEN: 'Client versteckt', LOST_AND_FOUND: 'Lost and Found', TAK_TRACKER: 'TAK-Tracker' } }],
  'config.device.rebroadcastMode': ['Weiterleiten', null, { tier: 2,
    labels: { ALL: 'Alles', ALL_SKIP_DECODING: 'Alles, ohne Entschlüsseln', LOCAL_ONLY: 'Nur eigene Kanäle', KNOWN_ONLY: 'Nur bekannte Nodes', NONE: 'Nichts', CORE_PORTNUMS_ONLY: 'Nur Kern-Dienste' } }],
  'config.device.nodeInfoBroadcastSecs': ['Node-Info senden alle', 'Mindestens 3600 s (1 Stunde).', { min: 3600, max: 604800, unit: 's' }],
  'config.device.tzdef': ['Zeitzone (POSIX)', 'POSIX-Zeitzone, z. B. CET-1CEST,M3.5.0,M10.5.0/3 für Mitteleuropa.', { maxBytes: 64 }],
  'config.device.ledHeartbeatDisabled': ['Heartbeat-LED aus'],
  'config.device.serialEnabled': ['Serielle Konsole', 'Aus, wenn die USB-Konsole nicht gebraucht wird.', { tier: 2 }],
  'config.device.isManaged': ['Verwalteter Modus (Managed)', 'ACHTUNG: Danach ignoriert die Node alle lokalen Änderungen, auch dieses Panel. Rückgängig nur über einen Admin-Schlüssel oder per Reset.'],
  'config.device.buttonGpio': ['Taster-Pin (GPIO)', 'Falsche Pins können die Node unbrauchbar machen.'],
  'config.device.buzzerGpio': ['Buzzer-Pin (GPIO)', 'Falsche Pins können die Node unbrauchbar machen.'],

  'config.position.gpsMode': ['GPS', null, { labels: { DISABLED: 'Aus', ENABLED: 'An', NOT_PRESENT: 'Nicht verbaut' } }],
  'config.position.positionBroadcastSecs': ['Position senden alle', null, { min: 32, max: 604800, unit: 's' }],
  'config.position.positionBroadcastSmartEnabled': ['Smart: nur bei Bewegung öfter'],
  'config.position.broadcastSmartMinimumDistance': ['Smart: ab Bewegung von', null, { unit: 'm' }],
  'config.position.broadcastSmartMinimumIntervalSecs': ['Smart: frühestens nach', null, { unit: 's' }],
  'config.position.fixedPosition': ['Feste Position aktiv', 'Besser über „Feste Position setzen“ unten, das setzt auch die Koordinaten.', { tier: 2 }],
  'config.position.rxGpio': ['GPS RX-Pin (GPIO)'], 'config.position.txGpio': ['GPS TX-Pin (GPIO)'], 'config.position.gpsEnGpio': ['GPS Enable-Pin (GPIO)'],

  'config.display.screenOnSecs': ['Bildschirm an für', '0 = nach dem Start sofort aus.', { unit: 's' }],
  'config.display.units': ['Einheiten', null, { labels: { METRIC: 'Metrisch', IMPERIAL: 'Imperial' } }],
  'config.display.flipScreen': ['Bild drehen'], 'config.display.use_12hClock': ['12-Stunden-Uhr'],

  'config.power.isPowerSaving': ['Energiesparmodus', 'ACHTUNG: Die Node schläft zwischendurch und ist dann per WLAN nicht erreichbar.'],
  'config.power.onBatteryShutdownAfterSecs': ['Bei Akkubetrieb abschalten nach', '0 = nie.', { unit: 's' }],
  'config.power.waitBluetoothSecs': ['Warten auf Bluetooth', null, { unit: 's' }],
  'config.power.sdsSecs': ['Tiefschlaf (Super Deep Sleep)', 'ACHTUNG: Im Tiefschlaf ist die Node weder per WLAN noch per Funk erreichbar.', { unit: 's' }],
  'config.power.lsSecs': ['Leichtschlaf (Light Sleep)', 'ACHTUNG: Kann die WLAN-Verbindung unterbrechen.', { unit: 's' }],
  'config.power.minWakeSecs': ['Mindest-Wachzeit', null, { unit: 's' }],

  'config.network.wifiEnabled': ['WLAN aktiv', 'ACHTUNG: Ohne WLAN erreicht das Panel die Node nicht mehr.'],
  'config.network.wifiSsid': ['WLAN-Name (SSID)', 'ACHTUNG: Falsche WLAN-Daten trennen die Node dauerhaft vom Netz. Rückweg nur per USB oder Bluetooth.', { maxBytes: 32 }],
  'config.network.wifiPsk': ['WLAN-Passwort', 'Wird nie angezeigt. Leer lassen = unverändert.', { maxBytes: 63 }],
  'config.network.addressMode': ['Adressvergabe', 'Bei STATIC müssen IP, Gateway und Subnetz stimmen, sonst ist die Node nicht mehr erreichbar.', { labels: { DHCP: 'Automatisch (DHCP)', STATIC: 'Feste IP-Adresse' } }],
  'config.network.ipv4Config.ip': ['Feste IP-Adresse', 'Nur bei „Feste IP-Adresse“. Format 192.168.1.50'],
  'config.network.ipv4Config.gateway': ['Gateway'], 'config.network.ipv4Config.subnet': ['Subnetzmaske', 'Zum Beispiel 255.255.255.0'], 'config.network.ipv4Config.dns': ['DNS-Server'],
  'config.network.ntpServer': ['Zeitserver (NTP)', null, { maxBytes: 32 }],
  'config.network.ethEnabled': ['Ethernet aktiv'],
  'config.network.rsyslogServer': ['Syslog-Server', null, { maxBytes: 32 }],

  'config.bluetooth.enabled': ['Bluetooth aktiv', 'Aus: Die Handy-App kann sich nur noch per USB oder WLAN verbinden.'],
  'config.bluetooth.mode': ['Kopplungsmodus', null, { labels: { RANDOM_PIN: 'Zufälliger PIN', FIXED_PIN: 'Fester PIN', NO_PIN: 'Ohne PIN' } }],
  'config.bluetooth.fixedPin': ['Fester PIN', 'Sechsstellig. Wird nie angezeigt. Leer lassen = unverändert.', { min: 100000, max: 999999 }],

  'config.security.isManaged': ['Verwalteter Modus (Managed)', 'ACHTUNG: Danach ignoriert die Node alle lokalen Änderungen, auch dieses Panel.'],
  'config.security.serialEnabled': ['Serielle Konsole'],
  'config.security.debugLogApiEnabled': ['Debug-Log über die API'],
  'config.security.adminChannelEnabled': ['Alter Admin-Kanal (Legacy)', 'Erlaubt Fernwartung über einen Kanal namens „admin“. Nur für alte Setups.'],
  'config.security.privateKey': ['Privater Schlüssel (Identität)', 'Wird nie angezeigt. Neuer Schlüssel = neue Identität: Andere Nodes können dir erst wieder verschlüsselt schreiben, wenn sie deine neue Node-Info haben.'],
  'config.security.publicKey': ['Öffentlicher Schlüssel', 'Wird von der Node aus dem privaten Schlüssel berechnet.'],
  'config.security.adminKey': ['Admin-Schlüssel (öffentlich, bis zu 3)', 'Nodes mit diesen Schlüsseln dürfen diese Node aus der Ferne verwalten. Leer lassen = unverändert.'],

  'config.lora.region': ['Region', 'Muss zum Land passen, in dem die Node funkt (z. B. EU_868 in Europa, US in Nordamerika). Eine falsche Region kann gegen Funkvorschriften verstoßen.', { tier: 2, labels: { EU_868: 'EU 868 MHz', EU_433: 'EU 433 MHz' } }],
  'config.lora.modemPreset': ['Preset', 'Mit anderem Preset hört die Node die anderen Nodes nicht mehr.', { tier: 2, labels: PRESET_LABEL }],
  'config.lora.hopLimit': ['Hop-Limit', 'Wie viele Weiterleitungen eigene Pakete höchstens erreichen. 3 ist üblich.', { min: 1, max: 7, tier: 2 }],
  'config.lora.txPower': ['Sendeleistung', '0 = Standard des Geräts. Die erlaubte Leistung hängt von Land und Frequenzbereich ab.', { min: 0, max: 30, unit: 'dBm', tier: 2 }],
  'config.lora.txEnabled': ['Senden erlaubt', 'Aus = die Node hört nur noch zu.', { tier: 2 }],
  'config.lora.ignoreMqtt': ['MQTT-Pakete ignorieren', null, { tier: 2 }],
  'config.lora.configOkToMqtt': ['Weitergabe an MQTT erlaubt', null, { tier: 2 }],
  'config.lora.sx126xRxBoostedGain': ['Empfangs-Boost (SX126x)', null, { tier: 2 }],
  'config.lora.overrideDutyCycle': ['Duty-Cycle-Grenze aufheben', 'ACHTUNG: In vielen Regionen (z. B. EU 868) ist die Sendezeit gesetzlich begrenzt. Das Aufheben kann gegen Funkvorschriften verstoßen.'],
  'config.lora.overrideFrequency': ['Frequenz überschreiben (MHz)', 'ACHTUNG: Falsche Frequenzen können gegen Funkvorschriften verstoßen und trennen die Node vom Netz.'],
  'config.lora.usePreset': ['Preset verwenden', 'Aus = Bandbreite, Spreizfaktor und Coding Rate werden von Hand gesetzt.'],

  'module.telemetry.deviceTelemetryEnabled': ['Gerätedaten ins Netz senden', 'Akku, Spannung, Auslastung. Seit Firmware 2.8 standardmäßig aus.'],
  'module.telemetry.deviceUpdateInterval': ['Gerätedaten alle', null, { min: 900, max: 604800, unit: 's' }],
  'module.telemetry.environmentMeasurementEnabled': ['Umweltdaten messen'],
  'module.telemetry.environmentUpdateInterval': ['Umweltdaten alle', null, { min: 900, max: 604800, unit: 's' }],
  'module.neighborInfo.enabled': ['Aktiv'],
  'module.neighborInfo.updateInterval': ['Senden alle', 'Mindestens 14400 s (4 Stunden).', { min: 14400, max: 604800, unit: 's' }],

  'module.mqtt.enabled': ['MQTT aktiv'], 'module.mqtt.address': ['Server-Adresse', null, { maxBytes: 63 }], 'module.mqtt.username': ['Benutzername', null, { maxBytes: 63 }],
  'module.mqtt.password': ['Passwort', 'Wird nie angezeigt. Leer lassen = unverändert.', { maxBytes: 63 }], 'module.mqtt.root': ['Root-Thema', null, { maxBytes: 31 }],
  'module.mqtt.encryptionEnabled': ['Verschlüsselung der Pakete'], 'module.mqtt.jsonEnabled': ['JSON-Ausgabe'], 'module.mqtt.tlsEnabled': ['TLS verwenden'],
  'module.mqtt.proxyToClientEnabled': ['Über die App/den Client verbinden'], 'module.mqtt.mapReportingEnabled': ['Auf der Karte melden'],
  'module.mqtt.mapReportSettings.publishIntervalSecs': ['Karten-Meldung alle', null, { unit: 's' }],
  'module.mqtt.mapReportSettings.positionPrecision': ['Karten-Genauigkeit (Bit)'],
  'module.mqtt.mapReportSettings.shouldReportLocation': ['Standort melden'],

  'channel.settings.name': ['Name', 'Der Name ist Teil der Kanal-Kennung. Wer ihn ändert, hört Nodes mit dem alten Namen nicht mehr.', { maxBytes: 11, tier: 2 }],
  'channel.settings.psk': ['Schlüssel', 'Wird nie angezeigt. Leer lassen = unverändert. Wer ihn ändert, hört Nodes mit dem alten Schlüssel nicht mehr.', { tier: 2 }],
  'channel.settings.uplinkEnabled': ['An MQTT senden (Uplink)'], 'channel.settings.downlinkEnabled': ['Von MQTT empfangen (Downlink)'],
  'channel.settings.moduleSettings.positionPrecision': ['Genauigkeit der Position', 'Bestimmt, wie genau andere deinen Standort sehen. Gröbere Werte schützen deine Privatsphäre.', { type: 'enum', numeric: true, options: PRECISION_OPTIONS }],
  'channel.settings.moduleSettings.isMuted': ['Stumm (keine Benachrichtigung)'],
  'channel.settings.channelNum': ['Frequenz-Slot', '0 = aus dem Namen berechnet.', { tier: 2 }],
  'channel.settings.id': ['Kanal-ID', null, { tier: 2 }],
  'channel.settings.useAead': ['AEAD-Verschlüsselung', null, { tier: 2 }],
};

// Reihenfolge der Hauptfelder je Abschnitt (der Rest steht unter "Weitere Felder")
const MAIN = {
  owner: ['longName', 'shortName', 'isLicensed', 'isUnmessagable'],
  'config.device': ['role', 'rebroadcastMode', 'nodeInfoBroadcastSecs', 'tzdef', 'ledHeartbeatDisabled'],
  'config.position': ['gpsMode', 'positionBroadcastSecs', 'positionBroadcastSmartEnabled', 'broadcastSmartMinimumDistance', 'broadcastSmartMinimumIntervalSecs'],
  'config.display': ['screenOnSecs', 'units', 'flipScreen', 'use_12hClock'],
  'config.power': ['isPowerSaving', 'onBatteryShutdownAfterSecs', 'waitBluetoothSecs', 'sdsSecs', 'lsSecs', 'minWakeSecs'],
  'config.network': ['wifiEnabled', 'wifiSsid', 'wifiPsk', 'addressMode', 'ipv4Config.ip', 'ipv4Config.gateway', 'ipv4Config.subnet', 'ipv4Config.dns', 'ntpServer', 'ethEnabled', 'rsyslogServer'],
  'config.bluetooth': ['enabled', 'mode', 'fixedPin'],
  'config.security': ['isManaged', 'serialEnabled', 'debugLogApiEnabled', 'adminChannelEnabled', 'privateKey', 'publicKey', 'adminKey'],
  'config.lora': ['region', 'modemPreset', 'hopLimit', 'txPower', 'txEnabled', 'ignoreMqtt', 'configOkToMqtt', 'sx126xRxBoostedGain'],
  'module.telemetry': ['deviceTelemetryEnabled', 'deviceUpdateInterval', 'environmentMeasurementEnabled', 'environmentUpdateInterval'],
  'module.neighborInfo': ['enabled', 'updateInterval'],
  'module.mqtt': ['enabled', 'address', 'username', 'password', 'root', 'encryptionEnabled', 'jsonEnabled', 'tlsEnabled', 'proxyToClientEnabled', 'mapReportingEnabled',
    'mapReportSettings.publishIntervalSecs', 'mapReportSettings.positionPrecision', 'mapReportSettings.shouldReportLocation'],
  channel: ['settings.name', 'settings.psk', 'settings.uplinkEnabled', 'settings.downlinkEnabled', 'settings.moduleSettings.positionPrecision', 'settings.moduleSettings.isMuted'],
};
const HINTS = {
  owner: 'So erscheint die Node bei anderen. Der Kurzname steht auf deren Displays.',
  'config.device': 'Rolle und Weiterleitung bestimmen, wie sich die Node im Netz verhält.',
  'config.position': 'Wie oft die Node ihre Position ins Netz gibt. Die Genauigkeit stellst du je Kanal ein.',
  'config.display': 'Gilt nur für Geräte mit Bildschirm.',
  'config.power': 'Schlafmodi und Abschaltung. Falsche Werte machen die Node per WLAN unerreichbar.',
  'config.network': 'Falsche Werte trennen die Node dauerhaft vom Panel. Dann hilft nur USB oder Bluetooth mit der Meshtastic-App.',
  'config.bluetooth': 'Die Handy-App nutzt Bluetooth, weil das Panel die TCP-Verbindung (WLAN) belegt.',
  'config.security': 'Schlüssel und Verwaltung. Schlüssel zeigt das Panel nie, du kannst sie nur neu setzen.',
  'config.lora': 'Falsche Werte trennen die Node vom Netz: Mit anderer Region oder anderem Preset hört sie die anderen Nodes nicht mehr.',
  'module.telemetry': 'Messwerte, die die Node ins Netz sendet.',
  'module.neighborInfo': 'Meldet, welche Nodes direkt gehört werden.',
  'module.mqtt': 'Anbindung an einen MQTT-Server. Passwörter zeigt das Panel nie.',
  channel: 'Den Schlüssel zeigt das Panel nie, außer du lässt dir ausdrücklich den Link zum Teilen geben.',
};

function pretty(path) {
  const last = path.split('.').pop().replace(/^use_/, 'use ');
  return last.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function createSettings(root) {
  root.resolveAll();
  const T = (name) => root.lookupType('meshtastic.' + name);

  // ---- Felder aus der Protobuf-Definition ------------------------------------------------------------------------
  function leaves(type, prefix = '', depth = 0) {
    const out = [];
    for (const f of type.fieldsArray) {
      f.resolve();
      const k = prefix + f.name;
      const rt = f.resolvedType;
      if (f.repeated) {
        out.push({ k, type: f.name === 'adminKey' ? 'keys' : 'json', secret: SECRET.has(f.name) });
      } else if (rt && rt.fields) {
        if (depth < 3) out.push(...leaves(rt, k + '.', depth + 1));
      } else if (rt && rt.values) {
        out.push({ k, type: 'enum', enumValues: Object.keys(rt.values) });
      } else if (f.type === 'bool') out.push({ k, type: 'bool' });
      else if (f.type === 'string') out.push({ k, type: SECRET.has(f.name) ? 'secret' : 'string', maxBytes: STRING_MAX[f.name] || 100, secret: SECRET.has(f.name) });
      else if (f.type === 'bytes') out.push({ k, type: SECRET.has(f.name) ? 'secretbytes' : 'ro', secret: SECRET.has(f.name) });
      else if (f.type === 'float' || f.type === 'double') out.push({ k, type: 'float' });
      else if (INT_RANGE[f.type]) {
        const ipv4 = /^ipv4Config\.(ip|gateway|subnet|dns)$/.test(k);
        out.push({ k, type: ipv4 ? 'ipv4' : SECRET.has(f.name) ? 'secretint' : 'int', min: INT_RANGE[f.type][0], max: INT_RANGE[f.type][1], secret: SECRET.has(f.name) });
      } else out.push({ k, type: 'json' });
    }
    return out;
  }

  const base = (key) => (key.startsWith('channel.') ? 'channel' : key);

  function descriptors(key) {
    const b = base(key);
    let gen;
    if (b === 'owner') {
      const u = leaves(T('User'));
      gen = u.filter((x) => MAIN.owner.includes(x.k));
    } else if (b === 'channel') gen = leaves(T('ChannelSettings'), 'settings.').filter((x) => x.k !== 'settings.id');
    else if (SECTION_TYPES[b]) gen = leaves(T(SECTION_TYPES[b]));
    else return null;
    const main = MAIN[b] || null;
    const out = [];
    const order = main ? [...main, ...gen.map((g) => g.k).filter((k) => !main.includes(k))] : gen.map((g) => g.k);
    for (const k of order) {
      const g = gen.find((x) => x.k === k);
      if (!g) continue;
      const lab = L[`${b}.${k}`];
      const f = { ...g, ...(lab?.[2] || {}) };
      f.label = lab?.[0] || pretty(k);
      f.help = lab?.[1] || null;
      f.raw = k;
      f.advanced = !!main && !main.includes(k);
      // Stufe: Abschnitt, Feld
      f.tier = (lab?.[2]?.tier) ?? (T3.has(`${b}.${k}`) ? 3 : (SECTION_TIER[b] || 1));
      if (b === 'config.network' || b === 'config.security') f.tier = 3;
      if (f.type === 'ro') f.tier = 1;
      if (f.type === 'enum' && f.enumValues) {
        const labels = f.labels || {};
        f.options = f.enumValues.map((v) => ({ v, label: labels[v] || v }));
        delete f.enumValues;
        delete f.labels;
      }
      if (f.type === 'int' && lab?.[2]) { /* min/max aus L überschreiben bereits */ }
      f.secret = !!(g.secret);
      out.push(f);
    }
    return out;
  }

  function sectionMeta(key) {
    const b = base(key);
    const group = b === 'config.lora' ? 'Funk' : b.startsWith('module.') ? 'Module' : b === 'channel' ? 'Kanäle' : 'Node';
    return { group, hint: HINTS[b] || null, tier: SECTION_TIER[b] || 1 };
  }

  // ---- Werte lesen ------------------------------------------------------------------------------------------------
  const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
  function setPath(o, p, v) {
    const ks = p.split('.');
    let x = o;
    for (let i = 0; i < ks.length - 1; i++) x = x[ks[i]] ||= {};
    x[ks[ks.length - 1]] = v;
  }
  const ipToStr = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.');
  function strToIp(s) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s).trim());
    if (!m || m.slice(1).some((x) => Number(x) > 255)) return null;
    return ((Number(m[4]) << 24) | (Number(m[3]) << 16) | (Number(m[2]) << 8) | Number(m[1])) >>> 0;   // Little-Endian wie die Firmware
  }
  const b64len = (s) => (s ? Buffer.from(s, 'base64').length : 0);
  function keyInfo(bytes) {
    if (bytes === 0) return 'kein Schlüssel';
    if (bytes === 1) return 'Standardschlüssel (öffentlich bekannt)';
    if (bytes === 16) return 'eigener Schlüssel, AES-128';
    if (bytes === 32) return 'eigener Schlüssel, AES-256';
    return `${bytes} Byte`;
  }

  function defaultOf(f) {
    if (f.type === 'bool') return false;
    if (f.type === 'int' || f.type === 'float' || f.type === 'ipv4') return 0;
    if (f.type === 'string') return '';
    if (f.type === 'enum') return f.numeric ? 0 : f.options[0].v;
    if (f.type === 'json') return [];
    return '';
  }

  // Die Node meldet Listen mit "oneof"-Markern (z. B. "_channelIndex": "channelIndex" bei optionalen Feldern). Für Anzeige und Vergleich weglassen,
  // sonst gilt ein richtig gespeicherter Wert als Abweichung (am 10.11.2026 beim Mesh Beacon gesehen: Kontrolle "mismatch" trotz gleicher Werte).
  const noMarkers = (v) => (Array.isArray(v) ? v.map(noMarkers)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('_')).map(([k, x]) => [k, noMarkers(x)])) : v);

  // Wert für die Oberfläche (Geheimnisse nur als "gesetzt?")
  function uiValue(f, cur) {
    const v = cur ? getPath(cur, f.k) : undefined;
    if (f.type === 'secret' || f.type === 'secretbytes' || f.type === 'secretint') {
      const set = f.type === 'secretint' ? Number(v) > 0 : !!v;
      const info = f.k.endsWith('psk') && f.type === 'secretbytes' ? keyInfo(b64len(v)) : set ? 'gesetzt' : 'nicht gesetzt';
      return { set, info };
    }
    if (f.type === 'keys') return { set: Array.isArray(v) && v.length > 0, count: Array.isArray(v) ? v.length : 0, info: Array.isArray(v) && v.length ? `${v.length} Schlüssel gesetzt` : 'keine gesetzt' };
    if (f.type === 'ro') return v || '';
    if (f.type === 'json') return JSON.stringify(noMarkers(v ?? []));
    if (f.type === 'ipv4') return ipToStr(Number(v) >>> 0 || 0);
    return v === undefined || v === null ? defaultOf(f) : v;
  }
  // gleicher Wert für Vergleiche (Geheimnisse im Klartext des Speichers, nie nach außen)
  function normCur(f, cur) {
    const v = cur ? getPath(cur, f.k) : undefined;
    if (f.type === 'keys') return JSON.stringify(Array.isArray(v) ? v : []);
    if (f.type === 'json') return JSON.stringify(noMarkers(v ?? []));
    if (f.type === 'ipv4') return String(Number(v) >>> 0 || 0);
    if (f.type === 'secretint') return String(Number(v) || 0);
    return String(v === undefined || v === null ? defaultOf(f) : v);
  }
  const normNew = (f, v) => (f.type === 'keys' ? JSON.stringify(v) : f.type === 'json' ? JSON.stringify(noMarkers(v)) : String(v));

  // ---- Eingabe prüfen ----------------------------------------------------------------------------------------------
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  const isB64 = (s) => /^[A-Za-z0-9+/]*={0,2}$/.test(s) && s.length % 4 === 0;
  const b64norm = (s) => String(s).trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  function toB64(s) {
    let x = b64norm(s);
    while (x.length % 4) x += '=';
    if (!isB64(x)) throw bad('kein gültiger Base64-Schlüssel');
    return x;
  }

  // gibt den endgültigen Wert für die Node zurück (Schlüsselliste: bereits zusammengesetzt)
  function validate(f, raw, cur) {
    const L_ = f.label;
    switch (f.type) {
      case 'bool':
        if (typeof raw !== 'boolean') throw bad(`${L_}: erwartet Ja oder Nein`);
        return raw;
      case 'int': {
        const v = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
        if (!Number.isInteger(v)) throw bad(`${L_}: bitte eine ganze Zahl eingeben`);
        if (v < f.min || v > f.max) throw bad(`${L_}: erlaubt sind ${f.min} bis ${f.max}${f.unit ? ' ' + f.unit : ''}`);
        return v;
      }
      case 'float': {
        const v = typeof raw === 'string' ? Number(raw.replace(',', '.')) : raw;
        if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(`${L_}: bitte eine Zahl eingeben`);
        return v;
      }
      case 'string': {
        const v = String(raw ?? '').trim();
        if (Buffer.byteLength(v) > (f.maxBytes || 100)) throw bad(`${L_}: höchstens ${f.maxBytes || 100} Byte`);
        if (/[\u0000-\u001f]/.test(v)) throw bad(`${L_}: Steuerzeichen sind nicht erlaubt`);
        if ((f.k === 'longName' || f.k === 'shortName' || f.k === 'settings.name') && !v) throw bad(`${L_} darf nicht leer sein`);
        return v;
      }
      case 'enum': {
        const hit = f.options.find((o) => String(o.v) === String(raw));
        if (!hit) throw bad(`${L_}: ungültige Auswahl`);
        return f.numeric ? Number(hit.v) : hit.v;
      }
      case 'ipv4': {
        const n = strToIp(raw);
        if (n == null) throw bad(`${L_}: bitte eine IPv4-Adresse wie 192.168.1.50 eingeben`);
        return n;
      }
      case 'secret': {
        const v = String(raw ?? '');
        if (Buffer.byteLength(v) > (f.maxBytes || 63)) throw bad(`${L_}: höchstens ${f.maxBytes || 63} Zeichen`);
        if (/[\u0000-\u001f]/.test(v)) throw bad(`${L_}: Steuerzeichen sind nicht erlaubt`);
        return v;
      }
      case 'secretint': {
        const v = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
        if (raw === '' || raw === 0 || v === 0) return 0;
        if (!Number.isInteger(v) || v < f.min || v > f.max) throw bad(`${L_}: erlaubt sind ${f.min} bis ${f.max}`);
        return v;
      }
      case 'secretbytes': {
        const s = String(raw ?? '').trim();
        if (s === '') return '';
        const b = toB64(s);
        const n = Buffer.from(b, 'base64').length;
        if (f.k === 'settings.psk' && ![1, 16, 32].includes(n)) throw bad(`${L_}: erlaubt sind 16 oder 32 Byte (Base64), oder der Standardschlüssel AQ==`);
        if (f.k === 'privateKey' && n !== 32) throw bad(`${L_}: ein privater Schlüssel hat genau 32 Byte`);
        return b;
      }
      case 'keys': {
        if (!Array.isArray(raw)) throw bad(`${L_}: erwartet eine Liste`);
        const curArr = Array.isArray(getPath(cur || {}, f.k)) ? getPath(cur, f.k) : [];
        const outArr = [];
        for (let i = 0; i < 3; i++) {
          const x = raw[i];
          if (x === null || x === undefined) { if (curArr[i]) outArr.push(curArr[i]); continue; }
          const s = String(x).trim();
          if (s === '') continue;
          const b = toB64(s);
          if (Buffer.from(b, 'base64').length !== 32) throw bad(`${L_}: jeder Schlüssel hat genau 32 Byte`);
          outArr.push(b);
        }
        return outArr;
      }
      case 'json': {
        let v = raw;
        if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { throw bad(`${L_}: kein gültiges JSON`); } }
        if (!Array.isArray(v)) throw bad(`${L_}: erwartet eine Liste, zum Beispiel [1, 2]`);
        return v;
      }
      default:
        throw bad(`${L_}: dieses Feld ist nur zur Ansicht`);
    }
  }

  // Wert fürs Änderungsprotokoll: Geheimnisse nie im Klartext
  const auditValue = (f, v) => (f.secret || f.type === 'keys' ? '(Wert geändert)' : v);

  // ---- Kanäle: Schlüssel und Links ------------------------------------------------------------------------------
  function genKey(bytes = 32) { return crypto.randomBytes(bytes).toString('base64'); }

  // Schlüsselwahl beim Anlegen -> Base64 des Schlüssels ('' = unverschlüsselt)
  function keyFor({ mode, value }) {
    if (mode === 'random' || mode === 'aes256') return genKey(32);
    if (mode === 'aes128') return genKey(16);
    if (mode === 'default') return 'AQ==';
    if (mode === 'none') return '';
    if (mode === 'custom') {
      const b = toB64(value || '');
      const n = Buffer.from(b, 'base64').length;
      if (![1, 16, 32].includes(n)) throw bad('Schlüssel: erlaubt sind 16 oder 32 Byte (Base64) oder AQ==');
      return b;
    }
    throw bad('Unbekannte Schlüsselwahl');
  }

  function channelSetType() {
    try { return root.lookupType('meshtastic.ChannelSet'); } catch { /* noch nicht angelegt */ }
    const t = new pbl.Type('ChannelSet')
      .add(new pbl.Field('settings', 1, 'ChannelSettings', 'repeated'))
      .add(new pbl.Field('loraConfig', 2, 'Config.LoRaConfig'));
    root.lookup('meshtastic').add(t);
    t.resolveAll();
    return t;
  }
  const OBJ = { longs: Number, enums: String, bytes: String, defaults: false };
  const urlOf = (bytes) => 'https://meshtastic.org/e/#' + Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  function shareUrl(settingsList, lora) {
    const CS = channelSetType();
    const keep = {};
    for (const k of ['usePreset', 'modemPreset', 'region', 'bandwidth', 'spreadFactor', 'codingRate', 'frequencyOffset', 'channelNum', 'hopLimit']) if (lora && lora[k] != null) keep[k] = lora[k];
    keep.txEnabled = true;
    const msg = CS.fromObject({ settings: settingsList, loraConfig: keep });
    return urlOf(CS.encode(msg).finish());
  }

  function parseUrl(text) {
    const s = String(text || '').trim();
    const i = s.indexOf('#');
    if (!/^(https?:\/\/)?(www\.)?meshtastic\.org\/e\//i.test(s) || i < 0) throw bad('Das ist kein Meshtastic-Kanal-Link (erwartet: https://meshtastic.org/e/#…)');
    const CS = channelSetType();
    let bytes;
    try { bytes = Buffer.from(toB64(s.slice(i + 1)), 'base64'); } catch { throw bad('Der Link ist beschädigt (Base64).'); }
    let set;
    try { set = CS.toObject(CS.decode(bytes), OBJ); } catch { throw bad('Der Link ist beschädigt (kein gültiger Kanalsatz).'); }
    if (!set.settings?.length) throw bad('Der Link enthält keine Kanäle.');
    if (set.settings.length > MAX_CHANNELS) throw bad('Der Link enthält zu viele Kanäle.');
    return set;
  }

  // Einstellungen eines neuen Kanals prüfen und zusammensetzen
  function newChannelSettings({ name, keyMode, key, uplink, downlink, precision }) {
    const n = String(name ?? '').trim();
    if (!n) throw bad('Der Kanal braucht einen Namen.');
    if (Buffer.byteLength(n) > 11) throw bad('Der Kanalname darf höchstens 11 Byte lang sein.');
    if (/[\u0000-\u001f]/.test(n)) throw bad('Der Kanalname enthält Steuerzeichen.');
    const psk = keyFor({ mode: keyMode, value: key });
    const bits = Number.isInteger(Number(precision)) ? Number(precision) : 0;
    if (!PRECISION_OPTIONS.some((o) => o.v === bits)) throw bad('Ungültige Genauigkeit der Position.');
    const s = { name: n, uplinkEnabled: !!uplink, downlinkEnabled: !!downlink };
    if (psk) s.psk = psk;
    if (bits) s.moduleSettings = { positionPrecision: bits };
    return s;
  }

  function sectionKeys(core) {
    const keys = [...NODE_ORDER];
    const mods = Object.keys(core.moduleConfig).map((k) => `module.${k}`).filter((k) => SECTION_TYPES[k])
      .sort((a, b) => TITLES[a].localeCompare(TITLES[b], 'de'));
    return { node: keys, modules: mods };
  }

  return {
    SECTION_TYPES, TITLES, MAX_CHANNELS, descriptors, sectionMeta, uiValue, normCur, normNew, validate, auditValue, getPath, setPath,
    keyInfo, genKey, keyFor, shareUrl, parseUrl, newChannelSettings, sectionKeys, base, b64len, PRECISION_OPTIONS,
  };
}

module.exports = { createSettings, SECTION_TYPES, TITLES, MAX_CHANNELS };
