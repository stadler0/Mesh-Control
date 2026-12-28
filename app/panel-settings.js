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
  MEDIUM_TURBO: 'MediumTurbo', LITE_FAST: 'LiteFast', LITE_SLOW: 'LiteSlow', NARROW_FAST: 'NarrowFast', NARROW_SLOW: 'NarrowSlow', TINY_FAST: 'TinyFast', TINY_SLOW: 'TinySlow',
};
const precisionLabel = (bits) => {
  if (bits === 0) return 'Position nicht senden';
  if (bits >= 32) return 'Exakt';
  const m = 23905787.925 / 2 ** bits;
  return `${bits} Bit (Raster ca. ${m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 0 : 1).replace('.', ',') + ' km' : Math.round(m) + ' m'})`;
};
const PRECISION_OPTIONS = [0, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 24, 32].map((v) => ({ v, label: precisionLabel(v) }));

// Deutsche Bezeichnungen und Hilfen für alle Felder: [Bezeichnung, Hilfe (höchstens ein Satz, nur wo nicht eindeutig), Zusatz]
// Schlüssel: "<Abschnitt>.<Feldpfad>"; für Kanäle "channel.<Feldpfad>". Felder ohne Eintrag bekommen eine lesbare Bezeichnung aus dem Feldnamen.
// Quelle der Erklärungen: Beschreibungen in den Protobufs der Firmware (field_metadata) und die Meshtastic-Dokumentation.
const ROLE_LABELS = { CLIENT: 'Client', CLIENT_MUTE: 'Client stumm (leitet nichts weiter)', CLIENT_BASE: 'Client-Basis (Dach/Dachboden, bevorzugt Favoriten)', ROUTER_LATE: 'Router spät (leitet als Letzter weiter)',
  ROUTER: 'Router (nur Berg oder Turm)', ROUTER_CLIENT: 'Router-Client (veraltet)', REPEATER: 'Repeater (veraltet)', TRACKER: 'Tracker (Position zuerst)', SENSOR: 'Sensor (Messwerte zuerst)',
  TAK: 'TAK', CLIENT_HIDDEN: 'Client versteckt (sendet nur wenn nötig)', LOST_AND_FOUND: 'Lost and Found (meldet Standort zum Wiederfinden)', TAK_TRACKER: 'TAK-Tracker' };
