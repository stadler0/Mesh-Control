#!/bin/sh
# Lädt die offiziellen Meshtastic-Protobufs (GPL-3.0, github.com/meshtastic/protobufs) und erzeugt daraus app/mesh.json.
# Die Protobufs liegen absichtlich nicht im Repo. Aufruf aus dem Ordner app/:  sh tools/fetch-protos.sh [Version]
set -eu
VERSION="${1:-${PROTOBUFS_VERSION:-v2.8.2}}"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "Lade Meshtastic-Protobufs $VERSION ..."
if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$TMP/p.tar.gz" "https://github.com/meshtastic/protobufs/archive/refs/tags/$VERSION.tar.gz"
else wget -qO "$TMP/p.tar.gz" "https://github.com/meshtastic/protobufs/archive/refs/tags/$VERSION.tar.gz"; fi
tar xzf "$TMP/p.tar.gz" -C "$TMP"
SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
node "$DIR/tools/gen-mesh-json.js" "$SRC" "$DIR/mesh.json"
