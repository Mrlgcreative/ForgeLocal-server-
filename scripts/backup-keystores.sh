#!/usr/bin/env bash
# Archive les keystores Android de ForgeLocal.
# Usage : scripts/backup-keystores.sh [destination.tar.gz]
set -euo pipefail

FORGELOCAL_HOME="${FORGELOCAL_HOME:-$HOME/forgelocal}"
DESTINATION="${1:-$FORGELOCAL_HOME/backups/keystores-$(date +%Y%m%d-%H%M%S).tar.gz}"

if [ ! -d "$FORGELOCAL_HOME/keystores" ]; then
  echo "Aucun dossier $FORGELOCAL_HOME/keystores à sauvegarder." >&2
  exit 1
fi

mkdir -p "$(dirname "$DESTINATION")"
tar -czf "$DESTINATION" -C "$FORGELOCAL_HOME" keystores
chmod 600 "$DESTINATION"

echo "Keystores archivés dans $DESTINATION"
echo "Rappel : perdre un keystore empêche toute mise à jour de l'application sur le Play Store."
