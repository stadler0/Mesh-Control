#!/usr/bin/env bash
# Startet Mock-Node + Server gegen eine LEERE Test-Datenbank und lässt die Tests laufen.
# Aufruf: DATABASE_URL=postgres://user:pass@host:5432/testdb bash test/run.sh
# ACHTUNG: Die Datenbank wird benutzt wie sie ist (Schemas public und node_*). Nie gegen die echte Datenbank laufen lassen.
set -u
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?DATABASE_URL fehlt (Test-Datenbank)}"
export NODE_PATH="$PWD/app/node_modules"
PORT=${TEST_PORT:-18080}; MPORT=${TEST_MOCK_PORT:-14403}; MHTTP=${TEST_MOCK_HTTP:-18081}; RPORT=${TEST_RELAY_PORT:-14500}; RXPORTS=${TEST_RELAY_EXTRA_PORTS:-14501,14502}
MPORT2=${TEST_MOCK2_PORT:-14404}; MHTTP2=${TEST_MOCK2_HTTP:-18082}; SPORT=${TEST_SYSLOG_PORT:-15514}; OMPORT=${TEST_OPEN_METEO_PORT:-18090}; EPORT=${TEST_ELEVATION_PORT:-18091}
PW="Test-$(date +%s)-Pw"  # erfüllt die Passwortregel (v0.10)
LOG=${TMPDIR:-/tmp}/mesh-control-test; mkdir -p "$LOG"

[ -f app/mesh.json ] || (cd app && sh tools/fetch-protos.sh) || exit 1
node test/core-test.js || exit 1
node test/settings-test.js || exit 1

MOCK_PORT=$MPORT MOCK_HTTP_PORT=$MHTTP MOCK_REBOOT=0 node test/mock-node.js > "$LOG/mock.log" 2>&1 & MOCK=$!
# Zweite Node (v0.6: mehrere gleichzeitig), wird erst in v06-test.js verbunden
MOCK_NUM=2119630850 MOCK_NAME="Garden Base" MOCK_SHORT=GRB2 MOCK_PORT=$MPORT2 MOCK_HTTP_PORT=$MHTTP2 MOCK_REBOOT=0 node test/mock-node.js > "$LOG/mock2.log" 2>&1 & MOCK2=$!
(cd app && PORT=$PORT ADMIN_PASSWORD=$PW PANEL_RESYNC_MS=6000 REMOTE_GAP_MS=400 REMOTE_VERIFY_MS=2500 PANEL_RESYNC_GAP_MS=3000 ENV_POLL_SECS=30 NODE_HTTP_PORT=$MHTTP RELAY_PORT=$RPORT RELAY_EXTRA_PORTS=$RXPORTS SYSLOG_PORT=$SPORT OPEN_METEO_URL=http://127.0.0.1:$OMPORT/v1/forecast ELEVATION_URL=http://127.0.0.1:$EPORT/v1/elevation UPDATE_CHECK=false METRICS_TOKEN=test-metrics-token BACKUP_DIR="$LOG/backups" node server.js > "$LOG/server.log" 2>&1) & SRV=$!
trap 'kill $MOCK $MOCK2 $SRV 2>/dev/null' EXIT
for _ in $(seq 1 40); do curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null && break; sleep 0.5; done

# Anmelden, Verbindung zur Mock-Node anlegen und aktivieren
CJ="$LOG/cookies"
curl -sf -c "$CJ" -H 'X-Panel-UI: 1' -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" "http://127.0.0.1:$PORT/api/auth/login" >/dev/null || { echo "Login fehlgeschlagen"; cat "$LOG/server.log"; exit 1; }
curl -sf -b "$CJ" -H 'X-Panel-UI: 1' -H 'Content-Type: application/json' -d "{\"name\":\"Mock\",\"host\":\"127.0.0.1\",\"port\":$MPORT,\"activate\":true}" "http://127.0.0.1:$PORT/api/connections" >/dev/null

PANEL_URL="http://127.0.0.1:$PORT" MOCK_URL="http://127.0.0.1:$MHTTP" PANEL_PASSWORD=$PW node test/panel-test.js
RC=$?
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" MOCK_URL="http://127.0.0.1:$MHTTP" PANEL_PASSWORD=$PW RELAY_PORT=$RPORT node test/features-test.js
  RC=$?
fi
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" MOCK_URL="http://127.0.0.1:$MHTTP" PANEL_PASSWORD=$PW RELAY_PORT=$RPORT METRICS_TOKEN=test-metrics-token node test/v05-test.js
  RC=$?
fi
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" PANEL_PASSWORD=$PW MOCK2_PORT=$MPORT2 SYSLOG_PORT=$SPORT OPEN_METEO_PORT=$OMPORT METRICS_TOKEN=test-metrics-token node test/v06-test.js
  RC=$?
fi
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" MOCK_URL="http://127.0.0.1:$MHTTP" PANEL_PASSWORD=$PW node test/v07-test.js
  RC=$?
fi
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" MOCK_URL="http://127.0.0.1:$MHTTP" PANEL_PASSWORD=$PW RELAY_PORT=$RPORT RELAY_EXTRA_PORTS=$RXPORTS ELEVATION_PORT=$EPORT node test/v08-test.js
  RC=$?
fi
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" MOCK_URL="http://127.0.0.1:$MHTTP" PANEL_PASSWORD=$PW MOCK3_PORT=${TEST_MOCK3_PORT:-14405} MOCK3_HTTP=${TEST_MOCK3_HTTP:-18083} node test/v09-test.js
  RC=$?
fi
# Companion-App (Handy per WebSocket), vor v0.10, weil v10-test.js alle Nodes trennt
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" PANEL_PASSWORD=$PW MOCK4_PORT=${TEST_MOCK4_PORT:-14406} MOCK4_HTTP=${TEST_MOCK4_HTTP:-18085} node test/companion-test.js
  RC=$?
fi
# Benutzer und Rechte je Node (v0.11), braucht beide Mock-Nodes
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" PANEL_PASSWORD=$PW MOCK2_PORT=$MPORT2 node test/users-test.js
  RC=$?
fi
# Team-Ansicht über beide Mock-Nodes
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" PANEL_PASSWORD=$PW MOCK2_PORT=$MPORT2 node test/team-test.js
  RC=$?
fi
# Kaputte und unsinnige Anfragen
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" PANEL_PASSWORD=$PW node test/robust-test.js
  RC=$?
fi
# v0.10 zuletzt: trennt alle Nodes und startet einen zweiten Server im öffentlichen Modus auf derselben Datenbank
if [ $RC -eq 0 ]; then
  PANEL_URL="http://127.0.0.1:$PORT" PANEL_PASSWORD=$PW PUBLIC_PORT=${TEST_PUBLIC_PORT:-18084} node test/v10-test.js
  RC=$?
fi
[ $RC -ne 0 ] && { echo "--- Server-Log (Ende) ---"; tail -40 "$LOG/server.log"; }
exit $RC
