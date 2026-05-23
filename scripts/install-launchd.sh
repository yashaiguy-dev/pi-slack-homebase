#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LABEL="${PI_SLACK_HOMEBASE_LABEL:-com.psr.pi-slack-homebase}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$ROOT_DIR/logs"
AGENT_CWD=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cwd)
      AGENT_CWD="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$AGENT_CWD" ]]; then
  AGENT_CWD="$(node - <<'NODE' 2>/dev/null || true
const fs = require('fs');
const path = require('path');
const p = path.join(process.env.HOME, '.pi', 'agent', 'settings.json');
try {
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  const cfg = s.slackHomebase || s['slack-homebase'] || {};
  if (cfg.cwd) console.log(cfg.cwd);
} catch {}
NODE
)"
fi

if [[ -z "$AGENT_CWD" ]]; then
  AGENT_CWD="$(pwd)"
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$ROOT_DIR/scripts/run-macos-launchd.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_SLACK_HOMEBASE_CWD</key>
    <string>$AGENT_CWD</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>$AGENT_CWD</string>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/pi-slack-homebase.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/pi-slack-homebase.stderr.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

echo "Installed and started $LABEL"
echo "Plist: $PLIST"
echo "Logs: $LOG_DIR"
echo "Agent cwd: $AGENT_CWD"