const EVENT_LABELS = { NONE: 'Nichts', UP: 'Hoch', DOWN: 'Runter', LEFT: 'Links', RIGHT: 'Rechts', SELECT: 'Auswählen', BACK: 'Zurück', CANCEL: 'Abbrechen' };
const L = {
  // ---- Name ----
  'owner.longName': ['Langer Name', 'So heißt die Node in Listen und Karten anderer.', { type: 'string', maxBytes: 39 }],
  'owner.shortName': ['Kurzname', 'Bis zu 4 Zeichen. Steht auf den Displays anderer Nodes.', { type: 'string', maxBytes: 4 }],
  'owner.isLicensed': ['Lizenzierter Funkamateur', 'Nur für lizenzierte Funkamateure. Ändert nur das Kennzeichen, nicht die Verschlüsselung der Kanäle.', { type: 'bool', tier: 2 }],
  'owner.isUnmessagable': ['Nicht ansprechbar (keine Direktnachrichten)', 'Für Sensoren und Router, die keine Nachrichten lesen.', { type: 'bool' }],

  // ---- Gerät ----
  'config.device.role': ['Rolle', 'Bestimmt, wie die Node Pakete weiterleitet. Für fast alle Geräte richtig: Client, auf dem Dach Client-Basis.', { tier: 2, labels: ROLE_LABELS }],
  'config.device.rebroadcastMode': ['Weiterleiten', 'Welche fremden Pakete die Node weitergibt. Im Zweifel „Alles“.', { tier: 2,
    labels: { ALL: 'Alles', ALL_SKIP_DECODING: 'Alles, ohne Entschlüsseln (veraltet)', LOCAL_ONLY: 'Nur eigene Kanäle', KNOWN_ONLY: 'Nur eigene Kanäle und bekannte Nodes', NONE: 'Nichts', CORE_PORTNUMS_ONLY: 'Nur Kern-Dienste (Text, Position, Telemetrie …)' } }],
  'config.device.nodeInfoBroadcastSecs': ['Node-Info senden alle', 'Name und Schlüssel der Node für andere. Standard 3 Stunden, mindestens 1 Stunde.', { min: 3600, max: 604800, unit: 's' }],
  'config.device.tzdef': ['Zeitzone (POSIX)', 'Für die Uhr auf dem Display, z. B. CET-1CEST,M3.5.0,M10.5.0/3 für Mitteleuropa.', { maxBytes: 64 }],
  'config.device.ledHeartbeatDisabled': ['Blinkende Status-LED aus', 'Lade- und GPS-LEDs lassen sich nicht abschalten.'],
  'config.device.buzzerMode': ['Buzzer', null, { labels: { ALL_ENABLED: 'Alle Töne', DISABLED: 'Aus', NOTIFICATIONS_ONLY: 'Nur Benachrichtigungen', SYSTEM_ONLY: 'Nur Systemtöne', DIRECT_MSG_ONLY: 'Nur Direktnachrichten' } }],
  'config.device.doubleTapAsButtonPress': ['Doppeltippen wie Tastendruck', 'Braucht einen Beschleunigungssensor im Gerät.'],
  'config.device.disableTripleClick': ['Dreifachklick aus', 'Dreimal Drücken der Taste schaltet sonst das GPS ein oder aus.'],
  'config.device.serialEnabled': ['Serielle Konsole (alt)', 'Alter Platz dieser Einstellung, heute unter „Sicherheit“.', { tier: 2 }],
  'config.device.isManaged': ['Verwalteter Modus (alt)', 'ACHTUNG: Danach ignoriert die Node alle lokalen Änderungen, auch dieses Panel. Heute unter „Sicherheit“.'],
  'config.device.buttonGpio': ['Taster-Pin (GPIO)', 'Nur für Eigenbauten. Falsche Pins können die Node unbrauchbar machen.'],
  'config.device.buzzerGpio': ['Buzzer-Pin (GPIO)', 'Nur für Eigenbauten. Falsche Pins können die Node unbrauchbar machen.'],

  // ---- Position ----
  'config.position.gpsMode': ['GPS', null, { labels: { DISABLED: 'Aus', ENABLED: 'An', NOT_PRESENT: 'Nicht verbaut' } }],
  'config.position.positionBroadcastSecs': ['Position senden spätestens alle', 'Auch ohne Bewegung sendet die Node nach dieser Zeit ihre Position.', { min: 32, max: 604800, unit: 's' }],
  'config.position.positionBroadcastSmartEnabled': ['Smart: bei Bewegung öfter senden', 'Sendet zusätzlich, sobald sich die Node um die eingestellte Strecke bewegt hat.'],
  'config.position.broadcastSmartMinimumDistance': ['Smart: ab einer Bewegung von', null, { unit: 'm' }],
  'config.position.broadcastSmartMinimumIntervalSecs': ['Smart: frühestens nach', null, { unit: 's' }],
  'config.position.fixedPosition': ['Feste Position aktiv', 'Besser über „Feste Position“ unten, das setzt auch die Koordinaten.', { tier: 2 }],
  'config.position.gpsUpdateInterval': ['GPS abfragen alle', 'Längere Abstände sparen Strom.', { unit: 's' }],
  'config.position.gpsEnabled': ['GPS an (veraltet)', 'Alte Einstellung, ersetzt durch „GPS“ oben.'],
  'config.position.gpsAttemptTime': ['GPS-Suchdauer (veraltet)', null, { unit: 's' }],
  'config.position.positionFlags': ['Zusatzangaben in Positionen (Bitmaske)', 'Höhe, Genauigkeit (DOP), Satelliten, Zeitstempel, Richtung und Geschwindigkeit; die App stellt das bequemer ein.'],
  'config.position.rxGpio': ['GPS RX-Pin (GPIO)', 'Nur für Eigenbauten.'], 'config.position.txGpio': ['GPS TX-Pin (GPIO)', 'Nur für Eigenbauten.'],
  'config.position.gpsEnGpio': ['GPS Enable-Pin (GPIO)', 'Nur für Eigenbauten.'],

  // ---- Energie ----
  'config.power.isPowerSaving': ['Energiesparmodus', 'ACHTUNG: Die Node schläft so viel wie möglich und ist dann per WLAN und App oft nicht erreichbar.'],
  'config.power.onBatteryShutdownAfterSecs': ['Ohne Netzteil abschalten nach', '0 = nie; Werte unter 30 s gelten als 30 s.', { unit: 's' }],
  'config.power.waitBluetoothSecs': ['Nach Bluetooth-Trennung wach bleiben', null, { unit: 's' }],
  'config.power.sdsSecs': ['Tiefschlaf (Super Deep Sleep) nach', 'ACHTUNG: Im Tiefschlaf ist die Node weder per WLAN noch per Funk erreichbar.', { unit: 's' }],
  'config.power.lsSecs': ['Leichtschlaf (Light Sleep) nach', 'ACHTUNG: Kann die WLAN-Verbindung unterbrechen.', { unit: 's' }],
  'config.power.minWakeSecs': ['Mindest-Wachzeit nach dem Aufwachen', null, { unit: 's' }],
  'config.power.adcMultiplierOverride': ['Korrekturfaktor der Akkumessung (ADC)', 'Nur nötig, wenn die angezeigte Akkuspannung falsch ist. 0 = Standard des Geräts.'],
  'config.power.deviceBatteryInaAddress': ['I²C-Adresse des INA-Strommessers', 'Wenn die Akkuspannung von einem INA-Sensor kommt. 0 = keiner.'],
  'config.power.powermonEnables': ['Strommessung für Entwickler (Powermon)', 'Bitmaske, nur für die Fehlersuche.'],

  // ---- Display ----
  'config.display.screenOnSecs': ['Bildschirm an für', 'Nach Tastendruck oder neuer Nachricht. 0 = Standard.', { unit: 's' }],
  'config.display.units': ['Einheiten', null, { labels: { METRIC: 'Metrisch', IMPERIAL: 'Imperial' } }],
  'config.display.flipScreen': ['Bild um 180° drehen'],
  'config.display.use_12hClock': ['12-Stunden-Uhr'],
  'config.display.autoScreenCarouselSecs': ['Seiten automatisch wechseln alle', '0 = nicht automatisch wechseln.', { unit: 's' }],
  'config.display.wakeOnTapOrMotion': ['Bei Tippen oder Bewegung einschalten', 'Braucht einen Beschleunigungssensor im Gerät.'],
  'config.display.useLongNodeName': ['Lange Namen anzeigen'],
  'config.display.enableMessageBubbles': ['Nachrichten als Sprechblasen'],
  'config.display.headingBold': ['Überschriften fett'],
  'config.display.oled': ['Display-Typ', 'Nur ändern, wenn das Display falsch oder gar nicht anzeigt.', { labels: { OLED_AUTO: 'Automatisch erkennen' } }],
  'config.display.displaymode': ['Bildschirm-Aufbau', null, { labels: { DEFAULT: 'Standard (128×64)', TWOCOLOR: 'Für zweifarbige Displays', INVERTED: 'Zweifarbig, Kopfzeile invertiert', COLOR: 'Farbdisplay (TFT)' } }],
  'config.display.compassOrientation': ['Ausrichtung des Kompass-Chips', 'Nur ändern, wenn der Kompass falsch anzeigt.',
    { labels: { DEGREES_0: '0°', DEGREES_90: '90°', DEGREES_180: '180°', DEGREES_270: '270°', DEGREES_0_INVERTED: '0° gespiegelt', DEGREES_90_INVERTED: '90° gespiegelt', DEGREES_180_INVERTED: '180° gespiegelt', DEGREES_270_INVERTED: '270° gespiegelt' } }],
  'config.display.compassNorthTop': ['Kompass: Norden immer oben (veraltet)'],
  'config.display.gpsFormat': ['Koordinatenformat (veraltet)'],

  // ---- Netzwerk ----
  'config.network.wifiEnabled': ['WLAN aktiv', 'ACHTUNG: Ohne WLAN erreicht das Panel die Node nicht mehr.'],
  'config.network.wifiSsid': ['WLAN-Name (SSID)', 'ACHTUNG: Falsche WLAN-Daten trennen die Node dauerhaft vom Netz. Rückweg nur per USB oder Bluetooth.', { maxBytes: 32 }],
  'config.network.wifiPsk': ['WLAN-Passwort', 'Wird nie angezeigt. Leer lassen = unverändert.', { maxBytes: 63 }],
  'config.network.addressMode': ['Adressvergabe', 'Bei fester IP müssen IP, Gateway und Subnetz stimmen, sonst ist die Node nicht mehr erreichbar.', { labels: { DHCP: 'Automatisch (DHCP)', STATIC: 'Feste IP-Adresse' } }],
  'config.network.ipv4Config.ip': ['Feste IP-Adresse', 'Format 192.168.1.50'],
  'config.network.ipv4Config.gateway': ['Gateway'], 'config.network.ipv4Config.subnet': ['Subnetzmaske', 'Zum Beispiel 255.255.255.0'], 'config.network.ipv4Config.dns': ['DNS-Server'],
  'config.network.ethEnabled': ['Ethernet aktiv', 'Nur bei Geräten mit Netzwerkbuchse.'],
  'config.network.ntpServer': ['Zeitserver (NTP)', 'Leer = meshtastic.pool.ntp.org.', { maxBytes: 32 }],
  'config.network.rsyslogServer': ['Syslog-Server', 'Adresse:Port für das Log der Node, z. B. die Adresse von Mesh Control mit Port 5514 (Status › Geräte-Log).', { maxBytes: 32 }],
  'config.network.enabledProtocols': ['Pakete per UDP ins lokale Netz', '0 = aus, 1 = an: Nodes im selben LAN tauschen Pakete auch ohne Funk aus.'],
  'config.network.ipv6Enabled': ['IPv6'],

  // ---- Bluetooth ----
  'config.bluetooth.enabled': ['Bluetooth aktiv', 'Aus: Die Handy-App kann sich nur noch per USB oder WLAN verbinden.'],
  'config.bluetooth.mode': ['Kopplungsmodus', null, { labels: { RANDOM_PIN: 'Zufälliger PIN (steht auf dem Display)', FIXED_PIN: 'Fester PIN', NO_PIN: 'Ohne PIN' } }],
  'config.bluetooth.fixedPin': ['Fester PIN', 'Sechsstellig, wird nie angezeigt. Leer lassen = unverändert.', { min: 100000, max: 999999 }],

  // ---- Sicherheit ----
  'config.security.publicKey': ['Öffentlicher Schlüssel', 'Wird aus dem privaten Schlüssel berechnet; andere Nodes nutzen ihn für verschlüsselte Direktnachrichten.'],
  'config.security.privateKey': ['Privater Schlüssel (Identität)', 'Wird nie angezeigt. Neuer Schlüssel = neue Identität: Andere Nodes können dir erst wieder verschlüsselt schreiben, wenn sie deine neue Node-Info haben.'],
  'config.security.adminKey': ['Admin-Schlüssel (bis zu 3)', 'Öffentliche Schlüssel der Nodes, die diese Node aus der Ferne verwalten dürfen. Leer lassen = unverändert.'],
  'config.security.isManaged': ['Verwalteter Modus (Managed)', 'ACHTUNG: Danach ignoriert die Node alle lokalen Änderungen, auch dieses Panel; nur noch per Admin-Schlüssel änderbar.'],
  'config.security.packetSignaturePolicy': ['Signierte Pakete (Firmware 2.8)', 'Wie streng die Node Pakete ohne gültige Signatur behandelt. Im Zweifel „Kompatibel“.',
    { labels: { PACKET_SIGNATURE_POLICY_COMPATIBLE: 'Kompatibel: unsignierte Pakete annehmen', PACKET_SIGNATURE_POLICY_BALANCED: 'Ausgewogen: Signatur bevorzugen', PACKET_SIGNATURE_POLICY_STRICT: 'Streng: nur signierte Pakete (ältere Nodes fallen raus)' } }],
  'config.security.serialEnabled': ['Serielle Konsole', 'Muss an sein, wenn Mesh Control oder ein anderes Programm die Node per USB nutzt; aus trennt eine USB-Verbindung.', { tier: 2 }],
  'config.security.debugLogApiEnabled': ['Debug-Log über die Verbindung', 'Nur zur Fehlersuche; für dauerhaftes Mitlesen besser den Syslog-Server unter „WLAN und Netzwerk“.'],
  'config.security.adminChannelEnabled': ['Alter Admin-Kanal (Legacy)', 'Erlaubt Fernwartung über einen Kanal namens „admin“. Nur für alte Setups.'],

  // ---- Funk ----
  'config.lora.region': ['Region', 'Muss zum Land passen, in dem die Node funkt (z. B. EU_868 in Europa, US in Nordamerika); eine falsche Region kann gegen Funkvorschriften verstoßen.', { tier: 2, labels: { UNSET: 'Nicht gesetzt', EU_868: 'EU 868 MHz', EU_433: 'EU 433 MHz' } }],
  'config.lora.modemPreset': ['Preset', 'Alle Nodes im Netz brauchen dasselbe Preset, sonst hören sie sich nicht.', { tier: 2, labels: PRESET_LABEL }],
  'config.lora.hopLimit': ['Hop-Limit', 'Wie oft eigene Pakete höchstens weitergeleitet werden. 3 ist üblich.', { min: 1, max: 7, tier: 2 }],
  'config.lora.txEnabled': ['Senden erlaubt', 'Aus = die Node hört nur noch zu, z. B. beim Antennenwechsel.', { tier: 2 }],
  'config.lora.txPower': ['Sendeleistung', '0 = höchste in der Region erlaubte Leistung; das passt für fast alle Geräte.', { min: 0, max: 30, unit: 'dBm', tier: 2 }],
  'config.lora.ignoreMqtt': ['MQTT-Pakete ignorieren', 'Verwirft Funkpakete, die unterwegs über MQTT (Internet) gelaufen sind.', { tier: 2 }],
  'config.lora.configOkToMqtt': ['Weitergabe an MQTT erlauben', 'Erlaubt anderen Nodes, deine Pakete ins Internet (MQTT) weiterzugeben.', { tier: 2 }],
  'config.lora.sx126xRxBoostedGain': ['Empfangs-Boost (SX126x)', 'Etwas bessere Empfindlichkeit bei SX126x-Funkchips, braucht etwas mehr Strom.', { tier: 2 }],
  'config.lora.usePreset': ['Preset verwenden', 'Aus = Bandbreite, Spreizfaktor und Coding Rate werden von Hand gesetzt.'],
  'config.lora.bandwidth': ['Bandbreite', null, { unit: 'kHz' }],
  'config.lora.spreadFactor': ['Spreizfaktor (SF)', 'Höher = mehr Reichweite, aber längere Sendezeit.', { min: 5, max: 12 }],
  'config.lora.codingRate': ['Coding Rate (4/x)', 'Nenner der Fehlerkorrektur, z. B. 5 für 4/5; höher = robuster, aber längere Pakete.'],
  'config.lora.frequencyOffset': ['Frequenzkorrektur', 'Gleicht einen ungenauen Quarz aus. Normal 0.', { unit: 'Hz' }],
  'config.lora.channelNum': ['Frequenz-Slot', '0 = aus dem Namen des Hauptkanals berechnet; alle Nodes im Netz brauchen denselben Slot.'],
  'config.lora.overrideDutyCycle': ['Duty-Cycle-Grenze aufheben', 'ACHTUNG: In vielen Regionen (z. B. EU 868) ist die Sendezeit gesetzlich begrenzt. Das Aufheben kann gegen Funkvorschriften verstoßen.'],
  'config.lora.overrideFrequency': ['Frequenz überschreiben', 'ACHTUNG: Falsche Frequenzen können gegen Funkvorschriften verstoßen und trennen die Node vom Netz.', { unit: 'MHz' }],
  'config.lora.paFanDisabled': ['Lüfter des Sendeverstärkers aus', 'Nur bei Geräten mit Lüfter.'],
  'config.lora.ignoreIncoming': ['Pakete dieser Nodes ignorieren', 'Liste von Node-Nummern als JSON, z. B. [123456789].'],
  'config.lora.femLnaMode': ['Empfangsverstärker (LNA)', 'Nur bei Funkmodulen mit eigenem Front-End.', { labels: { DISABLED: 'Aus', ENABLED: 'An', NOT_PRESENT: 'Nicht verbaut' } }],
  'config.lora.serialHalOnly': ['Funk nur über serielle HAL', 'Nur für Spezial-Hardware.'],

  // ---- MQTT ----
  'module.mqtt.enabled': ['MQTT aktiv', 'Die Node verbindet sich über WLAN mit einem MQTT-Server und tauscht dort Pakete aus.'],
  'module.mqtt.address': ['Server-Adresse', 'Leer = öffentlicher Server mqtt.meshtastic.org.', { maxBytes: 63 }],
  'module.mqtt.username': ['Benutzername', null, { maxBytes: 63 }],
  'module.mqtt.password': ['Passwort', 'Wird nie angezeigt. Leer lassen = unverändert.', { maxBytes: 63 }],
  'module.mqtt.root': ['Root-Thema', 'Leer = msh.', { maxBytes: 31 }],
  'module.mqtt.encryptionEnabled': ['Pakete verschlüsselt senden', 'Aus = lesbar für alle, die Zugang zum Server haben.'],
  'module.mqtt.tlsEnabled': ['TLS verwenden'],
  'module.mqtt.jsonEnabled': ['JSON-Ausgabe (veraltet)', 'Schickt zusätzlich lesbare JSON-Nachrichten; seit Firmware 2.8 nicht mehr empfohlen.'],
  'module.mqtt.proxyToClientEnabled': ['Über das Handy verbinden (Client-Proxy)', 'Die Node nutzt die Internetverbindung der verbundenen App statt eigenem WLAN.'],
  'module.mqtt.mapReportingEnabled': ['Auf der öffentlichen Karte melden', 'Sendet regelmäßig unverschlüsselt Name, ungefähre Position, Hardware, Rolle und Funkeinstellungen an den MQTT-Server.'],
  'module.mqtt.mapReportSettings.publishIntervalSecs': ['Karten-Meldung alle', 'Mindestens 1 Stunde.', { unit: 's' }],
  'module.mqtt.mapReportSettings.positionPrecision': ['Genauigkeit der Position auf der Karte (Bit)', 'Zum Beispiel 14 ≈ 1,5 km, 16 ≈ 360 m.'],
  'module.mqtt.mapReportSettings.shouldReportLocation': ['Zustimmung zur Karten-Meldung', 'Ohne diese Zustimmung sendet die Node keine Karten-Meldung.'],

  // ---- Telemetrie ----
  'module.telemetry.deviceTelemetryEnabled': ['Gerätedaten ins Netz senden', 'Akku, Spannung, Auslastung. Aus = nur an die verbundene App; seit Firmware 2.8 standardmäßig aus.'],
  'module.telemetry.deviceUpdateInterval': ['Gerätedaten senden alle', null, { min: 900, max: 604800, unit: 's' }],
  'module.telemetry.environmentMeasurementEnabled': ['Umweltdaten messen', 'Temperatur, Luftfeuchte, Luftdruck usw., braucht einen Sensor.'],
  'module.telemetry.environmentUpdateInterval': ['Umweltdaten senden alle', null, { min: 900, max: 604800, unit: 's' }],
  'module.telemetry.environmentScreenEnabled': ['Umweltdaten auf dem Display'],
  'module.telemetry.environmentDisplayFahrenheit': ['Temperatur in Fahrenheit'],
  'module.telemetry.powerMeasurementEnabled': ['Strom und Spannung messen', 'Braucht einen Strommesser wie INA219 oder INA260.'],
  'module.telemetry.powerUpdateInterval': ['Strom und Spannung senden alle', null, { unit: 's' }],
  'module.telemetry.powerScreenEnabled': ['Strom und Spannung auf dem Display'],
  'module.telemetry.airQualityEnabled': ['Luftqualität messen', 'Braucht einen Feinstaub- oder Gassensor.'],
  'module.telemetry.airQualityInterval': ['Luftqualität senden alle', null, { unit: 's' }],
  'module.telemetry.airQualityScreenEnabled': ['Luftqualität auf dem Display'],
  'module.telemetry.healthMeasurementEnabled': ['Gesundheitsdaten messen', 'Puls und Sauerstoffsättigung, braucht einen passenden Sensor.'],
  'module.telemetry.healthUpdateInterval': ['Gesundheitsdaten senden alle', null, { unit: 's' }],
  'module.telemetry.healthScreenEnabled': ['Gesundheitsdaten auf dem Display'],

  // ---- Nachbar-Info ----
  'module.neighborInfo.enabled': ['Aktiv', 'Meldet regelmäßig, welche Nodes direkt gehört werden; daraus entsteht der Netzwerk-Graph.'],
  'module.neighborInfo.updateInterval': ['Senden alle', 'Mindestens 4 Stunden.', { min: 14400, max: 604800, unit: 's' }],
  'module.neighborInfo.transmitOverLora': ['Auch über Funk senden', 'Aus = nur an MQTT und die verbundene App; nicht auf Kanälen mit Standardschlüssel.'],

  // ---- Store & Forward ----
  'module.storeForward.enabled': ['Aktiv'],
  'module.storeForward.isServer': ['Als Server arbeiten', 'Speichert Nachrichten für andere; braucht ein ESP32-Gerät mit PSRAM.'],
  'module.storeForward.heartbeat': ['Heartbeat senden', 'Der Server meldet sich regelmäßig, damit andere ihn finden.'],
  'module.storeForward.records': ['Höchstens gespeicherte Nachrichten', '0 = drei Viertel des freien PSRAM.'],
  'module.storeForward.historyReturnMax': ['Höchstens zurückschicken je Abruf', '0 = 25 Nachrichten.'],
  'module.storeForward.historyReturnWindow': ['Zeitraum der Rückgabe', '0 = 240 Minuten.', { unit: 'min' }],

  // ---- Reichweitentest ----
  'module.rangeTest.enabled': ['Aktiv', 'Muss auf beiden Nodes an sein, die den Test machen.'],
  'module.rangeTest.sender': ['Testnachricht senden alle', '0 = nur empfangen; im Dauerbetrieb aus lassen, weil es den Kanal belegt.', { unit: 's' }],
  'module.rangeTest.save': ['Ergebnisse als CSV speichern', 'Nur ESP32-Geräte mit Webserver.'],
  'module.rangeTest.clearOnReboot': ['Beim Neustart löschen'],

  // ---- Statusmeldung, Beacon, Verkehrssteuerung, TAK (Firmware 2.7/2.8) ----
  'module.statusmessage.nodeStatus': ['Statusmeldung', 'Kurzer Text, den andere bei deiner Node sehen, z. B. „Bin bis Sonntag unterwegs“.', { maxBytes: 80 }],
  'module.trafficManagement.positionMinIntervalSecs': ['Positionen derselben Node frühestens alle', 'Schnellere Positionen werden nicht weitergeleitet. 0 = aus.', { unit: 's' }],
  'module.trafficManagement.nodeinfoDirectResponseMaxHops': ['Node-Infos aus dem Speicher beantworten bis', 'Hops entfernt; bei Routern höchstens 3, andere Rollen nur direkte Nachbarn.', { min: 0, max: 3 }],
  'module.trafficManagement.rateLimitWindowSecs': ['Zeitfenster der Paketgrenze', null, { unit: 's' }],
  'module.trafficManagement.rateLimitMaxPackets': ['Höchstens Pakete je Node und Zeitfenster', 'Mehr leitet die Node von dieser Node nicht weiter. 0 = aus.', { min: 0, max: 60 }],
  'module.trafficManagement.unknownPacketThreshold': ['Unlesbare Pakete je Node (5 Min.)', 'Danach werden Pakete dieser Node verworfen. 0 = aus.', { min: 0, max: 60 }],
  'module.meshBeacon.flags': ['Funktionen (Bitmaske)', '1 = Beacons empfangen, 2 = Beacons senden.'],
  'module.meshBeacon.broadcastMessage': ['Text des Beacons', 'Bis zu 60 Byte, z. B. ein Hinweis auf euer Netz.', { maxBytes: 60 }],
  'module.meshBeacon.broadcastIntervalSecs': ['Beacon senden alle', 'Mindestens 1 Stunde.', { unit: 's' }],
  'module.meshBeacon.broadcastOfferRegion': ['Angebotene Region', null, { labels: { UNSET: 'Nicht gesetzt', EU_868: 'EU 868 MHz', EU_433: 'EU 433 MHz' } }],
  'module.meshBeacon.broadcastOfferPreset': ['Angebotenes Preset', null, { labels: PRESET_LABEL }],
  'module.meshBeacon.broadcastOfferFrequencySlot': ['Angebotener Frequenz-Slot'],
  'module.meshBeacon.broadcastOfferChannel.name': ['Angebotener Kanal: Name', null, { maxBytes: 11 }],
  'module.meshBeacon.broadcastOfferChannel.psk': ['Angebotener Kanal: Schlüssel', 'Wird nie angezeigt. Leer lassen = unverändert.'],
  'module.meshBeacon.broadcastOfferChannel.channelNum': ['Angebotener Kanal: Frequenz-Slot'],
  'module.meshBeacon.broadcastOfferChannel.id': ['Angebotener Kanal: ID'],
  'module.meshBeacon.broadcastOfferChannel.uplinkEnabled': ['Angebotener Kanal: an MQTT senden'],
  'module.meshBeacon.broadcastOfferChannel.downlinkEnabled': ['Angebotener Kanal: von MQTT empfangen'],
  'module.meshBeacon.broadcastOfferChannel.moduleSettings.positionPrecision': ['Angebotener Kanal: Genauigkeit der Position (Bit)'],
  'module.meshBeacon.broadcastOfferChannel.moduleSettings.isMuted': ['Angebotener Kanal: stumm'],
  'module.meshBeacon.broadcastOfferChannel.useAead': ['Angebotener Kanal: AEAD-Verschlüsselung'],
  'module.meshBeacon.broadcastTargets': ['Ziele des Beacons', 'Liste als JSON (Preset, Kanal, Frequenz-Slot je Ziel); leer = auf dem eigenen Kanal.'],
  'module.tak.team': ['Team-Farbe', null, { labels: { Unspecifed_Color: 'Keine', White: 'Weiß', Yellow: 'Gelb', Orange: 'Orange', Magenta: 'Magenta', Red: 'Rot', Maroon: 'Kastanienbraun', Purple: 'Lila',
    Dark_Blue: 'Dunkelblau', Blue: 'Blau', Cyan: 'Cyan', Teal: 'Petrol', Green: 'Grün', Dark_Green: 'Dunkelgrün', Brown: 'Braun' } }],
  'module.tak.role': ['Rolle im Team', null, { labels: { Unspecifed: 'Keine', TeamMember: 'Teammitglied', TeamLead: 'Teamleitung', HQ: 'Leitstelle (HQ)', Sniper: 'Scharfschütze', Medic: 'Sanitäter',
    ForwardObserver: 'Vorgeschobener Beobachter', RTO: 'Funker (RTO)', K9: 'Hundeführer (K9)' } }],

  // ---- Seriell ----
  'module.serial.enabled': ['Aktiv', 'Tauscht Nachrichten oder Daten über eine serielle Schnittstelle mit einem angeschlossenen Gerät aus.'],
  'module.serial.mode': ['Modus', null, { labels: { DEFAULT: 'Standard', SIMPLE: 'Einfach (Rohtext)', PROTO: 'Protobuf', TEXTMSG: 'Textnachrichten', NMEA: 'NMEA (Positionen)', CALTOPO: 'CalTopo',
    WS85: 'Wetterstation WS85', VE_DIRECT: 'Victron VE.Direct', MS_CONFIG: 'MS-Konfiguration', LOG: 'Log', LOGTEXT: 'Log (Text)', MODBUS: 'Modbus' } }],
  'module.serial.baud': ['Baudrate', null, { labels: { BAUD_DEFAULT: 'Standard' } }],
  'module.serial.rxd': ['RX-Pin (GPIO)'], 'module.serial.txd': ['TX-Pin (GPIO)'],
  'module.serial.echo': ['Echo', 'Schickt eigene gesendete Pakete auch an die serielle Schnittstelle zurück.'],
  'module.serial.timeout': ['Wartezeit bis zum Senden', 'So lange wartet die Node auf weitere Zeichen. 0 = 250 ms.', { unit: 'ms' }],
  'module.serial.overrideConsoleSerialPort': ['Konsolen-Port verwenden', 'Nutzt die Schnittstelle der USB-Konsole statt eigener Pins.'],

  // ---- Externe Benachrichtigung ----
  'module.externalNotification.enabled': ['Aktiv', 'Schaltet LED, Buzzer oder Vibrationsmotor bei neuen Nachrichten.'],
  'module.externalNotification.alertMessage': ['Bei Nachricht: LED/Ausgang'], 'module.externalNotification.alertMessageBuzzer': ['Bei Nachricht: Buzzer'],
  'module.externalNotification.alertMessageVibra': ['Bei Nachricht: Vibration'],
  'module.externalNotification.alertBell': ['Bei Klingelzeichen: LED/Ausgang', 'Klingelzeichen = Nachricht mit Glockenzeichen (BEL), z. B. vom Erkennungssensor.'],
  'module.externalNotification.alertBellBuzzer': ['Bei Klingelzeichen: Buzzer'], 'module.externalNotification.alertBellVibra': ['Bei Klingelzeichen: Vibration'],
  'module.externalNotification.outputMs': ['Dauer des Signals', null, { unit: 'ms' }],
  'module.externalNotification.nagTimeout': ['Wiederholen für', 'So lange wiederholt sich das Signal, bis die Taste gedrückt wird.', { unit: 's' }],
  'module.externalNotification.usePwm': ['Buzzer per PWM (Melodien)', 'Für passive Buzzer; nutzt den Buzzer-Pin aus „Gerät“ statt der Pins unten.'],
  'module.externalNotification.useI2sAsBuzzer': ['Lautsprecher (I²S) als Buzzer', 'Für Geräte mit Lautsprecher wie T-Deck oder T-Watch S3.'],
  'module.externalNotification.output': ['Ausgang LED (GPIO)', '0 = Standard-Pin des Geräts.'],
  'module.externalNotification.outputBuzzer': ['Ausgang Buzzer (GPIO)'], 'module.externalNotification.outputVibra': ['Ausgang Vibration (GPIO)'],
  'module.externalNotification.active': ['Ausgang schaltet auf High', 'Aus = der Ausgang schaltet auf Low.'],

  // ---- Vorgefertigte Nachrichten ----
  'module.cannedMessage.sendBell': ['Klingelzeichen mitsenden', 'Löst beim Empfänger „Externe Benachrichtigung“ aus.'],
  'module.cannedMessage.rotary1Enabled': ['Drehgeber aktiv'], 'module.cannedMessage.updown1Enabled': ['Auf/Ab/Auswahl-Taster aktiv'],
  'module.cannedMessage.inputbrokerPinA': ['Drehgeber Pin A (GPIO)'], 'module.cannedMessage.inputbrokerPinB': ['Drehgeber Pin B (GPIO)'],
  'module.cannedMessage.inputbrokerPinPress': ['Drehgeber Taster (GPIO)'],
  'module.cannedMessage.inputbrokerEventCw': ['Drehen im Uhrzeigersinn', null, { labels: EVENT_LABELS }],
  'module.cannedMessage.inputbrokerEventCcw': ['Drehen gegen den Uhrzeigersinn', null, { labels: EVENT_LABELS }],
  'module.cannedMessage.inputbrokerEventPress': ['Drücken', null, { labels: EVENT_LABELS }],
  'module.cannedMessage.enabled': ['Aktiv (veraltet)'], 'module.cannedMessage.allowInputSource': ['Eingabegerät (veraltet)'],

  // ---- Audio ----
  'module.audio.codec2Enabled': ['Sprachübertragung (Codec2)', 'Experimentell, nur ESP32 mit I²S-Audio.'],
  'module.audio.pttPin': ['Sprechtaste (PTT, GPIO)', '0 = GPIO 39.'],
  'module.audio.bitrate': ['Bitrate', 'Niedriger = weniger Funkzeit, aber schlechtere Sprachqualität.', { labels: { CODEC2_DEFAULT: 'Standard' } }],
  'module.audio.i2sWs': ['I²S Word-Select-Pin'], 'module.audio.i2sSd': ['I²S Daten-Eingang'], 'module.audio.i2sDin': ['I²S Daten-Ausgang'], 'module.audio.i2sSck': ['I²S Takt-Pin'],

  // ---- Remote-Hardware ----
  'module.remoteHardware.enabled': ['Aktiv', 'Andere Nodes dürfen freigegebene Pins dieser Node lesen und schalten.'],
  'module.remoteHardware.availablePins': ['Freigegebene Pins', 'Liste als JSON.'],
  'module.remoteHardware.allowUndefinedPinAccess': ['Auch nicht freigegebene Pins erlauben', 'ACHTUNG: Dann darf jeder mit Zugriff beliebige Pins schalten.'],

  // ---- Umgebungslicht ----
  'module.ambientLighting.ledState': ['LED an'], 'module.ambientLighting.current': ['Helligkeit (LED-Strom)', null, { min: 0, max: 31 }],
  'module.ambientLighting.red': ['Rot', null, { min: 0, max: 255 }], 'module.ambientLighting.green': ['Grün', null, { min: 0, max: 255 }], 'module.ambientLighting.blue': ['Blau', null, { min: 0, max: 255 }],

  // ---- Erkennungssensor ----
  'module.detectionSensor.enabled': ['Aktiv', 'Auch auf den Nodes einschalten, die die Meldungen empfangen sollen.'],
  'module.detectionSensor.name': ['Name des Sensors', 'Steht in der Meldung, z. B. „Tür“.', { maxBytes: 19 }],
  'module.detectionSensor.monitorPin': ['Sensor-Pin (GPIO)', '0 = Modul aus.'],
  'module.detectionSensor.detectionTriggerType': ['Auslösen bei', null, { labels: { LOGIC_LOW: 'Low-Pegel', LOGIC_HIGH: 'High-Pegel', FALLING_EDGE: 'Fallende Flanke', RISING_EDGE: 'Steigende Flanke',
    EITHER_EDGE_ACTIVE_LOW: 'Jede Flanke (aktiv Low)', EITHER_EDGE_ACTIVE_HIGH: 'Jede Flanke (aktiv High)' } }],
  'module.detectionSensor.usePullup': ['Interner Pull-up-Widerstand'],
  'module.detectionSensor.minimumBroadcastSecs': ['Frühestens wieder melden nach', null, { unit: 's' }],
  'module.detectionSensor.stateBroadcastSecs': ['Zustand regelmäßig melden alle', '0 = nur wenn etwas erkannt wird.', { unit: 's' }],
  'module.detectionSensor.sendBell': ['Klingelzeichen mitsenden', 'Löst beim Empfänger „Externe Benachrichtigung“ aus.'],

  // ---- Paxcounter ----
  'module.paxcounter.enabled': ['Aktiv', 'Zählt WLAN- und Bluetooth-Geräte in der Nähe; WLAN und Bluetooth der Node müssen dafür aus sein.'],
  'module.paxcounter.paxcounterUpdateInterval': ['Ergebnis senden alle', null, { unit: 's' }],
  'module.paxcounter.wifiThreshold': ['WLAN: nur Geräte stärker als', 'Zum Beispiel -80.', { unit: 'dBm' }],
  'module.paxcounter.bleThreshold': ['Bluetooth: nur Geräte stärker als', 'Zum Beispiel -80.', { unit: 'dBm' }],

  // ---- Kanäle ----
  'channel.settings.name': ['Name', 'Der Name ist Teil der Kanal-Kennung. Wer ihn ändert, hört Nodes mit dem alten Namen nicht mehr.', { maxBytes: 11, tier: 2 }],
  'channel.settings.psk': ['Schlüssel', 'Wird nie angezeigt, leer lassen = unverändert. Wer ihn ändert, hört Nodes mit dem alten Schlüssel nicht mehr.', { tier: 2 }],
  'channel.settings.uplinkEnabled': ['An MQTT senden (Uplink)', 'Pakete dieses Kanals gehen an den MQTT-Server, wenn MQTT aktiv ist.'],
  'channel.settings.downlinkEnabled': ['Von MQTT empfangen (Downlink)', 'Pakete vom MQTT-Server werden auf diesem Kanal ins Funknetz gesendet.'],
  'channel.settings.moduleSettings.positionPrecision': ['Genauigkeit der Position', 'Bestimmt, wie genau andere deinen Standort sehen. Gröbere Werte schützen deine Privatsphäre.', { type: 'enum', numeric: true, options: PRECISION_OPTIONS }],
  'channel.settings.moduleSettings.isMuted': ['Stumm (keine Benachrichtigung)', 'Gilt für Geräte mit Display oder Buzzer.'],
  'channel.settings.channelNum': ['Frequenz-Slot (veraltet)', 'Heute unter „Funk (LoRa)“. 0 = aus dem Namen berechnet.', { tier: 2 }],
  'channel.settings.id': ['Kanal-ID', null, { tier: 2 }],
  'channel.settings.useAead': ['AEAD-Verschlüsselung', 'Neueres Verschlüsselungsverfahren; alle Nodes im Kanal brauchen dieselbe Einstellung.', { tier: 2 }],
};

