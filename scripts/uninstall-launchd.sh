#!/usr/bin/env bash
set -euo pipefail

LABEL="${PI_SLACK_HOMEBASE_LABEL:-com.psr.pi-slack-homebase}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
rm -f "$PLIST"
echo "Uninstalled $LABEL"
