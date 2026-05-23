#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
EXTENSION_FILE="$ROOT_DIR/extensions/slack-homebase.ts"
DAEMON_FILE="$ROOT_DIR/scripts/daemon.mjs"

SETTINGS_CWD="$(node - <<'NODE' 2>/dev/null || true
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

AGENT_CWD="${PI_SLACK_HOMEBASE_CWD:-${SETTINGS_CWD:-$HOME}}"
mkdir -p "$ROOT_DIR/logs"
cd "$AGENT_CWD"
exec node "$DAEMON_FILE"