// Hauptfelder je Abschnitt in dieser Reihenfolge; alle übrigen stehen unter „Weitere Einstellungen“ (aufklappbar).
// Abschnitte ohne Eintrag zeigen alle Felder direkt (kleine Module).
const MAIN = {
  owner: ['longName', 'shortName', 'isUnmessagable', 'isLicensed'],
  'config.device': ['role', 'rebroadcastMode', 'nodeInfoBroadcastSecs', 'tzdef'],
  'config.position': ['gpsMode', 'positionBroadcastSecs', 'positionBroadcastSmartEnabled', 'broadcastSmartMinimumDistance', 'broadcastSmartMinimumIntervalSecs'],
  'config.display': ['screenOnSecs', 'units', 'flipScreen', 'use_12hClock', 'autoScreenCarouselSecs', 'wakeOnTapOrMotion'],
  'config.power': ['isPowerSaving', 'onBatteryShutdownAfterSecs'],
  'config.network': ['wifiEnabled', 'wifiSsid', 'wifiPsk', 'addressMode', 'ipv4Config.ip', 'ipv4Config.gateway', 'ipv4Config.subnet', 'ipv4Config.dns', 'ethEnabled', 'rsyslogServer'],
  'config.bluetooth': ['enabled', 'mode', 'fixedPin'],
  'config.security': ['publicKey', 'privateKey', 'adminKey', 'isManaged', 'packetSignaturePolicy'],
  'config.lora': ['region', 'modemPreset', 'hopLimit', 'txEnabled', 'txPower', 'ignoreMqtt', 'configOkToMqtt'],
  'module.telemetry': ['deviceTelemetryEnabled', 'deviceUpdateInterval', 'environmentMeasurementEnabled', 'environmentUpdateInterval', 'powerMeasurementEnabled', 'powerUpdateInterval', 'airQualityEnabled', 'airQualityInterval'],
  'module.neighborInfo': ['enabled', 'updateInterval', 'transmitOverLora'],
  'module.mqtt': ['enabled', 'address', 'username', 'password', 'root', 'encryptionEnabled', 'tlsEnabled', 'mapReportingEnabled', 'mapReportSettings.shouldReportLocation',
    'mapReportSettings.publishIntervalSecs', 'mapReportSettings.positionPrecision'],
  'module.serial': ['enabled', 'mode', 'baud', 'rxd', 'txd'],
  'module.externalNotification': ['enabled', 'alertMessage', 'alertMessageBuzzer', 'alertMessageVibra', 'alertBell', 'alertBellBuzzer', 'alertBellVibra', 'outputMs', 'nagTimeout'],
  'module.cannedMessage': ['sendBell', 'rotary1Enabled', 'updown1Enabled'],
  'module.meshBeacon': ['flags', 'broadcastMessage', 'broadcastIntervalSecs'],
  'module.detectionSensor': ['enabled', 'name', 'monitorPin', 'detectionTriggerType', 'minimumBroadcastSecs', 'stateBroadcastSecs', 'sendBell'],
  'module.audio': ['codec2Enabled', 'pttPin', 'bitrate'],
  channel: ['settings.name', 'settings.psk', 'settings.uplinkEnabled', 'settings.downlinkEnabled', 'settings.moduleSettings.positionPrecision', 'settings.moduleSettings.isMuted'],
};
// Felder, die nur bei einem bestimmten Wert eines anderen Felds etwas bewirken (werden dann blass gezeigt, nie versteckt).
// { k: Feld im selben Abschnitt, eq: Wert (true = an) } oder { k, not: Wert }
const DEP = {
  'config.position.broadcastSmartMinimumDistance': { k: 'positionBroadcastSmartEnabled', eq: true },
  'config.position.broadcastSmartMinimumIntervalSecs': { k: 'positionBroadcastSmartEnabled', eq: true },
  'config.power.lsSecs': { k: 'isPowerSaving', eq: true },
  'config.power.minWakeSecs': { k: 'isPowerSaving', eq: true },
  'config.network.wifiSsid': { k: 'wifiEnabled', eq: true },
  'config.network.wifiPsk': { k: 'wifiEnabled', eq: true },
  'config.network.ipv4Config.ip': { k: 'addressMode', eq: 'STATIC' },
  'config.network.ipv4Config.gateway': { k: 'addressMode', eq: 'STATIC' },
  'config.network.ipv4Config.subnet': { k: 'addressMode', eq: 'STATIC' },
  'config.network.ipv4Config.dns': { k: 'addressMode', eq: 'STATIC' },
  'config.bluetooth.mode': { k: 'enabled', eq: true },
  'config.bluetooth.fixedPin': { k: 'mode', eq: 'FIXED_PIN' },
  'config.lora.modemPreset': { k: 'usePreset', eq: true },
  'config.lora.bandwidth': { k: 'usePreset', eq: false },
  'config.lora.spreadFactor': { k: 'usePreset', eq: false },
  'config.lora.codingRate': { k: 'usePreset', eq: false },
  'module.telemetry.deviceUpdateInterval': { k: 'deviceTelemetryEnabled', eq: true },
  'module.telemetry.environmentUpdateInterval': { k: 'environmentMeasurementEnabled', eq: true },
  'module.telemetry.environmentScreenEnabled': { k: 'environmentMeasurementEnabled', eq: true },
  'module.telemetry.environmentDisplayFahrenheit': { k: 'environmentMeasurementEnabled', eq: true },
  'module.telemetry.powerUpdateInterval': { k: 'powerMeasurementEnabled', eq: true },
  'module.telemetry.powerScreenEnabled': { k: 'powerMeasurementEnabled', eq: true },
  'module.telemetry.airQualityInterval': { k: 'airQualityEnabled', eq: true },
  'module.telemetry.airQualityScreenEnabled': { k: 'airQualityEnabled', eq: true },
  'module.telemetry.healthUpdateInterval': { k: 'healthMeasurementEnabled', eq: true },
  'module.telemetry.healthScreenEnabled': { k: 'healthMeasurementEnabled', eq: true },
  'module.neighborInfo.updateInterval': { k: 'enabled', eq: true },
  'module.neighborInfo.transmitOverLora': { k: 'enabled', eq: true },
  'module.mqtt.mapReportSettings.shouldReportLocation': { k: 'mapReportingEnabled', eq: true },
  'module.mqtt.mapReportSettings.publishIntervalSecs': { k: 'mapReportingEnabled', eq: true },
  'module.mqtt.mapReportSettings.positionPrecision': { k: 'mapReportingEnabled', eq: true },
  'module.rangeTest.sender': { k: 'enabled', eq: true },
  'module.rangeTest.save': { k: 'enabled', eq: true },
  'module.rangeTest.clearOnReboot': { k: 'save', eq: true },
  'module.storeForward.heartbeat': { k: 'isServer', eq: true },
  'module.storeForward.records': { k: 'isServer', eq: true },
  'module.storeForward.historyReturnMax': { k: 'isServer', eq: true },
  'module.storeForward.historyReturnWindow': { k: 'isServer', eq: true },
  'module.cannedMessage.inputbrokerPinA': { k: 'rotary1Enabled', eq: true },
  'module.cannedMessage.inputbrokerPinB': { k: 'rotary1Enabled', eq: true },
  'module.cannedMessage.inputbrokerPinPress': { k: 'rotary1Enabled', eq: true },
  'module.cannedMessage.inputbrokerEventCw': { k: 'rotary1Enabled', eq: true },
  'module.cannedMessage.inputbrokerEventCcw': { k: 'rotary1Enabled', eq: true },
  'module.cannedMessage.inputbrokerEventPress': { k: 'rotary1Enabled', eq: true },
  'module.externalNotification.output': { k: 'usePwm', eq: false },
  'module.externalNotification.outputMs': { k: 'usePwm', eq: false },
  'module.externalNotification.active': { k: 'usePwm', eq: false },
  'module.remoteHardware.availablePins': { k: 'enabled', eq: true },
  'module.remoteHardware.allowUndefinedPinAccess': { k: 'enabled', eq: true },
  'module.ambientLighting.current': { k: 'ledState', eq: true },
  'module.ambientLighting.red': { k: 'ledState', eq: true },
  'module.ambientLighting.green': { k: 'ledState', eq: true },
  'module.ambientLighting.blue': { k: 'ledState', eq: true },
  'module.paxcounter.paxcounterUpdateInterval': { k: 'enabled', eq: true },
  'module.paxcounter.wifiThreshold': { k: 'enabled', eq: true },
  'module.paxcounter.bleThreshold': { k: 'enabled', eq: true },
  'module.audio.pttPin': { k: 'codec2Enabled', eq: true },
  'module.audio.bitrate': { k: 'codec2Enabled', eq: true },
  'module.serial.mode': { k: 'enabled', eq: true },
  'module.serial.baud': { k: 'enabled', eq: true },
  'module.serial.rxd': { k: 'enabled', eq: true },
  'module.serial.txd': { k: 'enabled', eq: true },
  'module.detectionSensor.name': { k: 'enabled', eq: true },
  'module.detectionSensor.monitorPin': { k: 'enabled', eq: true },
  'module.detectionSensor.detectionTriggerType': { k: 'enabled', eq: true },
  'module.detectionSensor.minimumBroadcastSecs': { k: 'enabled', eq: true },
  'module.detectionSensor.stateBroadcastSecs': { k: 'enabled', eq: true },
};
const HINTS = {
  owner: 'So erscheint die Node bei anderen. Der Kurzname steht auf deren Displays.',
  'config.device': 'Rolle und Weiterleitung bestimmen, wie sich die Node im Netz verhält.',
  'config.position': 'Wie oft die Node ihre Position ins Netz gibt. Die Genauigkeit stellst du je Kanal ein.',
  'config.display': 'Gilt nur für Geräte mit Bildschirm.',
  'config.power': 'Schlafmodi und Abschaltung. Falsche Werte machen die Node per WLAN unerreichbar.',
  'config.network': 'Bei Verbindung per WLAN trennen falsche Werte die Node dauerhaft vom Panel. Dann hilft nur USB oder Bluetooth mit der Meshtastic-App.',
  'config.bluetooth': 'Die Handy-App nutzt Bluetooth, weil das Panel die TCP-Verbindung (WLAN) belegt.',
  'config.security': 'Schlüssel und Verwaltung. Schlüssel zeigt das Panel nie, du kannst sie nur neu setzen.',
  'config.lora': 'Falsche Werte trennen die Node vom Netz: Mit anderer Region oder anderem Preset hört sie die anderen Nodes nicht mehr.',
  'module.telemetry': 'Messwerte, die die Node ins Netz sendet.',
  'module.neighborInfo': 'Meldet, welche Nodes direkt gehört werden.',
  'module.mqtt': 'Anbindung an einen MQTT-Server. Passwörter zeigt das Panel nie.',
  'module.storeForward': 'Ein Store-&-Forward-Server speichert Nachrichten und schickt sie Nodes, die sie verpasst haben.',
  'module.rangeTest': 'Sendet nummerierte Testnachrichten, um die Reichweite zwischen zwei Nodes zu messen.',
  'module.statusmessage': 'Ein kurzer Statustext für andere (ab Firmware 2.7.20).',
  'module.trafficManagement': 'Begrenzt, was die Node für andere weiterleitet, und entlastet so das Netz (ab Firmware 2.8). 0 schaltet eine Grenze ab.',
  'module.meshBeacon': 'Sendet regelmäßig eine Einladung mit Kanal und Funkeinstellungen, damit Neue euer Netz finden (ab Firmware 2.8).',
  'module.tak': 'Nur für die Zusammenarbeit mit ATAK/iTAK.',
  'module.serial': 'Nur mit einem Gerät an der seriellen Schnittstelle der Node.',
  'module.externalNotification': 'Nur mit LED, Buzzer oder Vibrationsmotor an der Node.',
  'module.cannedMessage': 'Nur für Geräte mit Drehgeber, Tasten oder Tastatur. Die Texte selbst stellt die Meshtastic-App ein.',
  'module.audio': 'Nur ESP32-Geräte mit I²S-Audio, experimentell.',
  'module.remoteHardware': 'Fernzugriff auf Pins der Node. Nur einschalten, wenn du es wirklich brauchst.',
  'module.ambientLighting': 'Nur Geräte mit RGB-LED.',
  'module.detectionSensor': 'Meldet, wenn ein Kontakt oder Bewegungsmelder an einem Pin der Node auslöst.',
  'module.paxcounter': 'Zählt Geräte in der Nähe (nur ESP32).',
  channel: 'Den Schlüssel zeigt das Panel nie, außer du lässt dir ausdrücklich den Link zum Teilen geben.',
};
// Wiki-Seite und Abschnitt je Einstellungsabschnitt (Abschnitt = Überschrift im Wiki, wie GitHub sie verlinkt)
const MODULE_ANCHOR = { mqtt: 'mqtt', telemetry: 'telemetry', neighborInfo: 'neighbor-info', storeForward: 'store-and-forward', rangeTest: 'range-test', statusmessage: 'status-message',
  trafficManagement: 'traffic-management', meshBeacon: 'mesh-beacon', tak: 'tak', serial: 'serial', externalNotification: 'external-notification', cannedMessage: 'canned-messages',
  audio: 'audio', remoteHardware: 'remote-hardware', ambientLighting: 'ambient-lighting', detectionSensor: 'detection-sensor', paxcounter: 'pax-counter' };
const WIKI_OF = (b) => {
  if (b === 'owner' || b === 'config.device' || b === 'config.display') return ['Node-settings', 'device-and-user'];
  if (b === 'config.lora' || b === 'channel') return ['Node-settings', 'radio-lora-and-channels'];
  if (b === 'config.position' || b === 'config.power') return ['Node-settings', 'position-and-power'];
  if (b === 'config.network' || b === 'config.bluetooth') return ['Node-settings', 'network-and-bluetooth'];
  if (b === 'config.security') return ['Node-settings', 'security'];
  if (b.startsWith('module.')) return ['Node-settings-modules', MODULE_ANCHOR[b.slice(7)] || null];
  return null;
};

function pretty(path) {
  const last = path.split('.').pop().replace(/^use_/, 'use ');
  return last.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function createSettings(root) {
  root.resolveAll();
  const T = (name) => root.lookupType('meshtastic.' + name);

  // ---- Felder aus der Protobuf-Definition ------------------------------------------------------------------------
  // Angaben der Firmware zum Feld (seit den Protobufs zu 2.8: Einheit, Grenzen, veraltet)
  const MD = '(meshtastic.field_metadata).';
  function meta(f) {
    const o = f.options || {};
    const m = {};
    if (o[MD + 'unit']) m.unit = o[MD + 'unit'];
    if (o[MD + 'min_value'] != null) m.min = Number(o[MD + 'min_value']);
    if (o[MD + 'max_value'] != null) m.max = Number(o[MD + 'max_value']);
    if (o[MD + 'deprecated_since']) m.deprecated = String(o[MD + 'deprecated_since']);
    if (o[MD + 'since_firmware']) m.since = String(o[MD + 'since_firmware']);
    return m;
  }
  function leaves(type, prefix = '', depth = 0) {
    const out = [];
    for (const f of type.fieldsArray) {
      f.resolve();
      const k = prefix + f.name;
      const rt = f.resolvedType;
      const md = meta(f);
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
      const last = out[out.length - 1];
      if (last && last.k === k) {
        if (md.unit && !last.unit) last.unit = md.unit;
        // 0 heißt bei diesen Feldern meist „Standard der Firmware“ und bleibt erlaubt, auch wenn die Firmware einen Mindestwert nennt
        if (last.type === 'int') { if (md.min != null) { last.min = Math.max(last.min, md.min); if (md.min > 0) last.zeroOk = true; } if (md.max != null) last.max = Math.min(last.max, md.max); }
        if (md.deprecated) last.deprecated = md.deprecated;
        if (md.since) last.since = md.since;
      }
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
      // Veraltete Felder stehen immer unter „Weitere Einstellungen“, sonst alles außerhalb der Hauptliste
      f.advanced = main ? !main.includes(k) : !!g.deprecated;
      const dep = DEP[`${b}.${k}`];
      if (dep) f.dep = dep;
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
    return { group, hint: HINTS[b] || null, tier: SECTION_TIER[b] || 1, wiki: WIKI_OF(b) };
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
        if (v === 0 && f.zeroOk) return 0;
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
  // Kanal-Links: eigenes Schema von Mesh Control; das Format der offiziellen Meshtastic-App nur auf Wunsch (Export). Gelesen wird beides.
  const LINK_PREFIX = { meshcontrol: 'meshcontrol://channel#', meshtastic: 'https://meshtastic.org/e/#' };
  const LINK_RE = /^(meshcontrol:\/\/channel\/?(\?[^#]*)?#|(https?:\/\/)?(www\.)?meshtastic\.org\/e\/)/i;
  const urlOf = (bytes, format) => LINK_PREFIX[format] + Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  function shareUrl(settingsList, lora, format = 'meshcontrol') {
    if (!Object.hasOwn(LINK_PREFIX, format)) throw bad('Unbekanntes Link-Format.');
    const CS = channelSetType();
    const keep = {};
    for (const k of ['usePreset', 'modemPreset', 'region', 'bandwidth', 'spreadFactor', 'codingRate', 'frequencyOffset', 'channelNum', 'hopLimit']) if (lora && lora[k] != null) keep[k] = lora[k];
    keep.txEnabled = true;
    const msg = CS.fromObject({ settings: settingsList, loraConfig: keep });
    return urlOf(CS.encode(msg).finish(), format);
  }

  function parseUrl(text) {
    const s = String(text || '').trim();
    const i = s.indexOf('#');
    if (!LINK_RE.test(s) || i < 0) throw bad('Das ist kein Kanal-Link (erwartet: meshcontrol://channel#… oder https://meshtastic.org/e/#…)');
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
